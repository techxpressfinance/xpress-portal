"""Org charts: a loan's structure (borrower, trust structure, guarantors) and a
person's guarantee exposure across entities, ours and held elsewhere."""
import uuid
from datetime import date, datetime, timezone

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
from app.services.dedupe import merge_contacts


def _user(db, tid, role, name):
    u = User(email=f"{role.value}-{uuid.uuid4().hex[:8]}@example.com", password_hash=hash_password("Passw0rdOK"),
             full_name=name, role=role, tenant_id=tid, email_verified=True)
    db.add(u)
    db.flush()
    return u


def _app(db, tid, owner, **kw):
    a = LoanApplication(tenant_id=tid, user_id=owner.id, loan_type=kw.pop("loan_type", LoanType.business_loan),
                        created_at=datetime.now(timezone.utc), **kw)
    db.add(a)
    db.flush()
    return a


@pytest.fixture(scope="module")
def desk():
    db = SessionLocal()
    slug = f"oc{uuid.uuid4().hex[:8]}"
    tenant = Tenant(name="Org charts", slug=slug)
    db.add(tenant)
    db.flush()
    tid = tenant.id
    admin = _user(db, tid, UserRole.admin, "Desk Admin")
    broker = _user(db, tid, UserRole.broker, "Desk Broker")
    other_broker = _user(db, tid, UserRole.broker, "Other Broker")
    client = _user(db, tid, UserRole.client, "Client Person")

    trust = Organization(tenant_id=tid, name="JONES FAMILY TRUST", entity_type="trust")
    trustee_co = Organization(tenant_id=tid, name="JONES NOMINEES PTY LTD", entity_type="company", abn="51824753556")
    guarantor_co = Organization(tenant_id=tid, name="JONES HOLDINGS PTY LTD", entity_type="company", abn="53004085616")
    other_co = Organization(tenant_id=tid, name="FLEET HIRE PTY LTD", entity_type="company", abn="33102417032")
    jo = Contact(tenant_id=tid, first_name="Jo", last_name="Jones")
    kim = Contact(tenant_id=tid, first_name="Kim", last_name="Jones")
    ben = Contact(tenant_id=tid, first_name="Ben", last_name="Jones")
    jo_dup = Contact(tenant_id=tid, first_name="Joanne", last_name="Jones")
    db.add_all([trust, trustee_co, guarantor_co, other_co, jo, kim, ben, jo_dup])
    db.flush()
    db.add_all([
        # Jo directs the trustee company, which is trustee of the trust.
        ContactOrganization(tenant_id=tid, contact_id=jo.id, organization_id=trustee_co.id, role="director"),
        ContactOrganization(tenant_id=tid, contact_id=kim.id, organization_id=guarantor_co.id, role="director"),
        TrustParty(tenant_id=tid, organization_id=trust.id, role="trustee", party_kind="company",
                   linked_organization_id=trustee_co.id),
        TrustParty(tenant_id=tid, organization_id=trust.id, role="beneficiary", party_kind="individual", contact_id=ben.id),
        TrustParty(tenant_id=tid, organization_id=trust.id, role="beneficiary", party_kind="other",
                   name="Future grandchildren"),
    ])

    # The trust borrows (settled, on a 60-month term); Jo guarantees personally,
    # the holding company guarantees with Kim signing.
    settled = _app(db, tid, broker, amount=150000, status=ApplicationStatus.settled, applicant_type="company",
                   business_organization_id=trust.id, approval_lender_name="Pepper Money",
                   settled_at=datetime(2025, 3, 10, tzinfo=timezone.utc), assigned_broker_id=broker.id)
    g = ApplicationGuarantor(tenant_id=tid, application_id=settled.id, organization_id=guarantor_co.id)
    db.add(g)
    db.flush()
    db.add_all([
        LoanApplicant(tenant_id=tid, application_id=settled.id, contact_id=jo.id, role="guarantor",
                      signed_at=datetime.now(timezone.utc)),
        LoanApplicant(tenant_id=tid, application_id=settled.id, contact_id=kim.id, role="director",
                      application_guarantor_id=g.id),
        LoanApplicant(tenant_id=tid, application_id=settled.id, applicant_first_name="Nora", applicant_last_name="Noone",
                      role="director"),
    ])
    db.add(LendingHistoryEntry(tenant_id=tid, organization_id=trust.id, application_id=settled.id,
                               lender_name="Pepper Money", amount=150000, start_date=date(2025, 3, 10), term_months=60))
    # In the pipeline: Jo guarantees again, on a loan another broker handles —
    # every broker still sees it.
    hidden = _app(db, tid, other_broker, amount=90000, status=ApplicationStatus.submitted, applicant_type="company",
                  business_organization_id=other_co.id, assigned_broker_id=other_broker.id)
    db.add(LoanApplicant(tenant_id=tid, application_id=hidden.id, contact_id=jo.id, role="guarantor"))
    pipeline = _app(db, tid, broker, amount=40000, status=ApplicationStatus.approval, applicant_type="company",
                    business_organization_id=other_co.id, approval_lender_name="Angle Finance")
    db.add(LoanApplicant(tenant_id=tid, application_id=pipeline.id, contact_id=jo.id, role="guarantor"))
    # Declined: never counts.
    declined = _app(db, tid, broker, amount=1000, status=ApplicationStatus.rejected, applicant_type="company",
                    business_organization_id=other_co.id)
    db.add(LoanApplicant(tenant_id=tid, application_id=declined.id, contact_id=jo.id, role="guarantor"))

    # Held elsewhere: one running loan of Fleet Hire guaranteed by Jo and Kim,
    # one paid off; and Ben's personal loan Jo guarantees (recorded on a duplicate of Jo).
    running = LendingHistoryEntry(tenant_id=tid, organization_id=other_co.id, lender_name="Westpac", amount=60000,
                                  start_date=date(2024, 1, 1), end_date=date(2029, 1, 1))
    running.guarantor_links.extend([LendingGuarantor(tenant_id=tid, contact_id=jo.id),
                                    LendingGuarantor(tenant_id=tid, contact_id=kim.id)])
    paid = LendingHistoryEntry(tenant_id=tid, organization_id=other_co.id, lender_name="ANZ", amount=20000,
                               start_date=date(2019, 1, 1), closure_status="paid_off",
                               closed_at=datetime(2023, 6, 30, 12, tzinfo=timezone.utc))
    paid.guarantor_links.append(LendingGuarantor(tenant_id=tid, contact_id=jo.id))
    personal = LendingHistoryEntry(tenant_id=tid, contact_id=ben.id, lender_name="CBA", amount=15000)
    personal.guarantor_links.append(LendingGuarantor(tenant_id=tid, contact_id=jo_dup.id))
    db.add_all([running, paid, personal])
    db.commit()

    def auth(u):
        return {"Authorization": f"Bearer {create_access_token(u.id, u.role.value, tid)}", "X-Tenant-Slug": slug}

    out = {"tid": tid, "admin": auth(admin), "broker": auth(broker), "client": auth(client), "settled": settled.id, "pipeline": pipeline.id,
           "trust": trust.id, "trustee_co": trustee_co.id, "guarantor_co": guarantor_co.id, "other_co": other_co.id,
           "jo": jo.id, "kim": kim.id, "ben": ben.id, "jo_dup": jo_dup.id, "personal": personal.id}
    db.close()
    return out


