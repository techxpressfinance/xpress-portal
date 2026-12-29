from __future__ import annotations

import re
import uuid
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response, UploadFile, status
from fastapi.encoders import jsonable_encoder
from pydantic import ValidationError
from sqlalchemy.orm import Session

from app.database import get_db
from app.middleware.auth import require_role
from app.middleware.rate_limit import RateLimiter
from app.models.contact import Contact
from app.models.lending_history_entry import LendingHistoryEntry, RepaymentFrequency
from app.models.user import User
from app.schemas.lending_history import (
    AssetStrikeOff,
    CommitmentLineCreate,
    CommitmentLineUpdate,
    ContractClosure,
    LoanSheetImport,
    LoanSheetLine,
    LoanSheetUpdate,
    PpsrImport,
    PreviousContractClosure,
)
from app.services import asset_release
from app.services import commitment_schedule as schedules
from app.services import contract_registry as registry
from app.services import loan_sheet_import, loan_sheet_update, ppsr_certificate
from app.services.lending_guarantors import set_guarantors
from app.services.activity_log import log_activity
from app.services.tenant_scope import get_tenant_id
from app.services.upload_validation import MAX_ATTACHMENT_SIZE, safe_filename, validate_attachment
from app.services.vin import NOTES_REQUIRED_MESSAGE

router = APIRouter(prefix="/api/commitment-schedules", tags=["commitment-schedules"])
import_preview_limiter = RateLimiter(max_requests=30, window_seconds=60)


# ── Contracts (tenant-wide, any holder) ──────────────────────────────
# Declared before the holder routes so "contracts" is never read as a holder type.

def _get_contract(db: Session, line_id: str, tenant_id: str) -> LendingHistoryEntry:
    entry = db.query(LendingHistoryEntry).filter(
        LendingHistoryEntry.id == line_id, LendingHistoryEntry.tenant_id == tenant_id,
    ).first()
    if not entry:
        raise HTTPException(status_code=404, detail="Contract not found")
    return entry


@router.post("/contracts/{line_id}/close")
def close_contract(
    line_id: str,
    data: ContractClosure,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_role("admin", "broker")),
    tenant_id: str = Depends(get_tenant_id),
):
    """Mark a contract paid off / sold / refinanced. It leaves its holder's
    schedule totals and exports, and frees its VIN/PPSR for another contract."""
    entry = _get_contract(db, line_id, tenant_id)
    _check_end_date(entry, data.ended_on, required=True)
    registry.close(entry, data.status, data.notes, current_user.id, ended_on=data.ended_on)
    log_activity(db, current_user.id, "contract_closed", "lending_history_entry", entry.id,
                 {"status": data.status, "lender": entry.lender_name}, tenant_id=tenant_id)
    db.commit()
    return registry.describe(entry)


@router.post("/contracts/{line_id}/reopen")
def reopen_contract(
    line_id: str,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_role("admin", "broker")),
    tenant_id: str = Depends(get_tenant_id),
):
    entry = _get_contract(db, line_id, tenant_id)
    registry.reopen(entry)
    log_activity(db, current_user.id, "contract_reopened", "lending_history_entry", entry.id,
                 {"lender": entry.lender_name}, tenant_id=tenant_id)
    db.commit()
    return registry.describe(entry)


