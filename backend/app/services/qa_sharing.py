"""Which loans and records a lender's question and our answer apply to.

A Lender Q&A note belongs to its application. The desk can take it further:

- **Mark it for the applicant.** It is then about them, not the one loan, and
  shows on every application of theirs.
- **Share it with a related entity**, and it shows on that entity's
  applications too. Only an entity with a director or guarantor in common with
  the applicant can be chosen, or one of those directors and guarantors.

Both are ``ApplicationNoteShare`` rows: marking a note is sharing it with the
applicant's own record. Nothing here leaves the team.
"""
from __future__ import annotations

from collections import defaultdict
from collections.abc import Iterable
from typing import Optional

from sqlalchemy import and_, or_
from sqlalchemy.orm import Session

from app.models.application_note import ApplicationNote
from app.models.application_note_share import ApplicationNoteShare
from app.models.contact import ContactOrganization
from app.models.lending_guarantor import LendingGuarantor
from app.models.lending_history_entry import LendingHistoryEntry
from app.models.loan_applicant import ApplicationGuarantor, LoanApplicant
from app.models.loan_application import APPLICANT_TYPE_COMPANY, LoanApplication
from app.models.trust_party import TrustParty
from app.services.client_alerts import subject_for
from app.services.note_share_targets import ShareTarget, fill_names
from app.services.org_chart import DEAD_STATUSES

Key = tuple[str, str]  # ("contact" | "organization", id)
Ties = dict[str, dict[Key, set[str]]]  # entity id → its directors and guarantors

APPLICANT_LABEL = "Applicant"


def applicant_record(db: Session, app: LoanApplication) -> Optional[Key]:
    """The applicant's own record: the entity, or the person. None when the
    application isn't linked to one yet."""
    column, record_id = subject_for(db, app)
    if app.applicant_type == APPLICANT_TYPE_COMPANY:
        # A company with no record yet: its deal contact is not the applicant.
        return ("organization", record_id) if column == "organization_id" else None
    return ("contact", record_id) if column == "contact_id" else None


def share_key(share: ApplicationNoteShare) -> Key:
    return ("contact", share.contact_id) if share.contact_id else ("organization", share.organization_id)


def _live(tenant_id: str, app_id: str):
    """Applications whose parties count: not deleted, rejected or not
    proceeding — and always the one being worked on."""
    return and_(
        LoanApplication.tenant_id == tenant_id, LoanApplication.deleted_at.is_(None),
        or_(LoanApplication.status.notin_(DEAD_STATUSES), LoanApplication.id == app_id),
    )


def _ties(db: Session, tenant_id: str, app_id: str, *, orgs: Optional[Iterable[str]] = None,
          parties: Optional[Iterable[Key]] = None, trusts: bool = True) -> Ties:
    """Directors and guarantors of these entities, or — given ``parties`` — the
    entities those people and companies are directors or guarantors of."""
    orgs = None if orgs is None else list(orgs)
    people = [i for k, i in parties or () if k == "contact"]
    companies = [i for k, i in parties or () if k == "organization"]
    out: Ties = defaultdict(lambda: defaultdict(set))

    def pick(query, org_column, party_column, ids):
        return query.filter(org_column.in_(orgs) if orgs is not None else party_column.in_(ids), org_column.isnot(None),
                            party_column.isnot(None))

    # On the entity's record. One person can hold several roles ("Director, Shareholder").
    other_role: set[tuple[str, str]] = set()
    for link in pick(db.query(ContactOrganization).filter(ContactOrganization.tenant_id == tenant_id),
                     ContactOrganization.organization_id, ContactOrganization.contact_id, people):
        roles = {r for r in ("director", "guarantor") if r in (link.role or "").lower()}
        if roles:
            out[link.organization_id][("contact", link.contact_id)] |= roles
        else:
            other_role.add((link.organization_id, link.contact_id))

    live, company = _live(tenant_id, app_id), LoanApplication.applicant_type == APPLICANT_TYPE_COMPANY
    borrower = LoanApplication.business_organization_id
    # On its applications: directors, personal guarantors, and those signing for a guaranteeing company.
    for contact_id, role, signs_for, org_id in pick(
        db.query(LoanApplicant.contact_id, LoanApplicant.role, LoanApplicant.application_guarantor_id, borrower)
        .join(LoanApplication, LoanApplication.id == LoanApplicant.application_id).filter(live, company),
        borrower, LoanApplicant.contact_id, people,
    ):
        out[org_id][("contact", contact_id)].add("guarantor" if signs_for or role == "guarantor" else "director")
    # The main director is typed on the application itself.
    for contact_id, org_id in pick(
        db.query(LoanApplication.contact_id, borrower).filter(live, company, LoanApplication.applicant_first_name.isnot(None)),
        borrower, LoanApplication.contact_id, people,
    ):
        if (org_id, contact_id) not in other_role:
            out[org_id][("contact", contact_id)].add("director")
    # A guaranteeing company's signatories are its directors.
    for contact_id, org_id in pick(
        db.query(LoanApplicant.contact_id, ApplicationGuarantor.organization_id)
        .join(ApplicationGuarantor, ApplicationGuarantor.id == LoanApplicant.application_guarantor_id)
        .join(LoanApplication, LoanApplication.id == ApplicationGuarantor.application_id).filter(live),
        ApplicationGuarantor.organization_id, LoanApplicant.contact_id, people,
    ):
        out[org_id][("contact", contact_id)].add("director")
    for guarantor_id, org_id in pick(
        db.query(ApplicationGuarantor.organization_id, borrower)
        .join(LoanApplication, LoanApplication.id == ApplicationGuarantor.application_id).filter(live, company),
        borrower, ApplicationGuarantor.organization_id, companies,
    ):
        out[org_id][("organization", guarantor_id)].add("guarantor")
    # On its running commitments.
    for contact_id, org_id in pick(
        db.query(LendingGuarantor.contact_id, LendingHistoryEntry.organization_id)
        .join(LendingHistoryEntry, LendingHistoryEntry.id == LendingGuarantor.entry_id)
        .filter(LendingHistoryEntry.tenant_id == tenant_id, LendingHistoryEntry.closure_status.is_(None)),
        LendingHistoryEntry.organization_id, LendingGuarantor.contact_id, people,
    ):
        out[org_id][("contact", contact_id)].add("guarantor")

    if trusts:
        # A trust acts through its trustee company, so that company's directors are its directors.
        trustee = db.query(TrustParty.organization_id, TrustParty.linked_organization_id).filter(
            TrustParty.role == "trustee", TrustParty.linked_organization_id.isnot(None))
        if orgs is not None:
            pairs = trustee.filter(TrustParty.organization_id.in_(orgs)).all()
            of_trustee = _ties(db, tenant_id, app_id, orgs={t for _, t in pairs}, trusts=False) if pairs else {}
        else:
            pairs = trustee.filter(TrustParty.linked_organization_id.in_(list(out))).all()
            of_trustee = {t: dict(out[t]) for _, t in pairs}
        for trust_id, trustee_id in pairs:
            for key, roles in of_trustee.get(trustee_id, {}).items():
                if "director" in roles:
                    out[trust_id][key].add("director")
    return out


