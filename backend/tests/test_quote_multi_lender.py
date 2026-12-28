"""One client quote can compare up to four lenders, each with its own rate,
balloons and fees. Every option says whose it is, a save replaces the options in
one go, and the client's copy shows no more of a lender than a single-lender
quote does."""
import json
import uuid

import pytest
from fastapi.testclient import TestClient

from app.database import SessionLocal
from app.main import app
from app.models.activity_log import ActivityLog
from app.models.loan_application import ApplicationStatus, LoanApplication, LoanType
from app.models.quote_sheet import QuoteSheet, QuoteSheetType
from app.models.tenant import Tenant
from app.models.user import User, UserRole
from app.services import email as email_service
from app.services.auth import create_access_token, hash_password
from app.services.quote_display import client_input_parameters, client_lender_labels


@pytest.fixture(scope="module")
def desk():
    db = SessionLocal()
    slug = f"ql{uuid.uuid4().hex[:8]}"
    tenant = Tenant(name="Quote Lenders", slug=slug)
    db.add(tenant)
    db.flush()
    users = {
        role: User(email=f"{role}-{slug}@example.com", password_hash=hash_password("Passw0rdOK"), full_name=role.title(),
                   role=UserRole(role), tenant_id=tenant.id, email_verified=True)
        for role in ("admin", "broker", "client", "referrer")
    }
    db.add_all(users.values())
    db.flush()
    loan = LoanApplication(tenant_id=tenant.id, user_id=users["client"].id, referrer_id=users["referrer"].id, loan_type=LoanType.vehicle,
                           amount=50000, status=ApplicationStatus.approval)
    db.add(loan)
    db.commit()
    headers = {
        role: {"Authorization": f"Bearer {create_access_token(u.id, role, tenant.id)}", "X-Tenant-Slug": slug}
        for role, u in users.items()
    }
    out = {"headers": headers, "app_id": loan.id, "tenant_id": tenant.id}
    db.close()
    return out


def _lender(name, rate, **over):
    return {"quote_lender_id": f"id-{name}", "quote_lender_name": name, "interest_rate": rate, "brokerage_percent": 4,
            "brokerage_amount": 2000, "lender_correction": -2.5, "establishment_fee": 495, "vir_fee": 100,
            "fees_financed": True, "fee_financed": {"vir_fee": False}, "balloon_percentages": {"60": 30}, **over}


def _params(*extra, **over):
    return json.dumps({"terms_in_months": True, "asset_description": "Hilux", "asset_price": 50000, "show_lender": True,
                       **_lender("Big Bank", 8), "extra_lenders": list(extra), **over})


def _option(lender, monthly, balloon=0):
    return {"lender_index": lender, "sort_order": lender * 2 + bool(balloon), "loan_term_months": 60,
            "lender_name": "5 Year (30% Balloon)" if balloon else "5 Year", "balloon_residual": balloon,
            "client_interest_rate": 9.5, "repayment_monthly": monthly, "repayment_weekly": round(monthly * 12 / 52, 2)}


def test_a_save_replaces_every_option_at_once(desk):
    base = f"/api/applications/{desk['app_id']}/quote-sheets"
    with TestClient(app) as tc:
        h = desk["headers"]["admin"]
        created = tc.post(base, headers=h, json={
            "input_parameters": _params(_lender("Small Bank", 9)), "options": [_option(0, 1000), _option(1, 1100)]})
        assert created.status_code == 201, created.text
        assert [o["lender_index"] for o in created.json()["options"]] == [0, 1]
        url = f"{base}/{created.json()['id']}"

        saved = tc.patch(url, headers=h, json={"options": [_option(0, 1001), _option(1, 1101), _option(1, 901, 15000)]})
        assert saved.status_code == 200, saved.text
        assert [(o["lender_index"], o["repayment_monthly"]) for o in saved.json()["options"]] == [(0, 1001), (1, 1101), (1, 901)]

        # Leaving options out leaves them alone.
        assert len(tc.patch(url, headers=h, json={"title": "Hilux"}).json()["options"]) == 3
        copy = tc.post(f"{url}/duplicate", headers=h).json()
        assert [o["lender_index"] for o in copy["options"]] == [0, 1, 1]


def test_no_more_than_four_lenders(desk):
    base = f"/api/applications/{desk['app_id']}/quote-sheets"
    others = [_lender(f"Bank {n}", 9) for n in range(2, 6)]
    with TestClient(app) as tc:
        h = desk["headers"]["admin"]
        four = tc.post(base, headers=h, json={"input_parameters": _params(*others[:3])})
        assert four.status_code == 201, four.text
        for res in (tc.post(base, headers=h, json={"input_parameters": _params(*others)}),
                    tc.patch(f"{base}/{four.json()['id']}", headers=h, json={"input_parameters": _params(*others)})):
            assert res.status_code == 422
            assert "up to 4 lenders" in res.json()["detail"][0]["msg"]
        assert tc.post(base, headers=h, json={"options": [_option(4, 1000)]}).status_code == 422


