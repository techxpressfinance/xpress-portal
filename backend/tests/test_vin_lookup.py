"""A VIN already on file anywhere in the portal is flagged to the desk."""
import json
import uuid
from datetime import date, datetime, timezone

import pytest
from fastapi.testclient import TestClient

from app.database import SessionLocal
from app.main import app
from app.models.arrears import ArrearsRecord
from app.models.contact import Contact, Organization
from app.models.lending_history_entry import LendingHistoryEntry
from app.models.loan_application import ApplicationStatus, LoanApplication, LoanType
from app.models.tax_invoice import SupplierType, TaxInvoice
from app.models.tenant import Tenant
from app.models.user import User, UserRole
from app.services.auth import create_access_token, hash_password

VIN = "1HGCM82633A004352"
OTHER_VIN = "JH4KA8260MC000000"
LONE_VIN = "WVWZZZ1JZXW000001"


def _blob(vin):
    return json.dumps({"loan_type_details": {"vehicle_details": {"identifier_type": "vin", "vin": vin}}})


def _user(db, tid, role):
    u = User(email=f"{role.value}-{uuid.uuid4().hex[:8]}@example.com", password_hash=hash_password("Passw0rdOK"),
             full_name=role.value.title(), role=role, tenant_id=tid, email_verified=True)
    db.add(u)
    db.flush()
    return u


def _app(db, tid, user_id, vin, **kw):
    a = LoanApplication(tenant_id=tid, user_id=user_id, loan_type=LoanType.vehicle, amount=40000,
                        status=ApplicationStatus.submitted, created_at=datetime.now(timezone.utc),
                        lend_extra_data=_blob(vin), **kw)
    db.add(a)
    db.flush()
    return a


@pytest.fixture(scope="module")
def desk():
    db = SessionLocal()
    slug = f"vin{uuid.uuid4().hex[:8]}"
    tenant = Tenant(name="VIN desk", slug=slug)
    db.add(tenant)
    db.flush()
    tid = tenant.id
    broker = _user(db, tid, UserRole.broker)
    client = _user(db, tid, UserRole.client)
    referrer = _user(db, tid, UserRole.referrer)
    alice = Contact(tenant_id=tid, first_name="Alice", last_name="First")
    org = Organization(tenant_id=tid, name="BOB HAULAGE PTY LTD")
    db.add_all([alice, org])
    db.flush()
    mine = _app(db, tid, broker.id, VIN, applicant_first_name="Carol", applicant_last_name="Current")
    earlier = _app(db, tid, broker.id, VIN, applicant_first_name="Alice", applicant_last_name="First")
    unrelated = _app(db, tid, broker.id, LONE_VIN, applicant_first_name="Zed", applicant_last_name="Other")
    # The same deal's own records don't count as "elsewhere"…
    db.add(TaxInvoice(tenant_id=tid, application_id=mine.id, supplier_type=SupplierType.dealer, asset_vin=VIN))
    # …another deal's do.
    db.add(ArrearsRecord(tenant_id=tid, organization_id=org.id, lender_name="Pepper", vin=VIN.lower(),
                         file_type="arrears", in_arrears_since=date(2026, 1, 1)))
    db.add(LendingHistoryEntry(tenant_id=tid, contact_id=alice.id, lender_name="Macquarie", amount=30000,
                               vin=f"{OTHER_VIN}\n{VIN}", closure_status="paid_off"))
    db.commit()
    out = {"slug": slug, "broker": broker.id, "client": client.id, "referrer": referrer.id,
           "mine": mine.id, "earlier": earlier.id, "unrelated": unrelated.id, "org": org.id}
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


def test_application_page_flags_the_vin_elsewhere(desk):
    with TestClient(app) as tc:
        res = tc.get(f"/api/applications/{desk['mine']}/vin-matches", headers=_h(desk["slug"], desk["broker"]))
        assert res.status_code == 200, res.text
        [entry] = res.json()
        assert entry["vin"] == VIN
        kinds = {(m["kind"], m["name"]) for m in entry["matches"]}
        assert kinds == {
            ("application", "Alice First"),
            ("arrears", "BOB HAULAGE PTY LTD"),
            ("commitment", "Alice First"),
        }  # not its own tax invoice, not the unrelated VIN
        commitment = next(m for m in entry["matches"] if m["kind"] == "commitment")
        assert "paid off" in commitment["detail"]

        none = tc.get(f"/api/applications/{desk['unrelated']}/vin-matches", headers=_h(desk["slug"], desk["broker"])).json()
        assert none == []


def test_typed_vin_check(desk):
    with TestClient(app) as tc:
        h = _h(desk["slug"], desk["broker"])
        # Typed on a new record (spaces/lowercase tolerated): everything carrying it.
        res = tc.get("/api/vin-check", params={"vin": f" {VIN[:8].lower()} {VIN[8:]} "}, headers=h).json()
        assert res["vin"] == VIN
        assert {m["kind"] for m in res["matches"]} == {"application", "tax_invoice", "arrears", "commitment"}
        # Editing the arrears record itself leaves it out.
        arrears_id = next(m["id"] for m in res["matches"] if m["kind"] == "arrears")
        res = tc.get("/api/vin-check", params={"vin": VIN, "exclude_kind": "arrears", "exclude_id": arrears_id}, headers=h).json()
        assert "arrears" not in {m["kind"] for m in res["matches"]}
        assert tc.get("/api/vin-check", params={"vin": "NOTONFILE12345678"}, headers=h).json()["matches"] == []
        assert tc.get("/api/vin-check", params={"vin": "%"}, headers=h).json()["matches"] == []


def test_clients_and_referrers_cant_look_up_vins(desk):
    with TestClient(app) as tc:
        for who in ("client", "referrer"):
            h = _h(desk["slug"], desk[who])
            assert tc.get("/api/vin-check", params={"vin": VIN}, headers=h).status_code == 403
            assert tc.get(f"/api/applications/{desk['mine']}/vin-matches", headers=h).status_code == 403
