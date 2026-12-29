"""Which loan on the commitment schedule an arrears record is about.

The arrears book and the schedule are kept separately: a record in the book
names a lender, a contract number and a VIN, and so does a schedule line. This
ties the two together on read, so the schedule can say how far behind each loan
is without anyone keying it twice.

In order:
  1. the loan the desk chose (``ArrearsRecord.schedule_line_id``);
  2. the same portal application;
  3. the same contract number;
  4. the same VIN or serial number, with the same lender, on a loan that was
     running when the arrears began — a VIN alone is not enough, because the
     same truck moves from one loan to the next.
Two loans left standing means neither is picked: a client shown as behind on
the wrong loan is worse than one the desk is asked about. Those records, and
any that match nothing, are listed for the desk to tie by hand.
"""
from __future__ import annotations

import re
from datetime import date
from typing import Iterable, Optional

from sqlalchemy.orm import Session, lazyload, selectinload

from app.models.arrears import ArrearsRecord
from app.models.lending_history_entry import LendingHistoryEntry
from app.services import contract_registry as registry
from app.services.arrears import BUCKET_LABELS, bucket_for, days_behind, ended_on, missed_payments


def _lender_key(name: Optional[str]) -> str:
    return re.sub(r"[^a-z0-9]", "", (name or "").lower())


def _same_lender(record: ArrearsRecord, entry: LendingHistoryEntry) -> bool:
    """"Westpac" and "Westpac Banking Corporation" are one lender."""
    theirs = _lender_key(entry.lender_name)
    names = {_lender_key(n) for n in (record.lender_name, *(x.lender_name for x in record.record_lenders))}
    return len(theirs) > 2 and any(len(n) > 2 and (n.startswith(theirs) or theirs.startswith(n)) for n in names)


def _same_holder(record: ArrearsRecord, entry: LendingHistoryEntry) -> bool:
    return bool((entry.contact_id and entry.contact_id == record.contact_id)
                or (entry.organization_id and entry.organization_id == record.organization_id))


def _running_on(entry: LendingHistoryEntry, day: date) -> bool:
    if entry.start_date and entry.start_date > day:
        return False
    ended = registry.end_date(entry)
    return not (ended and ended.date() < day)


def match(record: ArrearsRecord, entries: Iterable[LendingHistoryEntry]) -> Optional[tuple[LendingHistoryEntry, str]]:
    """The one loan this record is about and how it was recognised, or None."""
    entries = list(entries)
    if record.schedule_line_id:
        chosen = next((e for e in entries if e.id == record.schedule_line_id), None)
        if chosen is not None:
            return chosen, "chosen by hand"
        # The loan has since been removed: fall back to matching.
    if record.application_id:
        found = next((e for e in entries if e.application_id == record.application_id), None)
        if found is not None:
            return found, "same application"
    why = "same contract no."
    contracts = registry.contract_keys(record.contract_number)
    found = [e for e in entries if contracts & registry.contract_keys(e.identifier)]
    if not found:
        why = "same VIN / serial no. and lender"
        assets = registry.asset_ids_of(record.vin, record.serial_number)
        found = [e for e in entries
                 if assets & (registry.identifiers(e)[0] | registry.struck_off(e))
                 and _same_lender(record, e) and _running_on(e, record.in_arrears_since)]
    # Several loans under one number (or VIN): each question that leaves some
    # standing narrows it.
    for test in (
        lambda e: _same_holder(record, e),
        lambda e: _same_lender(record, e),
        lambda e: _running_on(e, record.in_arrears_since),
        lambda e: bool(registry.asset_ids_of(record.vin, record.serial_number) & registry.identifiers(e)[0]),
    ):
        if len(found) > 1:
            found = [e for e in found if test(e)] or found
    return (found[0], why) if len(found) == 1 else None