def _resolve_duplicates(
    db: Session, entry: LendingHistoryEntry, before: tuple[set[str], set[str]],
    closures: list[PreviousContractClosure] | None, keep: bool, user_id: str, tenant_id: str,
) -> None:
    """Enforce one live contract per VIN / PPSR charge for identifiers newly on
    this contract. Unanswered duplicates come back as a 409 the UI turns into
    the "mark the previous contract" warning; nothing is saved until answered."""
    vins, ppsr = registry.identifiers(entry)
    old_vins, old_ppsr = before
    new_vins = vins - old_vins
    new_ppsr = ppsr - old_ppsr
    conflicts = registry.find_conflicts(db, tenant_id, new_vins, new_ppsr, exclude_id=entry.id)
    if not conflicts:
        return
    by_id = {other.id: other for other, _ in conflicts}
    answered = {c.line_id: c for c in closures or [] if c.line_id in by_id}
    unanswered = [(o, m) for o, m in conflicts if o.id not in answered]
    if unanswered and not keep:
        db.rollback()
        raise HTTPException(status_code=409, detail={
            "code": "duplicate_contract",
            "message": "This VIN, serial number or PPSR charge is already on another active contract.",
            "conflicts": [jsonable_encoder(registry.describe(o, m)) for o, m in conflicts],
        })
    for line_id, closure in answered.items():
        other = by_id[line_id]
        _check_end_date(other, closure.ended_on, required=True)
        registry.close(other, closure.status, closure.notes, user_id, superseded_by_id=entry.id, ended_on=closure.ended_on)
        log_activity(db, user_id, "contract_closed", "lending_history_entry", other.id,
                     {"status": closure.status, "lender": other.lender_name, "superseded_by": entry.id},
                     tenant_id=tenant_id)
    if unanswered:
        log_activity(db, user_id, "contract_duplicate_kept", "lending_history_entry", entry.id,
                     {"others": [o.id for o, _ in unanswered]}, tenant_id=tenant_id)


@router.get("/{holder_type}/{holder_id}")
def get_schedule(
    holder_type: str,
    holder_id: str,
    db: Session = Depends(get_db),
    _current_user: User = Depends(require_role("admin", "broker")),
    tenant_id: str = Depends(get_tenant_id),
):
    holder = schedules.get_holder(db, holder_type, holder_id, tenant_id)
    return schedules.build(db, holder, tenant_id)


@router.get("/{holder_type}/{holder_id}/xlsx")
def download_schedule_xlsx(
    holder_type: str,
    holder_id: str,
    columns: Optional[str] = Query(None, max_length=1000),
    view: Optional[str] = Query(None, max_length=20),
    include_closed: bool = Query(False),
    include_arrears: bool = Query(False),
    db: Session = Depends(get_db),
    current_user: User = Depends(require_role("admin", "broker")),
    tenant_id: str = Depends(get_tenant_id),
):
    holder = schedules.get_holder(db, holder_type, holder_id, tenant_id)
    view_key = schedules.parse_view(view)
    keys = schedules.parse_columns(columns, view_key, include_arrears)
    content = schedules.to_xlsx(schedules.build(db, holder, tenant_id), keys, view_key, include_closed=include_closed)
    log_activity(db, current_user.id, "commitment_schedule_downloaded", holder_type, holder.id,
                 {"format": "xlsx", "view": view_key, "columns": keys, "include_closed": include_closed,
                  "include_arrears": include_arrears}, tenant_id=tenant_id)
    db.commit()
    safe = re.sub(r"[^\w\s-]", "", schedules.holder_name(holder)).strip().replace(" ", "-") or "schedule"
    return Response(
        content=content,
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={"Content-Disposition": f'attachment; filename="{"PPSR" if view_key == "ppsr" else "Commitment"}-Schedule-{safe}.xlsx"'},
    )


def _apply(entry: LendingHistoryEntry, payload: dict) -> None:
    if "repayment_frequency" in payload:
        freq = payload.pop("repayment_frequency")
        entry.repayment_frequency = RepaymentFrequency(freq) if freq else None
    for key, value in payload.items():
        if key not in schedules.EDITABLE_FIELDS:
            continue
        if isinstance(value, str):
            value = value.strip() or None
        if key in ("lender_name", "amount", "arranged_by_us") and value is None:
            continue
        setattr(entry, key, value)
    # A term and settled date with no end date work it out.
    if entry.end_date is None and entry.start_date and entry.term_months:
        entry.end_date = schedules._add_months(entry.start_date, entry.term_months)
    # A serial number says little on its own: it needs the asset notes.
    if entry.serial_numbers and not entry.identifier_notes:
        raise HTTPException(status_code=400, detail=NOTES_REQUIRED_MESSAGE)


