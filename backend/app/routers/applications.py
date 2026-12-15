from __future__ import annotations

import json
import secrets
from datetime import datetime, timedelta, timezone
from typing import Optional
from urllib.parse import quote

from fastapi import APIRouter, BackgroundTasks, Body, Depends, HTTPException, Query, status
from pydantic import BaseModel, field_validator
from sqlalchemy.orm import Session, joinedload, selectinload

from app.config import EMAIL_ENABLED, FRONTEND_URL, LLM_ANALYSIS_ENABLED
from app.database import SessionLocal, get_db
from app.middleware.auth import get_current_user, require_role
from app.models.application_broker import ApplicationBroker
from app.models.approval_condition import ApprovalCondition
from app.models.document import DocType, Document
from app.models.external_referral import ExternalReferral, ExternalReferralStatus
from app.models.loan_application import (
    APPLICANT_TYPE_COMPANY,
    COMMERCIAL_LOAN_TYPES,
    AnalysisStatus,
    ApplicationStatus,
    LoanApplication,
    LoanType,
)
from app.models.loan_applicant import ApplicationGuarantor, LoanApplicant
from app.models.contact import Contact, ContactOrganization, Organization
from app.models.application_note import ApplicationNote
from app.models.referral import Referral, ReferralStatus
from app.models.user import User, UserRole

REQUIRED_DOC_TYPES = {DocType.id_proof, DocType.address_proof, DocType.bank_statement, DocType.payslip, DocType.tax_return}

# Canonical client-form section keys a broker can toggle, in display order.
# Must mirror APPLICATION_SECTIONS in frontend/src/lib/constants.ts.
# Sections a broker can send the client. The first group is what the
# profile-based form uses (frontend APPLICATION_SECTIONS); the rest are the
# older, finer keys still accepted and still read by the older views.
SECTION_KEYS = (
    "loan_details", "personal", "employment", "expenses", "financial_position",
    "references", "business", "documents", "declarations",
    "identification", "contact", "living", "income", "assets", "liabilities", "emergency",
)
ALLOWED_SECTIONS = set(SECTION_KEYS)

# What the desk can put in the lender's copy of the application PDF. Must mirror
# LENDER_COPY_SECTIONS in frontend/src/lib/lenderCopy.ts.
LENDER_COPY_SECTIONS = (
    "loan_details", "business", "personal", "employment", "income", "expenses",
    "financial_position", "references", "declarations", "documents",
)
from app.services.application_status import change_application_status
from app.services.approval_conditions import (
    add_conditions,
    delete_condition,
    sync_condition_completion,
    update_condition_text,
)
from app.services.query_utils import escape_like
from app.services.access_control import check_application_access
from app.services.activity_log import field_changes, log_activity, snapshot
from app.services.loan_category import category_filtered_ids, parse_categories
from app.services.vin import check_application_assets
from app.services.journey import summary as journey_summary, summary_map as journey_summary_map
from app.services.serialization import app_with_user as _app_with_user, is_staff_viewer, referrer_info_map
from app.services.referrer_attribution import credited_application_filter, set_application_referrer, stamp_initial_referrer, referrer_history
from app.services.email import (
    send_assignment_notification,
    send_complete_application_email,
    send_direct_engagement_client_invite,
    send_direct_engagement_referrer_thankyou,
    send_new_lead_notification,
    send_setup_account_email,
    send_status_notification,
)
from app.services.notification_service import create_notification
from app.services.contacts import enrich_contact, ensure_contact, referring_contact_id
from app.services.organizations import ensure_contact_organization_link, find_or_create_organization_by_abn, normalize_abn
from app.services.reconciliation import find_matching_application, signature_diff
from app.schemas.loan_application import (
    AddCompanyDirectorsRequest,
    ApplicationReferrerUpdate,
    ReferrerChangeOut,
    ApprovalConditionCreate,
    ApprovalConditionOut,
    ApprovalConditionUpdate,
    ApprovalDetailsRequest,
    CompanyDirectorCandidate,
    CorporateGuarantorCreate,
    CorporateGuarantorOut,
    LoanApplicantCreate,
    LoanApplicantOut,
    LoanApplicationCreate,
    LoanApplicationOut,
    LoanApplicationUpdate,
    PaginatedApplications,
    PartyInviteRequest,
    ReferredByUpdate,
)
from app.services.serialization import guarantor_dict
from app.services.tenant_scope import get_tenant_id

router = APIRouter(prefix="/api/applications", tags=["applications"])


def _application_driver_licence(application: LoanApplication) -> Optional[str]:
    """Return the driver's licence typed into the application's ID section."""
    try:
        details = json.loads(application.lend_extra_data or "{}")
    except (TypeError, ValueError):
        return None
    identification = details.get("identification") if isinstance(details, dict) else None
    if not isinstance(identification, list):
        return None
    for document in identification:
        if not isinstance(document, dict):
            continue
        doc_type = str(document.get("type") or "").lower()
        number = str(document.get("number") or "").strip()
        if number and ("licence" in doc_type or "license" in doc_type):
            return number
    return None


def _sync_company_contact(
    db: Session,
    application: LoanApplication,
    tenant_id: str,
) -> Optional[Contact]:
    """Keep a business application's deal contact in the CRM.

    The person entered alongside a company borrower is a deal contact, not
    automatically a director. Reuse a picked contact or create a deduplicated
    record from the supplied details, then link it to the entity with the
    neutral ``contact`` role. Directors already in the book remain the only
    people automatically invited as application parties.
    """
    if application.applicant_type != APPLICANT_TYPE_COMPANY:
        return None

    contact: Optional[Contact] = None
    if application.contact_id:
        contact = db.query(Contact).filter(
            Contact.id == application.contact_id,
            Contact.tenant_id == tenant_id,
        ).first()
    elif (
        (application.applicant_first_name or "").strip()
        and (application.applicant_last_name or "").strip()
    ):
        contact = ensure_contact(
            db,
            tenant_id,
            application.applicant_first_name,
            application.applicant_last_name,
            email=application.applicant_email,
            phone=application.applicant_mobile,
            middle_name=application.applicant_middle_name,
            date_of_birth=application.applicant_dob,
            drivers_license_number=_application_driver_licence(application),
            address=application.applicant_address,
            suburb=application.applicant_suburb,
            state=application.applicant_state,
            postcode=application.applicant_postcode,
        )
        application.contact_id = contact.id

    if contact and application.business_organization_id:
        ensure_contact_organization_link(
            db,
            tenant_id,
            contact.id,
            application.business_organization_id,
            role="contact",
        )
    return contact


def _check_asset_identifier(new_blob: Optional[str], old_blob: Optional[str] = None) -> None:
    """VIN exactly 17, or a serial number with asset notes (services/vin.py)."""
    try:
        check_application_assets(new_blob, old_blob)
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc))


@router.post("", response_model=LoanApplicationOut, status_code=status.HTTP_201_CREATED)
def create_application(
    data: LoanApplicationCreate,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
    tenant_id: str = Depends(get_tenant_id),
):
    _check_asset_identifier(data.lend_extra_data)
    # When staff (broker/admin) create an application on a client's behalf, mirror the
    # referrer direct-referral flow: the client owns the application and is emailed a
    # setup/complete link. (Direct engagement has its own token flow below.)
    staff_lead = (
        current_user.role in (UserRole.admin, UserRole.broker)
        and bool(data.applicant_email)
        and data.client_engagement_model != "direct_engagement"
        # A company applicant has no natural person to hand the application to —
        # its directors are invited individually as parties instead.
        and data.applicant_type != APPLICANT_TYPE_COMPANY
    )
    lead_client: Optional[User] = None
    lead_is_new = False
    lead_setup_token: Optional[str] = None
    owner_id = current_user.id

    if staff_lead:
        lead_email = data.applicant_email.strip().lower()
        full_name = " ".join(filter(None, [data.applicant_first_name, data.applicant_last_name])).strip() or lead_email
        existing = db.query(User).filter(User.email == lead_email, User.tenant_id == tenant_id).first()
        if existing and existing.role != UserRole.client:
            staff_lead = False  # don't repurpose a non-client account — fall back to a staff-owned app
        elif existing:
            lead_client = existing
            owner_id = existing.id
        else:
            lead_setup_token = secrets.token_urlsafe(32)
            lead_client = User(
                email=lead_email,
                full_name=full_name,
                phone=data.applicant_mobile,
                password_hash="!",
                auth_method="password",
                role="client",
                is_active=True,
                email_verified=True,
                invited_by_id=current_user.id,
                tenant_id=tenant_id,
                email_verification_token=lead_setup_token,
                email_verification_token_expires_at=datetime.now(timezone.utc) + timedelta(hours=48),
            )
            db.add(lead_client)
            db.flush()
            lead_is_new = True
            owner_id = lead_client.id

    if data.applicant_type == APPLICANT_TYPE_COMPANY and not (
        data.business_name or data.business_abn or data.business_organization_id
    ):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="A company applicant needs the entity's name or ABN",
        )

    if data.contact_id and not db.query(Contact).filter(
        Contact.id == data.contact_id, Contact.tenant_id == tenant_id
    ).first():
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Client not found")

    # An entity picked out of the book. Validated here so a foreign tenant's id
    # can never be written onto the application.
    picked_org: Optional[Organization] = None
    if data.business_organization_id:
        picked_org = db.query(Organization).filter(
            Organization.id == data.business_organization_id,
            Organization.tenant_id == tenant_id,
        ).first()
        if not picked_org:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Entity not found")

    app_kwargs = data.model_dump()
    # Normalize ABN before storing
    if app_kwargs.get("business_abn"):
        app_kwargs["business_abn"] = normalize_abn(app_kwargs["business_abn"])

    app = LoanApplication(user_id=owner_id, tenant_id=tenant_id, **app_kwargs)
    if staff_lead and current_user.role == UserRole.broker:
        app.assigned_broker_id = current_user.id

    # An explicitly chosen entity wins: it says which company this is, where the
    # ABN match can only infer it. Otherwise link by ABN, creating a stub if
    # necessary.
    if picked_org is not None:
        app.business_organization_id = picked_org.id
        if picked_org.name and picked_org.name != "Unnamed Company":
            app.business_name = picked_org.name
        if picked_org.abn and not app.business_abn:
            app.business_abn = picked_org.abn
    elif app.business_abn or app.business_name:
        org = find_or_create_organization_by_abn(db, tenant_id, app.business_abn, app.business_name)
        if org:
            app.business_organization_id = org.id
            # Sync denormalized business_name from the Org if it has a real name
            if org.name and org.name != "Unnamed Company":
                app.business_name = org.name

    db.add(app)
    db.flush()
    stamp_initial_referrer(db, app, current_user)

    # A company can have an optional primary contact entered beside it. Preserve
    # that person in the CRM and on the entity without mistaking them for a
    # director just because the business is borrowing.
    _sync_company_contact(db, app, tenant_id)

    # A company applicant starts with the directors the contact book already
    # knows about, so the broker isn't retyping people the CRM has on file. Those
    # with an email are invited immediately; the rest wait for one.
    seeded_parties: list[LoanApplicant] = []
    if app.applicant_type == APPLICANT_TYPE_COMPANY and app.business_organization_id:
        seeded_parties = _seed_parties_from_org(db, app, tenant_id, app.business_organization_id)

    # Every read path (list, access check, dashboard, search, kanban) scopes brokers
    # by application_brokers, so the legacy column alone would hide this app from its
    # own creator once it leaves draft.
    if app.assigned_broker_id:
        db.add(ApplicationBroker(
            application_id=app.id,
            broker_id=app.assigned_broker_id,
            tenant_id=tenant_id,
        ))
    # Referrer-created leads are mirrored into the CRM so admins and brokers see
    # the referred client as a contact, not just an application. Require an email
    # so auto-saved drafts (which omit it) don't create shell contacts.
    if (
        current_user.role == UserRole.referrer
        and not app.contact_id
        and app.applicant_first_name
        and app.applicant_last_name
        and app.applicant_email
    ):
        app.contact_id = ensure_contact(
            db,
            tenant_id,
            app.applicant_first_name,
            app.applicant_last_name,
            email=app.applicant_email,
            phone=app.applicant_mobile,
        ).id
    log_activity(db, current_user.id, "created", "application", app.id, {"loan_type": data.loan_type, "amount": str(data.amount)}, tenant_id=tenant_id)

    # Commercial reconciliation: if another open application already exists for the
    # same company (ABN), this is likely the same loan a different director applied
    # for. Flag it (non-destructively) for the broker to merge or keep separate.
    if app.loan_type in COMMERCIAL_LOAN_TYPES and (app.business_abn or app.business_name):
        existing = find_matching_application(
            db, tenant_id, app.business_abn, app.business_name, exclude_id=app.id
        )
        if existing:
            diffs = signature_diff(existing, app)
            if diffs:
                app.reconciliation_note = (
                    f"Possible duplicate of application {existing.id} for the same company, "
                    f"but loan details differ: {'; '.join(diffs)}."
                )
            else:
                app.reconciliation_note = (
                    f"Same company and loan details as application {existing.id} — "
                    f"likely the same loan. Consider merging the directors."
                )
            app.needs_reconciliation = True

    # Update referral status to "applied" if this user was referred
    referral = db.query(Referral).filter(
        Referral.referred_user_id == current_user.id,
        Referral.status == ReferralStatus.signed_up,
    ).first()
    if referral:
        referral.status = ReferralStatus.applied
        referral.converted_at = datetime.now(timezone.utc)

    # Update external referral status to "applied" if this user was externally referred
    ext_referral = db.query(ExternalReferral).filter(
        ExternalReferral.referred_client_id == current_user.id,
        ExternalReferral.status == ExternalReferralStatus.signed_up,
    ).first()
    if ext_referral:
        ext_referral.status = ExternalReferralStatus.applied
        ext_referral.converted_at = datetime.now(timezone.utc)

    # For direct engagement, generate invite token so client can complete the form
    direct_engagement_invite_url = None
    if data.client_engagement_model == "direct_engagement" and data.applicant_email:
        if current_user.role not in (UserRole.admin, UserRole.broker):
            raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Only brokers and admins can initiate direct engagement")
        token = secrets.token_urlsafe(32)
        app.client_invite_token = token
        app.client_invite_email = data.applicant_email.strip()
        app.client_invite_sent_at = datetime.now(timezone.utc)
        direct_engagement_invite_url = f"{FRONTEND_URL}/apply/{token}"

    # The client↔business pairing is offered to the broker, not written here —
    # see _pending_business_link in services/serialization.py.

    db.commit()

    if direct_engagement_invite_url:
        client_name = " ".join(filter(None, [data.applicant_first_name, data.applicant_last_name])) or "there"
        referrer_name = current_user.full_name or current_user.email
        send_direct_engagement_referrer_thankyou(
            current_user.email, referrer_name, client_name, data.applicant_email.strip()
        )
        send_direct_engagement_client_invite(
            data.applicant_email.strip(), client_name, referrer_name, direct_engagement_invite_url
        )
    elif staff_lead and lead_client:
        client_name = lead_client.full_name or "there"
        if lead_is_new:
            redirect_target = quote(f"/applications/{app.id}/complete", safe="")
            setup_url = f"{FRONTEND_URL}/setup-account?token={lead_setup_token}&redirect={redirect_target}"
            send_setup_account_email(lead_client.email, client_name, setup_url, current_user.full_name, role="client")
        else:
            send_complete_application_email(
                to_email=lead_client.email,
                client_name=client_name,
                inviter_name=current_user.full_name,
                loan_type=data.loan_type,
                amount=str(int(data.amount)),
                application_id=app.id,
            )
        portal_url = f"{FRONTEND_URL}/admin/applications/{app.id}"
        admins = db.query(User).filter(User.role == UserRole.admin, User.tenant_id == tenant_id).all()
        for admin in admins:
            send_new_lead_notification(
                admin.email,
                admin.full_name or "Admin",
                current_user.full_name or current_user.email,
                client_name,
                data.loan_type,
                str(int(data.amount)),
                portal_url,
            )
    elif current_user.role == UserRole.referrer and data.client_engagement_model == "self_managed":
        client_name = " ".join(filter(None, [data.applicant_first_name, data.applicant_last_name])) or "Unknown"
        referrer_name = current_user.full_name or current_user.email
        portal_url = f"{FRONTEND_URL}/admin/applications/{app.id}"

        notified_ids: set[str] = set()
        broker = (
            db.query(User).filter(User.id == current_user.invited_by_id).first()
            if current_user.invited_by_id else None
        )
        if broker and broker.role.value in ("broker", "admin"):
            send_new_lead_notification(
                broker.email,
                broker.full_name or "Broker",
                referrer_name,
                client_name,
                data.loan_type,
                str(int(data.amount)),
                portal_url,
            )
            notified_ids.add(broker.id)

        admins = db.query(User).filter(User.role == UserRole.admin, User.tenant_id == tenant_id).all()
        for admin in admins:
            if admin.id not in notified_ids:
                send_new_lead_notification(
                    admin.email,
                    admin.full_name or "Admin",
                    referrer_name,
                    client_name,
                    data.loan_type,
                    str(int(data.amount)),
                    portal_url,
                )

    # Post-commit so a mail failure can't roll back the application
    for party in seeded_parties:
        if party.invite_token:
            _send_party_invite(party, app.business_name)

    db.refresh(app, attribute_names=["user"])
    result = _app_with_user(app, db, viewer=current_user)
    if direct_engagement_invite_url:
        # One-time disclosure to the inviter; the token never appears on GETs
        result["invite_url"] = direct_engagement_invite_url
    return result


