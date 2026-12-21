"""Org charts: how a loan is structured, and what a person guarantees.

``application_structure`` draws one loan: the borrower (a person, or an entity
with its people and — for a trust — its trustee, appointor, settlor and
beneficiaries) and its guarantors (individuals, and guaranteeing companies or
trusts with their signatories and structure).

``guarantee_exposure`` draws one person: every entity they're linked to and how,
and under each borrower the loans they guarantee — ours (from the application,
with the schedule line's figures once settled) and loans held elsewhere that the
desk records them as guaranteeing (``LendingGuarantor``).

Both read only; nothing here writes.
"""
from __future__ import annotations

from collections import defaultdict
from collections.abc import Iterable
from datetime import date

from sqlalchemy import or_
from sqlalchemy.orm import Session

from app.models.contact import Contact, ContactOrganization, Organization
from app.models.lending_guarantor import LendingGuarantor
from app.models.lending_history_entry import LendingHistoryEntry
from app.models.loan_applicant import ApplicationGuarantor, LoanApplicant
from app.models.loan_application import (
    APPLICANT_TYPE_COMPANY,
    ApplicationStatus,
    LoanApplication,
)
from app.models.trust_party import TrustParty
from app.services.commitment_schedule import _add_months, prefill_from_application
from app.services.lending_guarantors import contact_name

ENTITY_TYPE_LABELS = {
    "trust": "Trust",
    "trustee": "Trustee company",
    "company": "Company",
    "partnership": "Partnership",
    "sole_trader": "Sole trader",
}
TRUST_ROLE_LABELS = {
    "settlor": "Settlor",
    "appointor": "Appointor",
    "trustee": "Trustee",
    "beneficiary": "Beneficiary",
    "beneficial_owner": "Beneficial owner",
}
TRUST_ROLE_ORDER = list(TRUST_ROLE_LABELS)
STATUS_LABELS = {
    "draft": "Draft",
    "application_received": "Application received",
    "application_assessed": "Application assessed",
    "submitted": "Submitted",
    "approval": "Approved",
    "settled": "Settled",
    "rejected": "Declined",
    "not_proceeding": "Not proceeding",
}
CLOSURE_LABELS = {"paid_off": "Paid off", "sold": "Sold", "refinanced": "Refinanced"}
# Loans that never happened are left off both charts' guarantee lists.
DEAD_STATUSES = (ApplicationStatus.rejected, ApplicationStatus.not_proceeding)
# How far the structure chart follows entities into other entities (a trust's
# trustee company, that company's directors...).
MAX_DEPTH = 3


def _status(app: LoanApplication) -> str:
    return app.status.value if hasattr(app.status, "value") else str(app.status)


def _label(value: str | None, fallback: str = "Linked") -> str:
    return (value or fallback).replace("_", " ").strip().capitalize() or fallback


def _fmt_abn(abn: str | None) -> str | None:
    digits = "".join(ch for ch in (abn or "") if ch.isdigit())
    if len(digits) == 11:
        return f"{digits[:2]} {digits[2:5]} {digits[5:8]} {digits[8:]}"
    return abn or None


def entity_detail(org: Organization) -> str:
    parts = [ENTITY_TYPE_LABELS.get(org.entity_type or "", "Entity")]
    if org.abn:
        parts.append(f"ABN {_fmt_abn(org.abn)}")
    return " · ".join(parts)


def entity_flags(org: Organization) -> list[dict]:
    if not org.abn:
        if org.entity_type == "trust" and org.no_abn_confirmed:
            return [{"tone": "info", "text": "No ABN (checked)"}]
        return [{"tone": "warn", "text": "No ABN"}]
    if (org.abn_status or "").lower() == "cancelled":
        return [{"tone": "warn", "text": "ABN cancelled"}]
    return []


def party_name(party: LoanApplicant, contacts: dict[str, Contact]) -> str:
    if party.contact_id and party.contact_id in contacts:
        return contact_name(contacts[party.contact_id])
    return " ".join(p for p in (party.applicant_first_name, party.applicant_last_name) if p) or "Unnamed person"