def _ties_of_person(db: Session, tenant_id: str, app_id: str, contact_id: str) -> dict[Key, set[str]]:
    """An individual applicant, and whoever guarantees their loans."""
    out: dict[Key, set[str]] = defaultdict(set)
    out[("contact", contact_id)].add("applicant")
    theirs = and_(_live(tenant_id, app_id), LoanApplication.contact_id == contact_id,
                  LoanApplication.applicant_type != APPLICANT_TYPE_COMPANY)
    for (party_id,) in db.query(LoanApplicant.contact_id).join(LoanApplication, LoanApplication.id == LoanApplicant.application_id).filter(
        theirs, LoanApplicant.contact_id.isnot(None),
        or_(LoanApplicant.role == "guarantor", LoanApplicant.application_guarantor_id.isnot(None)),
    ):
        out[("contact", party_id)].add("guarantor")
    for (org_id,) in db.query(ApplicationGuarantor.organization_id).join(
        LoanApplication, LoanApplication.id == ApplicationGuarantor.application_id).filter(theirs):
        out[("organization", org_id)].add("guarantor")
    for (party_id,) in db.query(LendingGuarantor.contact_id).join(LendingHistoryEntry, LendingHistoryEntry.id == LendingGuarantor.entry_id).filter(
        LendingHistoryEntry.tenant_id == tenant_id, LendingHistoryEntry.contact_id == contact_id, LendingHistoryEntry.closure_status.is_(None),
    ):
        out[("contact", party_id)].add("guarantor")
    return out


def _said(roles: set[str]) -> str:
    return " and ".join(r for r in ("director", "guarantor") if r in roles)


def qa_share_targets(db: Session, app: LoanApplication) -> list[ShareTarget]:
    """Who a Lender Q&A on this application may be shared with: entities with a
    director or guarantor in common with the applicant, then the applicant's
    directors and guarantors themselves."""
    applicant = applicant_record(db, app)
    if applicant is None:
        return []
    kind, record_id = applicant
    shared = _ties(db, app.tenant_id, app.id, orgs=[record_id])[record_id] if kind == "organization" \
        else _ties_of_person(db, app.tenant_id, app.id, record_id)
    if not shared:
        return []
    entities = _ties(db, app.tenant_id, app.id, parties=shared)

    people = {key: ShareTarget(type=key[0], id=key[1], group="people", roles=[_said(roles).capitalize()])
              for key, roles in shared.items() if key != applicant}
    related = {("organization", org_id): ShareTarget(type="organization", id=org_id, group="related")
               for org_id in entities if ("organization", org_id) not in people and ("organization", org_id) != applicant}
    names = {key: ShareTarget(type=key[0], id=key[1], group="people") for key in shared}
    fill_names(db, {**people, **related}, app.tenant_id)
    fill_names(db, names, app.tenant_id)
    for (_, org_id), target in related.items():
        common = sorted(f"{names[key].name} ({_said(roles)})" for key, roles in entities[org_id].items() if key in names and names[key].name)
        target.roles = ["In common: " + ", ".join(common)] if common else []
    offered = [t for t in related.values() if t.name and t.roles] + [t for t in people.values() if t.name]
    return sorted(offered, key=lambda t: (t.group != "related", t.name.lower()))


def notes_about(db: Session, tenant_id: str, record: Key) -> list[tuple[ApplicationNoteShare, ApplicationNote, LoanApplication]]:
    """Every loan note put onto this record, newest first. Personal notes and
    deleted applications are left out."""
    kind, record_id = record
    column = ApplicationNoteShare.contact_id if kind == "contact" else ApplicationNoteShare.organization_id
    rows = (
        db.query(ApplicationNoteShare, ApplicationNote, LoanApplication)
        .join(ApplicationNote, ApplicationNote.id == ApplicationNoteShare.note_id)
        .join(LoanApplication, LoanApplication.id == ApplicationNote.application_id)
        .filter(
            column == record_id,
            ApplicationNoteShare.tenant_id == tenant_id,
            LoanApplication.tenant_id == tenant_id,
            LoanApplication.deleted_at.is_(None),
        )
        .order_by(ApplicationNote.created_at.desc())
        .all()
    )
    return [r for r in rows if "personal" not in r[1].visibility.split(",")]
