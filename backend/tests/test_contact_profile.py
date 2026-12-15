"""A person's lender profile: histories, profile sections, the statement of
financial position (LVR, totals, Excel) and suggestions from applications."""
import io
import uuid
from decimal import Decimal

from fastapi.testclient import TestClient
from openpyxl import load_workbook

from app.database import SessionLocal
from app.main import app
from app.models.contact import Contact
from app.models.contact_history import ContactAddress
from app.models.encrypted_type import EncryptedString
from app.models.loan_application import LoanApplication, LoanType
from app.models.tenant import Tenant
from app.models.user import User, UserRole
from app.services import contact_profile
from app.schemas.contact_profile import FinancialPosition
from app.services.auth import create_access_token, hash_password


def _setup():
    db = SessionLocal()
    slug = f"cp{uuid.uuid4().hex[:8]}"
    tenant = Tenant(name="Profile desk", slug=slug)
    db.add(tenant)
    db.flush()
    hdr = {}
    ids = {}
    for role in (UserRole.broker, UserRole.referrer):
        u = User(email=f"{role.value}-{uuid.uuid4().hex[:8]}@example.com", password_hash=hash_password("Passw0rdOK"),
                 full_name=f"{role.value.title()} Person", role=role, tenant_id=tenant.id, email_verified=True)
        db.add(u)
        db.flush()
        ids[role.value] = u.id
        hdr[role.value] = {"Authorization": f"Bearer {create_access_token(u.id, u.role.value, tenant.id)}", "X-Tenant-Slug": slug}
    contact = Contact(tenant_id=tenant.id, first_name="Pat", last_name="Lee", address="1 Old St")
    db.add(contact)
    db.flush()
    db.add(LoanApplication(
        tenant_id=tenant.id, user_id=ids["broker"], loan_type=LoanType.personal, amount=Decimal("20000"),
        contact_id=contact.id, applicant_address="9 Former Rd", applicant_suburb="Carlton", applicant_state="VIC",
        applicant_postcode="3053", time_at_address="2 years", residential_status="Renting",
        employer_name="Acme Logistics", job_title="Driver", employment_category="employed",
    ))
    db.commit()
    cid = contact.id
    db.close()
    return hdr, cid


def test_histories_and_sections():
    hdr, cid = _setup()
    base = f"/api/contacts/{cid}"
    with TestClient(app) as tc:
        assert tc.get(f"{base}/profile", headers=hdr["referrer"]).status_code == 403
        empty = tc.get(f"{base}/profile", headers=hdr["broker"]).json()
        assert empty["addresses"] == [] and empty["references"]["items"] == []

        # Suggestions come from the person's applications.
        sug = tc.get(f"{base}/history-suggestions", headers=hdr["broker"]).json()
        assert sug["addresses"][0]["address"] == "9 Former Rd"
        assert sug["addresses"][0]["time_at_address"] == "2 years"
        assert sug["employments"][0]["employer"] == "Acme Logistics"
        assert sug["residential_status"] == "renting"

        res = tc.put(f"{base}/addresses", json={
            "residential_status": "renting",
            "addresses": [
                {"address": "9 Former Rd", "suburb": "Carlton", "state": "VIC", "postcode": "3053",
                 "from_month": "2021-02", "to_month": "2024-03"},
                {"address": "5 New Ave", "suburb": "Fitzroy", "state": "VIC", "postcode": "3065", "from_month": "2024-04"},
            ],
        }, headers=hdr["broker"])
        assert res.status_code == 200, res.text
        out = res.json()
        assert [a["address"] for a in out["addresses"]] == ["5 New Ave", "9 Former Rd"]
        assert out["residential_status"] == "renting"
        # Now in the history, so no longer suggested.
        assert tc.get(f"{base}/history-suggestions", headers=hdr["broker"]).json()["addresses"] == []
        assert tc.put(f"{base}/addresses", json={"addresses": [{"address": "A"}, {"address": "B"}]},
                      headers=hdr["broker"]).status_code == 422

        res = tc.put(f"{base}/employments", json={
            "employments": [{"employer": "Acme Logistics", "occupation": "Driver", "employment_type": "full_time",
                             "from_month": "2023-01"}],
            "note": "Studying before 2023",
        }, headers=hdr["broker"])
        assert res.status_code == 200, res.text
        assert res.json()["employment_history_note"] == "Studying before 2023"

        for section, body in (
            ("references", {"items": [{"name": "Sam Ray", "phone": "0400 000 000", "relationship": "Friend"},
                                      {"name": "Jo Ng", "address": "2 Hill St", "relationship": "Colleague"}]}),
            ("landlord", {"agency_or_owner": "Ray White Fitzroy", "contact_name": "Kim", "phone": "03 9000 0000",
                          "address": "5 New Ave, Fitzroy VIC 3065", "rent_amount": 520, "rent_frequency": "weekly"}),
            ("accountant", {"name": "Jane Smith", "phone": "03 9111 1111"}),
            ("income", {"payg_net": 5200, "business_net": 800, "business_details": "Weekend detailing",
                        "spouse_net": 4100, "spouse_job": "Nurse", "other_net": 300, "other_details": "FTB"}),
        ):
            res = tc.put(f"{base}/profile/{section}", json=body, headers=hdr["broker"])
            assert res.status_code == 200, (section, res.text)
        prof = tc.get(f"{base}/profile", headers=hdr["broker"]).json()
        assert len(prof["references"]["items"]) == 2
        assert prof["landlord"]["rent_frequency"] == "weekly"
        assert prof["income"]["business_details"] == "Weekend detailing"

        assert tc.put(f"{base}/profile/nonsense", json={}, headers=hdr["broker"]).status_code == 404
        bad = {"items": [{"id": "x", "kind": "spaceship"}]}
        assert tc.put(f"{base}/profile/financial_position", json=bad, headers=hdr["broker"]).status_code == 422

    # Encrypted at rest (plaintext only in a keyless test/dev run).
    assert isinstance(Contact.__table__.c.profile_data.type, EncryptedString)
    assert isinstance(ContactAddress.__table__.c.address.type, EncryptedString)
    db = SessionLocal()
    try:
        current = db.query(ContactAddress).filter(ContactAddress.contact_id == cid, ContactAddress.to_month.is_(None)).one()
        assert db.get(Contact, cid).address == current.address == "5 New Ave"
    finally:
        db.close()