def inline_applicant_name(app: LoanApplication) -> str:
    return " ".join(p for p in (app.applicant_first_name, app.applicant_last_name) if p) or "Unnamed applicant"


# ── Chart 1: the loan's structure ─────────────────────────────────────

class _Structure:
    def __init__(self, db: Session, app: LoanApplication) -> None:
        self.db = db
        self.app = app
        self.tenant_id = app.tenant_id
        self._contacts: dict[str, Contact] = {}
        self._orgs: dict[str, Organization] = {}
        self._links: dict[str, list[ContactOrganization]] | None = None
        self._trust_parties: dict[str, list[TrustParty]] = {}
        self._keys = 0

    # Loading ------------------------------------------------------------
    def contacts(self, ids: Iterable[str | None]) -> None:
        want = {i for i in ids if i and i not in self._contacts}
        if want:
            for c in self.db.query(Contact).filter(Contact.id.in_(want), Contact.tenant_id == self.tenant_id):
                self._contacts[c.id] = c

    def orgs(self, ids: Iterable[str | None]) -> None:
        want = {i for i in ids if i and i not in self._orgs}
        if want:
            for o in self.db.query(Organization).filter(Organization.id.in_(want), Organization.tenant_id == self.tenant_id):
                self._orgs[o.id] = o

    def links_of(self, org_id: str) -> list[ContactOrganization]:
        links = (
            self.db.query(ContactOrganization)
            .filter(ContactOrganization.organization_id == org_id, ContactOrganization.tenant_id == self.tenant_id)
            .all()
        )
        self.contacts(link.contact_id for link in links)
        return [link for link in links if link.contact_id in self._contacts]

    def trust_parties_of(self, org_id: str) -> list[TrustParty]:
        if org_id not in self._trust_parties:
            parties = self.db.query(TrustParty).filter(TrustParty.organization_id == org_id).all()
            self.contacts(p.contact_id for p in parties)
            self.orgs(p.linked_organization_id for p in parties)
            parties.sort(key=lambda p: (TRUST_ROLE_ORDER.index(p.role) if p.role in TRUST_ROLE_ORDER else 99))
            self._trust_parties[org_id] = parties
        return self._trust_parties[org_id]

    # Nodes ----------------------------------------------------------------
    def key(self, prefix: str) -> str:
        self._keys += 1
        return f"{prefix}-{self._keys}"

    def person(self, contact_id: str | None, name: str, role: str, *, on_loan: bool,
               flags: list[dict] | None = None) -> dict:
        record = self._contacts.get(contact_id) if contact_id else None
        return {
            "key": self.key("p"),
            "kind": "person",
            "record_type": "contact" if record else None,
            "record_id": record.id if record else None,
            "name": contact_name(record) if record else name,
            "roles": [role],
            "detail": None,
            "on_loan": on_loan,
            "flags": list(flags or []) + ([] if record else [{"tone": "warn", "text": "No contact record"}]),
            "children": [],
        }

    def entity(self, org: Organization, role: str, *, on_loan: bool, depth: int, path: frozenset[str]) -> dict:
        node = {
            "key": self.key("e"),
            "kind": "entity",
            "record_type": "organization",
            "record_id": org.id,
            "name": org.name or "Unnamed entity",
            "entity_type": org.entity_type,
            "roles": [role],
            "detail": entity_detail(org),
            "on_loan": on_loan,
            "flags": entity_flags(org),
            "children": [],
        }
        if depth >= MAX_DEPTH or org.id in path:
            return node
        path = path | {org.id}
        # Its people on record (directors, shareholders...).
        for link in self.links_of(org.id):
            node["children"].append(self.person(link.contact_id, "", _label(link.role), on_loan=False))
        # A trust's structure: trustee(s), appointor, settlor, beneficiaries.
        if org.entity_type == "trust":
            for tp in self.trust_parties_of(org.id):
                role_label = TRUST_ROLE_LABELS.get(tp.role, _label(tp.role))
                if tp.role == "beneficial_owner" and tp.ownership_percentage is not None:
                    role_label += f" ({float(tp.ownership_percentage):g}%)"
                if tp.linked_organization_id and tp.linked_organization_id in self._orgs:
                    node["children"].append(self.entity(
                        self._orgs[tp.linked_organization_id], role_label, on_loan=False, depth=depth + 1, path=path))
                elif tp.contact_id and tp.contact_id in self._contacts:
                    node["children"].append(self.person(tp.contact_id, "", role_label, on_loan=False))
                elif tp.name:
                    node["children"].append({
                        "key": self.key("n"),
                        "kind": "name",
                        "record_type": None,
                        "record_id": None,
                        "name": tp.name,
                        "roles": [role_label],
                        "detail": "Trust class" if tp.party_kind == "other" else None,
                        "on_loan": False,
                        "flags": [] if tp.party_kind == "other" else [{"tone": "info", "text": "Name only"}],
                        "children": [],
                    })
        return node

    def add_party(self, parent: dict, party: LoanApplicant, role: str) -> None:
        """Put a party of this loan under ``parent``: onto the node already there
        for the same person (a director on record who is also signing), or as a
        new one."""
        flags = [] if party.signed_at else [{"tone": "warn", "text": "Not signed"}]
        if party.contact_id:
            for child in parent["children"]:
                if child["kind"] == "person" and child["record_id"] == party.contact_id:
                    if role not in child["roles"]:
                        child["roles"].insert(0, role)
                    child["on_loan"] = True
                    child["flags"] = flags + [f for f in child["flags"] if f not in flags]
                    # Parties first, in the order they were added.
                    parent["children"].remove(child)
                    parent["children"].insert(self._party_slot(parent), child)
                    return
        node = self.person(party.contact_id, party_name(party, self._contacts), role, on_loan=True, flags=flags)
        parent["children"].insert(self._party_slot(parent), node)

    @staticmethod
    def _party_slot(parent: dict) -> int:
        return sum(1 for c in parent["children"] if c.get("on_loan"))

    # The chart ------------------------------------------------------------
    def build(self) -> dict:
        app = self.app
        parties = (
            self.db.query(LoanApplicant)
            .filter(LoanApplicant.application_id == app.id)
            .order_by(LoanApplicant.is_primary.desc(), LoanApplicant.created_at.asc())
            .all()
        )
        guarantors = (
            self.db.query(ApplicationGuarantor)
            .filter(ApplicationGuarantor.application_id == app.id)
            .order_by(ApplicationGuarantor.created_at.asc())
            .all()
        )
        self.contacts([app.contact_id, *(p.contact_id for p in parties)])
        self.orgs([app.business_organization_id, *(g.organization_id for g in guarantors)])

        borrower_parties = [p for p in parties if not p.application_guarantor_id and (p.role or "") != "guarantor"]
        personal_guarantors = [p for p in parties if not p.application_guarantor_id and (p.role or "") == "guarantor"]
        signatories: dict[str, list[LoanApplicant]] = defaultdict(list)
        for p in parties:
            if p.application_guarantor_id:
                signatories[p.application_guarantor_id].append(p)

        borrower_org = self._orgs.get(app.business_organization_id) if app.business_organization_id else None
        if app.applicant_type == APPLICANT_TYPE_COMPANY and borrower_org:
            borrower = self.entity(borrower_org, "Borrower", on_loan=True, depth=0, path=frozenset())
            for p in reversed(borrower_parties):
                self.add_party(borrower, p, _label(p.role, "Director"))
        else:
            borrower = self.person(
                app.contact_id, inline_applicant_name(app), "Borrower", on_loan=True,
                flags=[] if app.applicant_signed else [{"tone": "warn", "text": "Not signed"}],
            ) if app.contact_id or app.applicant_first_name or app.applicant_last_name else {
                "key": self.key("p"), "kind": "person", "record_type": None, "record_id": None,
                "name": "Applicant not entered yet", "roles": ["Borrower"], "detail": None, "on_loan": True,
                "flags": [{"tone": "warn", "text": "No applicant"}], "children": [],
            }
            for p in borrower_parties:
                borrower["children"].append(self.person(
                    p.contact_id, party_name(p, self._contacts), "Co-applicant", on_loan=True,
                    flags=[] if p.signed_at else [{"tone": "warn", "text": "Not signed"}],
                ))
            if borrower_org:
                borrower["children"].append(self.entity(borrower_org, "Business", on_loan=True, depth=1, path=frozenset()))

        guarantor_nodes: list[dict] = []
        for p in personal_guarantors:
            guarantor_nodes.append(self.person(
                p.contact_id, party_name(p, self._contacts), "Guarantor", on_loan=True,
                flags=[] if p.signed_at else [{"tone": "warn", "text": "Not signed"}],
            ))
        for g in guarantors:
            org = self._orgs.get(g.organization_id)
            if not org:
                continue
            kind = ENTITY_TYPE_LABELS.get(org.entity_type or "", "Entity").lower()
            node = self.entity(org, f"Guarantor ({kind})", on_loan=True, depth=0, path=frozenset())
            for p in reversed(signatories.get(g.id, [])):
                self.add_party(node, p, "Signatory")
            if not signatories.get(g.id):
                node["flags"].append({"tone": "warn", "text": "No signatories"})
            guarantor_nodes.append(node)

        lender = app.approval_lender_name
        return {
            "loan": {
                "id": app.id,
                "amount": float(app.amount) if app.amount is not None else None,
                "loan_type": app.loan_type.value if hasattr(app.loan_type, "value") else app.loan_type,
                "lender_name": lender,
                "status": _status(app),
                "status_label": STATUS_LABELS.get(_status(app), _label(_status(app))),
                "settled_at": app.settled_at.date() if app.settled_at else None,
                "term_months": app.loan_term_requested,
            },
            "borrower": borrower,
            "guarantors": guarantor_nodes,
            "counts": {
                "guarantors": len(guarantor_nodes),
                "unsigned": sum(1 for p in parties if not p.signed_at),
            },
        }


