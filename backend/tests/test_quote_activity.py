"""Quote sheets show in the activity log: created, edited (one entry per editing
session, however often the editor autosaves), sent, duplicated and deleted.
Sheets on an application log to its timeline; clients never see them there."""
import json
import uuid
from datetime import datetime, timedelta, timezone

from fastapi.testclient import TestClient

from app.database import SessionLocal
from app.main import app
from app.models.activity_log import ActivityLog
from app.models.loan_application import ApplicationStatus, LoanApplication, LoanType
from app.models.tenant import Tenant
from app.models.user import User, UserRole
from app.services.auth import create_access_token, hash_password


def _setup():
    db = SessionLocal()
    try:
        slug = f"qa{uuid.uuid4().hex[:8]}"
        tenant = Tenant(name="Quote Activity", slug=slug)
        db.add(tenant)
        db.flush()
        users = {
            role: User(email=f"{role}-{slug}@example.com", password_hash=hash_password("Passw0rdOK"), full_name=role.title(),
                       role=UserRole(role), tenant_id=tenant.id, email_verified=True)
            for role in ("admin", "client")
        }
        db.add_all(users.values())
        db.flush()
        loan = LoanApplication(tenant_id=tenant.id, user_id=users["client"].id, loan_type=LoanType.vehicle,
                               amount=50000, status=ApplicationStatus.approval)
        db.add(loan)
        db.commit()
        user_ids = {role: u.id for role, u in users.items()}
        tenant_id, loan_id = tenant.id, loan.id

        def headers(role):
            token = create_access_token(user_ids[role], role, tenant_id)
            return {"Authorization": f"Bearer {token}", "X-Tenant-Slug": slug}
        return headers, loan_id, tenant_id
    finally:
        db.close()


def _logs(tenant_id, action=None):
    db = SessionLocal()
    try:
        q = db.query(ActivityLog).filter(ActivityLog.tenant_id == tenant_id)
        if action:
            q = q.filter(ActivityLog.action == action)
        return [(log.action, log.entity_type, log.entity_id, json.loads(log.details or "{}"))
                for log in q.order_by(ActivityLog.created_at).all()]
    finally:
        db.close()


def _params(**over):
    return json.dumps({"asset_description": "Hilux", "asset_price": 50000, "interest_rate": 8,
                       "fee_financed": {"vir_fee": False}, "quote_lender_id": "abc", **over})


def test_application_quote_sheet_activity():
    headers, app_id, tenant_id = _setup()
    h = headers("admin")
    base = f"/api/applications/{app_id}/quote-sheets"
    with TestClient(app) as tc:
        res = tc.post(base, json={"title": "Hilux", "sheet_type": "client_quote", "input_parameters": _params(), "options": []}, headers=h)
        assert res.status_code == 201, res.text
        sheet_id = res.json()["id"]
        [(action, etype, eid, details)] = _logs(tenant_id)
        assert (action, etype, eid) == ("quote_sheet_created", "application", app_id)
        assert details["quote"] == "Client quote v1 — Hilux"

        # Three autosaves in one sitting make one entry, first value → last value.
        tc.patch(f"{base}/{sheet_id}", json={"input_parameters": _params(asset_price=52000)}, headers=h)
        tc.patch(f"{base}/{sheet_id}", json={"input_parameters": _params(asset_price=55000, interest_rate=8.5)}, headers=h)
        tc.patch(f"{base}/{sheet_id}", json={"input_parameters": _params(asset_price=55000, interest_rate=8.5,
                                                                         fee_financed={"vir_fee": True}),
                                             "broker_notes": "rate held to Friday"}, headers=h)
        [edit] = _logs(tenant_id, "quote_sheet_updated")
        changes = {c["field"]: (c["from"], c["to"]) for c in edit[3]["changes"]}
        assert changes == {
            "asset_price": ("50000", "55000"),
            "interest_rate": ("8", "8.50"),
            "fee_financed_vir_fee": ("No", "Yes"),
            "broker_notes": (None, "rate held to Friday"),
        }  # ids (quote_lender_id) never show

        # Putting a value back drops it; a save with nothing changed logs nothing.
        tc.patch(f"{base}/{sheet_id}", json={"input_parameters": _params(asset_price=50000, interest_rate=8.5,
                                                                         fee_financed={"vir_fee": True}),
                                             "broker_notes": "rate held to Friday"}, headers=h)
        [edit] = _logs(tenant_id, "quote_sheet_updated")
        assert "asset_price" not in {c["field"] for c in edit[3]["changes"]}

        # A later sitting is a new entry.
        db = SessionLocal()
        try:
            db.query(ActivityLog).filter(ActivityLog.action == "quote_sheet_updated", ActivityLog.tenant_id == tenant_id) \
                .update({ActivityLog.created_at: datetime.now(timezone.utc) - timedelta(hours=1)})
            db.commit()
        finally:
            db.close()
        tc.patch(f"{base}/{sheet_id}", json={"title": "Hilux SR5"}, headers=h)
        assert len(_logs(tenant_id, "quote_sheet_updated")) == 2

        res = tc.post(f"{base}/{sheet_id}/duplicate", headers=h)
        copy_id = res.json()["id"]
        [dup] = _logs(tenant_id, "quote_sheet_duplicated")
        assert dup[3]["copied_from"] == "Client quote v1 — Hilux SR5"

        tc.patch(f"{base}/{sheet_id}", json={"status": "sent"}, headers=h)
        assert len(_logs(tenant_id, "quote_sheet_sent")) == 1
        assert tc.delete(f"{base}/{copy_id}", headers=h).status_code == 204
        [deleted] = _logs(tenant_id, "quote_sheet_deleted")
        assert deleted[3]["quote"] == "Client quote v2 — Hilux SR5"

        # On the application's timeline for staff; never for the client.
        staff = {e["action"] for e in tc.get(f"/api/activity-logs/application/{app_id}", headers=h).json()}
        assert {"quote_sheet_created", "quote_sheet_updated", "quote_sheet_sent"} <= staff
        client = tc.get(f"/api/activity-logs/application/{app_id}", headers=headers("client")).json()
        assert not [e for e in client if e["action"].startswith("quote_sheet_")]


def test_standalone_quote_sheet_activity():
    headers, _app_id, tenant_id = _setup()
    h = headers("admin")
    with TestClient(app) as tc:
        res = tc.post("/api/quote-sheets", json={"sheet_type": "client_quote", "input_parameters": "{}", "options": []}, headers=h)
        assert res.status_code == 201, res.text
        sheet_id = res.json()["id"]
        [(action, etype, eid, details)] = _logs(tenant_id)
        assert (action, etype, eid) == ("quote_sheet_created", "quote_sheet", sheet_id)
        assert details["quote"].startswith("Client quote v")
