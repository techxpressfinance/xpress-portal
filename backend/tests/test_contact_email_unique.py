"""One email, one client: a contact can't be given an email another contact has."""
import uuid

from fastapi.testclient import TestClient

from app.database import SessionLocal
from app.main import app
from app.models.contact import Contact
from app.models.tenant import Tenant
from app.models.user import User, UserRole
from app.services.auth import create_access_token, hash_password


def _desk():
    db = SessionLocal()
    try:
        slug = f"eml{uuid.uuid4().hex[:8]}"
        tenant = Tenant(name="Email desk", slug=slug)
        db.add(tenant)
        db.flush()
        broker = User(email=f"b-{uuid.uuid4().hex[:8]}@example.com", password_hash=hash_password("Passw0rdOK"),
                      full_name="Desk Broker", role=UserRole.broker, tenant_id=tenant.id, email_verified=True)
        db.add(broker)
        # Two records that already shared an email before the rule.
        db.add_all([Contact(tenant_id=tenant.id, first_name="Old", last_name="One", email="shared@example.com"),
                    Contact(tenant_id=tenant.id, first_name="Old", last_name="Two", email="shared@example.com")])
        db.commit()
        token = create_access_token(broker.id, broker.role.value, tenant.id)
        return {"Authorization": f"Bearer {token}", "X-Tenant-Slug": slug}
    finally:
        db.close()


def test_same_email_is_refused_on_create_and_edit():
    h = _desk()
    with TestClient(app) as tc:
        jane = tc.post("/api/contacts", json={"first_name": "Jane", "last_name": "Citizen", "email": "jane@example.com"}, headers=h)
        assert jane.status_code == 201, jane.text
        jane = jane.json()

        # Live check, any case / spacing.
        res = tc.get("/api/contacts/email-check", params={"email": " JANE@Example.com "}, headers=h).json()
        assert res["taken"] and res["contact"] == {"id": jane["id"], "name": "Jane Citizen"}
        assert not tc.get("/api/contacts/email-check", params={"email": "jane@example.com", "exclude_id": jane["id"]},
                          headers=h).json()["taken"]

        # A second contact with Jane's email: refused, naming Jane.
        res = tc.post("/api/contacts", json={"first_name": "John", "last_name": "Doe", "email": "Jane@Example.com"}, headers=h)
        assert res.status_code == 409
        assert res.json()["detail"]["code"] == "duplicate_email"
        assert res.json()["detail"]["contact"]["id"] == jane["id"]

        # Without it, fine; then changing his email to Jane's is refused too.
        john = tc.post("/api/contacts", json={"first_name": "John", "last_name": "Doe", "email": "john@example.com"}, headers=h).json()
        assert tc.patch(f"/api/contacts/{john['id']}", json={"email": "jane@example.com"}, headers=h).status_code == 409
        # Jane re-saving her own email (another case) is fine.
        assert tc.patch(f"/api/contacts/{jane['id']}", json={"email": "JANE@example.com", "phone": "0400000000"}, headers=h).status_code == 200

        # Records that already shared an email can still be edited otherwise.
        olds = [c for c in tc.get("/api/contacts", params={"search": "Old"}, headers=h).json()["items"] if c["email"] == "shared@example.com"]
        assert len(olds) == 2
        res = tc.patch(f"/api/contacts/{olds[0]['id']}", json={"email": "shared@example.com", "phone": "0411111111"}, headers=h)
        assert res.status_code == 200, res.text
