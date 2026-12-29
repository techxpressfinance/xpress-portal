"""The commitment / PPSR schedule beside the arrears book and the private
ledger: which loan an arrears record lands on, how many payments it says were
missed, what a download leaves out, and who is shown referrer commission."""
import io
import uuid
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal

import pytest
from fastapi.testclient import TestClient
from openpyxl import load_workbook

from app.database import SessionLocal
from app.main import app
from app.models.arrears import ArrearsRecord
from app.models.contact import Contact, Organization
from app.models.ledger import LedgerDeal, LedgerDealShare, LedgerGrant, LedgerPayee, LedgerSettings
from app.models.lending_history_entry import LendingHistoryEntry, RepaymentFrequency
from app.models.loan_application import ApplicationStatus, LoanApplication, LoanType
from app.models.tenant import Tenant
from app.models.user import User, UserRole
from app.services.arrears import missed_payments
from app.services.auth import create_access_token, hash_password
from app.services.schedule_arrears import match

TODAY = datetime.now(timezone.utc).date()
VIN = "JTFHT02P200123456"
VIN2 = "JTFHT02P200654321"


def _user(db, tid, role, name):
    u = User(email=f"{role.value}-{uuid.uuid4().hex[:8]}@example.com", password_hash=hash_password("Passw0rdOK"),
             full_name=name, role=role, tenant_id=tid, email_verified=True)
    db.add(u)
    db.flush()
    return u


class Desk:
    """One tenant with an entity holding loans, a ledger owner and staff."""

    def __init__(self):
        self.db = db = SessionLocal()
        self.slug = f"arr{uuid.uuid4().hex[:8]}"
        tenant = Tenant(name="Arrears desk", slug=self.slug)
        db.add(tenant)
        db.flush()
        self.tid = tenant.id
        self.owner, self.admin, self.grantee = (_user(db, self.tid, UserRole.admin, n) for n in ("Owner", "Other", "Granted"))
        self.broker = _user(db, self.tid, UserRole.broker, "Broker")
        self.client = _user(db, self.tid, UserRole.client, "Client")
        self.referrer = _user(db, self.tid, UserRole.referrer, "Rita Referrer")
        self.org = Organization(tenant_id=self.tid, name="RGB Haulage Pty Ltd")
        self.person = Contact(tenant_id=self.tid, first_name="Rae", last_name="Director")
        db.add_all([self.org, self.person])
        db.flush()

    def line(self, **kw):
        kw = {"tenant_id": self.tid, "organization_id": self.org.id, "lender_name": "Westpac", "amount": 50000.0,
              "start_date": date(2025, 1, 10), "repayment_amount": 1000.0, "repayment_frequency": RepaymentFrequency.monthly, **kw}
        e = LendingHistoryEntry(**kw)
        self.db.add(e)
        self.db.flush()
        return e

    def arrears(self, **kw):
        kw = {"tenant_id": self.tid, "organization_id": self.org.id, "lender_name": "Westpac Banking Corporation",
              "file_type": "asset_finance", "in_arrears_since": TODAY - timedelta(days=65), **kw}
        r = ArrearsRecord(**kw)
        self.db.add(r)
        self.db.flush()
        return r

    def headers(self, user, **kw):
        token = create_access_token(user.id, user.role.value, self.tid, **kw)
        return {"Authorization": f"Bearer {token}", "X-Tenant-Slug": self.slug}

    @property
    def base(self):
        return f"/api/commitment-schedules/organization/{self.org.id}"


@pytest.fixture
def desk():
    d = Desk()
    yield d
    d.db.close()


def _rows(schedule):
    return {r["id"]: r for s in schedule["sections"] for r in s["rows"]}


# ── Which loan ───────────────────────────────────────────────────────

def test_contract_number_ties_whatever_the_formatting(desk):
    a, b = desk.line(identifier="A20240001 / 103731073", vin=VIN), desk.line(identifier="99887766", vin=VIN)
    found = match(desk.arrears(contract_number="103 731 073"), [a, b])
    assert found[0].id == a.id and found[1] == "same contract no."


