"""Notes history: every loan a client or company has been on, with the staff
notes kept on each, for the notes-history PDF / Word export.

A person's loans are the ones they applied for, the ones they are a director or
guarantor signatory on, and the ones a company they are (confirmed-)linked to
borrowed or guaranteed. Personal ("only me") notes are never included. Brokers
see only loans assigned to them or to nobody; admins see every loan.
"""
from __future__ import annotations

import json
from datetime import datetime, timezone
from typing import Literal, Optional

from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import BaseModel
from sqlalchemy.orm import Session

from app.database import get_db
from app.middleware.auth import require_role
from app.models.application_broker import ApplicationBroker
from app.models.application_note import ApplicationNote
from app.models.application_note_share import ApplicationNoteShare
from app.models.contact import Contact, Organization
from app.models.decline_reason import DeclineReason
from app.models.lender_submission import LenderSubmission
from app.models.loan_applicant import ApplicationGuarantor
from app.models.loan_application import LoanApplication
from app.models.user import User
from app.routers.application_notes import _note_to_out
from app.services.access_control import check_application_access
from app.services.activity_log import log_activity
from app.services.note_share_targets import record_name
from app.services.qa_sharing import applicant_record, notes_about
from app.services.tenant_scope import get_tenant_id

router = APIRouter(prefix="/api/notes-history", tags=["notes-history"])


def _sub_type_label(app: LoanApplication) -> Optional[str]:
    if not app.lend_extra_data:
        return None
    try:
        details = json.loads(app.lend_extra_data).get("loan_type_details") or {}
    except (ValueError, AttributeError):
        return None
    for key in ("consumer_loan_type", "commercial_loan_type"):
        entry = details.get(key)
        if isinstance(entry, dict) and (entry.get("label") or entry.get("type")):
            return entry.get("label") or str(entry["type"]).replace("_", " ").capitalize()
    return None


def _role_label(role: Optional[str]) -> str:
    return (role or "director").replace("_", " ").capitalize()


def _add(roles: dict[str, list[str]], app_id: str, label: str) -> None:
    labels = roles.setdefault(app_id, [])
    if label not in labels:
        labels.append(label)


def _contact_loan_roles(db: Session, contact_id: str, tenant_id: str) -> dict[str, list[str]]:
    from app.services.contact_history import loan_roles
    return loan_roles(db, contact_id, tenant_id)


def _organization_loan_roles(db: Session, org_ids: set[str], tenant_id: str) -> dict[str, list[tuple[str, str]]]:
    """org id → [(application id, "Borrower" | "Guarantor")]."""
    out: dict[str, list[tuple[str, str]]] = {}
    if not org_ids:
        return out
    for app_id, org_id in db.query(LoanApplication.id, LoanApplication.business_organization_id).filter(
        LoanApplication.business_organization_id.in_(org_ids), LoanApplication.tenant_id == tenant_id
    ):
        out.setdefault(org_id, []).append((app_id, "Borrower"))
    for app_id, org_id in db.query(ApplicationGuarantor.application_id, ApplicationGuarantor.organization_id).filter(
        ApplicationGuarantor.organization_id.in_(org_ids)
    ):
        out.setdefault(org_id, []).append((app_id, "Guarantor"))
    return out


def _org_names(db: Session, org_ids: set[str]) -> dict[str, str]:
    if not org_ids:
        return {}
    return dict(db.query(Organization.id, Organization.name).filter(Organization.id.in_(org_ids)).all())


def _submission_out(sub: LenderSubmission) -> dict:
    return {
        "id": sub.id,
        "lender_name": sub.lender.name if sub.lender else None,
        "status": sub.status.value,
        "submitted_at": sub.submitted_at,
        "responded_at": sub.responded_at,
        "offered_rate": float(sub.offered_rate) if sub.offered_rate is not None else None,
        "offered_amount": float(sub.offered_amount) if sub.offered_amount is not None else None,
        "conditions": sub.conditions,
        "notes": sub.notes,
        "submitted_by_name": sub.submitted_by.full_name if sub.submitted_by else None,
    }


def _broker_names(db: Session, apps: list[LoanApplication]) -> dict[str, list[str]]:
    ids = [a.id for a in apps]
    if not ids:
        return {}
    rows = (
        db.query(ApplicationBroker.application_id, User.full_name)
        .join(User, User.id == ApplicationBroker.broker_id)
        .filter(ApplicationBroker.application_id.in_(ids))
        .all()
    )
    names: dict[str, list[str]] = {}
    for app in apps:
        if app.assigned_broker and app.assigned_broker.full_name:
            names.setdefault(app.id, []).append(app.assigned_broker.full_name)
    for app_id, name in rows:
        if name and name not in names.get(app_id, []):
            names.setdefault(app_id, []).append(name)
    return names


