"""Lender Q&A notes, and sharing a loan note onto the contacts and entities
related to the loan (trust structure, guarantors, individuals)."""
import uuid
from datetime import datetime, timezone

import pytest
from fastapi.testclient import TestClient

from app.database import SessionLocal
from app.main import app
from app.models.application_note import ApplicationNote
from app.models.application_note_share import ApplicationNoteShare
from app.models.contact import Contact, Organization
from app.models.lender import Lender
from app.models.lender_submission import LenderSubmission
from app.models.loan_applicant import ApplicationGuarantor, LoanApplicant
from app.models.loan_application import ApplicationStatus, LoanApplication, LoanType
from app.models.tenant import Tenant
from app.models.trust_party import TrustParty
from app.models.user import User, UserRole
from app.services.auth import create_access_token, hash_password


def _user(db, tid, role, name):
    u = User(email=f"{role.value}-{uuid.uuid4().hex[:8]}@example.com", password_hash=hash_password("Passw0rdOK"),
             full_name=name, role=role, tenant_id=tid, email_verified=True)
    db.add(u)
    db.flush()
    return u


def _tenant(db, prefix):
    slug = f"{prefix}{uuid.uuid4().hex[:8]}"
    tenant = Tenant(name=f"{prefix} desk", slug=slug)
    db.add(tenant)
    db.flush()
    return tenant


@pytest.fixture(scope="module")
def deal():
    db = SessionLocal()
    tenant = _tenant(db, "qa")
    tid = tenant.id
    admin = _user(db, tid, UserRole.admin, "Desk Admin")
    broker = _user(db, tid, UserRole.broker, "Desk Broker")
    other_broker = _user(db, tid, UserRole.broker, "Other Broker")
    client = _user(db, tid, UserRole.client, "Client Person")
    referrer = _user(db, tid, UserRole.referrer, "Ref Person")

    trust = Organization(tenant_id=tid, name="SMITH FAMILY TRUST", entity_type="trust")
    trustee_co = Organization(tenant_id=tid, name="SMITH NOMINEES PTY LTD", entity_type="company")
    guarantor_co = Organization(tenant_id=tid, name="SMITH HOLDINGS PTY LTD", entity_type="company")
    stranger_co = Organization(tenant_id=tid, name="UNRELATED PTY LTD")
    beneficiary = Contact(tenant_id=tid, first_name="Bella", last_name="Smith")
    director = Contact(tenant_id=tid, first_name="Dan", last_name="Smith")
    signatory = Contact(tenant_id=tid, first_name="Sam", last_name="Smith")
    stranger = Contact(tenant_id=tid, first_name="Stan", last_name="Ger")
    db.add_all([trust, trustee_co, guarantor_co, stranger_co, beneficiary, director, signatory, stranger])
    db.flush()
    db.add_all([
        TrustParty(tenant_id=tid, organization_id=trust.id, role="trustee", party_kind="company",
                   linked_organization_id=trustee_co.id),
        TrustParty(tenant_id=tid, organization_id=trust.id, role="beneficiary", party_kind="individual",
                   contact_id=beneficiary.id),
        TrustParty(tenant_id=tid, organization_id=trust.id, role="beneficiary", party_kind="other",
                   name="The children of Dan Smith"),
    ])
    application = LoanApplication(
        tenant_id=tid, user_id=broker.id, loan_type=LoanType.business_loan, amount=250000,
        status=ApplicationStatus.submitted, created_at=datetime.now(timezone.utc), applicant_type="company",
        business_name="SMITH FAMILY TRUST", business_organization_id=trust.id, assigned_broker_id=broker.id, referrer_id=referrer.id,
    )
    db.add(application)
    db.flush()
    g = ApplicationGuarantor(tenant_id=tid, application_id=application.id, organization_id=guarantor_co.id)
    db.add(g)
    db.flush()
    db.add_all([
        LoanApplicant(tenant_id=tid, application_id=application.id, contact_id=director.id, role="director"),
        LoanApplicant(tenant_id=tid, application_id=application.id, contact_id=signatory.id, role="director",
                      application_guarantor_id=g.id),
    ])
    lender = Lender(tenant_id=tid, name="Pepper Money")
    db.add(lender)
    db.flush()
    sub = LenderSubmission(tenant_id=tid, application_id=application.id, lender_id=lender.id, submitted_by_id=broker.id)
    db.add(sub)
    db.commit()

    out = {
        "slug": tenant.slug, "tid": tid, "app": application.id, "sub": sub.id,
        "trust": trust.id, "trustee_co": trustee_co.id, "guarantor_co": guarantor_co.id, "stranger_co": stranger_co.id,
        "beneficiary": beneficiary.id, "director": director.id, "signatory": signatory.id, "stranger": stranger.id,
        "users": {},
    }
    for key, u in (("admin", admin), ("broker", broker), ("other_broker", other_broker),
                   ("client", client), ("referrer", referrer)):
        out["users"][key] = {"Authorization": f"Bearer {create_access_token(u.id, u.role.value, tid)}",
                             "X-Tenant-Slug": tenant.slug}
    db.close()
    return out