def _find(node, name):
    if node["name"] == name:
        return node
    for child in node["children"]:
        hit = _find(child, name)
        if hit:
            return hit
    return None


def test_application_structure(desk):
    with TestClient(app) as tc:
        res = tc.get(f"/api/applications/{desk['settled']}/structure", headers=desk["broker"])
        assert res.status_code == 200, res.text
        chart = res.json()
        assert chart["loan"]["status"] == "settled" and chart["loan"]["lender_name"] == "Pepper Money"

        borrower = chart["borrower"]
        assert borrower["name"] == "JONES FAMILY TRUST" and borrower["roles"] == ["Borrower"]
        assert {"tone": "warn", "text": "No ABN"} in borrower["flags"]
        # The trust's structure: corporate trustee with its director, beneficiaries.
        trustee = _find(borrower, "JONES NOMINEES PTY LTD")
        assert trustee["roles"] == ["Trustee"] and trustee["detail"] == "Company · ABN 51 824 753 556"
        assert _find(trustee, "Jo Jones")["roles"] == ["Director"]
        assert _find(borrower, "Ben Jones")["roles"] == ["Beneficiary"]
        assert _find(borrower, "Future grandchildren")["detail"] == "Trust class"
        # A director on the loan with no contact record yet, unsigned.
        nora = _find(borrower, "Nora Noone")
        assert nora["on_loan"] and {f["text"] for f in nora["flags"]} == {"Not signed", "No contact record"}

        # Guarantors: Jo personally (signed), the holding company with Kim signing.
        names = [g["name"] for g in chart["guarantors"]]
        assert names == ["Jo Jones", "JONES HOLDINGS PTY LTD"]
        jo = chart["guarantors"][0]
        assert jo["roles"] == ["Guarantor"] and jo["flags"] == [] and jo["record_id"] == desk["jo"]
        company = chart["guarantors"][1]
        assert company["roles"] == ["Guarantor (company)"]
        kim = company["children"][0]
        # Kim is on record as a director and signs for the company: one box, both roles.
        assert kim["name"] == "Kim Jones" and kim["roles"] == ["Signatory", "Director"] and kim["on_loan"]
        assert len([c for c in company["children"] if c["name"] == "Kim Jones"]) == 1

        # Staff only.
        assert tc.get(f"/api/applications/{desk['settled']}/structure", headers=desk["client"]).status_code == 403
        assert tc.get(f"/api/contacts/{desk['jo']}/guarantee-exposure", headers=desk["client"]).status_code == 403