def test_statement_lvr_totals_and_excel():
    hdr, cid = _setup()
    fp = {
        "items": [
            {"id": "1", "kind": "cash", "value": 20000, "lender": "ING"},
            {"id": "2", "kind": "property", "usage": "owner_occupied", "value": 750000, "has_loan": True, "debt": 450000,
             "lender": "Macquarie", "repayment": 2800, "interest_rate": 6.1, "start_month": "2021-03", "term_years": 30,
             "details": "123 Collins Street Melbourne 3000", "ownership": "joint_partner",
             "owners": "Pat & Alex Lee"},
            {"id": "3", "kind": "property", "usage": "investment", "value": 550000, "has_loan": True, "debt": 385000,
             "lender": "CBA", "rental_income": 600, "rental_frequency": "weekly", "details": "546 Example St"},
            {"id": "4", "kind": "credit_card", "limit": 5000, "debt": 3500, "lender": "Westpac"},
            {"id": "5", "kind": "vehicle", "value": 30000, "has_loan": False, "details": "Toyota Camry"},
        ],
        "notes": "Bonus income not included.",
    }
    with TestClient(app) as tc:
        res = tc.put(f"/api/contacts/{cid}/profile/financial_position", json=fp, headers=hdr["broker"])
        assert res.status_code == 200, res.text

        stmt = contact_profile.statement(FinancialPosition.model_validate(fp))
        rows = {r["label"]: r for r in stmt["rows"]}
        # A loan is entered once, on its asset, and printed as its own row after it.
        assert [r["label"] for r in stmt["rows"]] == [
            "Cash and bank", "Home", "Home mortgage", "Investment property", "Mortgage — investment property",
            "Credit card", "Motor vehicle",
        ]
        assert rows["Home"]["value"] == 750000 and rows["Home"]["debt"] is None
        assert rows["Home mortgage"]["debt"] == 450000 and rows["Home mortgage"]["lender"] == "Macquarie"
        assert rows["Home mortgage"]["lvr"] == 60.0 and rows["Home mortgage"]["value"] is None
        assert rows["Home"]["ownership"] == "Joint with partner — Pat & Alex Lee"
        assert rows["Mortgage — investment property"]["lvr"] == 70.0
        assert rows["Investment property"]["rental_monthly"] == 2600.0  # 600/wk
        assert rows["Credit card"]["debt"] == 5000  # counted at the limit
        assert rows["Credit card"]["details"].startswith("Outstanding $3,500")
        assert rows["Motor vehicle"]["debt"] is None
        assert stmt["totals"]["value"] == 1350000
        assert stmt["totals"]["debt"] == 840000
        assert stmt["totals"]["net"] == 510000

        # The lender's layout: assets left, liabilities right, nothing counted twice.
        sheet = contact_profile.assets_liabilities(FinancialPosition.model_validate(fp))
        groups = {g["title"]: g["lines"] for g in sheet["assets"] + sheet["liabilities"]}
        assert [g["title"] for g in sheet["assets"]][:3] == ["Cash at bank", "Real estate", "Motor vehicles"]
        assert [line["label"] for line in groups["Real estate"]] == ["123 Collins Street Melbourne 3000", "546 Example St"]
        assert [line["label"] for line in groups["Mortgages"]] == ["Macquarie", "CBA"]
        assert "LVR 60%" in groups["Mortgages"][0]["detail"]
        assert groups["Credit cards"][0]["amount"] == 5000
        assert groups["Personal loans"] == [] and groups["Superannuation"] == []  # headings kept, printed as Nil
        assert sheet["totals"] == {"assets": 1350000, "liabilities": 840000, "net": 510000}

        res = tc.get(f"/api/contacts/{cid}/financial-position/xlsx", headers=hdr["broker"])
        assert res.status_code == 200
        assert "Assets-and-Liabilities" in res.headers["content-disposition"]
        wb = load_workbook(io.BytesIO(res.content))
        assert wb.sheetnames == ["Assets & Liabilities", "Detail"]
        ws = wb["Assets & Liabilities"]
        rows = [[c for c in row] for row in ws.iter_rows(values_only=True)]
        values = [c for row in rows for c in row if c is not None]
        assert "STATEMENT OF ASSETS & LIABILITIES" in values
        assert "Assets" in values and "Liabilities" in values and "Bonus income not included." in values
        total_row = next(row for row in rows if row[0] == "Total assets")
        assert total_row[4] == "Total liabilities"
        # Values, not formulas — previews don't calculate and would show $0.
        assert (total_row[2], total_row[6]) == (1350000, 840000)
        # The net position is the closing line of the figures.
        net_row = next(row for row in rows if row[0] and str(row[0]).startswith("NET POSITION"))
        assert net_row[6] == 510000
        lines = rows[rows.index(next(row for row in rows if row[0] == "Assets")) + 1:rows.index(total_row)]
        assert sum(row[2] or 0 for row in lines) == 1350000 and sum(row[6] or 0 for row in lines) == 840000
        detail = [c for row in wb["Detail"].iter_rows(values_only=True) for c in row if c is not None]
        assert "Home mortgage" in detail and 0.6 in detail


