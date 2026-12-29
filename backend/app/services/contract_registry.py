"""One live contract per VIN, per serial number and per PPSR charge.

Every commitment schedule line (`LendingHistoryEntry`) is a contract. A VIN,
serial / hull number or PPSR charge number can sit on only one *active* contract in a tenant: when it
turns up on another — the asset refinanced, sold to someone else, or the loan
paid out and re-financed — the previous contract is either marked paid off /
sold / refinanced (with notes, linked to the contract that took over) or the
desk explicitly keeps both active.

The check runs only for identifiers *newly* put on a contract, so a pair the
desk chose to keep doesn't re-warn on every later save. Matching is
tenant-wide — the same truck can move between clients — and exact after
normalising (spaces dropped, uppercased), one VIN or serial per line.
"""
from __future__ import annotations

import re
from datetime import date, datetime, time, timedelta, timezone
from typing import Iterable, Optional

from sqlalchemy import or_
from sqlalchemy.orm import Session

from app.models.lending_history_entry import LendingHistoryEntry

CLOSURE_STATUSES: dict[str, str] = {
    "paid_off": "Paid off",
    "sold": "Sold",
    "refinanced": "Refinanced",
}


def clean(value: Optional[str]) -> str:
    return "".join((value or "").split()).upper()


def vins_of(value: Optional[str]) -> set[str]:
    return {v for v in (clean(line) for line in (value or "").splitlines()) if v}


def contract_keys(value: Optional[str]) -> set[str]:
    """The parts of "A2024… / 103731073" that name a contract on their own."""
    parts = re.split(r"\s*/+\s*", (value or "").upper())
    return {k for k in (re.sub(r"[^A-Z0-9]", "", p) for p in parts) if len(k) >= 6 and re.search(r"\d", k)}


def ppsr_of(value: Optional[str]) -> set[str]:
    """A loan over several assets can carry a charge for each, comma separated."""
    return {c for c in (clean(part) for part in (value or "").split(",")) if c}


def asset_ids_of(vin: Optional[str], serial_numbers: Optional[str]) -> set[str]:
    """Every asset identifier on a line, labelled as the warning names it
    ("VIN …", "Serial …") — so a VIN and a serial that happen to read the same
    are not mistaken for one asset."""
    return {f"VIN {v}" for v in vins_of(vin)} | {f"Serial {v}" for v in vins_of(serial_numbers)}


def identifiers(entry: LendingHistoryEntry) -> tuple[set[str], set[str]]:
    return asset_ids_of(entry.vin, entry.serial_numbers), ppsr_of(entry.ppsr_charge_number)


def struck_off(entry: LendingHistoryEntry) -> set[str]:
    """Assets sold off this contract (services/asset_release.py), labelled the
    same way. They are no longer on it, and free for another."""
    return {f"{'VIN' if r.kind == 'vin' else 'Serial'} {clean(r.identifier)}" for r in entry.asset_releases}


def holder_label(entry: LendingHistoryEntry) -> str:
    if entry.organization is not None:
        return entry.organization.name or "Entity"
    if entry.contact is not None:
        c = entry.contact
        name = " ".join(p for p in (getattr(c, "first_name", None), getattr(c, "last_name", None)) if p)
        return name or getattr(c, "full_name", None) or getattr(c, "email", None) or "Contact"
    return "—"


def describe(entry: LendingHistoryEntry, matched: Optional[list[str]] = None) -> dict:
    """A contract as the duplicate warning and closed list name it."""
    return {
        "id": entry.id,
        "holder_type": "organization" if entry.organization_id else "contact",
        "holder_id": entry.organization_id or entry.contact_id,
        "holder_name": holder_label(entry),
        "lender_name": entry.lender_name,
        "contract_number": entry.identifier,
        "settled_date": entry.start_date,
        "amount": entry.amount,
        "ours": entry.is_ours,
        "matched": matched or [],
    }


def _active_with_identifiers(db: Session, tenant_id: str, exclude_ids: Iterable[str] = ()) -> list[LendingHistoryEntry]:
    q = db.query(LendingHistoryEntry).filter(
        LendingHistoryEntry.tenant_id == tenant_id,
        LendingHistoryEntry.closure_status.is_(None),
        or_(
            LendingHistoryEntry.vin.isnot(None),
            LendingHistoryEntry.serial_numbers.isnot(None),
            LendingHistoryEntry.ppsr_charge_number.isnot(None),
        ),
    )
    exclude = [i for i in exclude_ids if i]
    if exclude:
        q = q.filter(LendingHistoryEntry.id.notin_(exclude))
    return q.all()


