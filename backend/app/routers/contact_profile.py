"""A person's lender profile: address and employment history, personal
details, references, landlord, accountant, monthly income and expenses, and
the statement of financial position (with its Excel export).

The same operations are reachable three ways:

* staff — ``/api/contacts/{contact_id}/…`` (any contact in the tenant);
* the signed-in client — ``/api/applications/{app_id}/my-profile/…``, their
  own profile, through their own application, while it is an unlocked draft;
* a party's no-login link — ``/api/public/apply/{token}/profile/…`` (in
  routers/public_apply.py), their own profile until they have signed.

so the frontend's profile components only swap the base path.
"""
from __future__ import annotations

import re
from datetime import datetime, timezone
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Response, status
from sqlalchemy import func
from sqlalchemy.orm import Session

from app.database import get_db
from app.middleware.auth import get_current_user, require_role
from app.models.contact import Contact
from app.models.contact_history import ContactAddress, ContactEmployment
from app.models.loan_applicant import LoanApplicant
from app.models.loan_application import ApplicationStatus, LoanApplication
from app.models.user import User, UserRole
from app.schemas.contact_profile import (
    SECTIONS,
    ContactAddressesIn,
    ContactBasicsIn,
    ContactEmploymentsIn,
    ContactProfileOut,
    HistorySuggestions,
    ImportResult,
    SignIn,
)
from app.services import contact_profile as profiles
from app.services.access_control import check_application_access
from app.services.activity_log import log_activity
from app.services.contacts import ensure_contact
from app.services.tenant_scope import get_tenant_id

router = APIRouter(prefix="/api/contacts", tags=["contact-profile"])
client_router = APIRouter(prefix="/api/applications", tags=["contact-profile"])

staff = require_role("admin", "broker")


def _contact(db: Session, contact_id: str, tenant_id: str) -> Contact:
    contact = db.query(Contact).filter(Contact.id == contact_id, Contact.tenant_id == tenant_id).first()
    if not contact:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Contact not found")
    return contact


def _clean(value: Optional[str]) -> Optional[str]:
    return (value or "").strip() or None


def _check_periods(rows: list, label) -> None:
    """Exactly one current row (no end month) in a non-empty history; months
    in order and not in the future."""
    this_month = datetime.now(timezone.utc).strftime("%Y-%m")
    if rows and sum(1 for r in rows if not r.to_month) != 1:
        raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                            detail="Mark exactly one entry as the current one (no end month)")
    for r in rows:
        name = label(r)
        if r.from_month and r.from_month > this_month:
            raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail=f"{name}: the start month is in the future")
        if r.to_month and r.to_month > this_month:
            raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail=f"{name}: the end month is in the future")
        if r.from_month and r.to_month and r.to_month < r.from_month:
            raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail=f"{name}: the end month is before the start month")


# ── Operations (shared by every way in) ──────────────────────────────────────
# ``actor_id`` is who the activity log credits: the staff member, the client,
# or — for a no-login link — the application's owner, as the old public form did.

def op_addresses(db: Session, contact: Contact, data: ContactAddressesIn, actor_id: str, tenant_id: str) -> dict:
    """Replace the home address history. The current row is copied onto the
    contact's own address fields, which applications and search read."""
    _check_periods(data.addresses, lambda r: r.address)
    db.query(ContactAddress).filter(ContactAddress.contact_id == contact.id).delete(synchronize_session=False)
    for a in data.addresses:
        db.add(ContactAddress(
            tenant_id=contact.tenant_id, contact_id=contact.id, address=a.address.strip(),
            suburb=_clean(a.suburb), state=_clean(a.state), postcode=_clean(a.postcode),
            from_month=a.from_month, to_month=a.to_month,
        ))
    db.flush()
    current = next((r for r in profiles.addresses(db, contact.id) if r.to_month is None), None)
    if data.addresses:
        contact.address, contact.suburb = current.address, current.suburb
        contact.state, contact.postcode = current.state, current.postcode
    contact.address_history_note = _clean(data.note)
    contact.residential_status = data.residential_status
    log_activity(db, actor_id, "contact_addresses_updated", "contact", contact.id,
                 {"addresses": len(data.addresses)}, tenant_id=tenant_id)
    db.commit()
    return profiles.profile_out(db, contact)