def test_lender_qa_notes(deal):
    h = deal["users"]
    url = f"/api/applications/{deal['app']}/notes"
    with TestClient(app) as tc:
        # Staff-only whatever the request asks for; the lender must be on this loan.
        res = tc.post(url, json={"content": "Why the dip in March revenue?", "category": "lender_qa",
                                 "visibility": ["client"], "lender_submission_id": deal["sub"]}, headers=h["broker"])
        assert res.status_code == 201, res.text
        q = res.json()
        assert q["visibility"] == ["broker"] and q["lender_name"] == "Pepper Money" and q["answer"] is None
        bad = tc.post(url, json={"content": "x", "category": "lender_qa", "lender_submission_id": str(uuid.uuid4())},
                      headers=h["broker"])
        assert bad.status_code == 400
        assert tc.post(url, json={"content": "x", "category": "lender_qa"}, headers=h["referrer"]).status_code == 403
        assert tc.post(url, json={"content": "x", "category": "lender_qa"}, headers=h["client"]).status_code == 403

        # Any staff member may answer; that's stamped and can be cleared again.
        ans = tc.patch(f"{url}/{q['id']}", json={"answer": "  Seasonal — see BAS  "}, headers=h["admin"]).json()
        assert ans["answer"] == "Seasonal — see BAS" and ans["answered_by_name"] == "Desk Admin" and ans["answered_at"]
        assert tc.patch(f"{url}/{q['id']}", json={"answer": "x"}, headers=h["other_broker"]).status_code == 200
        # ...but only the author (or an admin) rewrites the question.
        assert tc.patch(f"{url}/{q['id']}", json={"content": "y"}, headers=h["other_broker"]).status_code == 403
        reopened = tc.patch(f"{url}/{q['id']}", json={"answer": ""}, headers=h["broker"]).json()
        assert reopened["answer"] is None and reopened["answered_at"] is None

        # Answered at creation; never seen by the client or referrer.
        both = tc.post(url, json={"content": "Asset age?", "answer": "2019", "category": "lender_qa"}, headers=h["broker"]).json()
        assert both["answer"] == "2019" and both["answered_by_name"] == "Desk Broker"
        assert tc.get(url, headers=h["referrer"]).json() == []
        # A Q&A answer can't ride along on another kind of note.
        deal_note = tc.post(url, json={"content": "General", "answer": "nope"}, headers=h["broker"]).json()
        assert deal_note["answer"] is None