CLOSED_STATUSES = [ApplicationStatus.settled, ApplicationStatus.rejected, ApplicationStatus.not_proceeding]


# ---------------------------------------------------------------------------
# Cloning — start a new loan from an existing application
# ---------------------------------------------------------------------------

#: Columns a clone does NOT inherit. Everything else carries over verbatim, so
#: new applicant/company columns are cloned without touching this list.
_CLONE_RESET_COLUMNS = frozenset({
    # Identity — the clone gets its own
    "id", "created_at", "updated_at", "cloned_from_id",
    # Loan details — the whole point of a clone is to re-enter these
    "loan_type", "amount", "notes", "loan_purpose_id", "loan_term_requested",
    "lend_product_type_id", "lend_owner_type", "lend_send_type", "lend_who_to_contact",
    "lend_ref",
    "lend_extra_data",  # copied separately, minus its loan-specific block
    # Workflow state that belongs to the source application
    "status", "deleted_at", "settled_at", "kanban_column_id", "is_locked",
    "completed_by_id", "completed_at",
    # What was signed belongs to the source application
    "profile_snapshot", "client_signed_at",
    "analysis_status", "analysis_result", "analysis_error", "analyzed_at",
    "needs_reconciliation", "reconciliation_note",
    "client_invite_token", "client_invite_email", "client_invite_sent_at",
    # A declaration signed for one loan doesn't carry to another
    "signature_name",
    # The approval belongs to the source loan; the clone starts as a draft
    "approval_lender_name", "approval_lender_id",
    # Who the asset is bought from is this deal's, not the clone's
    "sale_type",
    # What this deal's lender was sent
    "lender_copy_sections",
})

#: Party columns set explicitly or deliberately dropped when cloning a director /
#: guarantor signatory. Their signature and sent-invite belong to the source.
_CLONE_PARTY_RESET_COLUMNS = frozenset({
    "id", "created_at", "updated_at", "tenant_id",
    "application_id", "application_guarantor_id",
    "signature_name", "signed_at", "completed_at", "profile_snapshot",
    "invite_token", "invite_sent_at",
})


def _strip_loan_details(raw: Optional[str]) -> Optional[str]:
    """Copy a lend_extra_data blob without its loan-specific block."""
    if not raw:
        return None
    try:
        parsed = json.loads(raw)
    except (ValueError, TypeError):
        return None
    if not isinstance(parsed, dict):
        return None
    parsed.pop("loan_type_details", None)
    return json.dumps(parsed) if parsed else None


def _merge_lend_extra_data(base: Optional[str], incoming: Optional[str]) -> Optional[str]:
    """Overlay a submitted blob on a copied one, merging top-level keys.

    The submitting form only models the keys it renders, so a plain replace would
    silently drop anything else the source carried (OCR-derived values, keys
    written by the other form).
    """
    if not incoming:
        return base
    try:
        incoming_parsed = json.loads(incoming)
    except (ValueError, TypeError):
        return base
    if not isinstance(incoming_parsed, dict):
        return incoming
    merged: dict = {}
    if base:
        try:
            base_parsed = json.loads(base)
            if isinstance(base_parsed, dict):
                merged.update(base_parsed)
        except (ValueError, TypeError):
            pass
    merged.update(incoming_parsed)
    return json.dumps(merged)


@router.post("/{app_id}/clone", response_model=LoanApplicationOut, status_code=status.HTTP_201_CREATED)
def clone_application(
    app_id: str,
    data: LoanApplicationCreate,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_role("admin", "broker")),
    tenant_id: str = Depends(get_tenant_id),
):
    """Start a new application for the same client from an existing one.

    Everything about the person and the company carries over — personal details,
    address, identification, employment, income/assets/liabilities, business
    entity, emergency contact, plus directors and corporate guarantors. Only the
    loan details are entered fresh; they arrive on the request body and overlay
    the copy.

    Nothing is emailed. Signatures and sent-invites belong to the source
    application, so cloned parties start unsigned with a fresh (unsent) invite
    link the broker can share when ready.
    """
    source = db.query(LoanApplication).filter(
        LoanApplication.id == app_id,
        LoanApplication.tenant_id == tenant_id,
        LoanApplication.deleted_at.is_(None),
    ).first()
    if not source:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Application not found")
    check_application_access(source, current_user, db=db)

    clone_kwargs = {
        c.name: getattr(source, c.name)
        for c in LoanApplication.__table__.columns
        if c.name not in _CLONE_RESET_COLUMNS
    }
    clone_kwargs["lend_extra_data"] = _strip_loan_details(source.lend_extra_data)
    clone_kwargs["cloned_from_id"] = source.id

    # The submitted loan details (and any edits the broker made to the copied
    # personal/company fields) win over the copy. exclude_unset so fields the
    # form never sent keep the cloned value.
    overrides = data.model_dump(exclude_unset=True)
    incoming_extra = overrides.pop("lend_extra_data", None)
    _check_asset_identifier(incoming_extra)
    clone_kwargs.update(overrides)
    clone_kwargs["lend_extra_data"] = _merge_lend_extra_data(clone_kwargs["lend_extra_data"], incoming_extra)
    if clone_kwargs.get("business_abn"):
        clone_kwargs["business_abn"] = normalize_abn(clone_kwargs["business_abn"])

    app = LoanApplication(**clone_kwargs)

    # Re-resolve the Company link — the broker may have changed the ABN, and a
    # cleared business means the clone is no longer tied to a company.
    if app.business_abn or app.business_name:
        org = find_or_create_organization_by_abn(db, tenant_id, app.business_abn, app.business_name)
        if org:
            app.business_organization_id = org.id
            if org.name and org.name != "Unnamed Company":
                app.business_name = org.name
    else:
        app.business_organization_id = None

    app.brokers = list(source.brokers)
    db.add(app)
    db.flush()
    # A copy keeps the source's referrer (or lack of one); record the credit.
    if app.referrer_id:
        stamp_initial_referrer(db, app, current_user, referrer_id=app.referrer_id)

    def _clone_party(src_party: LoanApplicant, *, guarantor_id: Optional[str] = None) -> None:
        party = LoanApplicant(
            **{
                c.name: getattr(src_party, c.name)
                for c in LoanApplicant.__table__.columns
                if c.name not in _CLONE_PARTY_RESET_COLUMNS
            },
            tenant_id=tenant_id,
            application_id=app.id,
            application_guarantor_id=guarantor_id,
        )
        # Fresh link so the broker can re-collect this party's declaration; not
        # sent — cloning emails nobody.
        party.invite_token = secrets.token_urlsafe(32)
        db.add(party)

    for src_party in source.additional_applicants:
        if src_party.application_guarantor_id is None:
            _clone_party(src_party)

    for src_guarantor in source.corporate_guarantors:
        guarantor = ApplicationGuarantor(
            tenant_id=tenant_id,
            application_id=app.id,
            organization_id=src_guarantor.organization_id,
        )
        db.add(guarantor)
        db.flush()
        for signatory in src_guarantor.signatories:
            _clone_party(signatory, guarantor_id=guarantor.id)

    log_activity(
        db, current_user.id, "cloned", "application", app.id,
        {"cloned_from": source.id, "loan_type": getattr(app.loan_type, "value", app.loan_type), "amount": str(app.amount)},
        tenant_id=tenant_id,
    )
    # A clone may have had its ABN changed, so it can point at a different entity
    # than the source. Any link the source's pairing already earned still stands
    # (links are contact↔organization, not per-application); a new pairing is
    # offered to the broker like any other.
    db.commit()

    db.refresh(app, attribute_names=["user"])
    return _app_with_user(app, db, viewer=current_user)


