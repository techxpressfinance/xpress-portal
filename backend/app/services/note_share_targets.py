"""Who a loan note may be shared with: the contacts and entities related to the loan.

Each target is a record (a ``Contact`` or an ``Organization``) with the ways it
relates to the loan, grouped for the share picker:

- ``borrower``: the borrowing entity, and the main applicant or deal contact.
- ``individuals``: directors/co-applicants (``LoanApplicant``) and people
  linked to a borrowing or guaranteeing entity (``ContactOrganization``).
- ``trust``: for a trust that borrows or guarantees, the linked parties of its
  structure (trustee companies and individuals, beneficiaries, appointor,
  settlor, beneficial owners). Name-only parties have no record to hold a note.
- ``guarantors``: guaranteeing companies (``ApplicationGuarantor``), individual
  guarantors, and the signatories of a guaranteeing company.

Sharing is checked against this list, so a note can never be put onto a record
that has nothing to do with the loan.
"""
from __future__ import annotations

from dataclasses import dataclass, field

from sqlalchemy.orm import Session

from app.models.contact import Contact, ContactOrganization, Organization
from app.models.loan_applicant import ApplicationGuarantor, LoanApplicant
from app.models.loan_application import LoanApplication
from app.models.trust_party import TrustParty

GROUP_ORDER = ("borrower", "trust", "guarantors", "individuals")

_TRUST_ROLE_LABELS = {
    "settlor": "Settlor",
    "appointor": "Appointor",
    "trustee": "Trustee",
    "beneficiary": "Beneficiary",
    "beneficial_owner": "Beneficial owner",
}


@dataclass
class ShareTarget:
    type: str  # "contact" | "organization"
    id: str
    group: str
    roles: list[str] = field(default_factory=list)
    name: str = ""

    @property
    def key(self) -> tuple[str, str]:
        return (self.type, self.id)

    @property
    def label(self) -> str:
        return ", ".join(self.roles)


class _Collector:
    def __init__(self) -> None:
        self.targets: dict[tuple[str, str], ShareTarget] = {}

    def add(self, kind: str, record_id: str | None, group: str, role: str) -> None:
        if not record_id:
            return
        target = self.targets.get((kind, record_id))
        if target is None:
            target = self.targets[(kind, record_id)] = ShareTarget(type=kind, id=record_id, group=group)
        elif GROUP_ORDER.index(group) < GROUP_ORDER.index(target.group):
            # A record that is both (say) the borrower and a guarantor sits in
            # the earlier group and lists both roles.
            target.group = group
        if role not in target.roles:
            target.roles.append(role)


def _person_role(party: LoanApplicant) -> str:
    return (party.role or "director").replace("_", " ").capitalize()


def share_targets(db: Session, app: LoanApplication) -> list[ShareTarget]:
    """Every contact and entity related to ``app``, in picker order."""
    tenant_id = app.tenant_id
    c = _Collector()

    if app.business_organization_id:
        c.add("organization", app.business_organization_id, "borrower", "Borrowing entity")
    if app.contact_id:
        c.add("contact", app.contact_id, "borrower", "Deal contact" if app.applicant_type == "company" else "Main applicant")

    guarantors = db.query(ApplicationGuarantor).filter(ApplicationGuarantor.application_id == app.id).all()
    for g in guarantors:
        c.add("organization", g.organization_id, "guarantors", "Guarantor (company)")

    for party in db.query(LoanApplicant).filter(LoanApplicant.application_id == app.id):
        if party.application_guarantor_id:
            c.add("contact", party.contact_id, "guarantors", "Guarantor signatory")
        elif (party.role or "") == "guarantor":
            c.add("contact", party.contact_id, "guarantors", "Guarantor")
        else:
            c.add("contact", party.contact_id, "individuals", _person_role(party))

    # The entities on the loan whose own people and structure count too.
    entity_ids = {i for i in [app.business_organization_id, *(g.organization_id for g in guarantors)] if i}
    if entity_ids:
        entity_names = dict(
            db.query(Organization.id, Organization.name).filter(
                Organization.id.in_(entity_ids), Organization.tenant_id == tenant_id
            )
        )
        for link in db.query(ContactOrganization).filter(
            ContactOrganization.organization_id.in_(entity_ids), ContactOrganization.tenant_id == tenant_id
        ):
            role = (link.role or "linked").replace("_", " ").capitalize()
            c.add("contact", link.contact_id, "individuals", f"{role} of {entity_names.get(link.organization_id, 'entity')}")

        trusts = dict(
            db.query(Organization.id, Organization.name).filter(
                Organization.id.in_(entity_ids), Organization.tenant_id == tenant_id, Organization.entity_type == "trust"
            )
        )
        if trusts:
            several = len(trusts) > 1
            for party in db.query(TrustParty).filter(TrustParty.organization_id.in_(trusts)):
                role = _TRUST_ROLE_LABELS.get(party.role, party.role.replace("_", " ").capitalize())
                if party.linked_organization_id:
                    role += " (company)" if party.party_kind == "company" else f" ({party.party_kind})"
                if several:
                    role += f" of {trusts[party.organization_id]}"
                if party.linked_organization_id:
                    c.add("organization", party.linked_organization_id, "trust", role)
                elif party.contact_id:
                    c.add("contact", party.contact_id, "trust", role)

    _fill_names(db, c.targets, tenant_id)
    # Records that no longer exist (or sit in another tenant) are not offered.
    targets = [t for t in c.targets.values() if t.name]
    return sorted(targets, key=lambda t: (GROUP_ORDER.index(t.group), t.name.lower()))


def _fill_names(db: Session, targets: dict[tuple[str, str], ShareTarget], tenant_id: str | None) -> None:
    contact_ids = [i for (k, i) in targets if k == "contact"]
    org_ids = [i for (k, i) in targets if k == "organization"]
    if contact_ids:
        for contact in db.query(Contact).filter(Contact.id.in_(contact_ids), Contact.tenant_id == tenant_id):
            targets[("contact", contact.id)].name = record_name("contact", contact)
    if org_ids:
        for org_id, name in db.query(Organization.id, Organization.name).filter(
            Organization.id.in_(org_ids), Organization.tenant_id == tenant_id
        ):
            targets[("organization", org_id)].name = name or "Unnamed entity"


def record_name(kind: str, record: Contact | Organization | None) -> str:
    if record is None:
        return ""
    if kind == "organization":
        return record.name or "Unnamed entity"
    return " ".join(p for p in (record.first_name, record.last_name) if p) or "Unnamed contact"