def test_guarantee_exposure(desk):
    with TestClient(app) as tc:
        res = tc.get(f"/api/contacts/{desk['jo']}/guarantee-exposure", headers=desk["broker"])
        assert res.status_code == 200, res.text
        exp = res.json()
        groups = {g["name"]: g for g in exp["groups"]}
        # Linked to the trust through the trustee company.
        trust = groups["JONES FAMILY TRUST"]
        assert trust["links"] == ["Director of JONES NOMINEES PTY LTD, its trustee"]
        [loan] = trust["loans"]
        assert loan["capacity"] == "Personal guarantor" and loan["bucket"] == "active"
        # Settled loan: start from the schedule line, expiry = start + 60 months.
        assert loan["start_date"] == "2025-03-10" and loan["end_date"] == "2030-03-10"
        assert loan["lender_name"] == "Pepper Money" and loan["amount"] == 150000

        fleet = groups["FLEET HIRE PTY LTD"]
        by_lender = {r["lender_name"]: r for r in fleet["loans"]}
        # Another broker's loan shows too (brokers see every loan); the declined one never shows.
        assert len(fleet["loans"]) == 4 and None in by_lender
        assert "hidden_count" not in exp
        assert by_lender["Westpac"]["bucket"] == "active" and by_lender["Westpac"]["end_date"] == "2029-01-01"
        assert by_lender["ANZ"]["bucket"] == "closed" and by_lender["ANZ"]["status_label"] == "Paid off"
        assert by_lender["Angle Finance"]["bucket"] == "pipeline" and by_lender["Angle Finance"]["start_date"] is None
        assert fleet["active_guaranteed"] == 60000
        assert exp["totals"]["active_guaranteed"] == 210000  # the other broker's is still in the pipeline
        # The trust group comes first: biggest guarantee.
        assert exp["groups"][0]["name"] == "JONES FAMILY TRUST"

        # An admin sees the same.
        admin_exp = tc.get(f"/api/contacts/{desk['jo']}/guarantee-exposure", headers=desk["admin"]).json()
        assert admin_exp == exp

        # Kim signs for the guarantor company: the loan is the trust's, via the holding company.
        kim = tc.get(f"/api/contacts/{desk['kim']}/guarantee-exposure", headers=desk["broker"]).json()
        kim_groups = {g["name"]: g for g in kim["groups"]}
        assert kim_groups["JONES FAMILY TRUST"]["loans"][0]["capacity"] == "Signs for JONES HOLDINGS PTY LTD"
        assert "Signs its guarantees" in kim_groups["JONES HOLDINGS PTY LTD"]["links"]

        # The Excel download.
        res = tc.get(f"/api/contacts/{desk['jo']}/guarantee-exposure/xlsx?stages=active,closed", headers=desk["broker"])
        assert res.status_code == 200 and res.content[:2] == b"PK"

        # The entity's page: who guarantees its loans.
        ent = tc.get(f"/api/organizations/{desk['trust']}/guarantors", headers=desk["broker"]).json()
        assert sorted(p["person"]["name"] for p in ent["people"]) == ["Jo Jones", "Kim Jones"]
        holding = tc.get(f"/api/organizations/{desk['guarantor_co']}/guarantors", headers=desk["broker"]).json()
        assert [p["person"]["name"] for p in holding["people"]] == ["Kim Jones"]