@router.get("", response_model=PaginatedApplications)
def list_applications(
    page: int = Query(1, ge=1),
    per_page: int = Query(20, ge=1, le=100),
    status_filter: Optional[ApplicationStatus] = Query(None, alias="status"),
    loan_type: Optional[LoanType] = None,
    category: Optional[str] = Query(None, description="Loan category slug(s), comma-separated"),
    search: Optional[str] = None,
    closed: Optional[bool] = Query(None),
    referred_by: Optional[str] = Query(
        None, description="Staff only: a contact id, or 'any' for every deal an existing client referred"
    ),
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
    tenant_id: str = Depends(get_tenant_id),
):
    # List view only needs the owner + assigned brokers; skip eager-loading the
    # parties/guarantors/completed_by graphs that the slim serializer never reads.
    # Clients keep the full graph — their list doubles as the form prefill source
    # (NewApplication reads decrypted PII from the latest few applications).
    options = [
        joinedload(LoanApplication.user),
        selectinload(LoanApplication.brokers),
        selectinload(LoanApplication.referred_by_contact),
    ]
    if current_user.role == UserRole.client:
        options += [
            selectinload(LoanApplication.completed_by),
            selectinload(LoanApplication.additional_applicants),
            selectinload(LoanApplication.corporate_guarantors).selectinload(ApplicationGuarantor.signatories),
            selectinload(LoanApplication.corporate_guarantors).joinedload(ApplicationGuarantor.organization),
        ]
    query = db.query(LoanApplication).options(*options).filter(LoanApplication.tenant_id == tenant_id, LoanApplication.deleted_at.is_(None))

    if current_user.role == UserRole.client:
        query = query.filter(
            LoanApplication.user_id == current_user.id,
            LoanApplication.hidden_from_client.is_(False),
        )
    # Brokers are unscoped here — they see every application in the tenant.
    elif current_user.role == UserRole.referrer:
        # Referrers see the applications credited to them + leads they submitted directly.
        query = query.filter(credited_application_filter(current_user.id))

    if status_filter:
        query = query.filter(LoanApplication.status == status_filter)
    elif closed is False:
        query = query.filter(LoanApplication.status.notin_(CLOSED_STATUSES))
    elif closed is True:
        query = query.filter(LoanApplication.status.in_(CLOSED_STATUSES))
    if loan_type:
        query = query.filter(LoanApplication.loan_type == loan_type)
    # The tag is staff-only, so it can't be probed through the filter either.
    if referred_by and is_staff_viewer(current_user):
        if referred_by == "any":
            query = query.filter(LoanApplication.referred_by_contact_id.isnot(None))
        else:
            query = query.filter(LoanApplication.referred_by_contact_id == referred_by)
    # Category scope. Resolved to an ID set before the search join below, so the
    # whereclause handed to the helper only references loan_applications.
    if category:
        try:
            categories = parse_categories(category)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        if categories:
            query = query.filter(
                LoanApplication.id.in_(category_filtered_ids(db, query.whereclause, categories))
            )
    if search:
        safe_search = escape_like(search)
        query = query.join(User, LoanApplication.user_id == User.id).filter(
            User.full_name.ilike(f"%{safe_search}%", escape="\\") | User.email.ilike(f"%{safe_search}%", escape="\\")
        )

    total = query.count()
    items = query.order_by(LoanApplication.created_at.desc()).offset((page - 1) * per_page).limit(per_page).all()

    referrer_map = referrer_info_map(db, (app.referrer_id for app in items))
    is_client = current_user.role == UserRole.client
    is_referrer = current_user.role == UserRole.referrer
    # Where each file is up to and whose move it is. Only a referrer's list
    # renders it, and it costs two queries for the page, so it is resolved only
    # for them.
    journeys = journey_summary_map(db, items) if is_referrer else {}
    items_out = [
        _app_with_user(
            app,
            db,
            referrer_map=referrer_map,
            list_item=not is_client,
            # A referrer's list is their only view of the lead until they open
            # it, so it carries the applicant's name and contact details.
            include_applicant_contact=is_referrer,
            journey=journeys.get(app.id),
            viewer=current_user,
        )
        for app in items
    ]
    return PaginatedApplications(items=items_out, total=total, page=page, per_page=per_page)


@router.get("/analytics")
def get_application_analytics(
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
    tenant_id: str = Depends(get_tenant_id),
):
    from sqlalchemy import func

    query = db.query(LoanApplication).filter(LoanApplication.tenant_id == tenant_id, LoanApplication.deleted_at.is_(None))

    if current_user.role == UserRole.client:
        query = query.filter(
            LoanApplication.user_id == current_user.id,
            LoanApplication.hidden_from_client.is_(False),
        )
    # Brokers are unscoped here — they see every application in the tenant.
    elif current_user.role == UserRole.referrer:
        query = query.filter(credited_application_filter(current_user.id))

    active_statuses = {"application_received", "application_assessed", "submitted", "approval"}

    # All aggregations run as DB queries — no Python-side row iteration
    status_rows = (
        query
        .with_entities(LoanApplication.status, func.count().label("cnt"))
        .group_by(LoanApplication.status)
        .all()
    )
    by_status: dict[str, int] = {
        (s.value if hasattr(s, "value") else str(s)): cnt
        for s, cnt in status_rows
    }

    loan_type_rows = (
        query
        .with_entities(LoanApplication.loan_type, func.count().label("cnt"))
        .group_by(LoanApplication.loan_type)
        .all()
    )
    by_loan_type: dict[str, int] = {
        (lt.value if hasattr(lt, "value") else str(lt)): cnt
        for lt, cnt in loan_type_rows
    }

    totals = query.with_entities(
        func.count().label("total"),
        func.coalesce(func.sum(LoanApplication.amount), 0).label("total_value"),
    ).first()
    total_applications = totals.total if totals else 0
    total_value = float(totals.total_value) if totals else 0.0

    settled = (
        query
        .filter(LoanApplication.status == ApplicationStatus.settled)
        .with_entities(
            func.count().label("cnt"),
            func.coalesce(func.sum(LoanApplication.amount), 0).label("val"),
        )
        .first()
    )
    settled_count = settled.cnt if settled else 0
    settled_value = float(settled.val) if settled else 0.0

    approval_count = by_status.get("approval", 0)
    active_count = sum(by_status.get(s, 0) for s in active_statuses)

    return {
        "total_applications": total_applications,
        "total_value": total_value,
        "settled_count": settled_count,
        "settled_value": settled_value,
        "approval_count": approval_count,
        "active_count": active_count,
        "by_status": by_status,
        "by_loan_type": by_loan_type,
    }


@router.get("/deleted", response_model=list[LoanApplicationOut])
def list_deleted_applications(
    db: Session = Depends(get_db),
    current_user: User = Depends(require_role("admin")),
    tenant_id: str = Depends(get_tenant_id),
):
    """Admin-only: returns all soft-deleted applications."""
    apps = (
        db.query(LoanApplication)
        .options(joinedload(LoanApplication.user), joinedload(LoanApplication.assigned_broker), selectinload(LoanApplication.brokers), selectinload(LoanApplication.completed_by), selectinload(LoanApplication.additional_applicants), selectinload(LoanApplication.corporate_guarantors).selectinload(ApplicationGuarantor.signatories), selectinload(LoanApplication.corporate_guarantors).joinedload(ApplicationGuarantor.organization))
        .filter(LoanApplication.tenant_id == tenant_id, LoanApplication.deleted_at.isnot(None))
        .order_by(LoanApplication.deleted_at.desc())
        .all()
    )
    referrer_map = referrer_info_map(db, (app.referrer_id for app in apps))
    return [_app_with_user(app, db, referrer_map=referrer_map, viewer=current_user) for app in apps]


@router.post("/{app_id}/restore", response_model=LoanApplicationOut)
def restore_application(
    app_id: str,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_role("admin")),
    tenant_id: str = Depends(get_tenant_id),
):
    """Admin-only: restore a soft-deleted application."""
    application = db.query(LoanApplication).filter(
        LoanApplication.id == app_id,
        LoanApplication.tenant_id == tenant_id,
        LoanApplication.deleted_at.isnot(None),
    ).first()
    if not application:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Deleted application not found")

    application.deleted_at = None
    log_activity(db, current_user.id, "restored", "application", app_id, {"loan_type": application.loan_type.value}, tenant_id=tenant_id)
    db.commit()
    db.refresh(application)
    return _app_with_user(application, db, viewer=current_user)


@router.get("/{app_id}", response_model=LoanApplicationOut)
def get_application(
    app_id: str,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
    tenant_id: str = Depends(get_tenant_id),
):
    application = db.query(LoanApplication).options(joinedload(LoanApplication.user), joinedload(LoanApplication.assigned_broker), selectinload(LoanApplication.brokers), selectinload(LoanApplication.completed_by), selectinload(LoanApplication.additional_applicants), selectinload(LoanApplication.corporate_guarantors).selectinload(ApplicationGuarantor.signatories), selectinload(LoanApplication.corporate_guarantors).joinedload(ApplicationGuarantor.organization)).filter(LoanApplication.id == app_id, LoanApplication.tenant_id == tenant_id, LoanApplication.deleted_at.is_(None)).first()
    if not application:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Application not found")
    check_application_access(application, current_user, db=db)
    result = _app_with_user(application, db, viewer=current_user)
    if current_user.role == UserRole.referrer:
        result["journey"] = journey_summary(db, application)
    if current_user.role in (UserRole.admin, UserRole.broker):
        _ensure_client_invite_link(application, db)
        _attach_invite_urls(result, application)
    return result


def _setup_token_valid(user: User) -> bool:
    expires = user.email_verification_token_expires_at
    if expires is not None and expires.tzinfo is None:
        expires = expires.replace(tzinfo=timezone.utc)
    return bool(user.email_verification_token and expires and expires > datetime.now(timezone.utc))


def _ensure_client_invite_link(application: LoanApplication, db: Session) -> None:
    """Pre-mint the client invite link for unsigned apps so brokers can copy and
    share it before (or instead of) clicking Invite — like a referral link.

    Only mints the account-setup token for placeholder clients; the Invite
    action emails this same link (send endpoints reuse live tokens).
    """
    if application.applicant_signed:
        return
    user = application.user
    if application.client_invite_token or not user:
        return
    if user.role.value != "client" or user.password_hash not in ("!", "!invited"):
        return
    if _setup_token_valid(user):
        return
    user.email_verification_token = secrets.token_urlsafe(32)
    user.email_verification_token_expires_at = datetime.now(timezone.utc) + timedelta(hours=48)
    db.commit()


def _attach_invite_urls(result: dict, application: LoanApplication) -> None:
    """Add copyable invite links for the broker/admin viewing the detail page.

    Magic-link tokens stay out of every other response (see _SECRET_COLUMNS);
    this is the deliberate exception so brokers can share an invite link
    directly. Never called for client/referrer viewers or list endpoints.
    """
    base = FRONTEND_URL.rstrip("/")
    user = application.user
    if application.client_invite_token:
        # Direct-engagement form link
        result["invite_url"] = f"{base}/apply/{application.client_invite_token}"
    elif user and user.role.value == "client" and user.password_hash in ("!", "!invited"):
        # Placeholder client — their account-setup link, shown while valid
        # (pre-minted on view for drafts, so it's visible before inviting)
        if _setup_token_valid(user):
            redirect_target = quote(f"/applications/{application.id}/complete", safe="")
            result["invite_url"] = f"{base}/setup-account?token={user.email_verification_token}&redirect={redirect_target}"
    elif user and user.role.value == "client" and application.status.value == "draft":
        # Set-up client — no secret needed; the portal completion link is shareable
        result["invite_url"] = f"{base}/applications/{application.id}/complete"

    # Director / guarantor-signatory magic links (uncompleted parties only)
    token_by_id = {
        a.id: a.invite_token
        for a in application.additional_applicants
        if a.invite_token and a.completed_at is None
    }
    for party in result.get("additional_applicants", []):
        token = token_by_id.get(party["id"])
        if token:
            party["invite_url"] = f"{base}/apply/{token}"
    for guarantor in result.get("corporate_guarantors", []):
        for sig in guarantor.get("signatories", []):
            token = token_by_id.get(sig["id"])
            if token:
                sig["invite_url"] = f"{base}/apply/{token}"


