"""Commitment schedule lines carry a status — Running, Paid off or Refinanced —
set from the add/edit form; closed ones leave the totals and list as closed."""
import uuid

from fastapi.testclient import TestClient

from app.database import SessionLocal
from app.main import app
from app.models.contact import Contact
from app.models.tenant import Tenant
from app.models.user import User, UserRole
from app.services.auth import create_access_token, hash_password


def _setup():
    db = SessionLocal()
    try:
        slug = f"cmt{uuid.uuid4().hex[:8]}"
        tenant = Tenant(name="Commitments", slug=slug)
        db.add(tenant)
        db.flush()
        broker = User(email=f"b-{uuid.uuid4().hex[:8]}@example.com", password_hash=hash_password("Passw0rdOK"),
                      full_name="Desk Broker", role=UserRole.broker, tenant_id=tenant.id, email_verified=True)
        contact = Contact(tenant_id=tenant.id, first_name="Pat", last_name="Holder")
        db.add_all([broker, contact])
        db.commit()
        token = create_access_token(broker.id, broker.role.value, tenant.id)
        return {"Authorization": f"Bearer {token}", "X-Tenant-Slug": slug}, contact.id
    finally:
        db.close()


def _row(schedule, lender):
    for section in schedule["sections"]:
        for r in section["rows"]:
            if r["lender_name"] == lender:
                return "running", r
    for r in schedule["closed"]:
        if r["lender_name"] == lender:
            return r["closure"]["status"], r
    raise AssertionError(f"{lender} not on the schedule")


def test_status_from_the_form():
    h, contact_id = _setup()
    base = f"/api/commitment-schedules/contact/{contact_id}/lines"
    with TestClient(app) as tc:
        # Added as running (the default) and as already paid off.
        assert tc.post(base, json={"lender_name": "Running Bank", "amount": 10000}, headers=h).status_code == 201
        res = tc.post(base, json={"lender_name": "Old Bank", "amount": 5000, "contract_status": "paid_off"}, headers=h)
        assert res.status_code == 201, res.text
        sched = res.json()
        assert _row(sched, "Running Bank")[0] == "running"
        assert _row(sched, "Old Bank")[0] == "paid_off"
        assert sched["totals"]["amount"] == 10000  # the paid-off one is out of the totals

        # Switched to refinanced (keeps its notes), then back to running.
        _, old = _row(sched, "Old Bank")
        sched = tc.patch(f"{base}/{old['id']}", json={"contract_status": "refinanced"}, headers=h).json()
        assert _row(sched, "Old Bank")[0] == "refinanced"
        sched = tc.patch(f"{base}/{old['id']}", json={"contract_status": "running"}, headers=h).json()
        assert _row(sched, "Old Bank")[0] == "running"
        assert sched["totals"]["amount"] == 15000

        # Editing other fields leaves the status alone.
        _, run = _row(sched, "Running Bank")
        sched = tc.patch(f"{base}/{run['id']}", json={"contract_status": "paid_off"}, headers=h).json()
        sched = tc.patch(f"{base}/{run['id']}", json={"notes": "payout letter on file"}, headers=h).json()
        assert _row(sched, "Running Bank")[0] == "paid_off"

        assert tc.patch(f"{base}/{run['id']}", json={"contract_status": "bogus"}, headers=h).status_code == 422
