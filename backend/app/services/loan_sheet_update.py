"""What a re-uploaded loan sheet changes on loans already in the portal.

A client's sheet is kept up to date and uploaded again. A row that matches a
loan here is never imported twice (services/loan_sheet_import.py); instead each
figure the sheet now has differently is offered as a change, old beside new, and
only the ones the desk ticks are saved.

* A blank in the sheet never clears anything.
* The desk corrects loans as it imports them, and later. What the sheet said at
  the time is kept (``LendingHistoryEntry.sheet_values``), so a cell that hasn't
  changed since is not offered as a change that would undo the correction. Loans
  imported before that was kept are compared directly.
* Changes are offered only for one row against one loan on this client's own
  schedule; otherwise the preview says why not. A row with only the asset in
  common is a refinance, never a change to the old loan.
* Status, guarantors, notes and who arranged it are the portal's, not the sheet's.
"""
from __future__ import annotations

import json
from datetime import date
from typing import Any, Callable, Optional

from app.models.lending_history_entry import LendingHistoryEntry, RepaymentFrequency
from app.services import commitment_schedule as schedules
from app.services import contract_registry as registry
from app.services.loan_sheet_import import lender_keys
from app.services.vin import VIN_LENGTH

# Field → label and kind, in the order the preview lists them.
FIELDS: dict[str, tuple[str, str]] = {
    "lender_name": ("Lender", "text"),
    "identifier": ("Contract no.", "text"),
    "amount": ("Amount financed", "money"),
    "start_date": ("Settled date", "date"),
    "term_months": ("Term", "term"),
    "end_date": ("End date", "date"),
    "repayment_amount": ("Monthly repayment", "money"),
    "balloon": ("Balloon", "money"),
    "interest_rate": ("Rate", "percent"),
    "brokerage_amount": ("Brokerage", "money"),
    "asset_description": ("Asset details", "multiline"),
    "vin": ("VIN", "multiline"),
    "serial_numbers": ("Serial / hull no.", "multiline"),
    "identifier_notes": ("Asset notes", "multiline"),
    "ppsr_charge_number": ("PPSR charge no.", "text"),
    "ppsr_change_number": ("PPSR change no.", "text"),
    "ppsr_organisation_identifier": ("Organisation identifier", "text"),
    "asset_price_ex_gst": ("Asset price ex GST", "money"),
    "gst_claimed": ("GST claimed", "money"),
    "tax_invoice_date": ("Tax invoice date", "date"),
}
_LISTS = {"vin", "serial_numbers"}
_PPSR = {"ppsr_charge_number", "ppsr_change_number", "ppsr_organisation_identifier"}


def _parts(field: str, value: Any) -> set[str]:
    return registry.ppsr_of(value) if field in _PPSR else registry.vins_of(value)


def _same(field: str, a: Any, b: Any) -> bool:
    if a in (None, "") or b in (None, ""):
        return a in (None, "") and b in (None, "")
    if isinstance(a, (int, float)) and isinstance(b, (int, float)):
        return abs(a - b) < 0.005
    if field in _LISTS | _PPSR:
        return _parts(field, a) == _parts(field, b)
    if field == "identifier":
        return registry.clean(a) == registry.clean(b)
    if field == "lender_name":
        return bool(lender_keys(a) & lender_keys(b)) or registry.clean(a) == registry.clean(b)
    return " ".join(str(a).split()).lower() == " ".join(str(b).split()).lower()


def current(entry: LendingHistoryEntry) -> dict:
    """The loan's figures as the sheet writes them: repayments monthly, dates ISO."""
    out = {f: getattr(entry, f) for f in FIELDS}
    out["repayment_amount"] = schedules.monthly_repayment(entry)
    return {f: v.isoformat() if isinstance(v, date) else v for f, v in out.items()}


def remember(entry: LendingHistoryEntry, sheet: Optional[dict]) -> None:
    """Keep what the sheet said, over what it said before."""
    if not sheet:
        return
    before = json.loads(entry.sheet_values) if entry.sheet_values else {}
    entry.sheet_values = json.dumps({**before, **{f: v for f, v in sheet.items() if f in FIELDS}})


def _follows_term(entry: LendingHistoryEntry) -> bool:
    """The end date was worked out from the settled date and term, not given."""
    return bool(entry.start_date and entry.term_months
                and entry.end_date == schedules._add_months(entry.start_date, entry.term_months))


def changes(loan: dict, entry: LendingHistoryEntry) -> list[dict]:
    """What the sheet now says differently about this loan."""
    have = current(entry)
    before = json.loads(entry.sheet_values) if entry.sheet_values else {}
    struck = registry.struck_off(entry)
    suggested = {i["value"] for i in loan["issues"] if i["field"] == "lender_name"}
    out = []
    for field, (label, kind) in FIELDS.items():
        new, old = loan.get(field), have[field]
        if field in _LISTS and new:
            # An asset sold off the loan is usually still in the sheet.
            name = "VIN" if field == "vin" else "Serial"
            new = "\n".join(x for x in new.splitlines() if f"{name} {registry.clean(x)}" not in struck) or None
        if new in (None, "") or _same(field, new, old) or (field in before and _same(field, new, before[field])):
            continue
        if field == "vin" and any(len(v) != VIN_LENGTH for v in registry.vins_of(new)):
            continue  # raised as an issue on the row
        if field in _PPSR and _parts(field, new) <= _parts(field, old):
            continue  # the portal has it, and more from a certificate
        if field == "lender_name" and old in suggested:
            continue  # the sheet's spelling of the lender the portal already has
        if field == "identifier_notes" and old:
            continue  # the reader's own guess, from the asset details
        out.append({
            "field": field, "label": label, "kind": kind, "from": old, "to": new,
            # The desk changed it here too since the sheet was last read.
            "edited_here": field in before and not _same(field, old, before[field]),
        })
    return out