SHARED_ROLE = "Notes shared"


def _shared_notes(db: Session, column, subject_id: str, tenant_id: str) -> dict[str, set[str]]:
    """application id → ids of its notes shared with this contact or entity."""
    out: dict[str, set[str]] = {}
    for note_id, app_id in (
        db.query(ApplicationNote.id, ApplicationNote.application_id)
        .join(ApplicationNoteShare, ApplicationNoteShare.note_id == ApplicationNote.id)
        .filter(column == subject_id, ApplicationNoteShare.tenant_id == tenant_id)
    ):
        out.setdefault(app_id, set()).add(note_id)
    return out


def _with_shared(roles: dict[str, list[str]], shared: dict[str, set[str]]) -> tuple[dict[str, list[str]], dict[str, set[str]]]:
    """Add the loans this subject only has notes shared from. Returns the roles
    and, for those loans, the only notes the export may show."""
    only: dict[str, set[str]] = {}
    roles = {k: list(v) for k, v in roles.items()}
    for app_id, note_ids in shared.items():
        if app_id not in roles:
            roles[app_id] = [SHARED_ROLE]
            only[app_id] = note_ids
    return roles, only


def _history(
    db: Session,
    roles: dict[str, list[str]],
    current_user: User,
    tenant_id: str,
    only_notes: Optional[dict[str, set[str]]] = None,
) -> dict:
    """``only_notes`` limits a loan to just those notes: the loans the subject is
    not a party to, but has had notes shared from."""
    only_notes = only_notes or {}
    apps = (
        db.query(LoanApplication)
        .filter(
            LoanApplication.id.in_(list(roles)),
            LoanApplication.tenant_id == tenant_id,
            LoanApplication.deleted_at.is_(None),
        )
        .order_by(LoanApplication.created_at.desc())
        .all()
    ) if roles else []
    # Every broker sees every loan; only personal notes stay with their author.
    visible = apps
    ids = [a.id for a in visible]

    notes_by_app: dict[str, list[dict]] = {}
    subs_by_app: dict[str, list[dict]] = {}
    if ids:
        notes = (
            db.query(ApplicationNote)
            .filter(ApplicationNote.application_id.in_(ids), ApplicationNote.visibility != "personal")
            .order_by(ApplicationNote.created_at.asc())
            .all()
        )
        for note in notes:
            if "personal" in note.visibility.split(","):
                continue
            if note.application_id in only_notes and note.id not in only_notes[note.application_id]:
                continue
            notes_by_app.setdefault(note.application_id, []).append(_note_to_out(note))
        subs = (
            db.query(LenderSubmission)
            .filter(LenderSubmission.application_id.in_(ids))
            .order_by(LenderSubmission.submitted_at.asc())
            .all()
        )
        for sub in subs:
            subs_by_app.setdefault(sub.application_id, []).append(_submission_out(sub))

    brokers = _broker_names(db, visible)
    loans = []
    for app in visible:
        applicant = " ".join(p for p in (app.applicant_first_name, app.applicant_last_name) if p)
        loans.append({
            "id": app.id,
            # Not a party to this loan: only notes shared with it come across,
            # and the loan's lender submissions stay out.
            "shared_only": app.id in only_notes,
            "ref": "APP-" + app.id.replace("-", "")[-6:].upper(),
            "loan_type": app.loan_type.value,
            "sub_type_label": _sub_type_label(app),
            "amount": float(app.amount) if app.amount is not None else None,
            "status": app.status.value,
            "created_at": app.created_at,
            "settled_at": app.settled_at,
            "applicant_type": app.applicant_type,
            "applicant_name": applicant or None,
            "business_name": app.business_name,
            "approval_lender_name": app.approval_lender_name,
            "brokers": brokers.get(app.id, []),
            "roles": roles.get(app.id, []),
            "notes": notes_by_app.get(app.id, []),
            "submissions": [] if app.id in only_notes else subs_by_app.get(app.id, []),
        })

    reasons = (
        db.query(DeclineReason)
        .filter(DeclineReason.tenant_id == tenant_id)
        .order_by(DeclineReason.sort_order.asc())
        .all()
    )
    return {
        "generated_at": datetime.now(timezone.utc),
        "generated_by": current_user.full_name,
        "loans": loans,
        "decline_reasons": [{"id": r.id, "label": r.label, "is_active": r.is_active} for r in reasons],
    }