@router.patch("/{app_id}", response_model=LoanApplicationOut)
def update_application(
    app_id: str,
    data: LoanApplicationUpdate,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
    tenant_id: str = Depends(get_tenant_id),
):
    application = db.query(LoanApplication).filter(LoanApplication.id == app_id, LoanApplication.tenant_id == tenant_id, LoanApplication.deleted_at.is_(None)).first()
    if not application:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Application not found")

    check_application_access(application, current_user, db=db)
    if "lend_extra_data" in data.model_fields_set:
        _check_asset_identifier(data.lend_extra_data, application.lend_extra_data)

    is_draft = application.status.value == "draft"

    # Clients can only edit drafts
    if current_user.role == UserRole.client and not is_draft:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Cannot edit submitted application")

    # Clients cannot edit locked applications (broker has locked it)
    if current_user.role == UserRole.client and getattr(application, "is_locked", False):
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="This application has been locked by your broker and cannot be edited")

    # Brokers/admins can only edit field values on drafts (notes always allowed)
    if current_user.role != UserRole.client and not is_draft:
        field_updates = data.model_dump(exclude_unset=True)
        field_updates.pop("status", None)
        _BROKER_ALLOWED_FIELDS = {
            # Who the applicant is stays correctable after submission — a tax
            # invoice is raised at approval, and its Sold To party follows this.
            "applicant_type",
            "notes", "loan_type", "lend_product_type_id", "lend_owner_type", "lend_send_type", "lend_who_to_contact", "lend_extra_data",
            "amount", "loan_term_requested", "loan_purpose_id",
            "applicant_title", "applicant_first_name", "applicant_last_name", "applicant_middle_name",
            "applicant_dob", "applicant_gender", "applicant_marital_status",
            "applicant_address", "applicant_suburb", "applicant_state", "applicant_postcode",
            "business_abn", "business_name", "business_registration_date", "business_industry_id", "business_monthly_sales",
            "applicant_email", "applicant_mobile", "preferred_contact_method",
            "id_expiry_date", "applicant_residency_status", "applicant_visa_number", "applicant_visa_category",
            "residential_status", "time_at_address", "applicant_num_dependants", "has_partner", "partner_working",
            "employment_category", "employer_name", "employer_industry", "job_title", "income_frequency", "gross_income",
            "trading_name", "business_structure", "gst_registered", "num_directors", "time_trading",
            "previously_declined", "change_of_circumstances", "signature_name",
            "emergency_contact_name", "emergency_contact_relationship", "emergency_contact_phone",
        }
        disallowed = set(field_updates.keys()) - _BROKER_ALLOWED_FIELDS
        if disallowed:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Cannot modify application fields after submission")

    updates = data.model_dump(exclude_unset=True)
    requested_status = updates.pop("status", None)

    # Marking the business as the applicant only means something if we know which
    # business. Check against the incoming values, since the entity is usually
    # named in the same save.
    if updates.get("applicant_type") == APPLICANT_TYPE_COMPANY:
        has_entity = (
            updates.get("business_name")
            or updates.get("business_abn")
            or application.business_name
            or application.business_abn
        )
        if not has_entity:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Name the business (or give its ABN) before marking it as the applicant",
            )

    # Handle draft -> application_received for any role (client submission)
    if requested_status == "application_received":
        if not is_draft:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Only draft applications can be submitted")
        updates["status"] = "application_received"

        if current_user.role == UserRole.client:
            log_activity(db, current_user.id, "submitted", "application", app_id, tenant_id=tenant_id)
        else:
            # Track broker/admin completion on behalf of client
            application.completed_by_id = current_user.id
            application.completed_at = datetime.now(timezone.utc)
            log_activity(db, current_user.id, "broker_completed", "application", app_id,
                        {"on_behalf_of": application.user_id})

            # Notify the client
            client_user = db.query(User).filter(User.id == application.user_id).first()
            if client_user and client_user.role == UserRole.client and not client_user.email.endswith('@deleted.invalid'):
                send_status_notification(client_user.email, client_user.full_name, application.loan_type.value, "application_received")
                create_notification(
                    db,
                    user_id=client_user.id,
                    type="status_change",
                    title="Application received",
                    body=f"Your {application.loan_type.value} application has been received and is being reviewed.",
                    link=f"/applications/{app_id}",
                    tenant_id=tenant_id,
                )
            elif application.applicant_email:
                applicant_name = " ".join(filter(None, [application.applicant_first_name, application.applicant_last_name])) or "Applicant"
                send_status_notification(application.applicant_email, applicant_name, application.loan_type.value, "application_received")

    # Normalize ABN and re-link to a Company whenever business_abn changes
    if "business_abn" in updates:
        updates["business_abn"] = normalize_abn(updates["business_abn"])

    # Snapshot before mutating so the activity log records what actually changed —
    # the edit form PATCHes the whole payload, so `updates` is everything submitted.
    before = snapshot(application, updates.keys())
    before_org_id = application.business_organization_id

    for key, value in updates.items():
        setattr(application, key, value)

    if "business_abn" in updates or "business_name" in updates:
        if application.business_abn or application.business_name:
            org = find_or_create_organization_by_abn(
                db, tenant_id, application.business_abn, application.business_name
            )
            if org:
                application.business_organization_id = org.id
                if org.name and org.name != "Unnamed Company":
                    application.business_name = org.name
        else:
            application.business_organization_id = None

    # The application might have started as an individual draft, or its contact
    # details may have arrived after the entity. Keep the explicit company
    # contact idempotently mirrored into the CRM in either order.
    _sync_company_contact(db, application, tenant_id)

    # Same mirror as the create path, for referrer leads that only became
    # mirrorable later: AddLead auto-saves a draft before the email is typed, so
    # the create-time check skips it and this is the first point the lead has a
    # name and an address to file it under. _sync_company_contact covers the
    # company case only, so an individual lead would otherwise never reach the
    # contact book. Owner-based (not caller-based) so a broker finishing the
    # lead still files it.
    if (
        not application.contact_id
        and application.user
        and application.user.role == UserRole.referrer
        and application.applicant_first_name
        and application.applicant_last_name
        and application.applicant_email
    ):
        application.contact_id = ensure_contact(
            db,
            tenant_id,
            application.applicant_first_name,
            application.applicant_last_name,
            email=application.applicant_email,
            phone=application.applicant_mobile,
        ).id
    elif application.contact_id:
        # The contact was filed from an earlier, thinner version of this
        # application — typically a draft with a name and nothing else. Neither
        # mirror above revisits an application that already has a contact_id, so
        # without this the email and phone entered afterwards never reach the CRM
        # and the record stays a bare name: not searchable by email, not
        # dialable. Only ever fills blanks, so a contact edited in the CRM keeps
        # what it has.
        linked = db.query(Contact).filter(
            Contact.id == application.contact_id,
            Contact.tenant_id == tenant_id,
        ).first()
        if linked:
            enrich_contact(
                linked,
                email=application.applicant_email,
                phone=application.applicant_mobile,
                middle_name=application.applicant_middle_name,
                date_of_birth=application.applicant_dob,
                address=application.applicant_address,
                suburb=application.applicant_suburb,
                state=application.applicant_state,
                postcode=application.applicant_postcode,
            )

    # A draft that has just become a company application (or just had its entity
    # attached) picks up that company's known directors, the same as one created
    # entity-first. Only when it has no parties yet, so this never fights a roster
    # the broker has already curated.
    seeded_parties: list[LoanApplicant] = []
    if (
        application.applicant_type == APPLICANT_TYPE_COMPANY
        and application.business_organization_id
        and ("applicant_type" in updates or "business_abn" in updates or "business_name" in updates)
        and not db.query(LoanApplicant).filter(LoanApplicant.application_id == application.id).first()
    ):
        seeded_parties = _seed_parties_from_org(
            db, application, tenant_id, application.business_organization_id
        )

    edited = field_changes(application, before)
    if edited:
        log_activity(db, current_user.id, "updated", "application", app_id, {"changes": edited}, tenant_id=tenant_id)

    # A different client or a different entity is a different question, so a
    # previous "no" doesn't carry over to the new pairing.
    if "business_abn" in updates or "business_name" in updates:
        if application.business_organization_id != before_org_id:
            application.business_link_declined = False

    db.commit()

    for party in seeded_parties:
        if party.invite_token:
            _send_party_invite(party, application.business_name)

    db.refresh(application, attribute_names=["user"])
    return _app_with_user(application, db, viewer=current_user)


@router.patch("/{app_id}/status", response_model=LoanApplicationOut)
def change_status(
    app_id: str,
    new_status: ApplicationStatus = Query(..., alias="status"),
    # Confirms that going back from Approval deletes the lender and conditions.
    clear_approval: bool = Query(False),
    payload: Optional[ApprovalDetailsRequest] = Body(None),
    db: Session = Depends(get_db),
    current_user: User = Depends(require_role("admin", "broker")),
    tenant_id: str = Depends(get_tenant_id),
):
    application = db.query(LoanApplication).filter(LoanApplication.id == app_id, LoanApplication.tenant_id == tenant_id, LoanApplication.deleted_at.is_(None)).first()
    if not application:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Application not found")
    check_application_access(application, current_user, db=db)

    change_application_status(
        db, application, new_status, current_user.id, tenant_id,
        lender_id=payload.lender_id if payload else None,
        lender_name=payload.lender_name if payload else None,
        conditions=payload.conditions if payload else None,
        clear_approval=clear_approval,
    )

    db.refresh(application, attribute_names=["user"])
    return _app_with_user(application, db, viewer=current_user)


def _get_approval_condition(app_id: str, item_id: str, tenant_id: str, db: Session) -> ApprovalCondition:
    item = (
        db.query(ApprovalCondition)
        .join(LoanApplication, ApprovalCondition.application_id == LoanApplication.id)
        .filter(
            ApprovalCondition.id == item_id,
            ApprovalCondition.application_id == app_id,
            LoanApplication.tenant_id == tenant_id,
        )
        .first()
    )
    if not item:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Approval condition not found")
    return item


def _condition_out(item: ApprovalCondition) -> dict:
    return {
        "id": item.id,
        "text": item.text,
        "is_completed": item.is_completed,
        "sort_order": item.sort_order,
        "completed_at": item.completed_at,
        "completed_by_id": item.completed_by_id,
        "completed_by_name": item.completed_by.full_name if item.completed_by else None,
    }


@router.post("/{app_id}/approval-conditions", response_model=list[ApprovalConditionOut], status_code=status.HTTP_201_CREATED)
def create_approval_conditions(
    app_id: str,
    data: ApprovalConditionCreate,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_role("admin", "broker")),
    tenant_id: str = Depends(get_tenant_id),
):
    """Add conditions as the lender raises them. Conditions the application
    already carries are skipped, so re-pasting a lender's list is harmless."""
    application = db.query(LoanApplication).filter(
        LoanApplication.id == app_id, LoanApplication.tenant_id == tenant_id
    ).first()
    if not application:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Application not found")
    check_application_access(application, current_user, db=db)

    texts = [t for t in (data.conditions or []) if t and t.strip()]
    if not texts:
        raise HTTPException(status_code=400, detail="Add at least one condition")

    created = add_conditions(db, application, texts, current_user.id, tenant_id)
    if created:
        log_activity(
            db, current_user.id, "approval_conditions_added", "application", app_id,
            {"conditions": [c.text for c in created]}, tenant_id=tenant_id,
        )
    db.commit()
    for c in created:
        db.refresh(c)
    return [_condition_out(c) for c in created]


@router.patch("/{app_id}/approval-conditions/{item_id}", response_model=ApprovalConditionOut)
def edit_approval_condition(
    app_id: str,
    item_id: str,
    data: ApprovalConditionUpdate,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_role("admin", "broker")),
    tenant_id: str = Depends(get_tenant_id),
):
    item = _get_approval_condition(app_id, item_id, tenant_id, db)
    text = " ".join((data.text or "").split())
    if not text:
        raise HTTPException(status_code=400, detail="Condition cannot be empty")
    before = item.text
    update_condition_text(db, item, text)
    log_activity(
        db, current_user.id, "approval_condition_updated", "application", app_id,
        {"from": before, "to": text}, tenant_id=tenant_id,
    )
    db.commit()
    db.refresh(item)
    return _condition_out(item)


@router.delete("/{app_id}/approval-conditions/{item_id}", status_code=status.HTTP_204_NO_CONTENT)
def remove_approval_condition(
    app_id: str,
    item_id: str,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_role("admin", "broker")),
    tenant_id: str = Depends(get_tenant_id),
):
    item = _get_approval_condition(app_id, item_id, tenant_id, db)
    log_activity(
        db, current_user.id, "approval_condition_deleted", "application", app_id,
        {"condition": item.text}, tenant_id=tenant_id,
    )
    delete_condition(db, item)
    db.commit()


@router.patch("/{app_id}/approval-conditions/{item_id}/toggle", response_model=ApprovalConditionOut)
def toggle_approval_condition(
    app_id: str,
    item_id: str,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_role("admin", "broker")),
    tenant_id: str = Depends(get_tenant_id),
):
    item = _get_approval_condition(app_id, item_id, tenant_id, db)

    new_value = not item.is_completed
    sync_condition_completion(db, item.id, new_value, actor_id=current_user.id)
    log_activity(
        db, current_user.id, "approval_condition_toggled", "application", app_id,
        {"condition": item.text, "is_completed": new_value}, tenant_id=tenant_id,
    )
    db.commit()
    db.refresh(item)
    return _condition_out(item)


@router.patch("/{app_id}/lock", response_model=LoanApplicationOut)
def set_application_lock(
    app_id: str,
    locked: bool = Query(...),
    db: Session = Depends(get_db),
    current_user: User = Depends(require_role("admin", "broker")),
    tenant_id: str = Depends(get_tenant_id),
):
    """Lock or unlock a draft application to prevent/allow client edits."""
    application = db.query(LoanApplication).filter(
        LoanApplication.id == app_id,
        LoanApplication.tenant_id == tenant_id,
        LoanApplication.deleted_at.is_(None),
    ).first()
    if not application:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Application not found")
    if application.status.value != "draft":
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Only draft applications can be locked")
    check_application_access(application, current_user, db=db)

    application.is_locked = locked
    action = "locked" if locked else "unlocked"
    log_activity(db, current_user.id, action, "application", app_id, {}, tenant_id=tenant_id)
    db.commit()
    db.refresh(application, attribute_names=["user"])
    return _app_with_user(application, db, viewer=current_user)


@router.put("/{app_id}/referred-by", response_model=LoanApplicationOut)
def set_referred_by(
    app_id: str,
    data: ReferredByUpdate,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_role("admin", "broker")),
    tenant_id: str = Depends(get_tenant_id),
):
    """Credit (or un-credit) an existing client with referring this deal.

    Marketing attribution only — no payment, nothing emailed, not shown to the
    client or a referrer. Editable at any status, since who sent the deal is
    often only learned after it is underway.
    """
    application = db.query(LoanApplication).filter(
        LoanApplication.id == app_id,
        LoanApplication.tenant_id == tenant_id,
        LoanApplication.deleted_at.is_(None),
    ).first()
    if not application:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Application not found")
    check_application_access(application, current_user, db=db)

    contact_id = referring_contact_id(db, tenant_id, data.contact_id)
    if contact_id and contact_id == application.contact_id:
        raise HTTPException(status_code=400, detail="A client can't be credited with referring their own deal")
    previous = application.referred_by_contact_id
    if contact_id != previous:
        application.referred_by_contact_id = contact_id
        log_activity(
            db, current_user.id, "referred_by_set" if contact_id else "referred_by_cleared", "application", app_id,
            {"from_contact_id": previous, "to_contact_id": contact_id}, tenant_id=tenant_id,
        )
        db.commit()
    db.refresh(application, attribute_names=["user", "referred_by_contact"])
    return _app_with_user(application, db, viewer=current_user)