def op_employments(db: Session, contact: Contact, data: ContactEmploymentsIn, actor_id: str, tenant_id: str) -> dict:
    _check_periods(data.employments, lambda r: r.employer)
    db.query(ContactEmployment).filter(ContactEmployment.contact_id == contact.id).delete(synchronize_session=False)
    for e in data.employments:
        db.add(ContactEmployment(
            tenant_id=contact.tenant_id, contact_id=contact.id, employer=e.employer.strip(),
            occupation=_clean(e.occupation), employment_type=e.employment_type,
            employer_contact=_clean(e.employer_contact), employer_phone=_clean(e.employer_phone),
            employer_address=_clean(e.employer_address),
            from_month=e.from_month, to_month=e.to_month,
        ))
    contact.employment_history_note = _clean(data.note)
    log_activity(db, actor_id, "contact_employments_updated", "contact", contact.id,
                 {"employments": len(data.employments)}, tenant_id=tenant_id)
    db.commit()
    return profiles.profile_out(db, contact)


def op_section(db: Session, contact: Contact, section: str, body: dict, actor_id: str, tenant_id: str) -> dict:
    """Replace one section: personal, references, landlord, accountant,
    income, expenses or financial_position."""
    model = SECTIONS.get(section)
    if not model:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Unknown profile section")
    try:
        value = model.model_validate(body)
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail=str(exc)) from exc
    profiles.save_section(contact, section, value)
    log_activity(db, actor_id, "contact_profile_updated", "contact", contact.id, {"section": section}, tenant_id=tenant_id)
    db.commit()
    return profiles.profile_out(db, contact)


def op_basics(db: Session, contact: Contact, data: ContactBasicsIn, actor_id: str, tenant_id: str, *, may_change_email: bool) -> dict:
    """The contact's own name, phone, date of birth and licence (and, for staff,
    email). A client account linked to the contact keeps its name and phone in step."""
    changes = data.model_dump(exclude_unset=True)
    if not may_change_email:
        changes.pop("email", None)
    if "email" in changes:
        email = (changes["email"] or "").strip().lower() or None
        if email and email != (contact.email or "").lower():
            taken = db.query(Contact.id).filter(
                Contact.tenant_id == tenant_id, func.lower(Contact.email) == email, Contact.id != contact.id,
            ).first()
            if taken:
                raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="Another contact already has this email")
        changes["email"] = email
    for key, value in changes.items():
        if key == "email":
            setattr(contact, key, value)
        elif key in ("first_name", "last_name"):
            if value and value.strip():
                setattr(contact, key, value.strip())
        else:
            setattr(contact, key, _clean(value))
    for account in db.query(User).filter(User.contact_id == contact.id, User.tenant_id == tenant_id,
                                        User.role == UserRole.client, User.deleted_at.is_(None)):
        if {"first_name", "middle_name", "last_name"} & changes.keys():
            account.full_name = " ".join(p for p in (contact.first_name, contact.middle_name, contact.last_name) if p)
        if "phone" in changes:
            account.phone = contact.phone
    log_activity(db, actor_id, "updated", "contact", contact.id, {"fields": list(changes)}, tenant_id=tenant_id)
    db.commit()
    return profiles.profile_out(db, contact)


def op_xlsx(db: Session, contact: Contact, actor_id: str, tenant_id: str, snapshot: Optional[dict] = None) -> Response:
    """The statement of assets & liabilities as Excel — from the live profile,
    or from the copy frozen when they signed (``snapshot``)."""
    from app.schemas.contact_profile import Expenses, FinancialPosition, Landlord

    name = " ".join(p for p in (contact.first_name, contact.middle_name, contact.last_name) if p)
    if snapshot is not None:
        position = FinancialPosition.model_validate(snapshot.get("financial_position") or {})
        expenses = Expenses.model_validate(snapshot.get("expenses") or {})
        landlord = Landlord.model_validate(snapshot.get("landlord") or {})
        residential = snapshot.get("residential_status")
    else:
        sections = profiles.load_sections(contact)
        position, expenses, landlord = sections["financial_position"], sections["expenses"], sections["landlord"]
        residential = contact.residential_status
    content = profiles.to_xlsx(name, position, profiles.monthly_summary(position, expenses, landlord, residential))
    log_activity(db, actor_id, "financial_position_exported", "contact", contact.id, {"format": "xlsx"}, tenant_id=tenant_id)
    db.commit()
    safe = re.sub(r"[^\w-]+", "-", name).strip("-") or "client"
    return Response(
        content=content,
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={"Content-Disposition": f'attachment; filename="Assets-and-Liabilities-{safe}.xlsx"'},
    )