def test_the_client_sees_no_lenders_working(desk):
    base = f"/api/applications/{desk['app_id']}/quote-sheets"
    with TestClient(app) as tc:
        sheet = tc.post(base, headers=desk["headers"]["admin"], json={
            "input_parameters": _params(_lender("Small Bank", 9)), "options": [_option(0, 1000), _option(1, 1100)]}).json()
        tc.patch(f"{base}/{sheet['id']}", headers=desk["headers"]["admin"], json={"status": "sent"})
        body = tc.get(f"{base}/{sheet['id']}", headers=desk["headers"]["client"]).json()
    [other] = json.loads(body["input_parameters"])["extra_lenders"]
    assert other == {"quote_lender_name": "Small Bank", "establishment_fee": 495, "vir_fee": 100,
                     "fees_financed": True, "fee_financed": {"vir_fee": False}}


def test_client_options_give_away_no_rate_or_brokerage(desk):
    base = f"/api/applications/{desk['app_id']}/quote-sheets"
    # 50,000 + 495 financed; the second lender's brokerage is paid separately.
    working = {"interest_rate": 7.5, "brokerage": 2000, "total_fees": 2595, "purchase_price": 50000, "establishment_fee": 495}
    options = [{**_option(0, 1000), **working, "loan_amount": 52495}, {**_option(1, 1100), **working, "loan_amount": 50495}]
    with TestClient(app) as tc:
        admin, client = desk["headers"]["admin"], desk["headers"]["client"]
        sheet = tc.post(base, headers=admin, json={
            "input_parameters": _params(_lender("Small Bank", 9, brokerage_financed=False)), "options": options}).json()
        url = f"{base}/{sheet['id']}"
        tc.patch(url, headers=admin, json={"status": "sent"})
        listed = next(s for s in tc.get(base, headers=client).json() if s["id"] == sheet["id"])
        for body in (listed, tc.get(url, headers=client).json()):
            assert [o["loan_amount"] for o in body["options"]] == [50495, 50495]
            for o in body["options"]:
                assert (o["interest_rate"], o["brokerage"], o["total_fees"]) == (None, None, None)
                assert o["client_interest_rate"] == 9.5  # the rate they are quoted stays
        assert [o["brokerage"] for o in tc.get(url, headers=admin).json()["options"]] == [2000, 2000]


def test_a_range_goes_out_without_the_exact_figures(desk):
    base = f"/api/applications/{desk['app_id']}/quote-sheets"
    option = {**_option(0, 1047.39), "loan_amount": 52495, "brokerage": 2000, "monthly_account_fee": 8,
              "total_repayments": 62843.4, "total_interest": 12843.4, "repayment_fortnightly": 483.41}

    def client_copy(tc, **over):
        sheet = tc.post(base, headers=desk["headers"]["admin"], json={"input_parameters": _params(**over), "options": [option]}).json()
        tc.patch(f"{base}/{sheet['id']}", headers=desk["headers"]["admin"], json={"status": "sent"})
        return tc.get(f"{base}/{sheet['id']}", headers=desk["headers"]["client"]).json()["options"][0]

    exact = ("repayment_monthly", "repayment_fortnightly", "repayment_weekly", "total_repayments", "total_interest", "client_interest_rate")
    with TestClient(app) as tc:
        shown = client_copy(tc, repayment_range=50, show_interest_rate=True)
        assert {shown[f] for f in exact} == {None}
        assert shown["ranges"]["monthly"] == {"lo": 997.39, "hi": 1097.39}
        assert shown["ranges"]["weekly"] == {"lo": 230.17, "hi": 253.24}
        assert shown["ranges"]["total_interest"] == {"lo": 9843.4, "hi": 15843.4}
        assert shown["ranges"]["rate"]["lo"] < 9.5 < shown["ranges"]["rate"]["hi"]

        # What the desk hides isn't sent as a range either.
        hidden = client_copy(tc, repayment_range=50, show_interest_rate=False, show_total_interest=False)["ranges"]
        assert (hidden["rate"], hidden["total_interest"]) == (None, None)

        # A lease saved with its GST rate left blank still opens.
        for blank in (None, ""):
            assert client_copy(tc, repayment_range=50, show_interest_rate=True, facility_type="lease", gst_percent=blank)["ranges"]["rate"]

        plain = client_copy(tc)
        assert plain["repayment_monthly"] == 1047.39 and "ranges" not in plain