def application_structure(db: Session, app: LoanApplication) -> dict:
    return _Structure(db, app).build()


# ── Chart 2: a person's guarantees ───────────────────────────────────

def _bucket_for_app(app: LoanApplication, line: LendingHistoryEntry | None) -> str:
    if app.status == ApplicationStatus.settled:
        return "closed" if line is not None and line.closure_status else "active"
    return "pipeline"


def _end_date(start: date | None, term: int | None, end: date | None) -> date | None:
    if end:
        return end
    if start and term:
        return _add_months(start, term)
    return None


def _line_figures(line: LendingHistoryEntry) -> dict:
    return {
        "lender_name": line.lender_name,
        "amount": float(line.amount) if line.amount is not None else None,
        "start_date": line.start_date,
        "end_date": _end_date(line.start_date, line.term_months, line.end_date),
        "term_months": line.term_months,
        "closure": CLOSURE_LABELS.get(line.closure_status or "", None),
        "closed_on": line.closed_at.date() if line.closure_status and line.end_date_set and line.closed_at else None,
    }


class _Exposure:
    def __init__(self, db: Session, person: Contact) -> None:
        self.db = db
        self.person = person
        self.tenant_id = person.tenant_id
        self.groups: dict[tuple[str, str], dict] = {}
        self.orgs: dict[str, Organization] = {}
        self.contacts: dict[str, Contact] = {person.id: person}

    def _load_orgs(self, ids: Iterable[str | None]) -> None:
        want = {i for i in ids if i and i not in self.orgs}
        if want:
            for o in self.db.query(Organization).filter(Organization.id.in_(want), Organization.tenant_id == self.tenant_id):
                self.orgs[o.id] = o

    def _load_contacts(self, ids: Iterable[str | None]) -> None:
        want = {i for i in ids if i and i not in self.contacts}
        if want:
            for c in self.db.query(Contact).filter(Contact.id.in_(want), Contact.tenant_id == self.tenant_id):
                self.contacts[c.id] = c

    def group(self, record_type: str, record_id: str, fallback_name: str = "") -> dict:
        key = (record_type, record_id)
        if key not in self.groups:
            if record_type == "organization":
                org = self.orgs.get(record_id)
                name, entity_type = (org.name or "Unnamed entity", org.entity_type) if org else (fallback_name, None)
                detail = entity_detail(org) if org else None
            elif record_type == "contact":
                c = self.contacts.get(record_id)
                name, entity_type, detail = (contact_name(c) if c else fallback_name), None, "Individual"
            else:
                name, entity_type, detail = fallback_name or "Unrecorded borrower", None, "No record"
            self.groups[key] = {
                "key": f"{record_type}:{record_id}",
                "record_type": record_type if record_type in ("organization", "contact") else None,
                "record_id": record_id if record_type in ("organization", "contact") else None,
                "name": name,
                "entity_type": entity_type,
                "detail": detail,
                "links": [],
                "loans": [],
            }
        return self.groups[key]

    def link(self, org_id: str, text: str) -> None:
        if org_id not in self.orgs:
            return
        g = self.group("organization", org_id)
        if text not in g["links"]:
            g["links"].append(text)

    def build(self) -> dict:
        db, pid, tid = self.db, self.person.id, self.tenant_id

        # How they're linked to entities: on record, in a trust's structure,
        # and through a trustee company they're part of.
        own_links = db.query(ContactOrganization).filter(
            ContactOrganization.contact_id == pid, ContactOrganization.tenant_id == tid
        ).all()
        trust_roles = db.query(TrustParty).filter(TrustParty.contact_id == pid).all()
        via = (
            db.query(TrustParty).filter(TrustParty.linked_organization_id.in_([link.organization_id for link in own_links])).all()
            if own_links else []
        )
        self._load_orgs([*(link.organization_id for link in own_links), *(t.organization_id for t in trust_roles),
                         *(t.organization_id for t in via)])
        for link in own_links:
            self.link(link.organization_id, _label(link.role))
        for tp in trust_roles:
            self.link(tp.organization_id, TRUST_ROLE_LABELS.get(tp.role, _label(tp.role)))
        own_role = {link.organization_id: _label(link.role) for link in own_links}
        for tp in via:
            company = self.orgs.get(tp.linked_organization_id)
            if company:
                role = TRUST_ROLE_LABELS.get(tp.role, _label(tp.role))
                self.link(tp.organization_id, f"{own_role.get(company.id, 'Linked')} of {company.name}, its {role.lower()}")

        # Our loans they're a party to.
        party_rows = (
            db.query(LoanApplicant, LoanApplication)
            .join(LoanApplication, LoanApplication.id == LoanApplicant.application_id)
            .filter(
                LoanApplicant.contact_id == pid,
                LoanApplication.tenant_id == tid,
                LoanApplication.deleted_at.is_(None),
                LoanApplication.status.notin_(DEAD_STATUSES),
            )
            .all()
        )
        # Loans held elsewhere (or our lines) they're recorded as guaranteeing.
        guaranteed_lines = (
            db.query(LendingHistoryEntry)
            .join(LendingGuarantor, LendingGuarantor.entry_id == LendingHistoryEntry.id)
            .filter(LendingGuarantor.contact_id == pid, LendingHistoryEntry.tenant_id == tid)
            .all()
        )
        app_ids = {app.id for _, app in party_rows} | {e.application_id for e in guaranteed_lines if e.application_id}
        apps = {app.id: app for _, app in party_rows}
        missing = app_ids - set(apps)
        if missing:
            for app in db.query(LoanApplication).filter(LoanApplication.id.in_(missing), LoanApplication.tenant_id == tid):
                apps[app.id] = app

        lines_by_app = {
            e.application_id: e for e in db.query(LendingHistoryEntry).filter(
                LendingHistoryEntry.tenant_id == tid, LendingHistoryEntry.application_id.in_(app_ids)
            )
        } if app_ids else {}
        guarantor_orgs = {
            g.id: g.organization_id for g in db.query(ApplicationGuarantor).filter(
                ApplicationGuarantor.id.in_([p.application_guarantor_id for p, _ in party_rows if p.application_guarantor_id])
            )
        } if party_rows else {}
        self._load_orgs([*guarantor_orgs.values(), *(a.business_organization_id for a in apps.values()),
                         *(e.organization_id for e in guaranteed_lines)])
        self._load_contacts([*(a.contact_id for a in apps.values()), *(e.contact_id for e in guaranteed_lines)])

        seen_apps: dict[str, dict] = {}
        for party, app in sorted(party_rows, key=lambda r: r[1].created_at):
            if party.application_guarantor_id:
                g_org = self.orgs.get(guarantor_orgs.get(party.application_guarantor_id, ""))
                capacity = f"Signs for {g_org.name}" if g_org else "Signs for the guarantor company"
                guaranteed, via_org = True, (g_org.id if g_org else None)
                if g_org:
                    self.link(g_org.id, "Signs its guarantees")
            elif (party.role or "") == "guarantor":
                capacity, guaranteed, via_org = "Personal guarantor", True, None
            else:
                capacity, guaranteed, via_org = _label(party.role, "Director"), False, None
            if app.id in seen_apps:
                row = seen_apps[app.id]
                if guaranteed and not row["guaranteed"]:
                    row.update(capacity=capacity, guaranteed=True, via_organization_id=via_org)
                continue
            row = self._app_row(app, lines_by_app.get(app.id), capacity, guaranteed, via_org)
            seen_apps[app.id] = row
            group = self._borrower_group(app)
            row["borrower_name"] = group["name"]
            group["loans"].append(row)

        for line in guaranteed_lines:
            if line.application_id and line.application_id in seen_apps:
                row = seen_apps[line.application_id]
                if not row["guaranteed"]:
                    row.update(capacity="Guarantor", guaranteed=True)
                continue
            if line.organization_id:
                g = self.group("organization", line.organization_id)
            elif line.contact_id:
                g = self.group("contact", line.contact_id)
            else:
                continue
            figures = _line_figures(line)
            g["loans"].append({
                "key": f"line:{line.id}",
                "application_id": line.application_id if line.application_id in apps else None,
                "line_id": line.id,
                "ours": bool(line.application_id),
                "capacity": "Guarantor",
                "guaranteed": True,
                "via_organization_id": None,
                "bucket": "closed" if line.closure_status else "active",
                "status_label": figures["closure"] or "Running",
                **figures,
                "no_end_date": not figures["end_date"] and not line.closure_status,
                "borrower_name": g["name"],
            })

        groups = list(self.groups.values())
        for g in groups:
            g["loans"].sort(key=lambda r: (["active", "pipeline", "closed"].index(r["bucket"]),
                                           r["start_date"] or date.max))
            g["active_guaranteed"] = round(sum(
                r["amount"] or 0 for r in g["loans"] if r["guaranteed"] and r["bucket"] == "active"), 2)
        # Biggest guarantees first; entities with nothing guaranteed after; people last.
        groups.sort(key=lambda g: (g["record_type"] != "organization", -g["active_guaranteed"],
                                   not g["loans"], g["name"].lower()))
        loans = [r for g in groups for r in g["loans"]]
        return {
            "person": {"id": self.person.id, "name": contact_name(self.person)},
            "groups": groups,
            "totals": {
                "active_guaranteed": round(sum(g["active_guaranteed"] for g in groups), 2),
                "active_guaranteed_count": sum(1 for r in loans if r["guaranteed"] and r["bucket"] == "active"),
                "entities": sum(1 for g in groups if g["record_type"] == "organization"),
            },
        }

    def _borrower_group(self, app: LoanApplication) -> dict:
        if app.applicant_type == APPLICANT_TYPE_COMPANY and app.business_organization_id in self.orgs:
            return self.group("organization", app.business_organization_id)
        if app.contact_id and app.contact_id in self.contacts and app.contact_id != self.person.id:
            return self.group("contact", app.contact_id)
        return self.group("unrecorded", app.id, inline_applicant_name(app))

    def _app_row(self, app: LoanApplication, line: LendingHistoryEntry | None, capacity: str,
                 guaranteed: bool, via_org: str | None) -> dict:
        bucket = _bucket_for_app(app, line)
        if line is not None:
            figures = _line_figures(line)
        elif app.status == ApplicationStatus.settled:
            pre = prefill_from_application(self.db, app)
            figures = {
                "lender_name": pre["lender_name"] if pre.get("lender_name") not in (None, "—") else None,
                "amount": pre["amount"], "start_date": pre["start_date"], "end_date": pre["end_date"],
                "term_months": pre["term_months"], "closure": None, "closed_on": None,
            }
        else:
            figures = {
                "lender_name": app.approval_lender_name, "amount": float(app.amount) if app.amount is not None else None,
                "start_date": None, "end_date": None, "term_months": app.loan_term_requested,
                "closure": None, "closed_on": None,
            }
        status_label = figures["closure"] or ("Running" if bucket == "active" else STATUS_LABELS.get(_status(app), _label(_status(app))))
        return {
            "key": f"app:{app.id}",
            "application_id": app.id,
            "line_id": line.id if line is not None else None,
            "ours": True,
            "capacity": capacity,
            "guaranteed": guaranteed,
            "via_organization_id": via_org,
            "bucket": bucket,
            "status_label": status_label,
            **figures,
            "no_end_date": bucket == "active" and not figures["end_date"],
        }