def offer(sheet_loans: list[dict], entries: list[LendingHistoryEntry], holder_id: str,
          matches: Callable[[dict], list[tuple[LendingHistoryEntry, str]]]) -> None:
    """Set each loan's ``update`` (the loan here and its changes) or
    ``update_note`` (why there is none to offer), for one tab."""
    found = {x["key"]: [(e, why) for e, why in matches(x) if "since sold off" not in why] for x in sheet_loans}
    # What a corrected figure hides from those checks, where one loan on this
    # schedule fits and no other row accounts for it.
    taken = {e.id for x in sheet_loans if x["include"] for e, _ in found[x["key"]]}
    for loan in sheet_loans:
        if found[loan["key"]] or not loan["include"]:
            continue
        contracts = registry.contract_keys(loan["identifier"])
        free = [e for e in entries if e.id not in taken and holder_id in (e.contact_id, e.organization_id)]
        why = "same contract no., different amount"
        near = [e for e in free if contracts & registry.contract_keys(e.identifier)
                and (not loan["start_date"] or not e.start_date or e.start_date.isoformat() == loan["start_date"])]
        if not near and loan["amount"] and not (contracts or loan["start_date"] or loan["vin"] or loan["serial_numbers"]):
            # An overdraft, say, with nothing to go by but its amount and lender.
            why = "same amount, neither dated"
            near = [e for e in free if not e.start_date and abs((e.amount or 0) - loan["amount"]) < 1
                    and (not loan["lender_name"] or _same("lender_name", loan["lender_name"], e.lender_name))]
        if len(near) == 1:
            taken.add(near[0].id)
            found[loan["key"]] = [(near[0], why)]
            loan["existing"].append(describe_match(near[0], why))
    # Rows and loans pair off: a row that says just what a loan here says is that
    # loan, which leaves the others (a refinance keeps the VIN) to the other rows.
    newer: set[str] = set()
    exact: set[str] = set()
    owned: set[str] = set()
    for loan in sheet_loans:
        key, all_hits = loan["key"], found[loan["key"]]
        found[key] = [(e, why) for e, why in all_hits if not _another_loan(loan, e)]
        if all_hits and not found[key]:
            newer.add(key)
        same = [e.id for e, _ in found[key] if not changes(loan, e)]
        if same and loan["include"]:  # not a PPSR-only row, or one listed twice
            exact.add(key)
            if len(same) == 1:
                owned.add(same[0])
    claims: dict[str, int] = {}
    for loan in sheet_loans:
        if loan["include"] and loan["key"] not in exact:
            for e, _ in found[loan["key"]]:
                claims[e.id] = claims.get(e.id, 0) + 1
    for loan in sheet_loans:
        loan["update"] = loan["update_note"] = None
        if not loan["include"] or loan["key"] in exact:
            continue
        if loan["key"] in newer:
            loan["update_note"] = "Same asset, but it looks like a newer loan (a refinance, say). Tick it to add it."
            continue
        hits = found[loan["key"]]
        if not hits:
            continue
        free = [e for e, _ in hits if e.id not in owned]
        here = [e for e in free if holder_id in (e.contact_id, e.organization_id)]
        if not free or (len(free) == 1 and claims[free[0].id] > 1):
            loan["update_note"] = "Another row matches the same loan, so changes aren't offered. Edit the loan itself."
        elif len(free) > 1:
            loan["update_note"] = "It matches more than one loan, so changes aren't offered. Edit the loan itself."
        elif not here:
            loan["update_note"] = "It is on another client's schedule, so changes aren't offered here."
        else:
            entry = here[0]
            changed = changes(loan, entry)
            moves_end = {c["field"] for c in changed} & {"start_date", "term_months"} and not loan["end_date"]
            loan["update"] = {
                "line_id": entry.id, "changes": changed,
                "note": "The end date moves with the settled date and term." if moves_end and _follows_term(entry) else None,
            }


def _another_loan(loan: dict, entry: LendingHistoryEntry) -> bool:
    """Only the asset ties them and the rest says otherwise: the loan that
    replaced this one, not a correction to it."""
    theirs, ours = registry.contract_keys(loan["identifier"]), registry.contract_keys(entry.identifier)
    if theirs & ours:
        return False
    differ = {c["field"] for c in changes(loan, entry)}
    return bool("lender_name" in differ or (theirs and ours and "identifier" in differ) or {"amount", "start_date"} <= differ)


def describe_match(entry: LendingHistoryEntry, why: str) -> dict:
    return {
        "id": entry.id, "holder_name": registry.holder_label(entry), "lender_name": entry.lender_name,
        "contract_number": entry.identifier, "amount": entry.amount, "why": why, "closed": bool(entry.closure_status),
    }


def prepare(entry: LendingHistoryEntry, ticked: list[tuple[str, Any, Any]]) -> dict:
    """The ticked changes as (field, from, to), as fields to put on the loan.
    Refused if the loan has moved on since the preview was read."""
    have = current(entry)
    stale = [FIELDS[f][0] for f, was, _ in ticked if not _same(f, was, have[f])]
    if stale:
        raise ValueError(f"{', '.join(stale)} changed in the portal since the sheet was read — upload it again to compare")
    values: dict = {f: to for f, _, to in ticked}
    if values.keys() & {"start_date", "term_months"} and "end_date" not in values and _follows_term(entry):
        values["end_date"] = None  # worked out again from the new ones
    if "repayment_amount" in values:
        values["repayment_frequency"] = RepaymentFrequency.monthly.value
    return values