def tie(db: Session, tenant_id: str) -> tuple[dict[str, list[tuple[ArrearsRecord, str]]], list[ArrearsRecord]]:
    """Every arrears record against its loan (by line id), and those without one.
    Tenant-wide: a record filed under a director can be about the company's loan."""
    records = (
        db.query(ArrearsRecord)
        .options(lazyload("*"), selectinload(ArrearsRecord.record_lenders))
        .filter(ArrearsRecord.tenant_id == tenant_id)
        .order_by(ArrearsRecord.in_arrears_since.asc(), ArrearsRecord.created_at.asc())
        .all()
    )
    if not records:
        return {}, []
    entries = db.query(LendingHistoryEntry).filter(LendingHistoryEntry.tenant_id == tenant_id).all()
    by_line: dict[str, list[tuple[ArrearsRecord, str]]] = {}
    loose = []
    for record in records:
        found = match(record, entries)
        if found:
            by_line.setdefault(found[0].id, []).append((record, found[1]))
        else:
            loose.append(record)
    return by_line, loose


def describe(record: ArrearsRecord, entry: Optional[LendingHistoryEntry] = None, why: Optional[str] = None) -> dict:
    """One arrears record as the schedule shows it. Repayment details missing
    from the record are taken from the loan it is tied to."""
    amount, freq = record.repayment_amount, record.repayment_frequency
    if entry is not None:
        if amount is None:
            amount, freq = entry.repayment_amount, (entry.repayment_frequency.value if entry.repayment_frequency else "monthly")
        elif not freq and entry.repayment_frequency:
            freq = entry.repayment_frequency.value
    missed, basis = missed_payments(
        record.in_arrears_since, ended_on(record), entered=record.payments_missed,
        # Once rectified nothing is overdue, so how far behind it got is by dates.
        overdue=None if record.resolved else record.arrears_amount, repayment=amount, frequency=freq,
    )
    return {
        "id": record.id,
        "resolved": record.resolved,
        "rectified_on": record.rectified_on if record.resolved else None,  # None = not set
        "lender_name": record.lender_name,
        "contract_number": record.contract_number,
        "vin": record.vin or record.serial_number,
        "in_arrears_since": record.in_arrears_since,
        "days_in_arrears": days_behind(record),
        "bucket": bucket_for(record),
        "arrears_amount": float(record.arrears_amount) if record.arrears_amount is not None else None,
        "payments_missed": missed,
        # "entered", or what the estimate was worked out from: "amount" / "dates".
        "missed_basis": basis,
        "matched_by": why,
    }


def row_fields(entry: LendingHistoryEntry, tied: list[tuple[ArrearsRecord, str]]) -> dict:
    """A schedule line's arrears columns. A loan with nothing in the book is
    left blank rather than "0": no record is not proof every payment was made."""
    found = [describe(record, entry, why) for record, why in tied]
    behind = sorted((r for r in found if not r["resolved"]), key=lambda r: -r["days_in_arrears"])
    past = sorted((r for r in found if r["resolved"]), key=lambda r: r["rectified_on"] or date.min, reverse=True)
    out: dict = {
        "payments_missed": None, "arrears_amount": None, "days_in_arrears": None,
        "in_arrears_since": None, "rectified_on": None, "arrears_status": None, "arrears": behind + past,
    }
    if behind:
        # Two open records on one loan are usually the same debt entered twice,
        # so the longest-running one speaks for it; they are never added up.
        worst = behind[0]
        missed = worst["payments_missed"]
        if missed is not None:
            out["payments_missed"] = str(missed) if worst["missed_basis"] == "entered" else f"{missed} (est.)"
        out["arrears_amount"] = worst["arrears_amount"]
        out["days_in_arrears"] = worst["days_in_arrears"]
        out["in_arrears_since"] = worst["in_arrears_since"]
        out["arrears_status"] = BUCKET_LABELS[worst["bucket"]] + (f" · {len(past)} earlier, rectified" if past else "")
    elif past:
        out["payments_missed"] = "0"
        out["rectified_on"] = past[0]["rectified_on"]
        out["arrears_status"] = "Rectified" if out["rectified_on"] else "Rectified — date not set"
        if len(past) > 1:
            out["arrears_status"] += f" · {len(past)} times in arrears"
    return out