def test_merge_keeps_one_history_and_profile():
    hdr, cid = _setup()
    with TestClient(app) as tc:
        db = SessionLocal()
        tenant_id = db.get(Contact, cid).tenant_id
        dup = Contact(tenant_id=tenant_id, first_name="Pat", last_name="Lee")
        db.add(dup)
        db.commit()
        dup_id = dup.id
        db.close()
        tc.put(f"/api/contacts/{dup_id}/addresses", json={"addresses": [{"address": "7 Dup St", "from_month": "2020-01"}]},
               headers=hdr["broker"])
        tc.put(f"/api/contacts/{dup_id}/profile/accountant", json={"name": "Dup Accountant"}, headers=hdr["broker"])
        res = tc.post("/api/contacts/merge", json={"primary_id": cid, "duplicate_ids": [dup_id]}, headers=hdr["broker"])
        assert res.status_code == 200, res.text
        prof = tc.get(f"/api/contacts/{cid}/profile", headers=hdr["broker"]).json()
        assert [a["address"] for a in prof["addresses"]] == ["7 Dup St"]
        assert prof["accountant"]["name"] == "Dup Accountant"


def test_personal_expenses_and_employer_contact():
    hdr, cid = _setup()
    base = f"/api/contacts/{cid}"
    with TestClient(app) as tc:
        res = tc.put(f"{base}/profile/personal", json={
            "gender": "female", "marital_status": "de_facto",
            "dependants": [{"date_of_birth": "2015-04-02"}, {"date_of_birth": None}],
            "licence_expiry": "2029-01-31", "licence_state": "VIC",
        }, headers=hdr["broker"])
        assert res.status_code == 200, res.text
        assert len(res.json()["personal"]["dependants"]) == 2
        res = tc.put(f"{base}/profile/expenses", json={"amounts": {"groceries": 900, "fuel": 250, "gym": 0}},
                     headers=hdr["broker"])
        assert res.json()["expenses"]["amounts"] == {"groceries": 900, "fuel": 250}
        assert tc.put(f"{base}/profile/expenses", json={"amounts": {"yachts": 5}}, headers=hdr["broker"]).status_code == 422
        res = tc.put(f"{base}/employments", json={"employments": [{
            "employer": "Acme", "employer_contact": "Sue (supervisor)", "employer_phone": "03 9000 1111",
            "employer_address": "1 Depot Rd", "from_month": "2022-01"}]}, headers=hdr["broker"])
        assert res.json()["employments"][0]["employer_contact"] == "Sue (supervisor)"


