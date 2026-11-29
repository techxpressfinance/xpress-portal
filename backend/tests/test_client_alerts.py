"""Client alerts follow the borrower, not the file's owner account.

Regression: an alert raised on an entity's file also showed on the owner's
personal file (and on files a staff member created, on every file of theirs),
because alerts were keyed on the file's owner user.
"""
import uuid
from datetime import datetime, timezone

import pytest
from fastapi.testclient import TestClient

from app.database import SessionLocal
from app.main import app
from app.models.contact import Contact, Organization
from app.models.loan_application import ApplicationStatus, LoanApplication, LoanType
from app.models.tenant import Tenant
from app.models.user import User, UserRole
from app.services.auth import create_access_token, hash_password


def _user(db, tid, role, name):
    u = User(email=f"{role.value}-{uuid.uuid4().hex[:8]}@example.com", password_hash=hash_password("Passw0rdOK"),
             full_name=name, role=role, tenant_id=tid, email_verified=True)
    db.add(u)
    db.flush()
    return u


def _app(db, tid, user_id, loan_type=LoanType.vehicle, **kw):
    a = LoanApplication(tenant_id=tid, user_id=user_id, loan_type=loan_type, amount=50000,
                        status=ApplicationStatus.submitted, created_at=datetime.now(timezone.utc), **kw)
    db.add(a)
    db.flush()
    return a


@pytest.fixture(scope="module")
def files():
    db = SessionLocal()
    slug = f"alrt{uuid.uuid4().hex[:8]}"
    tenant = Tenant(name="Alert desk", slug=slug)
    db.add(tenant)
    db.flush()
    tid = tenant.id
    broker = _user(db, tid, UserRole.broker, "Desk Broker")
    client = _user(db, tid, UserRole.client, "Sidd Client")
    kepler = Organization(tenant_id=tid, name="KEPLER AUSTRALIA PTY LTD")
    other_org = Organization(tenant_id=tid, name="OTHER CO PTY LTD")
    jane = Contact(tenant_id=tid, first_name="Jane", last_name="Walkin")
    bob = Contact(tenant_id=tid, first_name="Bob", last_name="Walkin")
    db.add_all([kepler, other_org, jane, bob])
    db.flush()
    db.refresh(client)
    assert client.contact_id  # every client account is linked to its person
    out = {
        "slug": slug, "broker": broker.id, "client": client.id, "client_contact": client.contact_id, "kepler": kepler.id,
        # One client account owning a personal file and an entity file.
        "personal": _app(db, tid, client.id, applicant_first_name="Sidd").id,
        "personal_2": _app(db, tid, client.id, applicant_first_name="Sidd", loan_type=LoanType.home_loan).id,
        # The same person's file, made by the team (owned by the broker).
        "personal_by_staff": _app(db, tid, broker.id, contact_id=client.contact_id, applicant_first_name="Sidd").id,
        "kepler_app": _app(db, tid, client.id, applicant_type="company", business_name="KEPLER AUSTRALIA PTY LTD",
                           business_organization_id=kepler.id).id,
        "kepler_app_2": _app(db, tid, broker.id, applicant_type="company", business_name="KEPLER AUSTRALIA PTY LTD",
                             business_organization_id=kepler.id).id,
        # Files the broker created for other borrowers — all owned by the broker.
        "other_entity": _app(db, tid, broker.id, applicant_type="company", business_name="OTHER CO PTY LTD",
                             business_organization_id=other_org.id).id,
        "jane": _app(db, tid, broker.id, contact_id=jane.id, applicant_first_name="Jane").id,
        "bob": _app(db, tid, broker.id, contact_id=bob.id, applicant_first_name="Bob").id,
        "nobody": _app(db, tid, broker.id, applicant_first_name="No contact").id,
    }
    db.commit()
    db.close()
    return out


def _h(slug, user_id):
    db = SessionLocal()
    try:
        u = db.get(User, user_id)
        token = create_access_token(u.id, u.role.value, u.tenant_id)
    finally:
        db.close()
    return {"Authorization": f"Bearer {token}", "X-Tenant-Slug": slug}