def test_vin_needs_the_same_lender_and_a_loan_running_then(desk):
    since = TODAY - timedelta(days=65)
    old = desk.line(vin=VIN, start_date=date(2022, 1, 1), closure_status="refinanced", end_date_set=True,
                    closed_at=datetime(2024, 12, 1))
    new = desk.line(vin=VIN, start_date=date(2024, 12, 1))
    other_bank = desk.line(vin=VIN, lender_name="NAB")
    lines = [old, new, other_bank]
    assert match(desk.arrears(vin=VIN), lines)[0].id == new.id
    # Behind in 2023: the loan running then, though it has since been refinanced.
    assert match(desk.arrears(vin=VIN, in_arrears_since=date(2023, 6, 1)), lines)[0].id == old.id
    # The same truck at a lender with no loan here is a contract we don't hold.
    assert match(desk.arrears(vin=VIN, lender_name="Capital Finance"), lines) is None
    # A loan that began after the arrears did can't be the one behind.
    assert match(desk.arrears(vin=VIN2), [desk.line(vin=VIN2, start_date=since + timedelta(days=1))]) is None


def test_two_possible_loans_are_left_for_the_desk(desk):
    a, b = desk.line(vin=VIN), desk.line(vin=VIN)
    record = desk.arrears(vin=VIN)
    assert match(record, [a, b]) is None
    record.schedule_line_id = b.id
    assert match(record, [a, b])[0].id == b.id
    # A chosen loan that has since been removed goes back to matching.
    assert match(record, [a])[0].id == a.id


# ── How many payments ────────────────────────────────────────────────

def test_missed_payments():
    d = date
    assert missed_payments(d(2026, 1, 1), entered=4, overdue=1000, repayment=1000) == (4, "entered")
    # Overdue against one repayment; a few late fees are not another payment.
    assert [missed_payments(d(2026, 1, 1), overdue=Decimal(o), repayment=Decimal(1000))[0]
            for o in (0, 200, 1000, 2100, 2500)] == [0, 1, 1, 2, 3]
    # By dates: the one first missed plus each due since, month ends included.
    assert missed_payments(d(2026, 1, 31), d(2026, 2, 27), frequency="monthly") == (1, "dates")
    assert missed_payments(d(2026, 1, 31), d(2026, 2, 28), frequency="monthly") == (2, "dates")
    assert missed_payments(d(2026, 1, 1), d(2026, 1, 15), frequency="weekly") == (3, "dates")
    assert missed_payments(d(2026, 1, 1)) == (None, None)


def test_schedule_shows_arrears_and_ties_by_hand(desk):
    desk.db.commit()  # SQLite takes one writer at a time
    other = Desk()
    foreign = other.line(identifier="CN111111")
    other.db.commit()
    behind, clear, past = desk.line(identifier="CN111111"), desk.line(identifier="CN222222"), desk.line(identifier="CN333333")
    desk.arrears(contract_number="CN111111", arrears_amount=Decimal(2050))
    desk.arrears(contract_number="CN333333", in_arrears_since=date(2026, 1, 12),
                 resolved=True, resolved_at=datetime(2026, 4, 1), rectified_on=date(2026, 3, 12))
    loose = desk.arrears(lender_name="Capital", contract_number="ZZ999999", payments_missed=5)
    # Filed under the director, about the company's loan: still that loan's.
    desk.arrears(organization_id=None, contact_id=desk.person.id, contract_number="CN111111",
                 in_arrears_since=TODAY - timedelta(days=5))
    desk.db.commit()
    h = desk.headers(desk.broker)
    with TestClient(app) as tc:
        sched = tc.get(desk.base, headers=h).json()
        rows = _rows(sched)
        row = rows[behind.id]
        assert (row["payments_missed"], row["arrears_amount"], row["days_in_arrears"]) == ("2 (est.)", 2050, 65)
        assert row["arrears_status"] == "60–89 days" and len(row["arrears"]) == 2
        # Two records on one loan are not added together.
        assert sched["totals"]["arrears_amount"] == 2050
        assert rows[clear.id]["payments_missed"] is None and rows[clear.id]["arrears"] == []
        done = rows[past.id]
        assert (done["payments_missed"], done["rectified_on"], done["arrears_status"]) == ("0", "2026-03-12", "Rectified")
        # What it reached by the day it was rectified, not by today.
        assert (done["arrears"][0]["days_in_arrears"], done["arrears"][0]["payments_missed"]) == (59, 3)
        assert [r["id"] for r in sched["arrears_untied"]] == [loose.id]

        # Another tenant's loan can't be chosen; one of ours can.
        assert tc.patch(f"/api/arrears/{loose.id}", json={"schedule_line_id": foreign.id}, headers=h).status_code == 404
        res = tc.patch(f"/api/arrears/{loose.id}", json={"schedule_line_id": clear.id}, headers=h)
        assert res.status_code == 200, res.text
        assert "loan_tied" in {e["event_type"] for e in res.json()["events"]}
        sched = tc.get(desk.base, headers=h).json()
        assert _rows(sched)[clear.id]["payments_missed"] == "5" and sched["arrears_untied"] == []
        # The other tenant's loan with the same contract number shows nothing.
        theirs = tc.get(other.base, headers=other.headers(other.broker)).json()
        assert _rows(theirs)[foreign.id]["arrears"] == []
        assert tc.patch(f"/api/arrears/{loose.id}", json={"payments_missed": -1}, headers=h).status_code == 422
    other.db.close()