def contact_for_party(db: Session, app: LoanApplication, party, tenant_id: str) -> Contact:
    """The contact behind the application's applicant (party=app) or one of its
    parties, created from what the application holds when there isn't one yet."""
    if party.contact_id:
        contact = db.query(Contact).filter(Contact.id == party.contact_id, Contact.tenant_id == tenant_id).first()
        if contact:
            return contact
    email = party.client_invite_email if party is app else (party.invite_email or party.applicant_email)
    contact = ensure_contact(
        db, tenant_id,
        first_name=party.applicant_first_name or "Applicant",
        last_name=party.applicant_last_name or "",
        email=party.applicant_email or email,
        phone=party.applicant_mobile,
    )
    db.flush()
    party.contact_id = contact.id
    return contact


def sign(db: Session, app: LoanApplication, party, contact: Contact, data: SignIn, actor_id: str, tenant_id: str) -> None:
    """Record the declaration and signature and freeze the profile onto the
    application. For the applicant (party=app) a draft goes to "received"."""
    if not data.agree:
        raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail="Please confirm the declaration")
    now = datetime.now(timezone.utc)
    party.signature_name = data.signature_name.strip()
    party.previously_declined = data.previously_declined
    party.change_of_circumstances = data.change_of_circumstances
    party.profile_snapshot = profiles.snapshot(db, contact)
    _mirror_onto(db, party, contact)
    if party is app:
        app.client_signed_at = now
        if app.status == ApplicationStatus.draft:
            app.status = ApplicationStatus.application_received
        log_activity(db, actor_id, "submitted", "application", app.id, {"signed_by": party.signature_name}, tenant_id=tenant_id)
    else:
        party.signed_at = now
        party.completed_at = party.completed_at or now
        log_activity(db, actor_id, "director_completed_form", "application", app.id, {"signed_by": party.signature_name},
                     tenant_id=tenant_id)
    db.commit()


_GENDER_OUT = {"male": "Male", "female": "Female", "other": "Other"}
_MARITAL_OUT = {"single": "Single", "married": "Married", "de_facto": "De Facto", "separated": "Separated",
                "divorced": "Divorced", "widowed": "Widowed"}


def _mirror_onto(db: Session, party, contact: Contact) -> None:
    """Copy the signed profile's headline details onto the application's own
    applicant fields (or the party row), which lists, search, the printed
    application and lender submissions still read."""
    sections = profiles.load_sections(contact)
    personal = sections["personal"]
    party.applicant_first_name = contact.first_name or party.applicant_first_name
    party.applicant_last_name = contact.last_name or party.applicant_last_name
    party.applicant_middle_name = contact.middle_name
    if contact.date_of_birth:
        party.applicant_dob = contact.date_of_birth
    if contact.phone:
        party.applicant_mobile = contact.phone
    if contact.address:
        party.applicant_address, party.applicant_suburb = contact.address, contact.suburb
        party.applicant_state, party.applicant_postcode = contact.state, contact.postcode
    if personal.gender in _GENDER_OUT:
        party.applicant_gender = _GENDER_OUT[personal.gender]
    if personal.marital_status:
        party.applicant_marital_status = _MARITAL_OUT[personal.marital_status]
    job = next((e for e in profiles.employments(db, contact.id) if e.to_month is None), None)
    if job:
        party.employer_name, party.job_title = job.employer, job.occupation
        if job.employment_type == "self_employed":
            party.employment_category = "self_employed"
    if isinstance(party, LoanApplication):
        party.applicant_num_dependants = len(personal.dependants)


# ── Staff ────────────────────────────────────────────────────────────────────

@router.get("/{contact_id}/profile", response_model=ContactProfileOut)
def get_profile(contact_id: str, db: Session = Depends(get_db), _user: User = Depends(staff),
                tenant_id: str = Depends(get_tenant_id)):
    return profiles.profile_out(db, _contact(db, contact_id, tenant_id))


@router.put("/{contact_id}/addresses", response_model=ContactProfileOut)
def replace_addresses(contact_id: str, data: ContactAddressesIn, db: Session = Depends(get_db),
                      user: User = Depends(staff), tenant_id: str = Depends(get_tenant_id)):
    return op_addresses(db, _contact(db, contact_id, tenant_id), data, user.id, tenant_id)