def find_conflicts(
    db: Session, tenant_id: str, vins: set[str], ppsr: set[str], exclude_id: Optional[str] = None,
) -> list[tuple[LendingHistoryEntry, list[str]]]:
    """Active contracts (other than `exclude_id`) carrying any of these identifiers."""
    if not vins and not ppsr:
        return []
    out = []
    for other in _active_with_identifiers(db, tenant_id, [exclude_id] if exclude_id else []):
        o_vins, o_ppsr = identifiers(other)
        matched = sorted(vins & o_vins) + [f"PPSR charge {c}" for c in sorted(ppsr & o_ppsr)]
        if matched:
            out.append((other, matched))
    return out


def duplicate_index(db: Session, tenant_id: str) -> dict[str, list[tuple[LendingHistoryEntry, list[str]]]]:
    """For every active contract, the other active contracts it shares a VIN or
    PPSR charge with — one pass, for flagging rows on the schedule."""
    entries = _active_with_identifiers(db, tenant_id)
    by_key: dict[str, list[LendingHistoryEntry]] = {}
    labels: dict[str, str] = {}
    for e in entries:
        vins, ppsr = identifiers(e)
        for v in vins:
            by_key.setdefault(v, []).append(e)
            labels[v] = v
        for c in ppsr:
            by_key.setdefault(f"ppsr:{c}", []).append(e)
            labels[f"ppsr:{c}"] = f"PPSR charge {c}"
    result: dict[str, dict[str, tuple[LendingHistoryEntry, list[str]]]] = {}
    for key, group in by_key.items():
        if len(group) < 2:
            continue
        for e in group:
            for other in group:
                if other.id == e.id:
                    continue
                slot = result.setdefault(e.id, {}).setdefault(other.id, (other, []))
                slot[1].append(labels[key])
    return {eid: list(others.values()) for eid, others in result.items()}


def ended_at(day: date) -> datetime:
    """The stored moment for a contract that ended on ``day``: noon UTC, so it
    reads as the same calendar day wherever the desk is."""
    return datetime.combine(day, time(12, 0), tzinfo=timezone.utc)


def check_end_date(entry: LendingHistoryEntry, day: Optional[date], what: str = "end date") -> Optional[str]:
    """Why ``day`` can't be the date this contract ended (or one of its assets
    was sold), or None if it can."""
    if day is None:
        return None
    if day > datetime.now(timezone.utc).date() + timedelta(days=1):  # a day's grace for time zones
        return f"The {what} can't be in the future"
    if entry.start_date and day < entry.start_date:
        return f"The {what} can't be before the loan started"
    return None


def close(entry: LendingHistoryEntry, status: str, notes: Optional[str], user_id: str,
          superseded_by_id: Optional[str] = None, ended_on: Optional[date] = None) -> None:
    """Close a contract. ``ended_on`` is the day it actually ended — paid off,
    sold or refinanced — as the desk chose it (the routers require one); the
    current time is only a fallback for internal callers."""
    if status not in CLOSURE_STATUSES:
        raise ValueError(f"Unknown closure status: {status}")
    entry.closure_status = status
    entry.closure_notes = (notes or "").strip() or None
    entry.closed_at = ended_at(ended_on) if ended_on else datetime.now(timezone.utc)
    entry.end_date_set = bool(ended_on)
    entry.closed_by_user_id = user_id
    entry.superseded_by_id = superseded_by_id


def set_status(entry: LendingHistoryEntry, wanted: Optional[str], ended_on: Optional[date],
               user_id: str) -> Optional[str]:
    """Running reopens a closed contract; paid off / sold / refinanced closes it
    (or switches a closed one to that outcome, keeping its notes). ``ended_on``
    sets the day it ended, on closing or on its own for a contract already
    closed. Returns "closed", "reopened", "end_date" or None for what changed."""
    current = entry.closure_status or "running"
    if wanted is not None and wanted != current:
        if wanted == "running":
            reopen(entry)
            return "reopened"
        keep = (entry.closed_at, entry.end_date_set) if current != "running" and not ended_on else None
        close(entry, wanted, entry.closure_notes, user_id, superseded_by_id=entry.superseded_by_id, ended_on=ended_on)
        if keep and keep[0]:
            entry.closed_at, entry.end_date_set = keep  # paid off → sold keeps the day it ended
        return "closed"
    if ended_on and entry.closure_status:
        new = ended_at(ended_on)
        if not entry.end_date_set or not entry.closed_at or entry.closed_at.date() != ended_on:
            entry.closed_at = new
            entry.end_date_set = True
            return "end_date"
    return None


def end_date(entry: LendingHistoryEntry) -> Optional[datetime]:
    """The day a closed contract ended, as the desk chose it — None while it is
    running or its date was never set (closed before the date was asked for)."""
    return entry.closed_at if entry.closure_status and entry.end_date_set else None


def reopen(entry: LendingHistoryEntry) -> None:
    entry.closure_status = None
    entry.closure_notes = None
    entry.closed_at = None
    entry.end_date_set = False
    entry.closed_by_user_id = None
    entry.superseded_by_id = None