def test_import_from_application_fills_only_empty_sections():
    import json as _json

    hdr, cid = _setup()
    db = SessionLocal()
    a = db.query(LoanApplication).filter(LoanApplication.contact_id == cid).one()
    a.applicant_gender = "Male"
    a.applicant_marital_status = "Married"
    a.applicant_num_dependants = 2
    a.lend_extra_data = _json.dumps({
        "employments": [{"employer_name": "Acme Logistics", "start_date": "2022-03-01", "contact_details": "Sue 0400"}],
        "incomes": [{"income_type": "Salary", "amount": 1500, "frequency": "Weekly"},
                    {"income_type": "Rental Income", "amount": 2000, "frequency": "Monthly"}],
        "assets": {"real_estate": [{"property_type": "Investment", "address": "9 Rent St", "estimated_value": "500000",
                                    "ownership_type": "Joint", "is_financed": "yes", "lender": "CBA",
                                    "amount_owing": "300000", "monthly_repayment": "2000", "rental_income": "2200"}],
                   "other": [{"asset_type": "Vehicles", "value": "25000"}, {"asset_type": "Savings", "value": "8000"}]},
        "liabilities": [{"liability_type": "Credit Cards", "lender": "NAB", "balance": "1200", "limit": "6000"}],
        "expenses": {"monthly_living": 2500, "child_support": 400},
    })
    app_id = a.id
    db.commit()
    db.close()
    url = f"/api/contacts/{cid}/import-from-application/{app_id}"
    with TestClient(app) as tc:
        # The accountant is already recorded; employment too — those stay.
        tc.put(f"/api/contacts/{cid}/employments", json={"employments": [{"employer": "Mine", "from_month": "2020-01"}]},
               headers=hdr["broker"])
        res = tc.post(url, headers=hdr["broker"])
        assert res.status_code == 200, res.text
        out = res.json()
        assert set(out["imported"]) == {"addresses", "personal", "income", "financial_position", "expenses"}
        prof = out["profile"]
        assert prof["addresses"][0]["address"] == "9 Former Rd"
        assert prof["addresses"][0]["from_month"] is not None  # "2 years" before the application
        assert prof["residential_status"] == "renting"
        assert [e["employer"] for e in prof["employments"]] == ["Mine"]
        assert prof["personal"]["gender"] == "male" and len(prof["personal"]["dependants"]) == 2
        assert prof["income"]["payg_net"] == 6500.0  # 1500/wk, rent left to the property
        kinds = [i["kind"] for i in prof["financial_position"]["items"]]
        assert kinds == ["property", "vehicle", "cash", "credit_card"]
        prop = prof["financial_position"]["items"][0]
        assert prop["usage"] == "investment" and prop["debt"] == 300000 and prop["rental_income"] == 2200
        assert prof["expenses"]["amounts"] == {"maintenance_payments": 400}
        assert "living expenses $2,500" in prof["expenses"]["notes"]
        # Running it again copies nothing more.
        assert tc.post(url, headers=hdr["broker"]).json()["imported"] == []
        assert tc.post(f"/api/contacts/{cid}/import-from-application/nope", headers=hdr["broker"]).status_code == 404