def _ids(tc, app_id, h):
    res = tc.get(f"/api/applications/{app_id}/alerts", headers=h)
    assert res.status_code == 200, res.text
    return {a["id"] for a in res.json()}


def test_entity_alert_stays_on_the_entitys_files(files):
    with TestClient(app) as tc:
        h = _h(files["slug"], files["broker"])
        res = tc.post(f"/api/applications/{files['kepler_app']}/alerts", json={"content": "Kepler: ATO debt"}, headers=h)
        assert res.status_code == 201, res.text
        alert = res.json()
        assert alert["organization_id"] == files["kepler"] and alert["client_id"] is None

        # On every Kepler file, whoever owns it…
        assert alert["id"] in _ids(tc, files["kepler_app"], h)
        assert alert["id"] in _ids(tc, files["kepler_app_2"], h)
        # …and not on the same client's personal file, or anyone else's.
        for other in ("personal", "other_entity", "jane", "bob", "nobody"):
            assert alert["id"] not in _ids(tc, files[other], h), other


def test_client_alert_shows_on_all_their_files_but_not_their_entitys(files):
    with TestClient(app) as tc:
        h = _h(files["slug"], files["broker"])
        alert = tc.post(f"/api/applications/{files['personal']}/alerts", json={"content": "Sidd: call first"}, headers=h).json()
        assert alert["contact_id"] == files["client_contact"] and alert["organization_id"] is None
        # Every file of this person's — theirs, and the one the team made for them…
        for mine in ("personal", "personal_2", "personal_by_staff"):
            assert alert["id"] in _ids(tc, files[mine], h), mine
        # …but not the entity's, nor anyone else's.
        for other in ("kepler_app", "kepler_app_2", "jane", "bob", "nobody"):
            assert alert["id"] not in _ids(tc, files[other], h), other


def test_old_alert_on_a_client_account_still_shows_on_their_files(files):
    from app.models.client_alert import ClientAlert
    db = SessionLocal()
    try:
        client = db.get(User, files["client"])
        old = ClientAlert(tenant_id=client.tenant_id, client_id=client.id, author_id=files["broker"], content="From before")
        db.add(old)
        db.commit()
        old_id = old.id
    finally:
        db.close()
    with TestClient(app) as tc:
        h = _h(files["slug"], files["broker"])
        assert old_id in _ids(tc, files["personal"], h)
        assert old_id in _ids(tc, files["personal_by_staff"], h)
        assert old_id not in _ids(tc, files["kepler_app"], h)
        assert tc.delete(f"/api/applications/{files['personal_2']}/alerts/{old_id}", headers=h).status_code == 204


def test_staff_created_files_dont_share_alerts(files):
    with TestClient(app) as tc:
        h = _h(files["slug"], files["broker"])
        jane = tc.post(f"/api/applications/{files['jane']}/alerts", json={"content": "Jane only"}, headers=h).json()
        lone = tc.post(f"/api/applications/{files['nobody']}/alerts", json={"content": "This file only"}, headers=h).json()
        assert jane["contact_id"] and jane["client_id"] is None
        assert lone["application_id"] == files["nobody"]
        assert jane["id"] in _ids(tc, files["jane"], h)
        for other in ("bob", "nobody", "other_entity", "kepler_app_2"):
            assert jane["id"] not in _ids(tc, files[other], h), other
        assert lone["id"] not in _ids(tc, files["bob"], h)

        # An alert can only be deleted through a file that shows it.
        assert tc.delete(f"/api/applications/{files['bob']}/alerts/{jane['id']}", headers=h).status_code == 404
        assert tc.delete(f"/api/applications/{files['jane']}/alerts/{jane['id']}", headers=h).status_code == 204


def test_clients_and_referrers_cant_read_alerts(files):
    with TestClient(app) as tc:
        res = tc.get(f"/api/applications/{files['personal']}/alerts", headers=_h(files["slug"], files["client"]))
        assert res.status_code == 403
