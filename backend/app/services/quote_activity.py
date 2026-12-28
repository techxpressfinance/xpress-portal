"""Activity-log entries for quote sheets — client quotes and lender pricing.

A sheet on an application logs against the application, so it shows on that
application's timeline; a standalone sheet logs against itself.

The editors autosave a few seconds after each edit and rebuild every option on
each save, so option calls are never logged (options are derived from the
sheet's inputs) and edits are logged from the sheet PATCH only, as one entry
per editing session: a save within EDIT_SESSION of the same person's last edit
to the same sheet folds into that entry instead of adding another.
"""
from __future__ import annotations

import json
import re
from datetime import datetime, timedelta, timezone
from typing import Any, Optional

from sqlalchemy.orm import Session

from app.models.activity_log import ActivityLog
from app.models.quote_sheet import QuoteSheet, QuoteSheetType
from app.services.activity_log import _display, log_activity, values_equal

EDIT_SESSION = timedelta(minutes=15)

#: Sheet columns worth showing in an edit. The figures mirrored from the inputs
#: (asset price, deposit, shortfall, lender) come through the inputs diff.
_SHEET_FIELDS = ("title", "broker_notes", "recipient_name", "recipient_email")

_LENDER_KEY = re.compile(r"lender_\d+")

#: Every quote action, so non-staff timelines can leave them out.
QUOTE_ACTIONS = (
    "quote_sheet_created", "quote_sheet_updated", "quote_sheet_sent", "quote_sheet_deleted",
    "quote_sheet_duplicated", "quote_sheet_emailed", "quote_sheet_linked",
)


def sheet_label(sheet: QuoteSheet) -> str:
    kind = "Lender pricing" if sheet.sheet_type == QuoteSheetType.lender_pricing else "Client quote"
    label = f"{kind} v{sheet.version}"
    return f"{label} — {sheet.title}" if sheet.title else label


def _subject(sheet: QuoteSheet) -> tuple[str, str]:
    return ("application", sheet.application_id) if sheet.application_id else ("quote_sheet", sheet.id)


def log_quote(db: Session, user_id: str, action: str, sheet: QuoteSheet, tenant_id: Optional[str], **extra: Any) -> None:
    entity_type, entity_id = _subject(sheet)
    details = {"quote": sheet_label(sheet), "quote_sheet_id": sheet.id, "sheet_type": sheet.sheet_type.value, **extra}
    log_activity(db, user_id, action, entity_type, entity_id, details, tenant_id=tenant_id)


def snapshot_sheet(sheet: QuoteSheet) -> dict[str, Any]:
    """What an edit is diffed against — take it before applying the PATCH."""
    return {**{f: getattr(sheet, f) for f in _SHEET_FIELDS}, "input_parameters": sheet.input_parameters}


def _flat_params(raw: Optional[str]) -> dict[str, Any]:
    """The editor's inputs as one level of keys. Nested maps (which fees are
    financed / GST-inclusive) become `parent_child`; ids are left out — the
    name beside them (lender_name) says the same thing readably."""
    try:
        params = json.loads(raw) if raw else {}
    except (TypeError, ValueError):
        return {}
    if not isinstance(params, dict):
        return {}
    flat: dict[str, Any] = {}
    for key, value in params.items():
        if key.endswith("_id"):
            continue
        if key == "extra_lenders" and isinstance(value, list):
            # A comparison's further lenders: `lender_2` names the lender, and
            # `lender_2_interest_rate` etc. are its own inputs.
            for n, lender in enumerate(value, start=2):
                if isinstance(lender, dict):
                    flat[f"lender_{n}"] = lender.get("quote_lender_name") or "Not chosen"
                    flat.update({f"lender_{n}_{k}": v for k, v in _flat_params(json.dumps(lender)).items()
                                 if k != "quote_lender_name"})
        elif isinstance(value, dict):
            for child, child_value in value.items():
                flat[f"{key}_{child}"] = child_value
        else:
            flat[key] = value
    return flat


def _show(value: Any) -> Optional[str]:
    if isinstance(value, list):
        if all(not isinstance(v, (dict, list)) for v in value):
            value = ", ".join(str(v) for v in value)
        else:
            value = json.dumps(value)
    elif isinstance(value, dict):
        value = json.dumps(value)
    return _display(value)


def _same(old: Any, new: Any) -> bool:
    if isinstance(old, (list, dict)) or isinstance(new, (list, dict)):
        return json.dumps(old, sort_keys=True) == json.dumps(new, sort_keys=True)
    return values_equal(old, new)


def sheet_changes(before: dict[str, Any], sheet: QuoteSheet) -> list[dict[str, Any]]:
    changes = [
        {"field": f, "from": _display(before[f]), "to": _display(getattr(sheet, f))}
        for f in _SHEET_FIELDS if not values_equal(before[f], getattr(sheet, f))
    ]
    old, new = _flat_params(before["input_parameters"]), _flat_params(sheet.input_parameters)
    # A lender added or removed is one line, not one per input it came with.
    whole = tuple(f"{k}_" for k in {*old} ^ {*new} if _LENDER_KEY.fullmatch(k))
    for key in [*new, *(k for k in old if k not in new)]:
        if whole and key.startswith(whole):
            continue
        if not _same(old.get(key), new.get(key)):
            changes.append({"field": key, "from": _show(old.get(key)), "to": _show(new.get(key))})
    return changes


def _merge(earlier: list[dict[str, Any]], later: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """One session's changes: each field keeps its first `from` and takes the
    latest `to`; a field edited back to where it started drops out."""
    merged = {c["field"]: dict(c) for c in earlier if isinstance(c, dict) and "field" in c}
    for change in later:
        if change["field"] in merged:
            merged[change["field"]]["to"] = change["to"]
        else:
            merged[change["field"]] = dict(change)
    return [c for c in merged.values() if c.get("from") != c.get("to")]


def log_quote_edit(db: Session, user_id: str, sheet: QuoteSheet, before: dict[str, Any], tenant_id: Optional[str]) -> None:
    changes = sheet_changes(before, sheet)
    if not changes:
        return
    entity_type, entity_id = _subject(sheet)
    now = datetime.now(timezone.utc)
    recent = (
        db.query(ActivityLog)
        .filter(
            ActivityLog.tenant_id == tenant_id,
            ActivityLog.user_id == user_id,
            ActivityLog.action == "quote_sheet_updated",
            ActivityLog.entity_type == entity_type,
            ActivityLog.entity_id == entity_id,
            ActivityLog.created_at >= now - EDIT_SESSION,
        )
        .order_by(ActivityLog.created_at.desc())
        .limit(20)
        .all()
    )
    for entry in recent:
        try:
            details = json.loads(entry.details or "{}")
        except ValueError:
            continue
        if details.get("quote_sheet_id") != sheet.id:
            continue
        merged = _merge(details.get("changes") or [], changes)
        if not merged:
            db.delete(entry)  # everything was put back as it was
            return
        details.update(quote=sheet_label(sheet), changes=merged)
        entry.details = json.dumps(details)
        entry.created_at = now  # the session's latest edit
        return
    log_quote(db, user_id, "quote_sheet_updated", sheet, tenant_id, changes=changes)