def _client_app(status_value="draft"):
    """A client with their own draft application (and a director invited by link)."""
    from datetime import datetime, timezone

    from app.models.loan_applicant import LoanApplicant
    from app.models.loan_application import ApplicationStatus

    db = SessionLocal()
    slug = f"cf{uuid.uuid4().hex[:8]}"
    tenant = Tenant(name="Client desk", slug=slug)
    db.add(tenant)
    db.flush()
    contact = Contact(tenant_id=tenant.id, first_name="Casey", last_name="Ng", email=f"casey-{uuid.uuid4().hex[:6]}@example.com")
    other = Contact(tenant_id=tenant.id, first_name="Other", last_name="Person")
    db.add_all([contact, other])
    db.flush()
    client = User(email=contact.email, password_hash=hash_password("Passw0rdOK"), full_name="Casey Ng", role=UserRole.client,
                  tenant_id=tenant.id, email_verified=True, contact_id=contact.id)
    stranger = User(email=f"s-{uuid.uuid4().hex[:6]}@example.com", password_hash=hash_password("Passw0rdOK"), full_name="Stranger",
                    role=UserRole.client, tenant_id=tenant.id, email_verified=True)
    broker = User(email=f"b-{uuid.uuid4().hex[:6]}@example.com", password_hash=hash_password("Passw0rdOK"), full_name="Broker",
                  role=UserRole.broker, tenant_id=tenant.id, email_verified=True)
    db.add_all([client, stranger, broker])
    db.flush()
    a = LoanApplication(tenant_id=tenant.id, user_id=client.id, loan_type=LoanType.business, amount=Decimal("50000"),
                        contact_id=contact.id, applicant_first_name="Casey", applicant_last_name="Ng",
                        status=ApplicationStatus(status_value), client_invite_token=uuid.uuid4().hex,
                        client_invite_sent_at=datetime.now(timezone.utc))
    db.add(a)
    db.flush()
    a.brokers = [broker]
    director = LoanApplicant(tenant_id=tenant.id, application_id=a.id, role="director", applicant_first_name="Dana",
                             applicant_last_name="Lim", invite_email=f"dana-{uuid.uuid4().hex[:6]}@example.com",
                             invite_token=uuid.uuid4().hex, invite_sent_at=datetime.now(timezone.utc))
    db.add(director)
    db.commit()
    hdr = lambda u: {"Authorization": f"Bearer {create_access_token(u.id, u.role.value, tenant.id)}", "X-Tenant-Slug": slug}  # noqa: E731
    out = {"slug": slug, "app": a.id, "contact": contact.id, "director": director.id, "director_token": director.invite_token,
           "client": hdr(client), "stranger": hdr(stranger), "broker": hdr(broker), "broker_id": broker.id}
    db.close()
    return out


def test_client_fills_and_signs_own_profile():
    import json as _json

    from app.models.notification import Notification

    t = _client_app()
    base = f"/api/applications/{t['app']}/my-profile"
    with TestClient(app) as tc:
        assert tc.get(f"{base}/profile", headers=t["stranger"]).status_code == 403
        assert tc.get(f"{base}/profile", headers=t["broker"]).status_code == 403  # staff use /contacts
        prof = tc.get(f"{base}/profile", headers=t["client"]).json()
        assert prof["basics"]["first_name"] == "Casey"

        res = tc.put(f"{base}/basics", json={"phone": "0400 111 222", "date_of_birth": "1990-05-01",
                                              "email": "hijack@example.com"}, headers=t["client"])
        assert res.status_code == 200, res.text
        assert res.json()["basics"]["phone"] == "0400 111 222"
        assert res.json()["basics"]["email"] != "hijack@example.com"  # clients can't change email here
        assert tc.put(f"{base}/addresses", json={"addresses": [{"address": "4 Home St", "suburb": "Kew", "state": "VIC",
                                                                "from_month": "2019-01"}]}, headers=t["client"]).status_code == 200
        assert tc.put(f"{base}/employments", json={"employments": [{"employer": "Acme", "occupation": "Driver",
                                                                    "from_month": "2018-01"}]}, headers=t["client"]).status_code == 200
        assert tc.put(f"{base}/profile/personal", json={"gender": "female", "marital_status": "married"},
                      headers=t["client"]).status_code == 200
        assert tc.put(f"{base}/profile/financial_position", json={"items": [{"id": "1", "kind": "cash", "value": 5000}]},
                      headers=t["client"]).status_code == 200

        assert tc.post(f"{base}/sign", json={"signature_name": "Casey Ng", "agree": False}, headers=t["client"]).status_code == 422
        res = tc.post(f"{base}/sign", json={"signature_name": "Casey Ng", "agree": True, "previously_declined": False,
                                            "change_of_circumstances": False}, headers=t["client"])
        assert res.status_code == 200, res.text
        assert res.json()["status"] == "application_received"
        # Signed: no more edits through the application.
        assert tc.put(f"{base}/profile/expenses", json={"amounts": {"fuel": 10}}, headers=t["client"]).status_code == 400

        # Staff see exactly what was signed, even after the profile changes.
        tc.put(f"/api/contacts/{t['contact']}/profile/financial_position", json={"items": []}, headers=t["broker"])
        signed = tc.get(f"/api/applications/{t['app']}/people/{t['contact']}/signed", headers=t["broker"]).json()
        assert signed["financial_position"]["items"][0]["value"] == 5000
        assert signed["basics"]["phone"] == "0400 111 222"
        assert tc.get(f"/api/applications/{t['app']}/people/{t['contact']}/signed", headers=t["client"]).status_code == 403
        xl = tc.get(f"/api/applications/{t['app']}/people/{t['contact']}/signed/financial-position/xlsx", headers=t["broker"])
        assert xl.status_code == 200
        # The application itself never serves the snapshot.
        detail = tc.get(f"/api/applications/{t['app']}", headers=t["broker"]).json()
        assert "profile_snapshot" not in detail

    db = SessionLocal()
    try:
        a = db.get(LoanApplication, t["app"])
        # Headline details mirrored onto the application for lists and prints.
        assert a.applicant_address == "4 Home St" and a.applicant_mobile == "0400 111 222"
        assert a.employer_name == "Acme" and a.applicant_gender == "Female" and a.signature_name == "Casey Ng"
        assert a.client_signed_at is not None
        assert _json.loads(a.profile_snapshot)["contact_id"] == t["contact"]
        assert db.query(Notification).filter(Notification.user_id == t["broker_id"]).count() == 1
    finally:
        db.close()