def guarantee_exposure(db: Session, person: Contact) -> dict:
    """Every loan in the tenant counts: brokers see all applications, not only
    their own."""
    return _Exposure(db, person).build()


def entity_guarantors(db: Session, org: Organization) -> dict:
    """For an entity's page: the people guaranteeing its loans (or signing for
    it as a guarantor), each with the loans concerned."""
    tid = org.tenant_id
    app_ids = [a for (a,) in db.query(LoanApplication.id).filter(
        LoanApplication.tenant_id == tid, LoanApplication.deleted_at.is_(None),
        LoanApplication.business_organization_id == org.id,
    )]
    guarantor_ids = [g for (g,) in db.query(ApplicationGuarantor.id).filter(ApplicationGuarantor.organization_id == org.id)]
    people: set[str] = set()
    if app_ids or guarantor_ids:
        q = db.query(LoanApplicant.contact_id).filter(LoanApplicant.contact_id.isnot(None))
        conds = []
        if app_ids:
            # Personal guarantors, and the signatories of a company guaranteeing it.
            conds.append(LoanApplicant.application_id.in_(app_ids) & (
                (LoanApplicant.role == "guarantor") | LoanApplicant.application_guarantor_id.isnot(None)))
        if guarantor_ids:
            conds.append(LoanApplicant.application_guarantor_id.in_(guarantor_ids))
        people |= {c for (c,) in q.filter(or_(*conds))}
    people |= {c for (c,) in db.query(LendingGuarantor.contact_id).join(
        LendingHistoryEntry, LendingHistoryEntry.id == LendingGuarantor.entry_id
    ).filter(LendingHistoryEntry.organization_id == org.id, LendingHistoryEntry.tenant_id == tid)}
    contacts = db.query(Contact).filter(Contact.id.in_(people), Contact.tenant_id == tid).all() if people else []
    out = []
    for c in sorted(contacts, key=lambda c: contact_name(c).lower()):
        exp = guarantee_exposure(db, c)
        loans = [
            r for g in exp["groups"] for r in g["loans"]
            if r["guaranteed"] and ((g["record_type"] == "organization" and g["record_id"] == org.id)
                                    or r["via_organization_id"] == org.id)
        ]
        if loans:
            out.append({"person": exp["person"], "loans": loans})
    return {
        "entity": {"id": org.id, "name": org.name, "detail": entity_detail(org), "entity_type": org.entity_type},
        "people": out,
    }