def test_share_targets_and_sharing(deal):
    h = deal["users"]
    base = f"/api/applications/{deal['app']}/notes"
    with TestClient(app) as tc:
        assert tc.get(f"{base}/share-targets", headers=h["client"]).status_code == 403
        targets = tc.get(f"{base}/share-targets", headers=h["broker"]).json()
        by_id = {t["id"]: t for t in targets}
        assert by_id[deal["trust"]]["group"] == "borrower"
        assert by_id[deal["trustee_co"]] == {**by_id[deal["trustee_co"]], "group": "trust", "relationship": "Trustee (company)"}
        assert by_id[deal["beneficiary"]]["relationship"] == "Beneficiary"
        assert by_id[deal["guarantor_co"]]["group"] == "guarantors"
        assert by_id[deal["signatory"]]["relationship"] == "Guarantor signatory"
        assert by_id[deal["director"]]["group"] == "individuals"
        # Name-only parties and unrelated records are never offered.
        assert deal["stranger"] not in by_id and deal["stranger_co"] not in by_id
        assert len(targets) == 6

        note = tc.post(base, json={"content": "Trust deed is the 2019 restated deed", "category": "compliance"},
                       headers=h["broker"]).json()
        share_url = f"{base}/{note['id']}/shares"
        refused = tc.put(share_url, json={"targets": [{"type": "contact", "id": deal["stranger"]}]}, headers=h["broker"])
        assert refused.status_code == 400
        assert tc.put(share_url, json={"targets": []}, headers=h["client"]).status_code == 403

        shared = tc.put(share_url, json={"targets": [
            {"type": "organization", "id": deal["trustee_co"]},
            {"type": "contact", "id": deal["beneficiary"]},
            {"type": "organization", "id": deal["guarantor_co"]},
            {"type": "organization", "id": deal["guarantor_co"]},
        ]}, headers=h["broker"])
        assert shared.status_code == 200, shared.text
        names = {s["name"]: s for s in shared.json()["shared_with"]}
        assert set(names) == {"SMITH NOMINEES PTY LTD", "Bella Smith", "SMITH HOLDINGS PTY LTD"}
        assert names["Bella Smith"]["relationship"] == "Beneficiary" and names["Bella Smith"]["shared_by_name"] == "Desk Broker"

        # Setting the list again replaces it.
        again = tc.put(share_url, json={"targets": [{"type": "organization", "id": deal["trustee_co"]},
                                                    {"type": "contact", "id": deal["beneficiary"]}]}, headers=h["admin"]).json()
        assert {s["id"] for s in again["shared_with"]} == {deal["trustee_co"], deal["beneficiary"]}
        listed = next(n for n in tc.get(base, headers=h["broker"]).json() if n["id"] == note["id"])
        assert len(listed["shared_with"]) == 2

        # The trustee company isn't a party to the loan, yet its history now
        # carries the loan — with only the shared note, and no submissions.
        hist = tc.get(f"/api/notes-history/organization/{deal['trustee_co']}", headers=h["broker"]).json()
        assert len(hist["loans"]) == 1
        loan = hist["loans"][0]
        assert loan["shared_only"] and loan["roles"] == ["Notes shared"] and loan["submissions"] == []
        assert [n["id"] for n in loan["notes"]] == [note["id"]]
        # The beneficiary's page lists it, with how they relate to the loan.
        mine = tc.get(f"/api/notes-history/contact/{deal['beneficiary']}/shared-notes", headers=h["broker"]).json()
        assert [n["id"] for n in mine["notes"]] == [note["id"]]
        assert mine["notes"][0]["relationship"] == "Beneficiary" and mine["notes"][0]["loan"]["ref"].startswith("APP-")
        # Every broker sees it, including on loans another broker is handling.
        theirs = tc.get(f"/api/notes-history/contact/{deal['beneficiary']}/shared-notes", headers=h["other_broker"]).json()
        assert [n["id"] for n in theirs["notes"]] == [note["id"]] and "hidden_count" not in theirs

        # A personal note can't be shared, and making a note personal unshares it.
        personal = tc.post(base, json={"content": "mine", "visibility": ["personal"]}, headers=h["broker"]).json()
        learning = tc.post(base, json={"content": "my learning", "category": "learning", "visibility": ["personal"]},
                           headers=h["broker"]).json()
        # The other broker sees the loan's notes, but never the personal ones.
        theirs = tc.get(f"/api/notes-history/contact/{deal['director']}", headers=h["other_broker"]).json()
        seen = {n["id"] for loan in theirs["loans"] for n in loan["notes"]}
        assert learning["visibility"] == ["personal"]
        assert note["id"] in seen and personal["id"] not in seen and learning["id"] not in seen
        # Nor in the other broker's notes list for the loan; the author still has it.
        theirs_list = {n["id"] for n in tc.get(base, headers=h["other_broker"]).json()}
        mine_list = {n["id"] for n in tc.get(base, headers=h["broker"]).json()}
        assert learning["id"] not in theirs_list and learning["id"] in mine_list
        assert tc.put(f"{base}/{personal['id']}/shares", json={"targets": [{"type": "contact", "id": deal["director"]}]},
                      headers=h["broker"]).status_code == 400
        deal_note = tc.post(base, json={"content": "team"}, headers=h["broker"]).json()
        tc.put(f"{base}/{deal_note['id']}/shares", json={"targets": [{"type": "contact", "id": deal["director"]}]},
               headers=h["broker"])
        hidden = tc.patch(f"{base}/{deal_note['id']}", json={"visibility": ["personal"]}, headers=h["broker"]).json()
        assert hidden["shared_with"] == []

        # Deleting the note removes its shares.
        assert tc.delete(f"{base}/{note['id']}", headers=h["broker"]).status_code == 204
    db = SessionLocal()
    try:
        assert db.query(ApplicationNoteShare).filter(ApplicationNoteShare.note_id == note["id"]).count() == 0
    finally:
        db.close()