def test_sections_can_be_sent_after_draft_until_the_applicant_signs():
    """A file can move along the board before the applicant signs; staff can
    still choose and send sections, and the applicant can still fill them in
    and sign. Signing is what closes it — not the stage."""
    t = _client_app("approval")
    sections_url = f"/api/applications/{t['app']}/client-sections"
    base = f"/api/applications/{t['app']}/my-profile"
    with TestClient(app) as tc:
        res = tc.patch(sections_url, json={"sections": ["financial_position", "declarations"]}, headers=t["broker"])
        assert res.status_code == 200, res.text
        assert tc.put(f"{base}/profile/expenses", json={"amounts": {"fuel": 10}}, headers=t["client"]).status_code == 200
        res = tc.post(f"{base}/sign", json={"signature_name": "Casey Ng", "agree": True}, headers=t["client"])
        assert res.status_code == 200, res.text
        # Signing doesn't drag a file that has moved on back to "received".
        assert res.json()["status"] == "approval"
        assert tc.patch(sections_url, json={"sections": ["personal"]}, headers=t["broker"]).status_code == 400
        assert tc.put(f"{base}/profile/expenses", json={"amounts": {"fuel": 20}}, headers=t["client"]).status_code == 400


def test_save_and_email_sections_goes_to_the_applicant_never_the_broker(monkeypatch):
    import json as _json

    from app.routers import applications as apps_router
    from app.routers import invitations as inv_router

    sent: list[str] = []
    monkeypatch.setattr(apps_router, "EMAIL_ENABLED", True)
    monkeypatch.setattr("app.services.email._send_async", lambda to, *a, **k: sent.append(to))
    monkeypatch.setattr(inv_router, "send_complete_application_email", lambda to_email, **k: sent.append(to_email))
    monkeypatch.setattr(inv_router, "send_setup_account_email", lambda to, *a, **k: sent.append(to))

    portal = apps_router.FRONTEND_URL
    # 1. The client's own file: the portal invite goes to their account.
    t = _client_app("approval")
    url = f"/api/applications/{t['app']}/client-sections/send"
    with TestClient(app) as tc:
        res = tc.post(url, json={"sections": ["financial_position"], "portal_url": portal}, headers=t["broker"])
        assert res.status_code == 200, res.text
        assert res.json()["application"]["client_sections"] == _json.dumps(["financial_position"])
    db = SessionLocal()
    a = db.get(LoanApplication, t["app"])
    client_email = a.user.email
    # 2. Make it a broker-made file: the owner is the broker, the applicant has no email.
    a.user_id = t["broker_id"]
    a.client_invite_email = None
    a.applicant_email = None
    a.client_invite_sent_at = None
    a.contact.email = None
    a.client_sections = None
    db.commit()
    db.close()
    assert sent == [client_email]
    with TestClient(app) as tc:
        res = tc.post(url, json={"sections": ["personal"], "portal_url": portal}, headers=t["broker"])
        assert res.status_code == 400, res.text
        # Refused before saving: nothing changed and nobody — least of all the broker — was emailed.
        assert tc.get(f"/api/applications/{t['app']}", headers=t["broker"]).json()["client_sections"] is None
        assert sent == [client_email]
        db = SessionLocal()
        db.get(LoanApplication, t["app"]).applicant_email = "casey.applicant@example.com"
        db.commit()
        db.close()
        res = tc.post(url, json={"sections": ["personal"], "portal_url": portal}, headers=t["broker"])
        assert res.status_code == 200, res.text
        assert res.json()["sent_to"] == "casey.applicant@example.com"
        assert sent[-1] == "casey.applicant@example.com"
        assert tc.post(url, json={"sections": ["personal"], "portal_url": "https://evil.example"},
                       headers=t["broker"]).status_code == 422
        assert tc.post(url, json={"sections": ["personal"], "portal_url": portal}, headers=t["client"]).status_code == 403