@router.post("/{holder_type}/{holder_id}/lines", status_code=status.HTTP_201_CREATED)
def add_other_commitment(
    holder_type: str,
    holder_id: str,
    data: CommitmentLineCreate,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_role("admin", "broker")),
    tenant_id: str = Depends(get_tenant_id),
):
    """A commitment held elsewhere, or a loan we arranged before the portal
    (`arranged_by_us`). Our portal loans come from settled deals."""
    holder = schedules.get_holder(db, holder_type, holder_id, tenant_id)
    entry = _new_line(db, holder, data, current_user.id, tenant_id)
    # A contract entered as already paid off / refinanced holds no VIN or PPSR
    # charge to clash over.
    if not entry.closure_status:
        _resolve_duplicates(db, entry, (set(), set()), data.close_previous, data.keep_duplicates, current_user.id, tenant_id)
    log_activity(db, current_user.id, "commitment_added", holder_type, holder.id,
                 {"lender": entry.lender_name, "amount": entry.amount}, tenant_id=tenant_id)
    db.commit()
    return schedules.build(db, holder, tenant_id)


_NOT_FIELDS = {"close_previous", "keep_duplicates", "contract_status", "ended_on", "guarantor_contact_ids", "key", "known_matches", "sheet"}


def _new_line(db: Session, holder, data: CommitmentLineCreate, user_id: str, tenant_id: str) -> LendingHistoryEntry:
    """Add one line to the holder's schedule. Duplicate VIN/PPSR checks are the
    caller's."""
    entry = LendingHistoryEntry(
        id=str(uuid.uuid4()),
        tenant_id=tenant_id,
        lender_name=data.lender_name.strip(),
        amount=data.amount,
        **({"contact_id": holder.id} if isinstance(holder, Contact) else {"organization_id": holder.id}),
    )
    _apply(entry, data.model_dump(exclude_unset=True, exclude=_NOT_FIELDS))
    db.add(entry)
    db.flush()
    set_guarantors(db, entry, data.guarantor_contact_ids, tenant_id)
    set_contract_status(db, entry, data.contract_status, data.ended_on, user_id, tenant_id)
    db.flush()  # sessions don't autoflush: the duplicate check must see a closure
    return entry


def _refuse_already_held(db: Session, holder, lines: list, tenant_id: str) -> None:
    """Stop an import from adding a loan the portal already has: the preview may
    be out of date (a second tab, a colleague, a retry after a timeout)."""
    # Two imports for one client take turns, so the second sees what the first added.
    db.query(type(holder).id).filter(type(holder).id == holder.id).with_for_update().one()
    entries = db.query(LendingHistoryEntry).filter(LendingHistoryEntry.tenant_id == tenant_id).all()
    problems = []
    for line in lines:
        found = [m for m in loan_sheet_import.portal_matches(line.model_dump(mode="json"), entries, holder.id)
                 if m["id"] not in line.known_matches]
        if found:
            problems.append({"key": line.key, "existing": found, "duplicate": True, "message": "Already in the portal: " + "; ".join(
                f"{m['holder_name']}'s {m['lender_name']} loan" + (f" ({m['contract_number']})" if m["contract_number"] else "")
                + f", {m['why']}" for m in found)})
    if problems:
        db.rollback()
        raise HTTPException(status_code=409, detail={
            "code": "import_problems",
            "message": f"Nothing was saved — {len(problems)} {'are' if len(problems) != 1 else 'is'} already in the portal.",
            "problems": problems,
        })


# ── Import from the desk's loan spreadsheets ─────────────────────────

@router.post("/{holder_type}/{holder_id}/import/preview")
def preview_loan_sheet(
    request: Request,
    holder_type: str,
    holder_id: str,
    file: UploadFile,
    db: Session = Depends(get_db),
    _current_user: User = Depends(require_role("admin", "broker")),
    tenant_id: str = Depends(get_tenant_id),
):
    """Read a loan spreadsheet and return what would be imported, tab by tab,
    with anything the desk should check. Saves nothing — not even the file."""
    import_preview_limiter.check(request)
    holder = schedules.get_holder(db, holder_type, holder_id, tenant_id)
    name = safe_filename(file.filename or "")
    if not name.lower().endswith(".xlsx"):
        raise HTTPException(status_code=400, detail="Choose an Excel workbook (.xlsx). Save older .xls files as .xlsx first")
    content = file.file.read(loan_sheet_import.MAX_FILE_BYTES + 1)
    try:
        sheets = loan_sheet_import.read_workbook(content, name)
    except loan_sheet_import.LoanSheetError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    if not any(s["loans"] for s in sheets):
        raise HTTPException(status_code=400, detail="No loans found. The sheet needs a heading row with at least the lender and the amount financed")
    return {
        "file_name": name,
        "holder": {"type": holder_type, "id": holder.id, "name": schedules.holder_name(holder)},
        "sheets": loan_sheet_import.annotate(db, sheets, holder, tenant_id),
    }