def test_merge_and_delete_move_shares(deal):
    h = deal["users"]
    db = SessionLocal()
    tid = deal["tid"]
    dup_contact = Contact(tenant_id=tid, first_name="Bella", last_name="Smith")
    dup_org = Organization(tenant_id=tid, name="SMITH NOMINEES PTY LTD")
    # Once on the loan, since unlinked: its share outlives the link until the entity goes.
    gone_org = Organization(tenant_id=tid, name="FORMER GUARANTOR PTY LTD")
    db.add_all([dup_contact, dup_org, gone_org])
    db.flush()
    notes = [ApplicationNote(tenant_id=tid, application_id=deal["app"], author_id=db.query(User.id).filter(
        User.tenant_id == tid, User.role == UserRole.broker).first()[0], content=f"n{i}", visibility="broker")
        for i in range(2)]
    db.add_all(notes)
    db.flush()
    # Note 0 is shared with both the primary and the duplicate; note 1 only with the duplicate.
    db.add_all([
        ApplicationNoteShare(tenant_id=tid, note_id=notes[0].id, contact_id=deal["beneficiary"]),
        ApplicationNoteShare(tenant_id=tid, note_id=notes[0].id, contact_id=dup_contact.id),
        ApplicationNoteShare(tenant_id=tid, note_id=notes[1].id, contact_id=dup_contact.id),
        ApplicationNoteShare(tenant_id=tid, note_id=notes[1].id, organization_id=dup_org.id),
        ApplicationNoteShare(tenant_id=tid, note_id=notes[1].id, organization_id=gone_org.id),
    ])
    db.commit()
    ids = {"dup_contact": dup_contact.id, "dup_org": dup_org.id, "gone_org": gone_org.id, "n0": notes[0].id, "n1": notes[1].id}
    db.close()

    with TestClient(app) as tc:
        res = tc.post("/api/contacts/merge", json={"primary_id": deal["beneficiary"], "duplicate_ids": [ids["dup_contact"]]},
                      headers=h["admin"])
        assert res.status_code == 200, res.text
        res = tc.post("/api/organizations/merge", json={"primary_id": deal["trustee_co"], "duplicate_ids": [ids["dup_org"]]},
                      headers=h["admin"])
        assert res.status_code == 200, res.text
    db = SessionLocal()
    try:
        contact_shares = db.query(ApplicationNoteShare).filter(ApplicationNoteShare.contact_id == deal["beneficiary"],
                                                               ApplicationNoteShare.note_id.in_([ids["n0"], ids["n1"]])).all()
        assert sorted(s.note_id for s in contact_shares) == sorted([ids["n0"], ids["n1"]])
        assert db.query(ApplicationNoteShare).filter(ApplicationNoteShare.contact_id == ids["dup_contact"]).count() == 0
        assert db.query(ApplicationNoteShare).filter(ApplicationNoteShare.organization_id == deal["trustee_co"],
                                                     ApplicationNoteShare.note_id == ids["n1"]).count() == 1
    finally:
        db.close()

    # Deleting an entity takes its shares with it.
    with TestClient(app) as tc:
        res = tc.delete(f"/api/organizations/{ids['gone_org']}", headers=h["admin"])
        assert res.status_code == 204, res.text
    db = SessionLocal()
    try:
        assert db.query(ApplicationNoteShare).filter(ApplicationNoteShare.organization_id == ids["gone_org"]).count() == 0
    finally:
        db.close()