# ── Excel ─────────────────────────────────────────────────────────────

BUCKETS = ("active", "pipeline", "closed")


def filter_exposure(exposure: dict, buckets: Iterable[str], include_party: bool) -> list[dict]:
    """The groups and loans the desk chose to see: which stages, and whether
    loans they're only a director / co-applicant on count."""
    wanted = set(buckets)
    out = []
    for g in exposure["groups"]:
        loans = [r for r in g["loans"] if r["bucket"] in wanted and (r["guaranteed"] or include_party)]
        out.append({**g, "loans": loans})
    return out


def exposure_xlsx(exposure: dict, buckets: Iterable[str], include_party: bool) -> bytes:
    from openpyxl import Workbook
    from openpyxl.styles import Alignment, Border, Font, PatternFill, Side

    groups = filter_exposure(exposure, buckets, include_party)
    wb = Workbook()
    ws = wb.active
    ws.title = "Guarantees"
    bold = Font(bold=True)
    head = PatternFill("solid", fgColor="1F2A44")
    band = PatternFill("solid", fgColor="EEF1F6")
    muted = Font(color="5B6472", italic=True)
    thin = Side(style="thin", color="C9CED8")
    box = Border(top=thin, bottom=thin, left=thin, right=thin)
    money, day = '"$"#,##0.00', "DD/MM/YYYY"
    columns = ["Borrower", "Capacity", "Lender", "Amount", "Start date", "Expiry date", "Status", "Arranged by"]
    widths = [32, 30, 24, 16, 13, 13, 16, 14]
    for i, w in enumerate(widths):
        ws.column_dimensions[chr(65 + i)].width = w

    ws.cell(row=1, column=1, value="Guarantee exposure").font = Font(bold=True, size=14)
    ws.cell(row=2, column=1, value=exposure["person"]["name"]).font = bold
    stages = ", ".join(b.capitalize() for b in BUCKETS if b in set(buckets))
    ws.cell(row=3, column=1, value=f"Prepared {date.today().strftime('%d/%m/%Y')} · {stages}"
            + (" · incl. director / co-applicant loans" if include_party else ""))
    r = 5
    grand = 0.0
    for g in groups:
        if not g["loans"] and not g["links"]:
            continue
        for i in range(1, len(columns) + 1):
            ws.cell(row=r, column=i).fill = head
        title = g["name"] + (f"  ·  {g['detail']}" if g.get("detail") else "")
        ws.cell(row=r, column=1, value=title).font = Font(bold=True, color="FFFFFF")
        r += 1
        if g["links"]:
            ws.cell(row=r, column=1, value="Linked as: " + "; ".join(g["links"])).font = muted
            r += 1
        if not g["loans"]:
            ws.cell(row=r, column=1, value="No guarantees on file").font = muted
            r += 2
            continue
        for i, label in enumerate(columns, start=1):
            cell = ws.cell(row=r, column=i, value=label)
            cell.font = bold
            cell.border = box
            cell.fill = band
        r += 1
        subtotal = 0.0
        for loan in g["loans"]:
            values = [
                loan.get("borrower_name") or g["name"], loan["capacity"], loan["lender_name"] or "—", loan["amount"],
                loan["start_date"], loan["end_date"], loan["status_label"], "Us" if loan["ours"] else "Elsewhere",
            ]
            for i, v in enumerate(values, start=1):
                cell = ws.cell(row=r, column=i, value=v)
                cell.border = box
                if i == 4:
                    cell.number_format = money
                elif i in (5, 6):
                    cell.number_format = day
                    cell.alignment = Alignment(horizontal="left")
            if loan["guaranteed"] and loan["bucket"] == "active":
                subtotal += loan["amount"] or 0
            r += 1
        ws.cell(row=r, column=3, value="Active guaranteed").font = bold
        cell = ws.cell(row=r, column=4, value=round(subtotal, 2))
        cell.number_format, cell.font = money, bold
        grand += subtotal
        r += 2
    ws.cell(row=r, column=3, value="Total active guaranteed").font = Font(bold=True, size=12)
    cell = ws.cell(row=r, column=4, value=round(grand, 2))
    cell.number_format, cell.font = money, Font(bold=True, size=12)

    from io import BytesIO
    buf = BytesIO()
    wb.save(buf)
    return buf.getvalue()