def _apply_sheet_changes(entry: LendingHistoryEntry, change: LoanSheetUpdate) -> None:
    """Put the ticked changes on the loan, checked as an edit in the form is."""
    values = loan_sheet_update.prepare(entry, [(c.field, c.was, c.to) for c in change.changes])
    try:
        checked = CommitmentLineUpdate(**values).model_dump(exclude_unset=True)
    except ValidationError as exc:
        first = exc.errors()[0]
        field = str(first["loc"][0]) if first["loc"] else ""
        label = loan_sheet_update.FIELDS.get(field, (field, ""))[0]
        raise ValueError(f"{label}: {first['msg'].removeprefix('Value error, ')}") from exc
    before = registry.identifiers(entry)[0]
    _apply(entry, checked)
    back = (registry.identifiers(entry)[0] - before) & registry.struck_off(entry)
    if back:
        raise ValueError(f"{', '.join(sorted(back))} was struck off this loan — use Undo beside it to put it back")
    loan_sheet_update.remember(entry, {c.field: c.to for c in change.changes})


@router.post("/{holder_type}/{holder_id}/import", status_code=status.HTTP_201_CREATED)
def import_loan_sheet(
    holder_type: str,
    holder_id: str,
    data: LoanSheetImport,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_role("admin", "broker")),
    tenant_id: str = Depends(get_tenant_id),
):
    """Add the loans the desk ticked and make the changes it ticked to loans
    already here, all of it or none. Problems come back together, each against
    its loan's key."""
    holder = schedules.get_holder(db, holder_type, holder_id, tenant_id)
    _refuse_already_held(db, holder, data.loans, tenant_id)
    problems: list[dict] = []
    added: list[tuple[str, bool, LendingHistoryEntry]] = []
    for line in data.loans:
        try:
            entry = _new_line(db, holder, line, current_user.id, tenant_id)
            loan_sheet_update.remember(entry, line.sheet)
            added.append((line.key, line.keep_duplicates, entry))
        except HTTPException as exc:
            problems.append({"key": line.key, "message": str(exc.detail)})
    updated: list[tuple[str, bool, LendingHistoryEntry, tuple[set[str], set[str]]]] = []
    for change in data.updates:
        try:
            entry = _get_line(db, holder, change.line_id, tenant_id)
            before = registry.identifiers(entry)
            _apply_sheet_changes(entry, change)
            updated.append((change.key, change.keep_duplicates, entry, before))
        except HTTPException as exc:
            problems.append({"key": change.key, "message": str(exc.detail)})
        except ValueError as exc:
            problems.append({"key": change.key, "message": str(exc)})
    db.flush()  # sessions don't autoflush: the duplicate check must see the changes
    if not problems:
        # One live contract per VIN / PPSR charge, against the portal and within
        # the sheet — unless the desk chose to keep both on either of the loans.
        kept = {entry.id for _, keep, entry in added if keep} | {entry.id for _, keep, entry, _ in updated if keep}
        shared = registry.duplicate_index(db, tenant_id)
        for key, _, entry in added:
            clashes = [(o, m) for o, m in shared.get(entry.id, []) if entry.id not in kept and o.id not in kept]
            if clashes:
                problems.append({"key": key, "message": "; ".join(
                    f"{', '.join(m)} is also on {registry.holder_label(o)}'s running {o.lender_name} loan"
                    + (f" ({o.identifier})" if o.identifier else "") for o, m in clashes), "duplicate": True})
        for key, _, entry, (old_ids, old_ppsr) in updated:
            if entry.closure_status or entry.id in kept:
                continue
            ids, ppsr = registry.identifiers(entry)
            clashes = [(o, m) for o, m in registry.find_conflicts(db, tenant_id, ids - old_ids, ppsr - old_ppsr, entry.id)
                       if o.id not in kept]
            if clashes:
                problems.append({"key": key, "message": "; ".join(
                    f"{', '.join(m)} is also on {registry.holder_label(o)}'s running {o.lender_name} loan" for o, m in clashes),
                    "duplicate": True})
    if problems:
        db.rollback()
        raise HTTPException(status_code=409, detail={
            "code": "import_problems",
            "message": f"Nothing was saved — {len(problems)} loan{'s need' if len(problems) != 1 else ' needs'} attention.",
            "problems": problems,
        })
    if added:
        log_activity(db, current_user.id, "loans_imported", holder_type, holder.id,
                     {"file": data.file_name, "count": len(added), "amount": round(sum(e.amount for _, _, e in added), 2)},
                     tenant_id=tenant_id)
    for change in data.updates:
        log_activity(db, current_user.id, "loan_updated_from_sheet", "lending_history_entry", change.line_id,
                     {"file": data.file_name, "changes": [{"field": c.field, "from": c.was, "to": c.to} for c in change.changes]},
                     tenant_id=tenant_id)
    db.commit()
    return {"imported": len(added), "updated": len(updated), "schedule": schedules.build(db, holder, tenant_id)}