@router.get("/contact/{contact_id}")
def contact_notes_history(
    contact_id: str,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_role("admin", "broker")),
    tenant_id: str = Depends(get_tenant_id),
):
    contact = db.query(Contact).filter(Contact.id == contact_id, Contact.tenant_id == tenant_id).first()
    if not contact:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Contact not found")
    roles, only = _with_shared(
        _contact_loan_roles(db, contact_id, tenant_id),
        _shared_notes(db, ApplicationNoteShare.contact_id, contact_id, tenant_id),
    )
    history = _history(db, roles, current_user, tenant_id, only)
    name = " ".join(p for p in (contact.first_name, contact.last_name) if p)
    return {"subject": {"type": "contact", "id": contact.id, "name": name}, **history}


@router.get("/organization/{org_id}")
def organization_notes_history(
    org_id: str,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_role("admin", "broker")),
    tenant_id: str = Depends(get_tenant_id),
):
    org = db.query(Organization).filter(Organization.id == org_id, Organization.tenant_id == tenant_id).first()
    if not org:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Company not found")
    roles: dict[str, list[str]] = {}
    for app_id, label in _organization_loan_roles(db, {org_id}, tenant_id).get(org_id, []):
        _add(roles, app_id, label)
    roles, only = _with_shared(roles, _shared_notes(db, ApplicationNoteShare.organization_id, org_id, tenant_id))
    history = _history(db, roles, current_user, tenant_id, only)
    return {"subject": {"type": "organization", "id": org.id, "name": org.name}, **history}


class ExportLog(BaseModel):
    format: Literal["pdf", "docx"]
    layout: Literal["by_loan", "by_type"]
    application_ids: list[str]
    sections: list[str]


@router.post("/{subject_type}/{subject_id}/exported", status_code=status.HTTP_204_NO_CONTENT)
def log_notes_history_export(
    subject_type: Literal["contact", "organization"],
    subject_id: str,
    data: ExportLog,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_role("admin", "broker")),
    tenant_id: str = Depends(get_tenant_id),
):
    """Audit trail: who took a copy of which loans' notes, and in what form."""
    log_activity(
        db, current_user.id, "notes_history_exported", subject_type, subject_id,
        {"format": data.format, "layout": data.layout, "application_ids": data.application_ids[:200], "sections": data.sections},
        tenant_id=tenant_id,
    )
    db.commit()


@router.get("/{subject_type}/{subject_id}/shared-notes")
def shared_notes(
    subject_type: Literal["contact", "organization"],
    subject_id: str,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_role("admin", "broker")),
    tenant_id: str = Depends(get_tenant_id),
):
    """Loan notes the team has shared onto this contact or entity, newest first,
    from any loan in the tenant — personal notes never come across."""
    model = Contact if subject_type == "contact" else Organization
    if not db.query(model.id).filter(model.id == subject_id, model.tenant_id == tenant_id).first():
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Not found")
    return {"notes": [_shared_out(*row) for row in notes_about(db, tenant_id, (subject_type, subject_id))]}


def _shared_out(share: ApplicationNoteShare, note: ApplicationNote, app: LoanApplication) -> dict:
    applicant = " ".join(p for p in (app.applicant_first_name, app.applicant_last_name) if p)
    return {
        **_note_to_out(note),
        "relationship": share.relationship_label,
        "shared_at": share.shared_at,
        "shared_by_name": share.shared_by.full_name if share.shared_by else None,
        "loan": {
            "id": app.id,
            "ref": "APP-" + app.id.replace("-", "")[-6:].upper(),
            "loan_type": app.loan_type.value,
            "status": app.status.value,
            "name": app.business_name or applicant or None,
        },
    }


@router.get("/application/{app_id}/lender-qa")
def applicant_lender_qa(
    app_id: str,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_role("admin", "broker")),
    tenant_id: str = Depends(get_tenant_id),
):
    """Lender questions from other applications that apply to this one's
    applicant: marked for them on another of their loans, or shared with them
    from a related entity's. ``applicant`` is None while the application isn't
    linked to a record, so nothing can be marked yet."""
    application = db.query(LoanApplication).filter(
        LoanApplication.id == app_id, LoanApplication.tenant_id == tenant_id, LoanApplication.deleted_at.is_(None)).first()
    if not application:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Application not found")
    check_application_access(application, current_user, db=db)
    record = applicant_record(db, application)
    if record is None:
        return {"applicant": None, "notes": []}
    kind, record_id = record
    name = record_name(kind, db.get(Contact if kind == "contact" else Organization, record_id))
    return {
        "applicant": {"type": kind, "id": record_id, "name": name},
        "notes": [
            {**_shared_out(share, note, app), "same_applicant": applicant_record(db, app) == record}
            for share, note, app in notes_about(db, tenant_id, record)
            if app.id != app_id and note.category == "lender_qa"
        ],
    }