def test_the_rectified_date_is_chosen_and_stops_the_count(desk):
    since = TODAY - timedelta(days=100)
    record = desk.arrears(in_arrears_since=since)
    old = desk.arrears(in_arrears_since=since, resolved=True, resolved_at=datetime.now(timezone.utc))
    desk.db.commit()
    h, url = desk.headers(desk.broker), f"/api/arrears/{record.id}"
    on = (TODAY - timedelta(days=60)).isoformat()
    with TestClient(app) as tc:
        # Never assumed to be today, in the future, or before the arrears began.
        for body in ({}, {"rectified_on": (TODAY + timedelta(days=5)).isoformat()},
                     {"rectified_on": (since - timedelta(days=1)).isoformat()}):
            res = tc.patch(url, json={"resolved": True, **body}, headers=h)
            assert res.status_code == 400, body
        assert tc.patch(url, json={"rectified_on": on}, headers=h).status_code == 400  # still open
        assert tc.get(url, headers=h).json()["resolved"] is False

        done = tc.patch(url, json={"resolved": True, "rectified_on": on}, headers=h).json()
        assert (done["rectified_on"], done["days_in_arrears"], done["bucket"]) == (on, 40, "30_59")
        # Other edits leave it alone; it can be corrected; the period filter uses it.
        assert tc.patch(url, json={"notes": "paid by transfer"}, headers=h).json()["rectified_on"] == on
        later = (TODAY - timedelta(days=50)).isoformat()
        assert tc.patch(url, json={"rectified_on": later}, headers=h).json()["days_in_arrears"] == 50
        listed = tc.get("/api/arrears", params={"date_from": (TODAY - timedelta(days=30)).isoformat()}, headers=h).json()
        assert record.id not in {r["id"] for r in listed["items"]}

        reopened = tc.patch(url, json={"resolved": False}, headers=h).json()
        assert (reopened["rectified_on"], reopened["days_in_arrears"]) == (None, 100)
        # Resolved before the date was asked for: still editable, date not set.
        res = tc.patch(f"/api/arrears/{old.id}", json={"notes": "old"}, headers=h)
        assert res.status_code == 200 and res.json()["rectified_on"] is None


# ── Downloads ────────────────────────────────────────────────────────

def test_downloads_leave_out_arrears_unless_asked_and_referrers_always(desk):
    application = LoanApplication(tenant_id=desk.tid, user_id=desk.client.id, loan_type=LoanType.vehicle, amount=50000,
                                  status=ApplicationStatus.settled, settled_at=datetime(2026, 2, 1), applicant_type="company",
                                  business_organization_id=desk.org.id, referrer_id=desk.referrer.id)
    desk.db.add(application)
    desk.line(identifier="CN111111")
    desk.arrears(contract_number="CN111111", arrears_amount=Decimal(2050))
    desk.db.commit()
    h = desk.headers(desk.broker)

    def cells(**params):
        res = tc.get(f"{desk.base}/xlsx", params=params, headers=h)
        assert res.status_code == 200, res.text
        ws = load_workbook(io.BytesIO(res.content)).active
        return {str(c.value) for r in ws.iter_rows() for c in r if c.value is not None}

    with TestClient(app) as tc:
        on_screen = [r for r in _rows(tc.get(desk.base, headers=h).json()).values() if r["application_id"]]
        assert [r["referrer_name"] for r in on_screen] == ["Rita Referrer"]
        for params in ({}, {"view": "ppsr"}, {"columns": "lender_name,payments_missed,arrears_status,referrer_name,referrer_commission"}):
            got = cells(**params)
            assert not got & {"Payments missed", "Amount overdue", "Arrears status", "2 (est.)", "Referrer", "Rita Referrer"}, params
        got = cells(view="ppsr", include_arrears=True)
        assert {"Payments missed", "2 (est.)", "2050"} <= got and "Rita Referrer" not in got
        only_hidden = tc.get(f"{desk.base}/xlsx", params={"columns": "referrer_name"}, headers=h)
        assert only_hidden.status_code == 400


# ── Commission, from the private ledger ──────────────────────────────