@router.put("/{contact_id}/employments", response_model=ContactProfileOut)
def replace_employments(contact_id: str, data: ContactEmploymentsIn, db: Session = Depends(get_db),
                        user: User = Depends(staff), tenant_id: str = Depends(get_tenant_id)):
    return op_employments(db, _contact(db, contact_id, tenant_id), data, user.id, tenant_id)


@router.put("/{contact_id}/basics", response_model=ContactProfileOut)
def save_basics(contact_id: str, data: ContactBasicsIn, db: Session = Depends(get_db),
                user: User = Depends(staff), tenant_id: str = Depends(get_tenant_id)):
    return op_basics(db, _contact(db, contact_id, tenant_id), data, user.id, tenant_id, may_change_email=True)


@router.get("/{contact_id}/history-suggestions", response_model=HistorySuggestions)
def history_suggestions(contact_id: str, db: Session = Depends(get_db), _user: User = Depends(staff),
                        tenant_id: str = Depends(get_tenant_id)):
    """Addresses and employers from the person's applications that aren't in
    their history yet."""
    return profiles.suggestions(db, _contact(db, contact_id, tenant_id))


@router.get("/{contact_id}/financial-position/xlsx")
def financial_position_xlsx(contact_id: str, db: Session = Depends(get_db), user: User = Depends(staff),
                            tenant_id: str = Depends(get_tenant_id)):
    return op_xlsx(db, _contact(db, contact_id, tenant_id), user.id, tenant_id)


@router.post("/{contact_id}/import-from-application/{application_id}", response_model=ImportResult)
def import_from_application(contact_id: str, application_id: str, db: Session = Depends(get_db),
                            user: User = Depends(staff), tenant_id: str = Depends(get_tenant_id)):
    """Copy what this person gave on an application (filled in before profiles
    existed) into the empty parts of their profile. Nothing already recorded
    is overwritten."""
    contact = _contact(db, contact_id, tenant_id)
    app, src = profiles.application_source(db, contact, application_id)
    if not app:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Application not found")
    if src is None:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="This person isn't on that application")
    imported = profiles.import_from_application(db, contact, app, src)
    if imported:
        log_activity(db, user.id, "contact_profile_imported", "contact", contact.id,
                     {"application_id": app.id, "sections": imported}, tenant_id=tenant_id)
    db.commit()
    return {"profile": profiles.profile_out(db, contact), "imported": imported}


@router.put("/{contact_id}/profile/{section}", response_model=ContactProfileOut)
def save_section(contact_id: str, section: str, body: dict, db: Session = Depends(get_db),
                 user: User = Depends(staff), tenant_id: str = Depends(get_tenant_id)):
    return op_section(db, _contact(db, contact_id, tenant_id), section, body, user.id, tenant_id)


# ── Staff: what was signed ───────────────────────────────────────────────────

def _signed_snapshot(db: Session, app_id: str, contact_id: str, tenant_id: str) -> Optional[dict]:
    import json

    app = db.query(LoanApplication).filter(LoanApplication.id == app_id, LoanApplication.tenant_id == tenant_id).first()
    if not app:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Application not found")
    raw = None
    if app.contact_id == contact_id:
        raw = app.profile_snapshot
    else:
        party = db.query(LoanApplicant).filter(LoanApplicant.application_id == app.id,
                                               LoanApplicant.contact_id == contact_id).first()
        raw = party.profile_snapshot if party else None
    try:
        return json.loads(raw) if raw else None
    except ValueError:
        return None


@client_router.get("/{app_id}/people/{contact_id}/signed")
def signed_profile(app_id: str, contact_id: str, db: Session = Depends(get_db), _user: User = Depends(staff),
                   tenant_id: str = Depends(get_tenant_id)):
    """The profile exactly as this person signed it on this application, or
    null if they haven't signed through the profile form."""
    return _signed_snapshot(db, app_id, contact_id, tenant_id)


@client_router.get("/{app_id}/people/{contact_id}/signed/financial-position/xlsx")
def signed_financial_position_xlsx(app_id: str, contact_id: str, db: Session = Depends(get_db),
                                   user: User = Depends(staff), tenant_id: str = Depends(get_tenant_id)):
    snap = _signed_snapshot(db, app_id, contact_id, tenant_id)
    if not snap:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Nothing signed yet")
    contact = _contact(db, contact_id, tenant_id)
    return op_xlsx(db, contact, user.id, tenant_id, snapshot=snap)


