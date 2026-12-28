"""A lender's question stays with its application unless it is marked for the
applicant, or shared with an entity that has a director or guarantor in common."""
import uuid
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from app.database import SessionLocal
from app.main import app
from app.models.contact import Contact, ContactOrganization, Organization
from app.models.lending_guarantor import LendingGuarantor
from app.models.lending_history_entry import LendingHistoryEntry
from app.models.loan_applicant import ApplicationGuarantor, LoanApplicant
from app.models.loan_application import ApplicationStatus, LoanApplication, LoanType
from app.models.tenant import Tenant
from app.models.trust_party import TrustParty
from app.models.user import User, UserRole
from app.services.auth import create_access_token, hash_password


@pytest.fixture()
def desk():
    db = SessionLocal()
    tenant = Tenant(name="QA desk", slug=f"qap{uuid.uuid4().hex[:8]}")
    db.add(tenant)
    db.flush()
    tid = tenant.id
    headers = {}
    for role in (UserRole.broker, UserRole.referrer, UserRole.client):
        u = User(email=f"{uuid.uuid4().hex[:8]}@example.com", password_hash=hash_password("Passw0rdOK"), full_name=f"Test {role.value}",
                 role=role, tenant_id=tid, email_verified=True)
        db.add(u)
        db.flush()
        headers[role.value] = {"Authorization": f"Bearer {create_access_token(u.id, u.role.value, tid)}", "X-Tenant-Slug": tenant.slug}
        if role == UserRole.broker:
            broker_id = u.id

    def org(name, kind="company"):
        o = Organization(tenant_id=tid, name=name, entity_type=kind)
        db.add(o)
        db.flush()
        return o.id

    def person(name):
        c = Contact(tenant_id=tid, first_name=name, last_name="Smith")
        db.add(c)
        db.flush()
        return c.id

    def link(contact, organization, role):
        db.add(ContactOrganization(tenant_id=tid, contact_id=contact, organization_id=organization, role=role))
        db.commit()

    def loan(organization=None, contact=None, status=ApplicationStatus.submitted, **extra):
        a = LoanApplication(tenant_id=tid, user_id=broker_id, loan_type=LoanType.business_loan, amount=1000, status=status,
                            applicant_type="company" if organization else "individual", business_organization_id=organization,
                            contact_id=contact, **extra)
        db.add(a)
        db.commit()
        return a.id

    def party(application, contact, role="director", **extra):
        db.add(LoanApplicant(tenant_id=tid, application_id=application, contact_id=contact, role=role, **extra))
        db.commit()

    yield SimpleNamespace(db=db, tid=tid, h=headers["broker"], headers=headers, org=org, person=person, link=link, loan=loan, party=party)
    db.close()


def _ask(tc, desk, application, **over):
    res = tc.post(f"/api/applications/{application}/notes", headers=desk.h,
                  json={"content": "Why the dip?", "answer": "Seasonal", "category": "lender_qa"} | over)
    assert res.status_code == 201, res.text
    return res.json()


def _others(tc, desk, application):
    res = tc.get(f"/api/notes-history/application/{application}/lender-qa", headers=desk.h)
    assert res.status_code == 200, res.text
    return res.json()


def _targets(tc, desk, application):
    res = tc.get(f"/api/applications/{application}/notes/share-targets", params={"category": "lender_qa"}, headers=desk.h)
    assert res.status_code == 200, res.text
    return {t["id"]: (t["group"], t["relationship"]) for t in res.json()}


def test_a_marked_question_follows_the_applicant(desk):
    acme, other = desk.org("ACME"), desk.org("OTHER")
    first, second, elsewhere = desk.loan(acme), desk.loan(acme), desk.loan(other)
    with TestClient(app) as tc:
        note = _ask(tc, desk, first)
        assert not note["for_applicant"] and note["author_name"] == "Test broker" and note["created_at"] and note["answered_at"]
        assert _others(tc, desk, second)["notes"] == []

        url = f"/api/applications/{first}/notes/{note['id']}/applicant"
        marked = tc.put(url, json={"for_applicant": True}, headers=desk.h).json()
        assert marked["for_applicant"] and marked["shared_with"] == []
        tc.put(url, json={"for_applicant": True}, headers=desk.h)  # twice changes nothing
        got = _others(tc, desk, second)
        assert got["applicant"]["name"] == "ACME" and [n["id"] for n in got["notes"]] == [note["id"]]
        seen = got["notes"][0]
        assert seen["same_applicant"] and seen["answer"] == "Seasonal" and seen["answered_by_name"] == "Test broker" and seen["loan"]["id"] == first
        # Not repeated on its own loan, nor on anyone else's; new loans of theirs get it.
        assert _others(tc, desk, first)["notes"] == [] and _others(tc, desk, elsewhere)["notes"] == []
        assert len(_others(tc, desk, desk.loan(acme))["notes"]) == 1

        # The share list neither shows the mark nor can clear it.
        kept = tc.put(f"/api/applications/{first}/notes/{note['id']}/shares", json={"targets": []}, headers=desk.h).json()
        assert kept["for_applicant"]
        assert not tc.put(url, json={"for_applicant": False}, headers=desk.h).json()["for_applicant"]
        assert _others(tc, desk, second)["notes"] == []

        for role in ("client", "referrer"):
            assert tc.put(url, json={"for_applicant": True}, headers=desk.headers[role]).status_code == 403
            assert tc.get(f"/api/notes-history/application/{first}/lender-qa", headers=desk.headers[role]).status_code == 403