def test_apply_link_follows_the_signature_not_the_stage():
    t = _client_app("approval")
    db = SessionLocal()
    token = db.get(LoanApplication, t["app"]).client_invite_token
    db.close()
    base = f"/api/public/apply/{token}"
    h = {"X-Tenant-Slug": t["slug"]}
    with TestClient(app) as tc:
        assert tc.get(base, headers=h).json()["signed"] is False
        h["X-CSRF-Token"] = tc.cookies.get("csrf_token")
        assert tc.put(f"{base}/profile/profile/references", json={"items": [{"name": "Ref One"}]},
                      headers=h).status_code == 200
        res = tc.post(f"{base}/profile/sign", json={"signature_name": "Casey Ng", "agree": True}, headers=h)
        assert res.status_code == 200, res.text
        assert tc.get(base, headers=h).json()["signed"] is True
        assert tc.put(f"{base}/profile/profile/references", json={"items": []}, headers=h).status_code == 400


def test_locked_application_blocks_client_edits():
    t = _client_app()
    db = SessionLocal()
    a = db.get(LoanApplication, t["app"])
    a.is_locked = True
    db.commit()
    db.close()
    with TestClient(app) as tc:
        base = f"/api/applications/{t['app']}/my-profile"
        assert tc.get(f"{base}/profile", headers=t["client"]).status_code == 200
        assert tc.put(f"{base}/profile/expenses", json={"amounts": {"fuel": 10}}, headers=t["client"]).status_code == 403


def test_director_link_fills_own_profile_and_signs():
    from app.models.loan_applicant import LoanApplicant

    t = _client_app()
    base = f"/api/public/apply/{t['director_token']}"
    h = {"X-Tenant-Slug": t["slug"]}
    with TestClient(app) as tc:
        info = tc.get(base, headers=h).json()
        # No login, so the double-submit CSRF cookie guards the writes (as in the browser).
        h["X-CSRF-Token"] = tc.cookies.get("csrf_token")
        assert info["is_director"] and info["role"] == "director" and info["signed"] is False
        prof = tc.get(f"{base}/profile/profile", headers=h)
        assert prof.status_code == 200, prof.text
        assert prof.json()["basics"]["first_name"] == "Dana"  # a contact made for the director
        assert tc.put(f"{base}/profile/profile/references", json={"items": [{"name": "Ref One"}, {"name": "Ref Two"}]},
                      headers=h).status_code == 200
        assert tc.put(f"{base}/profile/basics", json={"phone": "0499 000 000"}, headers=h).status_code == 200
        res = tc.post(f"{base}/profile/sign", json={"signature_name": "Dana Lim", "agree": True}, headers=h)
        assert res.status_code == 200, res.text
        assert tc.get(base, headers=h).json()["signed"] is True
        assert tc.put(f"{base}/profile/profile/references", json={"items": []}, headers=h).status_code == 400
        assert tc.get("/api/public/apply/not-a-token/profile/profile", headers=h).status_code == 404

    db = SessionLocal()
    try:
        d = db.get(LoanApplicant, t["director"])
        assert d.contact_id and d.signed_at and d.completed_at and d.signature_name == "Dana Lim"
        assert d.applicant_mobile == "0499 000 000"
        assert "Ref One" in d.profile_snapshot
        # The applicant's own application is untouched by the director signing.
        assert db.get(LoanApplication, t["app"]).status.value == "draft"
    finally:
        db.close()


