"""The client's copy of a quote follows the desk's display choices — the range
above all — and never carries the desk's working (lender rate, brokerage,
lender correction)."""
import json
import uuid

import pytest
from fastapi.testclient import TestClient

from app.database import SessionLocal
from app.main import app
from app.models.loan_application import ApplicationStatus, LoanApplication, LoanType
from app.models.quote_sheet import QuoteOption, QuoteSheet, QuoteSheetStatus
from app.models.tenant import Tenant
from app.models.user import User, UserRole
from app.services import email as email_service
from app.services.auth import create_access_token, hash_password
from app.services.quote_display import (
    client_input_parameters,
    client_repayments,
    repayment_range,
)

PASSWORD = "Passw0rdOK"
INTERNAL = {"interest_rate": 8, "brokerage_percent": 4, "brokerage_amount": 2000, "lender_correction": -2.5,
            "quote_lender_id": "abc", "some_future_input": 1}
DISPLAY = {"terms_in_months": True, "asset_description": "Excavator", "selected_terms": [60], "repayment_range": 50,
           "show_total_interest": False, "show_weekly": True}


@pytest.fixture(scope="module")
def seeded():
    db = SessionLocal()
    slug = f"q{uuid.uuid4().hex[:8]}"
    tenant = Tenant(name="Quote Desk", slug=slug)
    db.add(tenant)
    db.flush()
    users = {
        role: User(email=f"{role}-{slug}@example.com", password_hash=hash_password(PASSWORD), full_name=role.title(),
                   role=UserRole(role), tenant_id=tenant.id, email_verified=True)
        for role in ("admin", "client")
    }
    db.add_all(users.values())
    db.flush()
    loan = LoanApplication(tenant_id=tenant.id, user_id=users["client"].id, loan_type=LoanType.vehicle,
                           amount=50000, status=ApplicationStatus.approval)
    db.add(loan)
    db.flush()

    def sheet(app_id, **params):
        s = QuoteSheet(tenant_id=tenant.id, application_id=app_id, version=1, title="Quote", broker_notes="internal",
                       status=QuoteSheetStatus.sent, created_by_id=users["admin"].id,
                       input_parameters=json.dumps({**DISPLAY, **INTERNAL, **params}))
        db.add(s)
        db.flush()
        db.add(QuoteOption(quote_sheet_id=s.id, lender_name="5 Year", loan_term_months=60, sort_order=0,
                           repayment_monthly=1047.39, repayment_weekly=241.71))
        return s

    sheets = {"app": sheet(loan.id), "range": sheet(None), "exact": sheet(None, repayment_range=0),
              "no_weekly": sheet(None, show_weekly=False)}
    db.commit()
    ids = {"slug": slug, "tenant_id": tenant.id, "app_id": loan.id, **{k: s.id for k, s in sheets.items()},
           **{f"{r}_id": u.id for r, u in users.items()}}
    db.close()
    return ids


def _headers(seeded, role):
    # A token straight off, not a login: logins are rate limited across the suite.
    token = create_access_token(seeded[f"{role}_id"], role, seeded["tenant_id"])
    return {"Authorization": f"Bearer {token}", "X-Tenant-Slug": seeded["slug"]}


def test_client_gets_display_choices_only(seeded):
    url = f"/api/applications/{seeded['app_id']}/quote-sheets"
    with TestClient(app) as tc:
        headers = _headers(seeded, "client")
        for body in (tc.get(url, headers=headers).json()[0], tc.get(f"{url}/{seeded['app']}", headers=headers).json()):
            assert json.loads(body["input_parameters"]) == DISPLAY
            assert body["broker_notes"] is None


def test_staff_still_get_everything(seeded):
    with TestClient(app) as tc:
        body = tc.get(f"/api/applications/{seeded['app_id']}/quote-sheets/{seeded['app']}",
                      headers=_headers(seeded, "admin")).json()
        assert json.loads(body["input_parameters"]) == {**DISPLAY, **INTERNAL}
        assert body["broker_notes"] == "internal"


def _send(monkeypatch, seeded, key):
    sent = []
    monkeypatch.setattr(email_service, "EMAIL_ENABLED", True)
    monkeypatch.setattr(email_service, "_send_async", lambda *a, **k: sent.append(a))
    with TestClient(app) as tc:
        r = tc.post(f"/api/quote-sheets/{seeded[key]}/send-email", json={"to_email": "someone@example.com"},
                    headers=_headers(seeded, "admin"))
        assert r.status_code == 200, r.text
    [(_, _, text, html)] = [a for a in sent if a[0] == "someone@example.com"]
    return text, html


def test_email_shows_the_range_and_not_the_exact_figure(monkeypatch, seeded):
    for part in _send(monkeypatch, seeded, "range"):
        assert "$997.39 – $1,097.39" in part
        assert "$230.17 – $253.24" in part
        assert "1,047.39" not in part and "241.71" not in part


def test_email_shows_one_figure_when_the_range_is_zero(monkeypatch, seeded):
    for part in _send(monkeypatch, seeded, "exact"):
        assert "$1,047.39" in part and "$241.71" in part
        assert " – $" not in part


def test_email_leaves_out_weekly_when_hidden(monkeypatch, seeded):
    for part in _send(monkeypatch, seeded, "no_weekly"):
        assert "$997.39 – $1,097.39" in part
        assert "230.17" not in part and "/wk" not in part and "Weekly" not in part


def test_lender_is_named_only_when_switched_on():
    assert client_input_parameters(json.dumps({"show_lender": False, "quote_lender_name": "Big Bank"})) is None
    shown = json.loads(client_input_parameters(json.dumps({"show_lender": True, "quote_lender_name": "Big Bank"})))
    assert shown == {"show_lender": True, "quote_lender_name": "Big Bank"}


@pytest.mark.parametrize("raw", [None, "", "not json", "[]"])
def test_unreadable_parameters_show_nothing(raw):
    assert client_input_parameters(raw) is None


@pytest.mark.parametrize("value,expected", [(None, None), (0, None), ("", None), (-5, None), ("x", None), (50, 50.0)])
def test_repayment_range(value, expected):
    assert repayment_range({"repayment_range": value}) == expected


def test_range_never_goes_below_zero():
    assert client_repayments(30.0, 6.92, 50.0) == {"monthly": (0.0, 80.0), "weekly": (0.0, 18.46)}