def test_marking_as_it_is_asked_and_for_a_person(desk):
    pat = desk.person("Pat")
    first, second, unlinked = desk.loan(contact=pat), desk.loan(contact=pat), desk.loan()
    with TestClient(app) as tc:
        assert _ask(tc, desk, first, for_applicant=True)["for_applicant"]
        assert len(_others(tc, desk, second)["notes"]) == 1
        # No record to put it on yet.
        assert _others(tc, desk, unlinked) == {"applicant": None, "notes": []}
        res = tc.post(f"/api/applications/{unlinked}/notes", headers=desk.h,
                      json={"content": "Q", "category": "lender_qa", "for_applicant": True})
        assert res.status_code == 400 and "Link the applicant" in res.json()["detail"]
        # Other kinds of note stay with their loan.
        assert not _ask(tc, desk, first, category="compliance", for_applicant=True)["for_applicant"]


def test_only_a_director_or_guarantor_in_common_allows_sharing(desk):
    acme, sister, supplier, dead = desk.org("ACME"), desk.org("SISTER"), desk.org("SUPPLIER"), desk.org("DEAD")
    dan, acct, gus = desk.person("Dan"), desk.person("Acct"), desk.person("Gus")
    desk.link(dan, acme, "Director, Shareholder")
    desk.link(dan, sister, "Director")
    for o in (acme, supplier):
        desk.link(acct, o, "Accountant")
    loan, sister_loan = desk.loan(acme), desk.loan(sister)
    desk.party(loan, gus, "guarantor")
    desk.party(desk.loan(dead, status=ApplicationStatus.rejected), gus, "guarantor")
    with TestClient(app) as tc:
        assert _targets(tc, desk, loan) == {
            sister: ("related", "In common: Dan Smith (director)"), dan: ("people", "Director"), gus: ("people", "Guarantor")}

        note = _ask(tc, desk, loan)
        url = f"/api/applications/{loan}/notes/{note['id']}/shares"
        for kind, bad in (("organization", supplier), ("contact", acct), ("organization", acme)):
            res = tc.put(url, json={"targets": [{"type": kind, "id": bad}]}, headers=desk.h)
            assert res.status_code == 400 and "in common" in res.json()["detail"]
        res = tc.put(url, json={"targets": [{"type": "organization", "id": sister}]}, headers=desk.h)
        assert res.status_code == 200 and [s["name"] for s in res.json()["shared_with"]] == ["SISTER"]
        [got] = _others(tc, desk, sister_loan)["notes"]
        assert got["id"] == note["id"] and not got["same_applicant"] and got["loan"]["id"] == loan
        assert not got["for_applicant"]
        # Other notes keep the wider list, the accountant included.
        wide = tc.get(f"/api/applications/{loan}/notes/share-targets", headers=desk.h).json()
        assert acct in {t["id"] for t in wide}


def test_the_ways_a_director_or_guarantor_is_recorded(desk):
    acme = desk.org("ACME")
    loan = desk.loan(acme)
    dan, gus, sig, main = (desk.person(n) for n in ("Dan", "Gus", "Sig", "Main"))
    holding = desk.org("HOLDING")
    desk.party(loan, dan)
    guarantor = ApplicationGuarantor(tenant_id=desk.tid, application_id=loan, organization_id=holding)
    desk.db.add(guarantor)
    desk.db.commit()
    desk.party(loan, sig, application_guarantor_id=guarantor.id)
    line = LendingHistoryEntry(tenant_id=desk.tid, organization_id=acme, lender_name="Bank", amount=1)
    line.guarantor_links.append(LendingGuarantor(tenant_id=desk.tid, contact_id=gus))
    desk.db.add(line)
    desk.db.commit()
    desk.loan(acme, contact=main, applicant_first_name="Main")

    by_commitment, by_signatory, by_main, by_company = (desk.org(n) for n in ("LINE CO", "SIG CO", "MAIN CO", "GUARANTEED CO"))
    trustee, trust = desk.org("TRUSTEE"), desk.org("TRUST", "trust")
    desk.link(gus, by_commitment, "guarantor")
    desk.link(sig, by_signatory, "Sole Director")
    desk.link(main, by_main, "Director")
    desk.db.add(ApplicationGuarantor(tenant_id=desk.tid, application_id=desk.loan(by_company), organization_id=holding))
    desk.link(dan, trustee, "Director")
    desk.db.add(TrustParty(tenant_id=desk.tid, organization_id=trust, role="trustee", party_kind="company", linked_organization_id=trustee))
    desk.db.commit()
    with TestClient(app) as tc:
        got = _targets(tc, desk, loan)
        assert {i for i, (g, _) in got.items() if g == "related"} == {by_commitment, by_signatory, by_main, by_company, trustee, trust}
        assert {i for i, (g, _) in got.items() if g == "people"} == {dan, gus, sig, main, holding}
        assert got[by_company][1] == "In common: HOLDING (guarantor)" and got[trust][1] == "In common: Dan Smith (director)"
        # And from the trust's side.
        assert {acme, trustee} <= set(_targets(tc, desk, desk.loan(trust)))
        # A person's own companies share them.
        assert {acme, trustee, trust} <= set(_targets(tc, desk, desk.loan(contact=dan)))