# ── Import from PPSR search certificates ─────────────────────────────

@router.post("/{holder_type}/{holder_id}/ppsr/preview")
def preview_ppsr_certificate(
    request: Request,
    holder_type: str,
    holder_id: str,
    file: UploadFile,
    db: Session = Depends(get_db),
    _current_user: User = Depends(require_role("admin", "broker")),
    tenant_id: str = Depends(get_tenant_id),
):
    """Read a certificate and return its registrations, each with the loan it
    looks to belong to. Saves nothing — not even the file."""
    import_preview_limiter.check(request)
    holder = schedules.get_holder(db, holder_type, holder_id, tenant_id)
    name = safe_filename(file.filename or "")
    content = file.file.read(MAX_ATTACHMENT_SIZE + 1)
    ext = validate_attachment(name, content)
    try:
        found, scanned = ppsr_certificate.read_certificate(content, ext)
    except ppsr_certificate.CertificateError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    lines = [ppsr_certificate.as_line(reg, str(n), n, f"From {name}") for n, reg in enumerate(found, start=1)]
    return {
        "file_name": name,
        "scanned": scanned,
        "registrations": ppsr_certificate.annotate(db, lines, holder, tenant_id),
    }


@router.post("/{holder_type}/{holder_id}/ppsr", status_code=status.HTTP_201_CREATED)
def import_ppsr(
    holder_type: str,
    holder_id: str,
    data: PpsrImport,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_role("admin", "broker")),
    tenant_id: str = Depends(get_tenant_id),
):
    """Save the registrations the desk ticked, all of them or none: onto the loan
    chosen for each, or as a new line."""
    holder = schedules.get_holder(db, holder_type, holder_id, tenant_id)
    _refuse_already_held(db, holder, [reg for reg in data.registrations if not reg.line_id], tenant_id)
    problems: list[dict] = []
    saved: list[tuple[str, bool, LendingHistoryEntry, tuple[set[str], set[str]]]] = []
    added = updated = 0
    for reg in data.registrations:
        values = reg.model_dump(exclude_unset=True, exclude={"line_id", "known_matches"})
        try:
            if reg.line_id:
                entry = _get_line(db, holder, reg.line_id, tenant_id)
                before = registry.identifiers(entry)
                updated += ppsr_certificate.fill(entry, values)
                db.flush()
            else:
                if not (reg.lender_name or "").strip() or reg.amount is None:
                    raise ValueError("Enter the lender and the amount financed, or choose the loan it belongs to")
                before = (set(), set())
                entry = _new_line(db, holder, LoanSheetLine(**values), current_user.id, tenant_id)
                added += 1
            saved.append((reg.key, reg.keep_duplicates, entry, before))
        except HTTPException as exc:
            problems.append({"key": reg.key, "message": str(exc.detail)})
        except ValueError as exc:
            problems.append({"key": reg.key, "message": str(exc)})
    if not problems:
        # One live contract per VIN / PPSR charge, for what is newly on each loan.
        kept = {entry.id for _, keep, entry, _ in saved if keep}
        for key, _, entry, (old_vins, old_ppsr) in saved:
            if entry.closure_status or entry.id in kept:
                continue
            vins, ppsr = registry.identifiers(entry)
            clashes = [(o, m) for o, m in registry.find_conflicts(db, tenant_id, vins - old_vins, ppsr - old_ppsr, entry.id)
                       if o.id not in kept]
            if clashes:
                problems.append({"key": key, "message": "; ".join(
                    f"{', '.join(m)} is also on {registry.holder_label(o)}'s running {o.lender_name} loan" for o, m in clashes),
                    "duplicate": True})
    if problems:
        db.rollback()
        raise HTTPException(status_code=409, detail={
            "code": "import_problems",
            "message": f"Nothing was saved — {len(problems)} registration{'s need' if len(problems) != 1 else ' needs'} attention.",
            "problems": problems,
        })
    log_activity(db, current_user.id, "ppsr_imported", holder_type, holder.id,
                 {"files": data.file_names, "added": added, "updated": updated}, tenant_id=tenant_id)
    db.commit()
    return {"added": added, "updated": updated, "schedule": schedules.build(db, holder, tenant_id)}