@router.put("/{app_id}/referrer", response_model=LoanApplicationOut)
def set_application_referrer_endpoint(
    app_id: str,
    data: ApplicationReferrerUpdate,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_role("admin", "broker")),
    tenant_id: str = Depends(get_tenant_id),
):
    """Change the referrer partner credited with this one application (None =
    no referrer). The client's other applications keep their own credit. Kept
    in the application's referrer history and the activity log."""
    application = db.query(LoanApplication).filter(
        LoanApplication.id == app_id,
        LoanApplication.tenant_id == tenant_id,
        LoanApplication.deleted_at.is_(None),
    ).first()
    if not application:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Application not found")
    if set_application_referrer(db, application, data.referrer_id, current_user, data.note):
        db.commit()
    db.refresh(application, attribute_names=["user", "referrer", "referred_by_contact"])
    return _app_with_user(application, db, viewer=current_user)


@router.get("/{app_id}/referrer-history", response_model=list[ReferrerChangeOut])
def get_application_referrer_history(
    app_id: str,
    db: Session = Depends(get_db),
    _current_user: User = Depends(require_role("admin", "broker")),
    tenant_id: str = Depends(get_tenant_id),
):
    """Every referrer this application has been credited to, newest first."""
    application = db.query(LoanApplication.id).filter(
        LoanApplication.id == app_id, LoanApplication.tenant_id == tenant_id,
    ).first()
    if not application:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Application not found")
    return referrer_history(db, tenant_id, [app_id])


class ClientSectionsUpdate(BaseModel):
    sections: list[str]


@router.patch("/{app_id}/client-sections", response_model=LoanApplicationOut)
def set_client_sections(
    app_id: str,
    data: ClientSectionsUpdate,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_role("admin", "broker")),
    tenant_id: str = Depends(get_tenant_id),
):
    """Set which form sections the client may complete (broker/admin), at any
    stage until the applicant has signed."""
    invalid = set(data.sections) - ALLOWED_SECTIONS
    if invalid:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=f"Unknown sections: {sorted(invalid)}")

    application = db.query(LoanApplication).filter(
        LoanApplication.id == app_id,
        LoanApplication.tenant_id == tenant_id,
        LoanApplication.deleted_at.is_(None),
    ).first()
    if not application:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Application not found")
    if application.applicant_signed:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST,
                            detail="The applicant has already signed — the sections they were sent can't be changed")
    check_application_access(application, current_user, db=db)

    # Dedupe and keep canonical order for stable storage.
    chosen = set(data.sections)
    selected = [s for s in SECTION_KEYS if s in chosen]
    application.client_sections = json.dumps(selected)
    log_activity(db, current_user.id, "client_sections_set", "application", app_id, {"sections": selected}, tenant_id=tenant_id)
    db.commit()
    db.refresh(application, attribute_names=["user"])
    return _app_with_user(application, db, viewer=current_user)


class ClientSectionsSend(ClientSectionsUpdate):
    portal_url: str

    @field_validator("portal_url")
    @classmethod
    def validate_portal_url(cls, v: str) -> str:
        return ClientInviteRequest.validate_portal_url(v)


def _applicant_email(application: LoanApplication) -> Optional[str]:
    """Where the applicant's own form link goes when the file isn't owned by
    their client account: the address last invited, else the applicant's."""
    for email in (application.client_invite_email, application.applicant_email,
                  application.contact.email if application.contact else None):
        if email and email.strip():
            return email.strip()
    return None


@router.post("/{app_id}/client-sections/send")
def send_client_sections(
    app_id: str,
    data: ClientSectionsSend,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_role("admin", "broker")),
    tenant_id: str = Depends(get_tenant_id),
):
    """Save the sections and email the applicant a link to complete them.

    The recipient is the applicant, never whoever owns the file: when the owner
    is the client's own account they get the portal invite (account setup if
    they have no password yet); otherwise — a broker-made file — the applicant
    gets the no-login form link at their own email. Everything that can refuse
    is checked before the sections are saved, so a refusal changes nothing.
    """
    application = db.query(LoanApplication).filter(
        LoanApplication.id == app_id,
        LoanApplication.tenant_id == tenant_id,
        LoanApplication.deleted_at.is_(None),
    ).first()
    if not application:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Application not found")
    check_application_access(application, current_user, db=db)

    owner = application.user
    owner_is_client = (
        owner is not None and owner.role == UserRole.client and not owner.email.endswith("@deleted.invalid")
    )
    email = None
    if not owner_is_client:
        email = _applicant_email(application)
        if not email:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST,
                                detail="There's no email address for the applicant — add one to their contact, then send")
        sent_at = application.client_invite_sent_at
        if sent_at is not None:
            if sent_at.tzinfo is None:
                sent_at = sent_at.replace(tzinfo=timezone.utc)
            if (datetime.now(timezone.utc) - sent_at).total_seconds() < 120:
                raise HTTPException(status_code=status.HTTP_429_TOO_MANY_REQUESTS,
                                    detail="Please wait at least 2 minutes before emailing the applicant again")

    # Validates the keys and the not-yet-signed rule, then saves.
    set_client_sections(app_id, ClientSectionsUpdate(sections=data.sections), db, current_user, tenant_id)

    if owner_is_client:
        from app.routers.invitations import invite_to_complete_application
        from app.schemas.user import InviteToCompleteCreate

        invite_to_complete_application(InviteToCompleteCreate(application_id=app_id), db, current_user, tenant_id)
        sent_to = owner.email
    else:
        send_client_invite(app_id, ClientInviteRequest(email=email, portal_url=data.portal_url), db, current_user, tenant_id)
        sent_to = email

    db.refresh(application)
    db.refresh(application, attribute_names=["user"])
    return {"sent_to": sent_to, "application": _app_with_user(application, db, viewer=current_user)}


class LenderCopySectionsUpdate(BaseModel):
    sections: list[str]


@router.patch("/{app_id}/lender-copy-sections", response_model=LoanApplicationOut)
def set_lender_copy_sections(
    app_id: str,
    data: LenderCopySectionsUpdate,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_role("admin", "broker")),
    tenant_id: str = Depends(get_tenant_id),
):
    """Remember which sections go in the lender's copy of the PDF (any status)."""
    chosen = set(data.sections)
    invalid = chosen - set(LENDER_COPY_SECTIONS)
    if invalid:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=f"Unknown sections: {sorted(invalid)}")
    if not chosen:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Choose at least one section")

    application = db.query(LoanApplication).filter(
        LoanApplication.id == app_id,
        LoanApplication.tenant_id == tenant_id,
        LoanApplication.deleted_at.is_(None),
    ).first()
    if not application:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Application not found")
    check_application_access(application, current_user, db=db)

    selected = [s for s in LENDER_COPY_SECTIONS if s in chosen]
    application.lender_copy_sections = json.dumps(selected)
    log_activity(db, current_user.id, "lender_copy_sections_set", "application", app_id, {"sections": selected}, tenant_id=tenant_id)
    db.commit()
    db.refresh(application, attribute_names=["user"])
    return _app_with_user(application, db, viewer=current_user)


class DirectDebitRequestUpdate(BaseModel):
    # The panel's own settings blob; the figures are re-read from the lender
    # pricing, so this only holds the broker's choices.
    settings: dict


@router.put("/{app_id}/direct-debit-request", response_model=LoanApplicationOut)
def save_direct_debit_request(
    app_id: str,
    data: DirectDebitRequestUpdate,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_role("admin", "broker")),
    tenant_id: str = Depends(get_tenant_id),
):
    """Save the direct debit first payment request's settings."""
    application = db.query(LoanApplication).filter(
        LoanApplication.id == app_id,
        LoanApplication.tenant_id == tenant_id,
        LoanApplication.deleted_at.is_(None),
    ).first()
    if not application:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Application not found")
    check_application_access(application, current_user, db=db)
    encoded = json.dumps(data.settings)
    if len(encoded) > 20000:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Direct debit settings are too large")
    application.direct_debit_request = encoded
    log_activity(db, current_user.id, "direct_debit_request_saved", "application", app_id, None, tenant_id=tenant_id)
    db.commit()
    db.refresh(application, attribute_names=["user"])
    return _app_with_user(application, db, viewer=current_user)


class SettlementDeclarationsUpdate(BaseModel):
    # The panel's own settings blob; term and balloon are re-read from the
    # lender pricing, so this only holds the broker's choices.
    settings: dict


@router.put("/{app_id}/settlement-declarations", response_model=LoanApplicationOut)
def save_settlement_declarations(
    app_id: str,
    data: SettlementDeclarationsUpdate,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_role("admin", "broker")),
    tenant_id: str = Depends(get_tenant_id),
):
    """Save the early termination / balloon payout declarations' settings."""
    application = db.query(LoanApplication).filter(
        LoanApplication.id == app_id,
        LoanApplication.tenant_id == tenant_id,
        LoanApplication.deleted_at.is_(None),
    ).first()
    if not application:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Application not found")
    check_application_access(application, current_user, db=db)
    encoded = json.dumps(data.settings)
    if len(encoded) > 20000:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Declaration settings are too large")
    application.settlement_declarations = encoded
    log_activity(db, current_user.id, "settlement_declarations_saved", "application", app_id, None, tenant_id=tenant_id)
    db.commit()
    db.refresh(application, attribute_names=["user"])
    return _app_with_user(application, db, viewer=current_user)


@router.post("/{app_id}/assign", response_model=LoanApplicationOut)
def assign_broker(
    app_id: str,
    broker_id: str = Query(...),
    db: Session = Depends(get_db),
    current_user: User = Depends(require_role("admin", "broker")),
    tenant_id: str = Depends(get_tenant_id),
):
    """Add a broker to the application's assigned brokers.

    Brokers may self-assign or add any other broker in the tenant, but only to
    applications they can already see (admin bypasses this access check).
    """
    application = db.query(LoanApplication).filter(LoanApplication.id == app_id, LoanApplication.tenant_id == tenant_id, LoanApplication.deleted_at.is_(None)).first()
    if not application:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Application not found")
    # Brokers can only act on applications they have access to; admins bypass.
    if current_user.role == UserRole.broker:
        check_application_access(application, current_user, db=db)

    broker = db.query(User).filter(User.id == broker_id, User.role == UserRole.broker, User.tenant_id == tenant_id).first()
    if not broker:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Broker not found")

    if any(b.id == broker_id for b in application.brokers):
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="Broker is already assigned to this application")

    application.brokers.append(broker)
    # Keep legacy column in sync with the first broker
    if not application.assigned_broker_id:
        application.assigned_broker_id = broker_id
    log_activity(db, current_user.id, "broker_assigned", "application", app_id, {"broker_id": broker_id, "broker_name": broker.full_name}, tenant_id=tenant_id)
    create_notification(
        db,
        user_id=broker.id,
        type="status_change",
        title="Application assigned",
        body=f"You have been assigned to {application.applicant_first_name or 'a new'} {application.loan_type.value} application.",
        link=f"/admin/applications/{app_id}",
        tenant_id=tenant_id,
    )
    db.commit()
    db.refresh(application, attribute_names=["user", "assigned_broker"])

    # Email the newly assigned broker. The assigner performed the action in the UI
    # and doesn't need a confirmation email.
    item_label = f"{application.applicant_first_name or 'a new'} {application.loan_type.value} application"
    link = f"{FRONTEND_URL}/admin/applications/{app_id}"
    if broker.email:
        send_assignment_notification(broker.email, broker.full_name, False, item_label, current_user.full_name, link)

    return _app_with_user(application, db, viewer=current_user)


@router.delete("/{app_id}/assign", response_model=LoanApplicationOut)
def unassign_broker(
    app_id: str,
    broker_id: str = Query(...),
    db: Session = Depends(get_db),
    current_user: User = Depends(require_role("admin", "broker")),
    tenant_id: str = Depends(get_tenant_id),
):
    """Remove a broker (or admin) from the application's assigned brokers.

    Brokers may remove any broker from applications they can see (admin bypasses
    the access check). Removing a broker notifies tenant admins.
    """
    application = db.query(LoanApplication).filter(LoanApplication.id == app_id, LoanApplication.tenant_id == tenant_id, LoanApplication.deleted_at.is_(None)).first()
    if not application:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Application not found")
    if current_user.role == UserRole.broker:
        check_application_access(application, current_user, db=db)

    # Allow removing both broker-role and admin-role users — legacy data may have
    # stored an admin's ID in assigned_broker_id which then got backfilled here.
    broker = db.query(User).filter(
        User.id == broker_id,
        User.role.in_([UserRole.broker, UserRole.admin]),
        User.tenant_id == tenant_id,
    ).first()
    if not broker:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Assigned user not found")

    if not any(b.id == broker_id for b in application.brokers):
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Broker is not assigned to this application")

    application.brokers.remove(broker)
    # Keep legacy column in sync
    if application.assigned_broker_id == broker_id:
        application.assigned_broker_id = application.brokers[0].id if application.brokers else None
    log_activity(db, current_user.id, "broker_unassigned", "application", app_id, {"broker_id": broker_id, "broker_name": broker.full_name}, tenant_id=tenant_id)

    # Notify tenant admins of the reassignment (a broker removed from the app).
    applicant_label = application.applicant_first_name or "a new"
    admins = db.query(User).filter(User.role == UserRole.admin, User.tenant_id == tenant_id).all()
    for admin in admins:
        create_notification(
            db,
            user_id=admin.id,
            type="status_change",
            title="Application reassigned",
            body=f"{current_user.full_name} removed {broker.full_name} from the {application.loan_type.value} application for {applicant_label}.",
            link=f"/admin/applications/{app_id}",
            tenant_id=tenant_id,
        )

    # Notify the removed broker unless they removed themselves.
    if broker.id != current_user.id:
        create_notification(
            db,
            user_id=broker.id,
            type="status_change",
            title="Application reassigned",
            body=f"{current_user.full_name} removed you from the {application.loan_type.value} application for {applicant_label}.",
            link=f"/admin/applications/{app_id}",
            tenant_id=tenant_id,
        )

    db.commit()
    db.refresh(application, attribute_names=["user", "assigned_broker"])
    return _app_with_user(application, db, viewer=current_user)