# ── The signed-in client, on their own application ───────────────────────────

def _my_application(db: Session, app_id: str, user: User, tenant_id: str, *, write: bool) -> tuple[LoanApplication, Contact]:
    if user.role != UserRole.client:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="For the applicant only")
    app = db.query(LoanApplication).filter(
        LoanApplication.id == app_id, LoanApplication.tenant_id == tenant_id, LoanApplication.deleted_at.is_(None),
    ).first()
    if not app:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Application not found")
    check_application_access(app, user, db=db)
    if write and app.status != ApplicationStatus.draft:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="This application has been submitted — contact your broker to change anything")
    if write and app.is_locked:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Your broker has locked this application")
    # Their own contact: the one the application names, else the one their account is linked to.
    if not app.contact_id and user.contact_id:
        app.contact_id = user.contact_id
    contact = contact_for_party(db, app, app, tenant_id)
    if user.contact_id is None:
        user.contact_id = contact.id
    elif user.contact_id != contact.id:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="This application is in someone else's name")
    db.flush()
    return app, contact


@client_router.get("/{app_id}/my-profile/profile", response_model=ContactProfileOut)
def my_profile(app_id: str, db: Session = Depends(get_db), user: User = Depends(get_current_user),
               tenant_id: str = Depends(get_tenant_id)):
    _, contact = _my_application(db, app_id, user, tenant_id, write=False)
    db.commit()
    return profiles.profile_out(db, contact)


@client_router.put("/{app_id}/my-profile/addresses", response_model=ContactProfileOut)
def my_addresses(app_id: str, data: ContactAddressesIn, db: Session = Depends(get_db),
                 user: User = Depends(get_current_user), tenant_id: str = Depends(get_tenant_id)):
    _, contact = _my_application(db, app_id, user, tenant_id, write=True)
    return op_addresses(db, contact, data, user.id, tenant_id)


@client_router.put("/{app_id}/my-profile/employments", response_model=ContactProfileOut)
def my_employments(app_id: str, data: ContactEmploymentsIn, db: Session = Depends(get_db),
                   user: User = Depends(get_current_user), tenant_id: str = Depends(get_tenant_id)):
    _, contact = _my_application(db, app_id, user, tenant_id, write=True)
    return op_employments(db, contact, data, user.id, tenant_id)


@client_router.put("/{app_id}/my-profile/basics", response_model=ContactProfileOut)
def my_basics(app_id: str, data: ContactBasicsIn, db: Session = Depends(get_db),
              user: User = Depends(get_current_user), tenant_id: str = Depends(get_tenant_id)):
    _, contact = _my_application(db, app_id, user, tenant_id, write=True)
    return op_basics(db, contact, data, user.id, tenant_id, may_change_email=False)


@client_router.get("/{app_id}/my-profile/history-suggestions", response_model=HistorySuggestions)
def my_suggestions(app_id: str, db: Session = Depends(get_db), user: User = Depends(get_current_user),
                   tenant_id: str = Depends(get_tenant_id)):
    _, contact = _my_application(db, app_id, user, tenant_id, write=False)
    db.commit()
    return profiles.suggestions(db, contact)


@client_router.get("/{app_id}/my-profile/financial-position/xlsx")
def my_xlsx(app_id: str, db: Session = Depends(get_db), user: User = Depends(get_current_user),
            tenant_id: str = Depends(get_tenant_id)):
    _, contact = _my_application(db, app_id, user, tenant_id, write=False)
    return op_xlsx(db, contact, user.id, tenant_id)


@client_router.put("/{app_id}/my-profile/profile/{section}", response_model=ContactProfileOut)
def my_section(app_id: str, section: str, body: dict, db: Session = Depends(get_db),
               user: User = Depends(get_current_user), tenant_id: str = Depends(get_tenant_id)):
    _, contact = _my_application(db, app_id, user, tenant_id, write=True)
    return op_section(db, contact, section, body, user.id, tenant_id)


@client_router.post("/{app_id}/my-profile/sign")
def my_sign(app_id: str, data: SignIn, db: Session = Depends(get_db), user: User = Depends(get_current_user),
            tenant_id: str = Depends(get_tenant_id)):
    """Sign and submit: the declaration, the signature, and a frozen copy of
    the profile on the application. The broker is told it has arrived."""
    app, contact = _my_application(db, app_id, user, tenant_id, write=True)
    sign(db, app, app, contact, data, user.id, tenant_id)
    tell_brokers(db, app, tenant_id)
    return {"success": True, "status": app.status.value}


