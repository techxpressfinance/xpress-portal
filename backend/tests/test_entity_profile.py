"""Entity profile: accountant details and the business address history."""
import uuid

from fastapi.testclient import TestClient

from app.database import SessionLocal
from app.main import app
from app.models.contact import Organization
from app.models.organization_address import OrganizationAddress
from app.models.tenant import Tenant
from app.models.user import User, UserRole
from app.services.auth import create_access_token, hash_password


def _setup():
    db = SessionLocal()
    slug = f"prof{uuid.uuid4().hex[:8]}"
    tenant = Tenant(name="Profile desk", slug=slug)
    db.add(tenant)
    db.flush()
    users = {}
    for role in (UserRole.admin, UserRole.referrer):
        u = User(email=f"{role.value}-{uuid.uuid4().hex[:8]}@example.com", password_hash=hash_password("Passw0rdOK"),
                 full_name=f"{role.value.title()} Person", role=role, tenant_id=tenant.id, email_verified=True)
        db.add(u)
        db.flush()
        users[role.value] = {"Authorization": f"Bearer {create_access_token(u.id, u.role.value, tenant.id)}", "X-Tenant-Slug": slug}
    org = Organization(tenant_id=tenant.id, name="Acme Pty Ltd", address="1 Old St")
    db.add(org)
    db.commit()
    org_id = org.id
    db.close()
    return users, org_id


def test_accountant_details_round_trip():
    users, org_id = _setup()
    with TestClient(app) as tc:
        res = tc.patch(f"/api/organizations/{org_id}", json={
            "accountant_firm": "  Smith & Co  ", "accountant_name": "Jane Smith",
            "accountant_phone": "03 9000 0000", "accountant_email": "jane@smithco.example",
        }, headers=users["admin"])
        assert res.status_code == 200, res.text
        assert res.json()["accountant_firm"] == "Smith & Co"
        detail = tc.get(f"/api/organizations/{org_id}", headers=users["admin"]).json()
        assert detail["accountant_name"] == "Jane Smith"
        assert detail["addresses"] == []


def test_address_history_replaces_and_mirrors_current():
    users, org_id = _setup()
    url = f"/api/organizations/{org_id}/addresses"
    with TestClient(app) as tc:
        assert tc.put(url, json={"addresses": []}, headers=users["referrer"]).status_code == 403

        body = {
            "addresses": [
                {"address": "5 Old Rd", "suburb": "Richmond", "state": "VIC", "postcode": "3121",
                 "from_month": "2022-01", "to_month": "2024-05"},
                {"address": "10 New St", "suburb": "Melbourne", "state": "VIC", "postcode": "3000",
                 "from_month": "2024-06"},
            ],
            "note": "  ",
        }
        res = tc.put(url, json=body, headers=users["admin"])
        assert res.status_code == 200, res.text
        out = res.json()
        # Current address first; the entity's address mirrors it; blank note dropped.
        assert [a["address"] for a in out["addresses"]] == ["10 New St", "5 Old Rd"]
        assert out["address"] == "10 New St, Melbourne VIC 3000"
        assert out["note"] is None
        detail = tc.get(f"/api/organizations/{org_id}", headers=users["admin"]).json()
        assert detail["address"] == "10 New St, Melbourne VIC 3000"
        assert len(detail["addresses"]) == 2

        # Exactly one current address, months in order and not in the future.
        two_current = {"addresses": [{"address": "A"}, {"address": "B"}]}
        assert tc.put(url, json=two_current, headers=users["admin"]).status_code == 422
        none_current = {"addresses": [{"address": "A", "from_month": "2020-01", "to_month": "2021-01"}]}
        assert tc.put(url, json=none_current, headers=users["admin"]).status_code == 422
        backwards = {"addresses": [{"address": "A", "from_month": "2024-01", "to_month": "2023-01"}, {"address": "B"}]}
        assert tc.put(url, json=backwards, headers=users["admin"]).status_code == 422
        future = {"addresses": [{"address": "A", "from_month": "2999-01"}]}
        assert tc.put(url, json=future, headers=users["admin"]).status_code == 422
        bad_month = {"addresses": [{"address": "A", "from_month": "2024-13"}]}
        assert tc.put(url, json=bad_month, headers=users["admin"]).status_code == 422

        # A short history closed off with a note.
        res = tc.put(url, json={"addresses": [{"address": "10 New St", "from_month": "2024-06"}],
                                "note": "Client can't recall the earlier address"}, headers=users["admin"])
        assert res.json()["note"] == "Client can't recall the earlier address"
        assert res.json()["address"] == "10 New St"

        # Clearing the history clears the address.
        assert tc.put(url, json={"addresses": []}, headers=users["admin"]).json()["address"] is None


def test_merge_and_delete_carry_address_history():
    users, org_id = _setup()
    with TestClient(app) as tc:
        dup = tc.post("/api/organizations", json={"name": "Acme dup"}, headers=users["admin"]).json()
        tc.put(f"/api/organizations/{dup['id']}/addresses",
               json={"addresses": [{"address": "7 Dup Ave", "from_month": "2021-03"}]}, headers=users["admin"])
        tc.patch(f"/api/organizations/{dup['id']}", json={"accountant_firm": "Dup Accounting"}, headers=users["admin"])
        res = tc.post("/api/organizations/merge", json={"primary_id": org_id, "duplicate_ids": [dup["id"]]},
                      headers=users["admin"])
        assert res.status_code == 200, res.text
        detail = tc.get(f"/api/organizations/{org_id}", headers=users["admin"]).json()
        # The primary had no history, so it takes the duplicate's, and its address follows.
        assert [a["address"] for a in detail["addresses"]] == ["7 Dup Ave"]
        assert detail["address"] == "7 Dup Ave"
        assert detail["accountant_firm"] == "Dup Accounting"

        assert tc.delete(f"/api/organizations/{org_id}", headers=users["admin"]).status_code == 204
    db = SessionLocal()
    try:
        assert db.query(OrganizationAddress).filter(OrganizationAddress.organization_id == org_id).count() == 0
    finally:
        db.close()