END_DATE_REQUIRED = "Choose the date the loan was paid off, sold or refinanced"


def _check_end_date(entry: LendingHistoryEntry, day, required: bool = False) -> None:
    """The desk picks the day a loan ended — it is never assumed to be today."""
    if required and day is None:
        raise HTTPException(status_code=400, detail=END_DATE_REQUIRED)
    problem = registry.check_end_date(entry, day)
    if problem:
        raise HTTPException(status_code=400, detail=problem)


def set_contract_status(db: Session, entry: LendingHistoryEntry, wanted: Optional[str], ended_on,
                        user_id: str, tenant_id: str) -> None:
    """Change where a contract stands and/or the day it ended, and log it.
    Closing a running contract needs the day it ended; switching a closed one
    between paid off / sold / refinanced keeps the day already chosen."""
    closing = wanted not in (None, "running") and not entry.closure_status
    _check_end_date(entry, ended_on, required=closing)
    change = registry.set_status(entry, wanted, ended_on, user_id)
    if change == "reopened":
        log_activity(db, user_id, "contract_reopened", "lending_history_entry", entry.id,
                     {"lender": entry.lender_name}, tenant_id=tenant_id)
    elif change == "closed":
        log_activity(db, user_id, "contract_closed", "lending_history_entry", entry.id,
                     {"status": entry.closure_status, "lender": entry.lender_name,
                      "ended_on": entry.closed_at.date().isoformat() if entry.closed_at else None}, tenant_id=tenant_id)
    elif change == "end_date":
        log_activity(db, user_id, "contract_end_date_changed", "lending_history_entry", entry.id,
                     {"lender": entry.lender_name, "ended_on": ended_on.isoformat()}, tenant_id=tenant_id)



def _get_line(db: Session, holder, line_id: str, tenant_id: str) -> LendingHistoryEntry:
    entry = db.query(LendingHistoryEntry).filter(
        LendingHistoryEntry.id == line_id,
        LendingHistoryEntry.tenant_id == tenant_id,
        schedules._holder_filter(holder),
    ).first()
    if not entry:
        raise HTTPException(status_code=404, detail="Line not found")
    return entry


@router.patch("/{holder_type}/{holder_id}/lines/{line_id}")
def update_line(
    holder_type: str,
    holder_id: str,
    line_id: str,
    data: CommitmentLineUpdate,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_role("admin", "broker")),
    tenant_id: str = Depends(get_tenant_id),
):
    holder = schedules.get_holder(db, holder_type, holder_id, tenant_id)
    entry = _get_line(db, holder, line_id, tenant_id)
    before = registry.identifiers(entry)
    _apply(entry, data.model_dump(exclude_unset=True, exclude=_NOT_FIELDS))
    back = (registry.identifiers(entry)[0] - before[0]) & registry.struck_off(entry)
    if back:
        raise HTTPException(status_code=400, detail=f"{', '.join(sorted(back))} was struck off this loan — use Undo beside it to put it back")
    set_guarantors(db, entry, data.guarantor_contact_ids, tenant_id)
    set_contract_status(db, entry, data.contract_status, data.ended_on, current_user.id, tenant_id)
    if not entry.closure_status:
        _resolve_duplicates(db, entry, before, data.close_previous, data.keep_duplicates, current_user.id, tenant_id)
    db.commit()
    return schedules.build(db, holder, tenant_id)