@router.post("/{app_id}/assign-group", response_model=LoanApplicationOut)
def assign_broker_group(
    app_id: str,
    group_id: str = Query(...),
    db: Session = Depends(get_db),
    current_user: User = Depends(require_role("admin", "broker")),
    tenant_id: str = Depends(get_tenant_id),
):
    """Assign all brokers in a broker group to the application.

    Brokers may bulk-assign a group, but only to applications they can already
    see (admin bypasses this access check).
    """
    from app.models.broker_group import BrokerGroup

    application = db.query(LoanApplication).filter(LoanApplication.id == app_id, LoanApplication.tenant_id == tenant_id, LoanApplication.deleted_at.is_(None)).first()
    if not application:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Application not found")
    if current_user.role == UserRole.broker:
        check_application_access(application, current_user, db=db)

    group = db.query(BrokerGroup).filter(BrokerGroup.id == group_id, BrokerGroup.tenant_id == tenant_id).first()
    if not group:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Broker group not found")

    added = []
    for broker in group.members:
        if not any(b.id == broker.id for b in application.brokers):
            application.brokers.append(broker)
            added.append(broker)
            create_notification(
                db,
                user_id=broker.id,
                type="status_change",
                title="Application assigned",
                body=f"You have been assigned to {application.applicant_first_name or 'a new'} {application.loan_type.value} application.",
                link=f"/admin/applications/{app_id}",
                tenant_id=tenant_id,
            )

    if not application.assigned_broker_id and application.brokers:
        application.assigned_broker_id = application.brokers[0].id

    log_activity(db, current_user.id, "broker_group_assigned", "application", app_id,
                 {"group_id": group_id, "group_name": group.name, "brokers_added": [b.full_name for b in added]}, tenant_id=tenant_id)
    db.commit()
    db.refresh(application, attribute_names=["user", "assigned_broker"])

    # Email each newly assigned broker. The assigner performed the action in the UI
    # and doesn't need a confirmation email.
    if added:
        item_label = f"{application.applicant_first_name or 'a new'} {application.loan_type.value} application"
        link = f"{FRONTEND_URL}/admin/applications/{app_id}"
        for broker in added:
            if broker.email:
                send_assignment_notification(broker.email, broker.full_name, False, item_label, current_user.full_name, link)

    return _app_with_user(application, db, viewer=current_user)


@router.post("/{app_id}/analyze")
def trigger_analysis(
    app_id: str,
    background_tasks: BackgroundTasks,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_role("admin", "broker", "referrer")),
    tenant_id: str = Depends(get_tenant_id),
):
    if not LLM_ANALYSIS_ENABLED:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="LLM analysis is not configured (missing OPENAI_API_KEY)")

    application = db.query(LoanApplication).filter(LoanApplication.id == app_id, LoanApplication.tenant_id == tenant_id, LoanApplication.deleted_at.is_(None)).first()
    if not application:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Application not found")
    check_application_access(application, current_user, db=db)

    # Prevent duplicate concurrent analysis
    if application.analysis_status == AnalysisStatus.processing:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="Analysis is already in progress")

    # Validate all documents have completed OCR
    docs = db.query(Document).filter(Document.application_id == app_id).all()
    if not docs:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="No documents uploaded for this application")

    from app.models.document import OcrStatus

    incomplete = [d.original_filename for d in docs if d.ocr_status != OcrStatus.completed]
    if incomplete:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"OCR not completed for: {', '.join(incomplete)}",
        )

    # Set to pending and kick off background task
    application.analysis_status = AnalysisStatus.pending
    application.analysis_error = None
    log_activity(db, current_user.id, "analysis_triggered", "application", app_id, tenant_id=tenant_id)
    db.commit()

    from app.services.llm_analysis import run_analysis_background

    background_tasks.add_task(run_analysis_background, application_id=app_id, session_factory=SessionLocal)

    return {"status": "analysis_started", "application_id": app_id}


@router.get("/{app_id}/analysis")
def get_analysis(
    app_id: str,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_role("admin", "broker", "referrer")),
    tenant_id: str = Depends(get_tenant_id),
):
    application = db.query(LoanApplication).filter(LoanApplication.id == app_id, LoanApplication.tenant_id == tenant_id, LoanApplication.deleted_at.is_(None)).first()
    if not application:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Application not found")
    check_application_access(application, current_user, db=db)

    return {
        "analysis_status": application.analysis_status.value if application.analysis_status else None,
        "analysis_result": application.analysis_result,
        "analysis_error": application.analysis_error,
        "analyzed_at": application.analyzed_at.isoformat() if application.analyzed_at else None,
    }


@router.delete("/{app_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_application(
    app_id: str,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
    tenant_id: str = Depends(get_tenant_id),
):
    application = db.query(LoanApplication).filter(LoanApplication.id == app_id, LoanApplication.tenant_id == tenant_id, LoanApplication.deleted_at.is_(None)).first()
    if not application:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Application not found")
    check_application_access(application, current_user, db=db)
    if current_user.role == UserRole.broker:
        if application.status.value != "draft":
            raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Brokers can only delete draft applications")
    elif current_user.role != UserRole.admin:
        # Non-admin, non-broker: only own drafts (e.g. referrer cleaning up an auto-saved draft)
        if application.user_id != current_user.id or application.status.value != "draft":
            raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Only admins and brokers can delete applications")

    application.deleted_at = datetime.now(timezone.utc).replace(tzinfo=None)
    log_activity(db, current_user.id, "deleted", "application", app_id, {"loan_type": application.loan_type.value}, tenant_id=tenant_id)
    db.commit()


class ClientInviteRequest(BaseModel):
    email: str
    portal_url: str

    @field_validator("portal_url")
    @classmethod
    def validate_portal_url(cls, v: str) -> str:
        from urllib.parse import urlsplit

        from app.config import FRONTEND_URL
        allowed = urlsplit(FRONTEND_URL)
        got = urlsplit(v)
        # Exact origin match, or a subdomain of it (tenant portals live on
        # {slug}.<frontend-host>). A prefix check on the raw string would let
        # e.g. https://<frontend-host>.evil.com through.
        host_ok = got.netloc.lower() == allowed.netloc.lower() or got.netloc.lower().endswith(
            "." + allowed.netloc.lower()
        )
        if got.scheme != allowed.scheme or not host_ok:
            raise ValueError(f"portal_url must be on the configured frontend origin ({FRONTEND_URL})")
        return v


@router.post("/{app_id}/client-invite")
def send_client_invite(
    app_id: str,
    data: ClientInviteRequest,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
    tenant_id: str = Depends(get_tenant_id),
):
    application = db.query(LoanApplication).filter(
        LoanApplication.id == app_id, LoanApplication.tenant_id == tenant_id, LoanApplication.deleted_at.is_(None)
    ).first()
    if not application:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Application not found")
    check_application_access(application, current_user, db=db)
    if application.applicant_signed:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="The applicant has already signed this application")

    if application.client_invite_sent_at:
        sent_at = application.client_invite_sent_at
        if sent_at.tzinfo is None:
            sent_at = sent_at.replace(tzinfo=timezone.utc)
        if (datetime.now(timezone.utc) - sent_at).total_seconds() < 120:
            raise HTTPException(status_code=status.HTTP_429_TOO_MANY_REQUESTS, detail="Please wait at least 2 minutes before resending the invite")

    # Reuse an existing token (it may already be displayed/copied in the UI) so
    # the shared link stays valid; resending bumps sent_at, refreshing the TTL.
    token = application.client_invite_token or secrets.token_urlsafe(32)
    application.client_invite_token = token
    application.client_invite_email = data.email.strip()
    application.client_invite_sent_at = datetime.now(timezone.utc)
    application.hidden_from_client = False  # inviting releases it onto the client's portal
    log_activity(db, current_user.id, "client_invite_sent", "application", app_id, {"email": data.email.strip()}, tenant_id=tenant_id)
    db.commit()

    invite_url = f"{data.portal_url.rstrip('/')}/apply/{token}"
    applicant_name = " ".join(
        filter(None, [application.applicant_first_name, application.applicant_last_name])
    ) or "there"

    from app.services.email import _send_async
    if EMAIL_ENABLED:
        body = (
            f"Hi {applicant_name},\n\n"
            f"You have been invited to complete a loan application through Xpress Finance.\n\n"
            f"Please click the link below to fill in your details:\n\n"
            f"{invite_url}\n\n"
            f"This link is unique to you — please do not share it.\n\n"
            f"Best regards,\nXpress Finance Team"
        )
        _send_async(data.email.strip(), "Complete Your Loan Application — Xpress Finance", body)

    return {"success": True, "invite_url": invite_url}


# ---------------------------------------------------------------------------
# Commercial multi-director endpoints
# ---------------------------------------------------------------------------

_APPLICANT_FIELDS = set(LoanApplicantCreate.model_fields) - {"invite_email"}


def _load_commercial_app(app_id: str, current_user: User, db: Session, tenant_id: str) -> LoanApplication:
    application = db.query(LoanApplication).filter(
        LoanApplication.id == app_id,
        LoanApplication.tenant_id == tenant_id,
        LoanApplication.deleted_at.is_(None),
    ).first()
    if not application:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Application not found")
    check_application_access(application, current_user, db=db)
    # A company applicant has directors whatever it is borrowing for — a business
    # financing a ute is on a `vehicle` loan, not a commercial one — so the
    # applicant type opens this up alongside the commercial loan types.
    if (
        application.loan_type not in COMMERCIAL_LOAN_TYPES
        and application.applicant_type != APPLICANT_TYPE_COMPANY
    ):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Directors can only be added to commercial applications, or to one where the business is the applicant",
        )
    return application


def _build_invited_party(
    db: Session,
    application: LoanApplication,
    tenant_id: str,
    data: LoanApplicantCreate,
    *,
    application_guarantor_id: Optional[str] = None,
) -> LoanApplicant:
    """Create a LoanApplicant row with a fresh magic-link invite token.

    Caller commits. ``invite_email`` is required — a party the broker types in by
    hand is nothing but an email until they complete their own block.
    """
    invite_email = (data.invite_email or "").strip()
    if not invite_email:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="An email is required so the director/guarantor can be invited to complete their details",
        )
    applicant = LoanApplicant(
        tenant_id=tenant_id,
        application_id=application.id,
        application_guarantor_id=application_guarantor_id,
        is_primary=False,
        **{k: v for k, v in data.model_dump(exclude_none=True).items() if k in _APPLICANT_FIELDS},
    )
    _issue_invite(applicant, invite_email)
    db.add(applicant)
    return applicant


def _issue_invite(applicant: LoanApplicant, invite_email: str) -> None:
    """Stamp a party with a fresh magic-link token addressed to ``invite_email``."""
    applicant.invite_token = secrets.token_urlsafe(32)
    applicant.invite_email = invite_email
    applicant.invite_sent_at = datetime.now(timezone.utc)


def _is_signing_role(role: Optional[str]) -> bool:
    """A contact-book role that makes someone a party to the company's loans —
    one rule shared with the entity page (services/entity_parties.py)."""
    from app.services.entity_parties import is_signing_role

    return is_signing_role(role)


def _norm_person(first: Optional[str], last: Optional[str]) -> str:
    return " ".join(f"{first or ''} {last or ''}".lower().split())