def tell_brokers(db: Session, app: LoanApplication, tenant_id: str) -> None:
    """In-app notification to the file's brokers that the client has signed."""
    from app.services.notification_service import create_notification

    name = " ".join(p for p in (app.applicant_first_name, app.applicant_last_name) if p) or "The client"
    for broker in app.brokers:
        create_notification(
            db, user_id=broker.id, type="status_change", title="Application signed",
            body=f"{name} has completed and signed their application.",
            link=f"/admin/applications/{app.id}", tenant_id=tenant_id,
        )
    db.commit()


# ── Staff: checks across everyone on an application ──────────────────────────

def _norm_address(text: Optional[str]) -> str:
    t = re.sub(r"[^a-z0-9 ]+", " ", (text or "").lower())
    t = re.sub(r"\b(street|st|road|rd|avenue|ave|drive|dr|court|ct|place|pl|lane|ln|crescent|cres|parade|pde)\b", "", t)
    return " ".join(t.split())


@client_router.get("/{app_id}/profile-checks")
def profile_checks(app_id: str, db: Session = Depends(get_db), _user: User = Depends(staff),
                   tenant_id: str = Depends(get_tenant_id)):
    """Things to fix across the people on one application. For now: the same
    property on more than one person's statement — a jointly owned home
    entered by both spouses — which would otherwise be counted twice."""
    app = db.query(LoanApplication).filter(
        LoanApplication.id == app_id, LoanApplication.tenant_id == tenant_id, LoanApplication.deleted_at.is_(None),
    ).first()
    if not app:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Application not found")
    contact_ids = [app.contact_id] if app.contact_id else []
    contact_ids += [p.contact_id for p in app.additional_applicants if p.contact_id and p.contact_id not in contact_ids]
    seen: dict[str, list[dict]] = {}
    for contact in db.query(Contact).filter(Contact.id.in_(contact_ids), Contact.tenant_id == tenant_id).all():
        name = " ".join(p for p in (contact.first_name, contact.last_name) if p)
        for item in profiles.load_sections(contact)["financial_position"].items:
            if item.kind != "property" or not _norm_address(item.details):
                continue
            seen.setdefault(_norm_address(item.details), []).append({
                "contact_id": contact.id, "name": name, "address": item.details,
                "joint": (item.ownership or "").startswith("joint"),
            })
    warnings = []
    for entries in seen.values():
        people = {e["contact_id"] for e in entries}
        if len(people) < 2:
            continue
        names = sorted({e["name"] for e in entries})
        all_joint = all(e["joint"] for e in entries)
        warnings.append({
            "kind": "shared_property",
            "address": entries[0]["address"],
            "people": names,
            "message": (
                f"{entries[0]['address']} is on {' and '.join(names)}'s statements"
                + (" — marked joint on both, so the lender should count it once."
                   if all_joint else " — if they own it together, mark it joint on both so it is counted once; otherwise remove it from one.")
            ),
            "resolved": all_joint,
        })
    return {"warnings": warnings}


# ── Staff: everything the application PDF prints about its people ───────────

@client_router.get("/{app_id}/print-profiles")
def print_profiles(app_id: str, db: Session = Depends(get_db), _user: User = Depends(staff),
                   tenant_id: str = Depends(get_tenant_id)):
    """Each person on the application with the profile the lender should see —
    the copy frozen when they signed, else their profile as it stands (marked
    as such) — and the borrowing entity's profile, for the application PDF."""
    app = db.query(LoanApplication).filter(
        LoanApplication.id == app_id, LoanApplication.tenant_id == tenant_id, LoanApplication.deleted_at.is_(None),
    ).first()
    if not app:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Application not found")
    return _people_and_entity(db, app, tenant_id)


# Which profile parts each section the broker can send covers.
_SECTION_PARTS = {
    "personal": ("basics", "personal", "residential_status", "addresses", "address_history_note", "landlord"),
    "employment": ("employments", "employment_history_note", "income"),
    "expenses": ("expenses",),
    "financial_position": ("financial_position",),
    "references": ("references", "accountant"),
}