@router.delete("/{holder_type}/{holder_id}/lines/{line_id}")
def delete_line(
    holder_type: str,
    holder_id: str,
    line_id: str,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_role("admin", "broker")),
    tenant_id: str = Depends(get_tenant_id),
):
    holder = schedules.get_holder(db, holder_type, holder_id, tenant_id)
    entry = _get_line(db, holder, line_id, tenant_id)
    if entry.application_id:
        # It would only come back on the next draw — the deal is still settled.
        raise HTTPException(status_code=400, detail="A loan we arranged comes from its settled deal and can't be removed — correct it instead.")
    log_activity(db, current_user.id, "commitment_removed", holder_type, holder.id,
                 {"lender": entry.lender_name, "amount": entry.amount}, tenant_id=tenant_id)
    db.delete(entry)
    db.commit()
    return schedules.build(db, holder, tenant_id)


# ── Assets sold off a loan that carries on ───────────────────────────

@router.post("/{holder_type}/{holder_id}/lines/{line_id}/releases", status_code=status.HTTP_201_CREATED)
def strike_off_asset(
    holder_type: str,
    holder_id: str,
    line_id: str,
    data: AssetStrikeOff,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_role("admin", "broker")),
    tenant_id: str = Depends(get_tenant_id),
):
    """Strike one VIN / serial number off a loan with several, recording the
    payment received for it. The loan stays running; its figures don't change."""
    holder = schedules.get_holder(db, holder_type, holder_id, tenant_id)
    entry = _get_line(db, holder, line_id, tenant_id)
    try:
        release = asset_release.strike_off(entry, **data.model_dump(), user_id=current_user.id)
    except asset_release.ReleaseError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    log_activity(db, current_user.id, "contract_asset_struck_off", "lending_history_entry", entry.id,
                 {"lender": entry.lender_name, "identifier": release.identifier, "outcome": release.outcome,
                  "released_on": release.released_on.isoformat(), "amount_received": release.amount_received},
                 tenant_id=tenant_id)
    db.commit()
    return schedules.build(db, holder, tenant_id)


@router.delete("/{holder_type}/{holder_id}/lines/{line_id}/releases/{release_id}")
def undo_strike_off(
    holder_type: str,
    holder_id: str,
    line_id: str,
    release_id: str,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_role("admin", "broker")),
    tenant_id: str = Depends(get_tenant_id),
):
    """Put a struck-off asset back on its loan. Refused while the asset is on
    another running contract."""
    holder = schedules.get_holder(db, holder_type, holder_id, tenant_id)
    entry = _get_line(db, holder, line_id, tenant_id)
    release = next((r for r in entry.asset_releases if r.id == release_id), None)
    if release is None:
        raise HTTPException(status_code=404, detail="That asset is already back on the loan")
    details = {"lender": entry.lender_name, "identifier": release.identifier, "amount_received": release.amount_received}
    before = registry.identifiers(entry)[0]
    try:
        asset_release.put_back(entry, release)
    except asset_release.ReleaseError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    clashes = registry.find_conflicts(db, tenant_id, registry.identifiers(entry)[0] - before, set(), entry.id)
    if clashes:
        other, matched = clashes[0]
        db.rollback()
        raise HTTPException(status_code=409, detail=f"{', '.join(matched)} is now on {registry.holder_label(other)}'s running "
                                                    f"{other.lender_name} loan — close that one first")
    log_activity(db, current_user.id, "contract_asset_put_back", "lending_history_entry", entry.id, details, tenant_id=tenant_id)
    db.commit()
    return schedules.build(db, holder, tenant_id)