def _entity_people(
    db: Session,
    tenant_id: str,
    org_id: str,
    application: LoanApplication,
    existing: list[LoanApplicant],
    include_primary: bool = True,
) -> list[dict]:
    """Everyone known to be connected to a company, for the party picker.

    1. Contacts linked to it — any role, not just "director": links made when
       a broker confirmed a client↔business pairing carry no role at all.
    2. Its trust structure: individual trustees/appointors and, for a
       corporate trustee, that company's directors.
    3. Directors on its earlier applications (the inline primary and the
       extra parties), so a company we've financed before pre-fills itself.

    Deduped by contact, then email, then name. ABN Lookup doesn't publish
    directors, so a brand-new company has none of these until they're added.
    """
    taken_ids = {a.contact_id for a in existing if a.contact_id}
    taken_emails = {(a.invite_email or a.applicant_email or "").strip().lower() for a in existing}
    taken_names = {_norm_person(a.applicant_first_name, a.applicant_last_name) for a in existing}
    if include_primary:
        if application.contact_id:
            taken_ids.add(application.contact_id)
        taken_emails.add((application.applicant_email or "").strip().lower())
        taken_names.add(_norm_person(application.applicant_first_name, application.applicant_last_name))
    taken_emails.discard("")
    taken_names.discard("")

    out: list[dict] = []
    seen_ids: set[str] = set()
    seen_emails: set[str] = set()
    seen_names: set[str] = set()

    def add(*, candidate_id: str, contact_id: Optional[str], first: Optional[str], last: Optional[str],
            email: Optional[str], phone: Optional[str], role: Optional[str], source: str,
            source_label: Optional[str], suggested: bool, details: dict) -> None:
        em = (email or "").strip().lower()
        nm = _norm_person(first, last)
        if (contact_id and contact_id in seen_ids) or (em and em in seen_emails) or (not em and nm and nm in seen_names):
            return
        if not (nm or em):
            return
        if contact_id:
            seen_ids.add(contact_id)
        if em:
            seen_emails.add(em)
        if nm:
            seen_names.add(nm)
        added = bool((contact_id and contact_id in taken_ids) or (em and em in taken_emails) or (nm and nm in taken_names))
        out.append({
            "candidate_id": candidate_id, "contact_id": contact_id, "first_name": first, "last_name": last,
            "email": email, "phone": phone, "link_role": role, "source": source, "source_label": source_label,
            "suggested": suggested and not added, "already_added": added, "details": details,
        })

    def add_contact(contact: Contact, role: Optional[str], source: str, label: Optional[str], suggested: bool) -> None:
        add(candidate_id=f"contact:{contact.id}", contact_id=contact.id, first=contact.first_name,
            last=contact.last_name, email=contact.email, phone=contact.phone, role=role, source=source,
            source_label=label, suggested=suggested, details={"contact": contact})

    links = db.query(ContactOrganization).filter(
        ContactOrganization.organization_id == org_id, ContactOrganization.tenant_id == tenant_id,
    ).all()
    # Signing roles first, so the list reads directors-down.
    for link in sorted(links, key=lambda lk: not _is_signing_role(lk.role)):
        if link.contact:
            add_contact(link.contact, link.role, "company", (link.role or "Linked contact").strip().capitalize(),
                        _is_signing_role(link.role))

    from app.models.trust_party import TrustParty
    for tp in db.query(TrustParty).filter(TrustParty.organization_id == org_id).all():
        role_label = (tp.role or "").replace("_", " ").capitalize()
        if tp.contact_id:
            contact = db.get(Contact, tp.contact_id)
            if contact and contact.tenant_id == tenant_id:
                add_contact(contact, tp.role, "trust", role_label, tp.role in ("trustee", "appointor"))
        elif tp.linked_organization_id and tp.role == "trustee":
            trustee_org = db.get(Organization, tp.linked_organization_id)
            for link in db.query(ContactOrganization).filter(
                ContactOrganization.organization_id == tp.linked_organization_id,
                ContactOrganization.tenant_id == tenant_id,
            ).all():
                if link.contact and _is_signing_role(link.role):
                    add_contact(link.contact, link.role, "trust",
                                f"Director of trustee {trustee_org.name if trustee_org else ''}".strip(), True)

    earlier = (
        db.query(LoanApplication)
        .filter(
            LoanApplication.tenant_id == tenant_id,
            LoanApplication.business_organization_id == org_id,
            LoanApplication.id != application.id,
            LoanApplication.deleted_at.is_(None),
        )
        .order_by(LoanApplication.created_at.desc())
        .limit(20)
        .all()
    )
    for prev in earlier:
        label = f"Director on an earlier application ({prev.created_at.strftime('%b %Y')})"
        if prev.contact_id and prev.contact and prev.contact.tenant_id == tenant_id:
            add_contact(prev.contact, "director", "previous_application", label, True)
        elif prev.applicant_first_name or prev.applicant_email:
            add(candidate_id=f"app:{prev.id}", contact_id=None, first=prev.applicant_first_name,
                last=prev.applicant_last_name, email=prev.applicant_email, phone=prev.applicant_mobile,
                role="director", source="previous_application", source_label=label, suggested=True,
                details={"application": prev})
        for party in db.query(LoanApplicant).filter(
            LoanApplicant.application_id == prev.id, LoanApplicant.application_guarantor_id.is_(None)
        ).all():
            plabel = f"{(party.role or 'director').capitalize()} on an earlier application ({prev.created_at.strftime('%b %Y')})"
            if party.contact_id and party.contact and party.contact.tenant_id == tenant_id:
                add_contact(party.contact, party.role, "previous_application", plabel, True)
            else:
                add(candidate_id=f"party:{party.id}", contact_id=None, first=party.applicant_first_name,
                    last=party.applicant_last_name, email=party.invite_email or party.applicant_email,
                    phone=party.applicant_mobile, role=party.role, source="previous_application",
                    source_label=plabel, suggested=True, details={"party": party})
    return out


def _party_from_details(
    tenant_id: str,
    application: LoanApplication,
    *,
    first: Optional[str],
    last: Optional[str],
    email: Optional[str],
    phone: Optional[str],
    role: str,
    application_guarantor_id: Optional[str],
) -> LoanApplicant:
    """A party for someone known only from an earlier application (no contact
    record): their name and contact details come across, the rest they fill in."""
    applicant = LoanApplicant(
        tenant_id=tenant_id,
        application_id=application.id,
        application_guarantor_id=application_guarantor_id,
        role=role,
        is_primary=False,
        applicant_first_name=first,
        applicant_last_name=last,
        applicant_email=email,
        applicant_mobile=phone,
    )
    if email:
        _issue_invite(applicant, email)
    return applicant


def _org_party_candidates(
    db: Session, tenant_id: str, org_id: str, existing: list[LoanApplicant]
) -> list[tuple[ContactOrganization, bool]]:
    """Contacts linked to a company as director/guarantor in the contact book,
    each paired with whether they are already a party on the application.

    Already-added is matched on contact_id, then on email, so a party the broker
    typed in by hand before the contact was linked isn't offered a second time.
    """
    taken_ids = {a.contact_id for a in existing if a.contact_id}
    taken_emails = {
        (a.invite_email or a.applicant_email or "").strip().lower() for a in existing
    } - {""}
    links = db.query(ContactOrganization).filter(
        ContactOrganization.organization_id == org_id,
        ContactOrganization.tenant_id == tenant_id,
    ).all()
    out: list[tuple[ContactOrganization, bool]] = []
    for link in links:
        if not _is_signing_role(link.role):
            continue
        contact = link.contact
        if not contact:
            continue
        added = contact.id in taken_ids or (contact.email or "").strip().lower() in taken_emails
        out.append((link, added))
    return out


def _party_from_contact(
    tenant_id: str,
    application: LoanApplication,
    contact,
    *,
    role: str = "director",
    application_guarantor_id: Optional[str] = None,
) -> LoanApplicant:
    """Build a party row from a contact-book record.

    Unlike a hand-typed party this one carries a real identity already, so it is
    worth having on the roster even with no email to invite — the broker adds the
    address later and sends the invite then.
    """
    applicant = LoanApplicant(
        tenant_id=tenant_id,
        application_id=application.id,
        application_guarantor_id=application_guarantor_id,
        contact_id=contact.id,
        role=role,
        is_primary=False,
        applicant_first_name=contact.first_name,
        applicant_last_name=contact.last_name,
        applicant_middle_name=contact.middle_name,
        applicant_email=contact.email,
        applicant_mobile=contact.phone,
        applicant_address=contact.address,
        applicant_suburb=contact.suburb,
        applicant_state=contact.state,
        applicant_postcode=contact.postcode,
    )
    if contact.email:
        _issue_invite(applicant, contact.email)
    return applicant


def _seed_parties_from_org(
    db: Session,
    application: LoanApplication,
    tenant_id: str,
    org_id: str,
    *,
    application_guarantor_id: Optional[str] = None,
    contact_ids: Optional[set[str]] = None,
    role: str = "director",
) -> list[LoanApplicant]:
    """Add a company's known directors to the application as parties.

    With ``contact_ids`` only those contacts are added (the broker's picks);
    without it every linked director is, which is what happens when the company
    is first attached. Caller flushes/commits and sends the invites.
    """
    # Dedupe within the scope being seeded: a person can legitimately be both a
    # director of the borrower and a signatory of a corporate guarantor, and owes
    # a separate signature in each capacity.
    existing = db.query(LoanApplicant).filter(
        LoanApplicant.application_id == application.id,
        LoanApplicant.application_guarantor_id.is_(None)
        if application_guarantor_id is None
        else LoanApplicant.application_guarantor_id == application_guarantor_id,
    ).all()
    seeded: list[LoanApplicant] = []
    for link, already_added in _org_party_candidates(db, tenant_id, org_id, existing):
        if already_added:
            continue
        if contact_ids is not None and link.contact_id not in contact_ids:
            continue
        applicant = _party_from_contact(
            tenant_id,
            application,
            link.contact,
            role=role,
            application_guarantor_id=application_guarantor_id,
        )
        db.add(applicant)
        seeded.append(applicant)
    return seeded


def _send_party_invite(applicant: LoanApplicant, company_name: Optional[str]) -> None:
    """Email a party the magic-link to self-complete their block."""
    if not (EMAIL_ENABLED and applicant.invite_token and applicant.invite_email):
        return
    from app.services.email import _send_async
    company = company_name or "your company"
    party_label = "guarantor" if applicant.role == "guarantor" else "director"
    invite_url = f"{FRONTEND_URL.rstrip('/')}/apply/{applicant.invite_token}"
    body = (
        f"Hi,\n\n"
        f"You have been invited as a {party_label} to complete your part of a commercial "
        f"loan application for {company} through Xpress Finance.\n\n"
        f"Please click the link below to fill in your details:\n\n"
        f"{invite_url}\n\n"
        f"This link is unique to you — please do not share it.\n\n"
        f"Best regards,\nXpress Finance Team"
    )
    subject = f"Complete Your {party_label.capitalize()} Details — Xpress Finance"
    _send_async(applicant.invite_email, subject, body)


@router.post("/{app_id}/directors", response_model=LoanApplicantOut, status_code=status.HTTP_201_CREATED)
def add_director(
    app_id: str,
    data: LoanApplicantCreate,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
    tenant_id: str = Depends(get_tenant_id),
):
    """Add a direct individual director/guarantor to a commercial application.

    Every party is emailed a magic-link invite to self-complete their own block,
    so ``invite_email`` is required.
    """
    application = _load_commercial_app(app_id, current_user, db, tenant_id)
    applicant = _build_invited_party(db, application, tenant_id, data)
    log_activity(db, current_user.id, "director_added", "application", app_id,
                 {"role": applicant.role, "invited": True}, tenant_id=tenant_id)
    db.commit()
    db.refresh(applicant)
    _send_party_invite(applicant, application.business_name)
    # Transient attr: surfaces the copyable link on this response only
    applicant.invite_url = f"{FRONTEND_URL.rstrip('/')}/apply/{applicant.invite_token}"
    return applicant


@router.delete("/{app_id}/directors/{applicant_id}", status_code=status.HTTP_204_NO_CONTENT)
def remove_director(
    app_id: str,
    applicant_id: str,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
    tenant_id: str = Depends(get_tenant_id),
):
    application = _load_commercial_app(app_id, current_user, db, tenant_id)
    applicant = db.query(LoanApplicant).filter(
        LoanApplicant.id == applicant_id,
        LoanApplicant.application_id == application.id,
    ).first()
    if not applicant:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Director not found")
    db.delete(applicant)
    log_activity(db, current_user.id, "director_removed", "application", app_id, tenant_id=tenant_id)
    db.commit()
    return None


def _party_scope_org_id(
    application: LoanApplication, guarantor_id: Optional[str], db: Session
) -> tuple[Optional[str], Optional[str]]:
    """Resolve which company a party add is scoped to: the borrowing entity, or a
    corporate guarantor's company. Returns (organization_id, guarantor_id)."""
    if guarantor_id:
        guarantor = _load_guarantor(application, guarantor_id, db)
        return guarantor.organization_id, guarantor.id
    return application.business_organization_id, None


@router.get("/{app_id}/company-directors", response_model=list[CompanyDirectorCandidate])
def list_company_directors(
    app_id: str,
    guarantor_id: Optional[str] = Query(None),
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
    tenant_id: str = Depends(get_tenant_id),
):
    """The company's directors from the contact book, for adding as parties.

    Scoped to the borrowing entity by default, or to a corporate guarantor's own
    company with ``guarantor_id``. Returns people already on the application too,
    flagged, so the picker can show them greyed out rather than silently short.
    """
    application = _load_commercial_app(app_id, current_user, db, tenant_id)
    org_id, scoped_guarantor_id = _party_scope_org_id(application, guarantor_id, db)
    if not org_id:
        return []
    existing = db.query(LoanApplicant).filter(
        LoanApplicant.application_id == application.id,
        LoanApplicant.application_guarantor_id.is_(None)
        if scoped_guarantor_id is None
        else LoanApplicant.application_guarantor_id == scoped_guarantor_id,
    ).all()
    people = _entity_people(db, tenant_id, org_id, application, existing,
                            include_primary=scoped_guarantor_id is None)
    return [CompanyDirectorCandidate(**{k: v for k, v in p.items() if k != "details"}) for p in people]