def test_profile_checks_flag_a_property_on_two_people():
    from app.models.loan_applicant import LoanApplicant

    t = _client_app()
    db = SessionLocal()
    d = db.get(LoanApplicant, t["director"])
    spouse = Contact(tenant_id=db.get(LoanApplication, t["app"]).tenant_id, first_name="Dana", last_name="Lim")
    db.add(spouse)
    db.flush()
    d.contact_id = spouse.id
    db.commit()
    spouse_id = spouse.id
    db.close()
    home = lambda own: {"items": [{"id": "h", "kind": "property", "usage": "owner_occupied", "value": 800000,  # noqa: E731
                                   "details": "12 Smith Street, Kew", "ownership": own}]}
    with TestClient(app) as tc:
        url = f"/api/applications/{t['app']}/profile-checks"
        assert tc.get(url, headers=t["client"]).status_code == 403
        assert tc.get(url, headers=t["broker"]).json()["warnings"] == []
        tc.put(f"/api/contacts/{t['contact']}/profile/financial_position", json=home("sole"), headers=t["broker"])
        tc.put(f"/api/contacts/{spouse_id}/profile/financial_position",
               json={"items": [{**home("joint_partner")["items"][0], "details": "12 Smith St Kew"}]}, headers=t["broker"])
        w = tc.get(url, headers=t["broker"]).json()["warnings"]
        assert len(w) == 1 and w[0]["people"] == ["Casey Ng", "Dana Lim"] and w[0]["resolved"] is False
        tc.put(f"/api/contacts/{t['contact']}/profile/financial_position", json=home("joint_partner"), headers=t["broker"])
        assert tc.get(url, headers=t["broker"]).json()["warnings"][0]["resolved"] is True


def test_print_profiles_prefer_the_signed_copy():
    t = _client_app()
    base = f"/api/applications/{t['app']}/my-profile"
    with TestClient(app) as tc:
        url = f"/api/applications/{t['app']}/print-profiles"
        assert tc.get(url, headers=t["client"]).status_code == 403
        # Not signed yet: the current profile, marked as such.
        tc.put(f"/api/contacts/{t['contact']}/profile/income", json={"payg_net": 4000}, headers=t["broker"])
        out = tc.get(url, headers=t["broker"]).json()
        me = out["people"][0]
        assert me["source"] == "current" and me["role"] == "Applicant" and me["profile"]["income"]["payg_net"] == 4000
        assert me["profile"]["basics"]["first_name"] == "Casey"
        # Signed: the frozen copy, even after the profile changes.
        tc.post(f"{base}/sign", json={"signature_name": "Casey Ng", "agree": True}, headers=t["client"])
        tc.put(f"/api/contacts/{t['contact']}/profile/income", json={"payg_net": 9999}, headers=t["broker"])
        me = tc.get(url, headers=t["broker"]).json()["people"][0]
        assert me["source"] == "signed" and me["signed_at"] and me["profile"]["income"]["payg_net"] == 4000


def test_referrer_sees_profiles_read_only_within_sent_sections():
    import json as _json

    t = _client_app()
    db = SessionLocal()
    a = db.get(LoanApplication, t["app"])
    ref = User(email=f"r-{uuid.uuid4().hex[:6]}@example.com", password_hash=hash_password("Passw0rdOK"), full_name="Ref",
               role=UserRole.referrer, tenant_id=a.tenant_id, email_verified=True)
    other_ref = User(email=f"r2-{uuid.uuid4().hex[:6]}@example.com", password_hash=hash_password("Passw0rdOK"), full_name="Other",
                     role=UserRole.referrer, tenant_id=a.tenant_id, email_verified=True)
    db.add_all([ref, other_ref])
    db.flush()
    a.referrer_id = ref.id
    a.client_sections = _json.dumps(["personal", "financial_position"])
    db.commit()
    slug = t["slug"]
    h = lambda u: {"Authorization": f"Bearer {create_access_token(u.id, u.role.value, a.tenant_id)}", "X-Tenant-Slug": slug}  # noqa: E731
    hr, ho = h(ref), h(other_ref)
    db.close()
    with TestClient(app) as tc:
        tc.put(f"/api/contacts/{t['contact']}/profile/income", json={"payg_net": 4000}, headers=t["broker"])
        tc.put(f"/api/contacts/{t['contact']}/profile/financial_position", json={"items": [{"id": "1", "kind": "cash", "value": 900}]},
               headers=t["broker"])
        url = f"/api/applications/{t['app']}/people-profiles"
        assert tc.get(url, headers=ho).status_code == 403  # not their application
        assert tc.get(url, headers=t["client"]).status_code == 403
        me = tc.get(url, headers=hr).json()["people"][0]["profile"]
        assert me["financial_position"]["items"][0]["value"] == 900  # sent → visible
        assert me["income"]["payg_net"] is None  # employment & income not sent → blank
        assert me["basics"]["first_name"] == "Casey"
        # Referrers can't edit a profile by any route.
        assert tc.put(f"/api/contacts/{t['contact']}/profile/income", json={}, headers=hr).status_code == 403
        assert tc.put(f"/api/applications/{t['app']}/my-profile/profile/income", json={}, headers=hr).status_code == 403