def test_line_guarantors_and_merge(desk):
    base = f"/api/contacts/{desk['ben']}/lending-history"
    with TestClient(app) as tc:
        # Several guarantors from the lending-history form; the borrower can't be one.
        res = tc.patch(f"{base}/{desk['personal']}", json={"guarantor_contact_ids": [desk["jo_dup"], desk["kim"]]},
                       headers=desk["broker"])
        assert res.status_code == 200, res.text
        assert [g["name"] for g in res.json()["guarantors"]] == ["Joanne Jones", "Kim Jones"]
        bad = tc.patch(f"{base}/{desk['personal']}", json={"guarantor_contact_ids": [desk["ben"]]}, headers=desk["broker"])
        assert bad.status_code == 400
        # A guarantor sees the loan in their own lending history.
        kim_detail = tc.get(f"/api/contacts/{desk['kim']}", headers=desk["broker"]).json()
        assert any(e["id"] == desk["personal"] for e in kim_detail["lending_history"])

        # And from the commitment schedule's line form.
        lines = f"/api/commitment-schedules/organization/{desk['other_co']}/lines"
        res = tc.post(lines, json={"lender_name": "Macquarie", "amount": 30000, "guarantor_contact_ids": [desk["kim"]]},
                      headers=desk["broker"])
        assert res.status_code == 201, res.text
        row = next(r for s in res.json()["sections"] for r in s["rows"] if r["lender_name"] == "Macquarie")
        assert [g["name"] for g in row["guarantors"]] == ["Kim Jones"]

    # Merging Jo's duplicate into Jo moves the guarantee.
    db = SessionLocal()
    try:
        merge_contacts(db, db.get(Contact, desk["jo"]), [db.get(Contact, desk["jo_dup"])])
        db.commit()
        ids = {g.contact_id for g in db.query(LendingGuarantor).filter(LendingGuarantor.entry_id == desk["personal"])}
        assert ids == {desk["jo"], desk["kim"]}
    finally:
        db.close()
    with TestClient(app) as tc:
        exp = tc.get(f"/api/contacts/{desk['jo']}/guarantee-exposure", headers=desk["broker"]).json()
        ben = next(g for g in exp["groups"] if g["name"] == "Ben Jones")
        assert ben["record_type"] == "contact" and ben["loans"][0]["lender_name"] == "CBA"
        assert ben["loans"][0]["no_end_date"] is True
