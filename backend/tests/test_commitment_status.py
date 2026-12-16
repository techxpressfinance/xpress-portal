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


def test_paid_off_loans_in_the_download():
    """Paid-off loans can go in the download, split ours / other brokers, after
    the totals and never in them."""
    import io
    from datetime import datetime, timezone

    from openpyxl import load_workbook

    from app.models.loan_application import ApplicationStatus, LoanApplication, LoanType

    h, contact_id = _setup()
    db = SessionLocal()
    try:
        contact = db.get(Contact, contact_id)
        owner = db.query(User).filter(User.tenant_id == contact.tenant_id).first()
        db.add(LoanApplication(tenant_id=contact.tenant_id, user_id=owner.id, contact_id=contact_id, loan_type=LoanType.vehicle,
                               amount=30000, status=ApplicationStatus.settled, approval_lender_name="Our Lender",
                               settled_at=datetime(2024, 3, 1), created_at=datetime.now(timezone.utc)))
        db.commit()
    finally:
        db.close()
    sched_url = f"/api/commitment-schedules/contact/{contact_id}"
    with TestClient(app) as tc:
        tc.post(f"{sched_url}/lines", json={"lender_name": "Outside Bank", "amount": 5000, "contract_status": "paid_off"}, headers=h)
        tc.post(f"{sched_url}/lines", json={"lender_name": "Live Bank", "amount": 8000}, headers=h)
        sched = tc.get(sched_url, headers=h).json()
        _, ours = _row(sched, "Our Lender")
        sched = tc.patch(f"{sched_url}/lines/{ours['id']}", json={"contract_status": "refinanced"}, headers=h).json()

        by_key = {s["key"]: s for s in sched["closed_sections"]}
        assert [r["lender_name"] for r in by_key["ours"]["rows"]] == ["Our Lender"]
        assert [r["lender_name"] for r in by_key["other"]["rows"]] == ["Outside Bank"]
        assert by_key["ours"]["title"].startswith("Paid off")
        assert sched["totals"]["amount"] == 8000

        def cells(**params):
            res = tc.get(f"{sched_url}/xlsx", params=params, headers=h)
            assert res.status_code == 200, res.text
            ws = load_workbook(io.BytesIO(res.content)).active
            return [str(v) for row in ws.iter_rows(values_only=True) for v in row if v is not None]

        plain = cells()
        assert "Outside Bank" not in plain and "Our Lender" not in plain
        for view in ("schedule", "ppsr"):
            full = cells(include_closed="true", view=view)
            assert any(v.startswith("PAID OFF — LOANS BY") for v in full)
            assert "PAID OFF — LOANS BY OTHER BROKERS / DIRECT" in full
            assert "Outside Bank" in full and "Our Lender" in full
            assert any(v.startswith("Paid off ") for v in full) and any(v.startswith("Refinanced ") for v in full)


def test_lending_history_shows_the_same_status():
    """A historical loan on the contact page is the same contract as its
    schedule line: closing it on either side shows in the contact's lending
    history, with the date and notes."""
    h, contact_id = _setup()
    with TestClient(app) as tc:
        res = tc.post(f"/api/contacts/{contact_id}/lending-history", json={"lender_name": "Westpac", "amount": 32500}, headers=h)
        assert res.status_code == 201, res.text
        entry = res.json()
        assert entry["closure_status"] is None

        def history():
            return {e["id"]: e for e in tc.get(f"/api/contacts/{contact_id}", headers=h).json()["lending_history"]}

        res = tc.post(f"/api/commitment-schedules/contracts/{entry['id']}/close",
                      json={"status": "paid_off", "notes": "payout letter on file"}, headers=h)
        assert res.status_code == 200, res.text
        closed = history()[entry["id"]]
        assert closed["closure_status"] == "paid_off"
        assert closed["closure_notes"] == "payout letter on file"
        assert closed["closed_at"]

        # Switched to another outcome from the schedule's line — notes kept.
        tc.patch(f"/api/commitment-schedules/contact/{contact_id}/lines/{entry['id']}", json={"contract_status": "refinanced"}, headers=h)
        switched = history()[entry["id"]]
        assert switched["closure_status"] == "refinanced"
        assert switched["closure_notes"] == "payout letter on file"

        assert tc.post(f"/api/commitment-schedules/contracts/{entry['id']}/reopen", headers=h).status_code == 200
        reopened = history()[entry["id"]]
        assert reopened["closure_status"] is None and reopened["closed_at"] is None