@client_router.get("/{app_id}/people-profiles")
def people_profiles(app_id: str, db: Session = Depends(get_db), user: User = Depends(get_current_user),
                    tenant_id: str = Depends(get_tenant_id)):
    """Read-only profiles of the people (and entity) on an application, for a
    referrer credited with it. Referrers can't edit a client's profile, and see
    only the parts covered by the sections the broker sent the client — the
    same as the client sees; the rest come back empty."""
    import json

    if user.role not in (UserRole.referrer, UserRole.admin, UserRole.broker):
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Access denied")
    app = db.query(LoanApplication).filter(
        LoanApplication.id == app_id, LoanApplication.tenant_id == tenant_id, LoanApplication.deleted_at.is_(None),
    ).first()
    if not app:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Application not found")
    check_application_access(app, user, db=db)
    out = _people_and_entity(db, app, tenant_id)
    if user.role != UserRole.referrer:
        return out
    try:
        chosen = set(json.loads(app.client_sections)) if app.client_sections else None
    except (TypeError, ValueError):
        chosen = None
    if chosen is not None:
        # Older, finer keys count towards the group they belong to.
        aliases = {"identification": "personal", "contact": "personal", "living": "personal", "emergency": "personal",
                   "income": "employment", "assets": "financial_position", "liabilities": "financial_position"}
        chosen |= {aliases[k] for k in list(chosen) if k in aliases}
        hidden = {part for section, parts in _SECTION_PARTS.items() if section not in chosen for part in parts}
        blank = ContactProfileOut().model_dump(mode="json")
        for person in out["people"]:
            for part in hidden:
                person["profile"][part] = blank[part]
        if "business" not in chosen:
            out["entity"] = None
    return out


def _people_and_entity(db: Session, app: LoanApplication, tenant_id: str) -> dict:
    import json

    from app.models.contact import ContactOrganization, Organization
    from app.models.organization_address import OrganizationAddress
    from app.services.organizations import parse_trading_names

    def as_json(out: dict) -> dict:
        return {k: (v.model_dump(mode="json") if hasattr(v, "model_dump") else v) for k, v in out.items()}

    company = app.applicant_type == "company"
    rows = []
    if app.contact_id:
        rows.append((app.contact_id, "Director" if company else "Applicant", app.profile_snapshot, app.client_signed_at))
    for p in app.additional_applicants:
        if p.contact_id and p.contact_id not in [r[0] for r in rows]:
            rows.append((p.contact_id, (p.role or "party").replace("_", " ").title(), p.profile_snapshot, p.signed_at))
    people = []
    for contact_id, role, snapshot, signed_at in rows:
        contact = db.query(Contact).filter(Contact.id == contact_id, Contact.tenant_id == tenant_id).first()
        if not contact:
            continue
        profile = None
        if snapshot:
            try:
                profile = json.loads(snapshot)
            except ValueError:
                profile = None
        people.append({
            "contact_id": contact_id,
            "role": role,
            "signed_at": signed_at,
            "source": "signed" if profile else "current",
            "profile": profile or as_json(profiles.profile_out(db, contact)),
        })

    entity = None
    org = db.get(Organization, app.business_organization_id) if app.business_organization_id else None
    if org and org.tenant_id == tenant_id:
        addresses = sorted(
            db.query(OrganizationAddress).filter(OrganizationAddress.organization_id == org.id).all(),
            key=lambda r: (r.to_month is not None, profiles._desc(r.to_month), profiles._desc(r.from_month)),
        )
        linked = (
            db.query(Contact, ContactOrganization.role)
            .join(ContactOrganization, ContactOrganization.contact_id == Contact.id)
            .filter(ContactOrganization.organization_id == org.id).all()
        )
        entity = {
            "name": org.name, "entity_type": org.entity_type, "trust_type": org.trust_type,
            "abr_entity_type_name": org.abr_entity_type_name, "abn": org.abn, "acn": org.acn,
            "abn_status": org.abn_status, "abn_active_from": org.abn_active_from,
            "gst_registered": org.gst_registered, "gst_from": org.gst_from,
            "trading_names": parse_trading_names(org.trading_names), "industry": org.industry,
            "addresses": [{"address": a.one_line(), "from_month": a.from_month, "to_month": a.to_month} for a in addresses],
            "current_address": org.address, "address_history_note": org.address_history_note,
            "accountant": {
                "firm": org.accountant_firm, "name": org.accountant_name, "phone": org.accountant_phone,
                "email": org.accountant_email, "address": org.accountant_address,
            },
            "people": [{"name": " ".join(p for p in (c.first_name, c.last_name) if p), "role": role} for c, role in linked],
        }
    return {"people": people, "entity": entity}