def test_a_referrer_sees_only_what_the_client_sees(desk):
    base = f"/api/applications/{desk['app_id']}/quote-sheets"
    with TestClient(app) as tc:
        admin, client, referrer = (desk["headers"][r] for r in ("admin", "client", "referrer"))
        made = {
            name: tc.post(base, headers=admin, json={"input_parameters": _params(), "options": [_option(0, 1000)]}).json()["id"]
            for name in ("sent", "draft", "pricing")
        }
        for name in ("sent", "pricing"):
            assert tc.patch(f"{base}/{made[name]}", headers=admin, json={"status": "sent"}).status_code == 200
        db = SessionLocal()
        db.query(QuoteSheet).filter(QuoteSheet.id == made["pricing"]).update({"sheet_type": QuoteSheetType.lender_pricing})
        db.commit()
        db.close()
        assert made["pricing"] not in {s["id"] for s in tc.get(base, headers=referrer).json()}
        assert tc.get(base, headers=referrer).json() == tc.get(base, headers=client).json()
        assert tc.get(f"{base}/{made['sent']}", headers=referrer).json() == tc.get(f"{base}/{made['sent']}", headers=client).json()
        for name in ("draft", "pricing"):
            assert tc.get(f"{base}/{made[name]}", headers=referrer).status_code == 404


def test_only_staff_make_or_manage_quotes(desk):
    app_base = f"/api/applications/{desk['app_id']}/quote-sheets"
    with TestClient(app) as tc:
        assert tc.get("/api/quote-sheets", headers=desk["headers"]["broker"]).status_code == 200
        for base in (app_base, "/api/quote-sheets"):
            sheet = tc.post(base, headers=desk["headers"]["broker"], json={"input_parameters": _params(), "options": [_option(0, 1000)]})
            assert sheet.status_code == 201, sheet.text
            url, option = f"{base}/{sheet.json()['id']}", sheet.json()["options"][0]["id"]
            calls = [("post", base, {}), ("patch", url, {"title": "x"}), ("delete", url, None), ("post", f"{url}/duplicate", None),
                     ("post", f"{url}/options", _option(0, 1)), ("patch", f"{url}/options/{option}", {"notes": "x"}),
                     ("delete", f"{url}/options/{option}", None)]
            if base != app_base:
                calls += [("get", base, None), ("get", url, None), ("post", f"{url}/send-email", {"to_email": "someone@example.com"})]
            for method, path, body in calls:
                res = tc.request(method.upper(), path, headers=desk["headers"]["referrer"], **({"json": body} if body is not None else {}))
                assert res.status_code == 403, (method, path, res.status_code)


def test_hidden_lenders_are_numbered_not_named():
    params = json.loads(_params(_lender("Small Bank", 9), show_lender=False))
    assert client_lender_labels(params) == ["Lender 1", "Lender 2"]
    assert "Bank" not in client_input_parameters(json.dumps(params))
    # Shown, but one was never picked
    assert client_lender_labels(json.loads(_params(_lender("", 9)))) == ["Big Bank", "Lender 2"]


def _emailed(monkeypatch, desk, params, options):
    sent = []
    monkeypatch.setattr(email_service, "EMAIL_ENABLED", True)
    monkeypatch.setattr(email_service, "_send_async", lambda *a, **k: sent.append(a))
    with TestClient(app) as tc:
        h = desk["headers"]["admin"]
        sheet = tc.post("/api/quote-sheets", headers=h, json={"input_parameters": params, "options": options}).json()
        res = tc.post(f"/api/quote-sheets/{sheet['id']}/send-email", headers=h, json={"to_email": "someone@example.com"})
        assert res.status_code == 200, res.text
    [(_, _, text, html)] = [a for a in sent if a[0] == "someone@example.com"]
    return text, html


def test_email_names_each_lender(monkeypatch, desk):
    options = [_option(0, 1000), _option(1, 1100), _option(1, 900, 15000)]
    for part in _emailed(monkeypatch, desk, _params(_lender("Small Bank", 9)), options):
        assert "Big Bank — 5 Year" in part
        assert "Small Bank — 5 Year (30% Balloon)" in part


def test_email_for_one_lender_is_unchanged(monkeypatch, desk):
    for part in _emailed(monkeypatch, desk, _params(), [_option(0, 1000)]):
        assert "5 Year" in part and "Big Bank" not in part


def test_activity_log_reads_per_lender(desk):
    def edits():
        db = SessionLocal()
        try:
            rows = db.query(ActivityLog).filter(ActivityLog.tenant_id == desk["tenant_id"],
                                                ActivityLog.action == "quote_sheet_updated").all()
            return {json.loads(r.details)["quote_sheet_id"]: json.loads(r.details)["changes"] for r in rows}
        finally:
            db.close()

    with TestClient(app) as tc:
        h = desk["headers"]["admin"]
        ids = [tc.post("/api/quote-sheets", headers=h, json={"input_parameters": p}).json()["id"]
               for p in (_params(), _params(_lender("Small Bank", 9)))]
        tc.patch(f"/api/quote-sheets/{ids[0]}", headers=h, json={"input_parameters": _params(_lender("Small Bank", 9))})
        tc.patch(f"/api/quote-sheets/{ids[1]}", headers=h, json={"input_parameters": _params(_lender("Small Bank", 9.5))})
    assert edits()[ids[0]] == [{"field": "lender_2", "from": None, "to": "Small Bank"}]
    assert edits()[ids[1]] == [{"field": "lender_2_interest_rate", "from": "9", "to": "9.50"}]