def _deal(desk, **kw):
    key = str(uuid.uuid4())
    desk.db.add(LedgerDeal(tenant_id=desk.tid, application_id=key, **{
        "is_manual": True, "manual_settled_on": date(2025, 1, 15), "manual_customer_name": "Rae Director",
        "manual_entity_name": "RGB HAULAGE", "finance_amount": Decimal(50000), "brokerage": Decimal(2000), **kw}))
    return key


def test_commission_is_shown_only_as_the_ledger_allows(desk):
    db = desk.db
    db.add(LedgerSettings(tenant_id=desk.tid, owner_user_id=desk.owner.id))
    now = datetime.now(timezone.utc)
    db.add(LedgerGrant(tenant_id=desk.tid, user_id=desk.grantee.id, scopes="deals,referrers", granted_by_id=desk.owner.id,
                       active_from=now - timedelta(hours=1)))
    db.add(LedgerGrant(tenant_id=desk.tid, user_id=desk.admin.id, scopes="deals,income", granted_by_id=desk.owner.id,
                       active_from=now - timedelta(hours=1)))
    payee = LedgerPayee(tenant_id=desk.tid, name="Paul Payee", kind="referrer", gst_registered=True)
    staff = LedgerPayee(tenant_id=desk.tid, name="Stan Staff", kind="staff")
    db.add_all([payee, staff])
    db.flush()
    line = desk.line(arranged_by_us=True)
    elsewhere = desk.line(arranged_by_us=False, amount=70000.0)
    key = _deal(desk)
    _deal(desk, finance_amount=Decimal(70000))
    # Same amount and month, another client's: not this loan's.
    _deal(desk, manual_customer_name="Someone Else", manual_entity_name="Else Pty Ltd")
    db.add_all([
        LedgerDealShare(tenant_id=desk.tid, deal_key=key, payee_id=payee.id, share_percent=Decimal(50), status="paid",
                        paid_on=date(2025, 2, 1), payment_reference="REF-77"),
        LedgerDealShare(tenant_id=desk.tid, deal_key=key, payee_id=staff.id, share_amount=Decimal(100)),
    ])
    db.commit()
    url = f"/api/ledger/commitment-schedule/organization/{desk.org.id}"
    nothing = {"access": False, "is_owner": False, "lines": {}}
    with TestClient(app) as tc:
        seen = tc.get(url, headers=desk.headers(desk.owner)).json()
        assert set(seen["lines"]) == {line.id} and elsewhere.id not in seen["lines"]
        (share,) = seen["lines"][line.id]["shares"]  # staff cuts stay in the ledger
        assert (share["payee_name"], share["comms_ex_gst"], share["comms_gst"]) == ("Paul Payee", 1000, 100)
        assert (share["status"], share["paid_on"], share["payment_reference"]) == ("paid", "2025-02-01", "REF-77")

        # Granted the referrers scope: the commission, never how it was paid.
        granted = tc.get(url, headers=desk.headers(desk.grantee))
        (share,) = granted.json()["lines"][line.id]["shares"]
        assert share["comms_ex_gst"] == 1000
        assert not {"status", "paid_on", "payment_method", "payment_reference", "payment_notes"} & set(share)
        assert "REF-77" not in granted.text

        for user in (desk.admin, desk.broker):
            assert tc.get(url, headers=desk.headers(user)).json() == nothing
        # "Login as" the owner is not a way in.
        as_owner = desk.headers(desk.owner, impersonator_id=desk.admin.id)
        assert tc.get(url, headers=as_owner).json() == nothing
        # And the schedule everyone reads says nothing of it, even to the owner.
        for user in (desk.owner, desk.broker):
            body = tc.get(desk.base, headers=desk.headers(user)).text
            assert "Paul Payee" not in body and "REF-77" not in body


def test_ledger_deals_that_could_be_two_loans_are_not_guessed(desk):
    desk.db.add(LedgerSettings(tenant_id=desk.tid, owner_user_id=desk.owner.id))
    payee = LedgerPayee(tenant_id=desk.tid, name="Paul Payee", kind="referrer")
    desk.db.add(payee)
    desk.db.flush()
    desk.line(arranged_by_us=True)
    desk.line(arranged_by_us=True, start_date=date(2025, 1, 20))
    key = _deal(desk)
    desk.db.add(LedgerDealShare(tenant_id=desk.tid, deal_key=key, payee_id=payee.id, share_amount=Decimal(500)))
    desk.db.commit()
    with TestClient(app) as tc:
        seen = tc.get(f"/api/ledger/commitment-schedule/organization/{desk.org.id}", headers=desk.headers(desk.owner)).json()
        assert seen["access"] is True and seen["lines"] == {}