@router.post("/{app_id}/directors/from-company", response_model=list[LoanApplicantOut])
def add_directors_from_company(
    app_id: str,
    data: AddCompanyDirectorsRequest,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
    tenant_id: str = Depends(get_tenant_id),
):
    """Add the selected contacts of the company as parties on the application.

    Their details come across from the contact book, so unlike a hand-typed party
    they are worth keeping even without an email — those with one are invited now,
    the rest are added uninvited for the broker to chase.
    """
    application = _load_commercial_app(app_id, current_user, db, tenant_id)
    org_id, scoped_guarantor_id = _party_scope_org_id(application, data.guarantor_id, db)
    if not org_id:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="This application has no company to take directors from",
        )
    wanted = set(data.candidate_ids) | {f"contact:{cid}" for cid in data.contact_ids}
    if not wanted:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Choose who to add")
    existing = db.query(LoanApplicant).filter(
        LoanApplicant.application_id == application.id,
        LoanApplicant.application_guarantor_id.is_(None)
        if scoped_guarantor_id is None
        else LoanApplicant.application_guarantor_id == scoped_guarantor_id,
    ).all()
    added: list[LoanApplicant] = []
    # Re-derived from the company, never trusted from the client: only people
    # actually connected to this company can be pulled on.
    for person in _entity_people(db, tenant_id, org_id, application, existing,
                                 include_primary=scoped_guarantor_id is None):
        if person["candidate_id"] not in wanted or person["already_added"]:
            continue
        details = person["details"]
        if "contact" in details:
            party = _party_from_contact(tenant_id, application, details["contact"], role=data.role,
                                        application_guarantor_id=scoped_guarantor_id)
        else:
            party = _party_from_details(
                tenant_id, application, first=person["first_name"], last=person["last_name"],
                email=person["email"], phone=person["phone"], role=data.role,
                application_guarantor_id=scoped_guarantor_id,
            )
        db.add(party)
        added.append(party)
    if not added:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Those directors are already on the application",
        )
    log_activity(db, current_user.id, "directors_added_from_company", "application", app_id,
                 {"organization_id": org_id, "count": len(added),
                  "guarantor_id": scoped_guarantor_id}, tenant_id=tenant_id)
    db.commit()

    company_name = application.business_name
    if scoped_guarantor_id:
        guarantor = _load_guarantor(application, scoped_guarantor_id, db)
        company_name = guarantor.organization.name if guarantor.organization else company_name
    for party in added:
        db.refresh(party)
        if party.invite_token:
            _send_party_invite(party, company_name)
            party.invite_url = f"{FRONTEND_URL.rstrip('/')}/apply/{party.invite_token}"
    return added


@router.post("/{app_id}/directors/{applicant_id}/invite", response_model=LoanApplicantOut)
def invite_party(
    app_id: str,
    applicant_id: str,
    data: PartyInviteRequest,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
    tenant_id: str = Depends(get_tenant_id),
):
    """Send (or resend) a party's invite, setting the email it goes to.

    This is how a director pulled from the contact book without an email address
    eventually gets one. Re-issuing the token invalidates any earlier link.
    """
    application = _load_commercial_app(app_id, current_user, db, tenant_id)
    applicant = db.query(LoanApplicant).filter(
        LoanApplicant.id == applicant_id,
        LoanApplicant.application_id == application.id,
    ).first()
    if not applicant:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Party not found")
    email = data.invite_email.strip()
    if not email:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="An email is required")
    _issue_invite(applicant, email)
    if not applicant.applicant_email:
        applicant.applicant_email = email
    log_activity(db, current_user.id, "party_invited", "application", app_id,
                 {"applicant_id": applicant.id}, tenant_id=tenant_id)
    db.commit()
    db.refresh(applicant)

    company_name = application.business_name
    if applicant.application_guarantor_id:
        guarantor = _load_guarantor(application, applicant.application_guarantor_id, db)
        company_name = guarantor.organization.name if guarantor.organization else company_name
    _send_party_invite(applicant, company_name)
    applicant.invite_url = f"{FRONTEND_URL.rstrip('/')}/apply/{applicant.invite_token}"
    return applicant


class ApplicationClientRequest(BaseModel):
    """The CRM contact chosen as this application's client."""

    contact_id: str


#: Application columns filled from the chosen contact, mapped from its own.
#: Only blanks are filled — what the form already says about this person is
#: what the broker typed for *this* deal, and the contact record may be stale.
_CLIENT_PREFILL = (
    ("applicant_first_name", "first_name"),
    ("applicant_last_name", "last_name"),
    ("applicant_middle_name", "middle_name"),
    ("applicant_email", "email"),
    ("applicant_mobile", "phone"),
    ("applicant_dob", "date_of_birth"),
    ("applicant_address", "address"),
    ("applicant_suburb", "suburb"),
    ("applicant_state", "state"),
    ("applicant_postcode", "postcode"),
)


@router.post("/{app_id}/client", response_model=LoanApplicationOut)
def set_application_client(
    app_id: str,
    data: ApplicationClientRequest,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_role("admin", "broker")),
    tenant_id: str = Depends(get_tenant_id),
):
    """Name an existing CRM contact as this application's client.

    Without this the client is only ever identified by a typed email address, so
    one typo mints a second person for the same human. Choosing them here also
    gives the application a CRM identity, which is what the client↔business link
    prompt and the contact's own application history hang off.
    """
    application = db.query(LoanApplication).filter(
        LoanApplication.id == app_id,
        LoanApplication.tenant_id == tenant_id,
        LoanApplication.deleted_at.is_(None),
    ).first()
    if not application:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Application not found")
    check_application_access(application, current_user, db=db)

    contact = db.query(Contact).filter(
        Contact.id == data.contact_id, Contact.tenant_id == tenant_id
    ).first()
    if not contact:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Client not found")

    changed = application.contact_id != contact.id
    application.contact_id = contact.id
    filled = []
    for app_field, contact_field in _CLIENT_PREFILL:
        if not getattr(application, app_field, None):
            value = getattr(contact, contact_field, None)
            if value:
                setattr(application, app_field, value)
                filled.append(app_field)

    # A different client against the same business is a new question.
    if changed:
        application.business_link_declined = False

    log_activity(db, current_user.id, "client_linked", "application", app_id,
                 {"contact_id": contact.id, "prefilled": filled}, tenant_id=tenant_id)
    db.commit()
    db.refresh(application, attribute_names=["user"])
    return _app_with_user(application, db, viewer=current_user)


class BusinessLinkRequest(BaseModel):
    """The broker's answer to "is this client part of this business?"."""

    link: bool
    # How the person stands in the business. Directors and guarantors are the
    # roles that later seed onto applications, so getting this right matters.
    role: Optional[str] = None


@router.post("/{app_id}/business-link", response_model=LoanApplicationOut)
def confirm_business_link(
    app_id: str,
    data: BusinessLinkRequest,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_role("admin", "broker")),
    tenant_id: str = Depends(get_tenant_id),
):
    """Record whether this application's client really is part of its business.

    An application pairing the two is not proof of it — a mistyped ABN or a
    company matched on a name collision pairs them just as readily — and the link
    is a CRM fact that outlives this application: it seeds directors onto other
    applications and can put a person's name on another company's tax invoice. So
    it is created only here, on the broker's say-so. Declining is remembered so
    the prompt doesn't return on every save.
    """
    application = db.query(LoanApplication).filter(
        LoanApplication.id == app_id,
        LoanApplication.tenant_id == tenant_id,
        LoanApplication.deleted_at.is_(None),
    ).first()
    if not application:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Application not found")
    check_application_access(application, current_user, db=db)

    if not (application.contact_id and application.business_organization_id):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="This application doesn't pair a client with a business",
        )

    if data.link:
        ensure_contact_organization_link(
            db, tenant_id, application.contact_id, application.business_organization_id, role=data.role,
        )
        application.business_link_declined = False
    else:
        application.business_link_declined = True

    log_activity(db, current_user.id, "business_link_confirmed" if data.link else "business_link_declined",
                 "application", app_id,
                 {"contact_id": application.contact_id,
                  "organization_id": application.business_organization_id,
                  "role": data.role}, tenant_id=tenant_id)
    db.commit()
    db.refresh(application, attribute_names=["user"])
    return _app_with_user(application, db, viewer=current_user)


class ReconcileRequest(BaseModel):
    note: Optional[str] = None


@router.post("/{app_id}/reconcile", response_model=LoanApplicationOut)
def reconcile_application(
    app_id: str,
    data: ReconcileRequest,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
    tenant_id: str = Depends(get_tenant_id),
):
    """Broker resolves a flagged application: accept the divergent director(s) as-is.

    To split a director into a separate application instead, remove them with the
    DELETE endpoint and create a new application.
    """
    application = _load_commercial_app(app_id, current_user, db, tenant_id)
    application.needs_reconciliation = False
    application.reconciliation_note = data.note
    log_activity(db, current_user.id, "application_reconciled", "application", app_id,
                 {"note": data.note}, tenant_id=tenant_id)
    db.commit()
    db.refresh(application)
    return _app_with_user(application, db, viewer=current_user)


# ---------------------------------------------------------------------------
# Corporate guarantor endpoints (a company guaranteeing a commercial loan)
# ---------------------------------------------------------------------------

def _load_guarantor(
    application: LoanApplication, guarantor_id: str, db: Session
) -> ApplicationGuarantor:
    guarantor = db.query(ApplicationGuarantor).filter(
        ApplicationGuarantor.id == guarantor_id,
        ApplicationGuarantor.application_id == application.id,
    ).first()
    if not guarantor:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Corporate guarantor not found")
    return guarantor


@router.post("/{app_id}/guarantors", response_model=CorporateGuarantorOut, status_code=status.HTTP_201_CREATED)
def add_corporate_guarantor(
    app_id: str,
    data: CorporateGuarantorCreate,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
    tenant_id: str = Depends(get_tenant_id),
):
    """Attach a company as a guarantor. Its known directors (from the contact book)
    are seeded as signatories and invited to sign; more can be added afterwards."""
    application = _load_commercial_app(app_id, current_user, db, tenant_id)

    org = find_or_create_organization_by_abn(db, tenant_id, data.business_abn, data.business_name)
    if not org:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="A business name or ABN is required to add a corporate guarantor",
        )
    if org.id == application.business_organization_id:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="The borrowing company cannot guarantee its own loan",
        )
    existing = db.query(ApplicationGuarantor).filter(
        ApplicationGuarantor.application_id == application.id,
        ApplicationGuarantor.organization_id == org.id,
    ).first()
    if existing:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="That company is already a guarantor on this application",
        )

    guarantor = ApplicationGuarantor(
        tenant_id=tenant_id, application_id=application.id, organization_id=org.id
    )
    db.add(guarantor)
    db.flush()  # need guarantor.id for the seeded signatories

    # Seed signatories from the guarantor company's known directors. Those with an
    # email are invited straight away; the rest join the roster uninvited so the
    # broker can see who is still missing an address.
    seeded = _seed_parties_from_org(
        db, application, tenant_id, org.id, application_guarantor_id=guarantor.id
    )

    log_activity(db, current_user.id, "guarantor_added", "application", app_id,
                 {"organization_id": org.id, "seeded_signatories": len(seeded)}, tenant_id=tenant_id)
    db.commit()
    db.refresh(guarantor)
    result = guarantor_dict(guarantor)
    seeded_urls = {}
    for s in seeded:
        if not s.invite_token:
            continue  # no email on the contact — nothing to send or link to yet
        _send_party_invite(s, org.name)
        seeded_urls[s.id] = f"{FRONTEND_URL.rstrip('/')}/apply/{s.invite_token}"
    for sig in result["signatories"]:
        if sig["id"] in seeded_urls:
            sig["invite_url"] = seeded_urls[sig["id"]]
    return result


@router.post(
    "/{app_id}/guarantors/{guarantor_id}/signatories",
    response_model=LoanApplicantOut,
    status_code=status.HTTP_201_CREATED,
)
def add_guarantor_signatory(
    app_id: str,
    guarantor_id: str,
    data: LoanApplicantCreate,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
    tenant_id: str = Depends(get_tenant_id),
):
    """Add a director of the guarantor company who must sign the guarantee."""
    application = _load_commercial_app(app_id, current_user, db, tenant_id)
    guarantor = _load_guarantor(application, guarantor_id, db)
    applicant = _build_invited_party(
        db, application, tenant_id, data, application_guarantor_id=guarantor.id
    )
    applicant.role = "director"  # signatories of a corporate guarantor are its directors
    log_activity(db, current_user.id, "guarantor_signatory_added", "application", app_id,
                 {"guarantor_id": guarantor.id}, tenant_id=tenant_id)
    db.commit()
    db.refresh(applicant)
    company_name = guarantor.organization.name if guarantor.organization else application.business_name
    _send_party_invite(applicant, company_name)
    applicant.invite_url = f"{FRONTEND_URL.rstrip('/')}/apply/{applicant.invite_token}"
    return applicant


@router.delete("/{app_id}/guarantors/{guarantor_id}", status_code=status.HTTP_204_NO_CONTENT)
def remove_corporate_guarantor(
    app_id: str,
    guarantor_id: str,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
    tenant_id: str = Depends(get_tenant_id),
):
    application = _load_commercial_app(app_id, current_user, db, tenant_id)
    guarantor = _load_guarantor(application, guarantor_id, db)
    db.delete(guarantor)  # cascades signatory rows
    log_activity(db, current_user.id, "guarantor_removed", "application", app_id,
                 {"guarantor_id": guarantor_id}, tenant_id=tenant_id)
    db.commit()
    return None
