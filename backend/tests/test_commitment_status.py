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
        # Closing needs the day it ended — never assumed to be today.
        refused = tc.post(base, json={"lender_name": "Old Bank", "amount": 5000, "contract_status": "paid_off"}, headers=h)
        assert refused.status_code == 400 and "date" in refused.json()["detail"]
        res = tc.post(base, json={"lender_name": "Old Bank", "amount": 5000, "contract_status": "paid_off",
                                  "ended_on": "2023-05-01"}, headers=h)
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
        assert tc.patch(f"{base}/{run['id']}", json={"contract_status": "paid_off"}, headers=h).status_code == 400
        sched = tc.patch(f"{base}/{run['id']}", json={"contract_status": "paid_off", "ended_on": "2025-01-31"}, headers=h).json()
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
        tc.post(f"{sched_url}/lines", json={"lender_name": "Outside Bank", "amount": 5000, "contract_status": "paid_off",
                                                      "ended_on": "2022-02-01"}, headers=h)
        tc.post(f"{sched_url}/lines", json={"lender_name": "Live Bank", "amount": 8000}, headers=h)
        sched = tc.get(sched_url, headers=h).json()
        _, ours = _row(sched, "Our Lender")
        sched = tc.patch(f"{sched_url}/lines/{ours['id']}", json={"contract_status": "refinanced", "ended_on": "2025-06-01"}, headers=h).json()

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

        url = f"/api/commitment-schedules/contracts/{entry['id']}/close"
        assert tc.post(url, json={"status": "paid_off"}, headers=h).status_code == 400
        res = tc.post(url, json={"status": "paid_off", "notes": "payout letter on file", "ended_on": "2025-09-15"}, headers=h)
        assert res.status_code == 200, res.text
        closed = history()[entry["id"]]
        assert closed["closure_status"] == "paid_off"
        assert closed["closure_notes"] == "payout letter on file"
        assert closed["closed_at"].startswith("2025-09-15")

        # Switched to another outcome from the schedule's line — notes kept.
        tc.patch(f"/api/commitment-schedules/contact/{contact_id}/lines/{entry['id']}", json={"contract_status": "refinanced"}, headers=h)
        switched = history()[entry["id"]]
        assert switched["closure_status"] == "refinanced"
        assert switched["closure_notes"] == "payout letter on file"

        assert tc.post(f"/api/commitment-schedules/contracts/{entry['id']}/reopen", headers=h).status_code == 200
        reopened = history()[entry["id"]]
        assert reopened["closure_status"] is None and reopened["closed_at"] is None


def test_end_date_set_by_hand():
    """The day a loan ended is the desk's to enter: on closing, when recording
    a loan already paid off, and later on its own."""
    h, contact_id = _setup()
    lines = f"/api/commitment-schedules/contact/{contact_id}/lines"
    history = f"/api/contacts/{contact_id}/lending-history"
    with TestClient(app) as tc:
        # A historical loan recorded as already paid off, with when it ended.
        res = tc.post(history, json={"lender_name": "Past Bank", "amount": 8000, "start_date": "2020-01-15",
                                     "contract_status": "paid_off", "ended_on": "2024-06-30"}, headers=h)
        assert res.status_code == 201, res.text
        past = res.json()
        assert past["closure_status"] == "paid_off" and past["closed_at"].startswith("2024-06-30")

        # Moving just the date of a closed loan; the status stays.
        moved = tc.patch(f"{history}/{past['id']}", json={"ended_on": "2024-07-02"}, headers=h).json()
        assert moved["closure_status"] == "paid_off" and moved["closed_at"].startswith("2024-07-02")
        # Paid off → sold keeps the day it ended.
        sold = tc.patch(f"{history}/{past['id']}", json={"contract_status": "sold"}, headers=h).json()
        assert sold["closure_status"] == "sold" and sold["closed_at"].startswith("2024-07-02")
        # Not before it started, not in the future.
        assert tc.patch(f"{history}/{past['id']}", json={"ended_on": "2019-12-31"}, headers=h).status_code == 400
        assert tc.patch(f"{history}/{past['id']}", json={"ended_on": "2999-01-01"}, headers=h).status_code == 400

        # Closing from the schedule's close dialog, with the date picked.
        res = tc.post(lines, json={"lender_name": "Live Bank", "amount": 12000}, headers=h)
        _, live = _row(res.json(), "Live Bank")
        closed = tc.post(f"/api/commitment-schedules/contracts/{live['id']}/close",
                         json={"status": "paid_off", "notes": "Paid out early", "ended_on": "2025-11-03"}, headers=h)
        assert closed.status_code == 200, closed.text
        status, row = _row(tc.get(f"/api/commitment-schedules/contact/{contact_id}", headers=h).json(), "Live Bank")
        assert status == "paid_off" and str(row["closure"]["closed_at"]).startswith("2025-11-03")
        # ...and the schedule's edit form can move it too.
        sched = tc.patch(f"{lines}/{live['id']}", json={"ended_on": "2025-11-01"}, headers=h).json()
        assert str(_row(sched, "Live Bank")[1]["closure"]["closed_at"]).startswith("2025-11-01")
        # Reopening clears it.
        sched = tc.patch(f"{lines}/{live['id']}", json={"contract_status": "running"}, headers=h).json()
        assert _row(sched, "Live Bank")[0] == "running"


def test_old_closure_reads_date_not_set():
    """A loan closed before the desk had to pick the day carries the moment
    someone clicked: it reads "date not set" until a real date is entered."""
    import io
    from datetime import datetime

    from openpyxl import load_workbook

    from app.models.lending_history_entry import LendingHistoryEntry

    h, contact_id = _setup()
    db = SessionLocal()
    try:
        contact = db.get(Contact, contact_id)
        old = LendingHistoryEntry(tenant_id=contact.tenant_id, contact_id=contact_id, lender_name="Westpac",
                                  amount=46800, closure_status="paid_off", closed_at=datetime(2026, 12, 21, 6, 17, 56))
        db.add(old)
        db.commit()
        old_id = old.id
        assert old.end_date_set is False
    finally:
        db.close()
    sched_url = f"/api/commitment-schedules/contact/{contact_id}"
    with TestClient(app) as tc:
        status, row = _row(tc.get(sched_url, headers=h).json(), "Westpac")
        assert status == "paid_off" and row["closure"]["closed_at"] is None
        history = tc.get(f"/api/contacts/{contact_id}", headers=h).json()["lending_history"]
        assert history[0]["closure_status"] == "paid_off" and history[0]["closed_at"] is None
        res = tc.get(f"{sched_url}/xlsx", params={"include_closed": "true"}, headers=h)
        cells = [str(v) for r in load_workbook(io.BytesIO(res.content)).active.iter_rows(values_only=True) for v in r if v]
        assert "Paid off — date not set" in cells

        # Other edits don't force a date; switching outcome keeps it unset.
        assert tc.patch(f"{sched_url}/lines/{old_id}", json={"notes": "payout letter"}, headers=h).status_code == 200
        sched = tc.patch(f"{sched_url}/lines/{old_id}", json={"contract_status": "refinanced"}, headers=h).json()
        assert _row(sched, "Westpac")[1]["closure"]["closed_at"] is None

        # Entering the real day sets it — even the same calendar day as the click.
        sched = tc.patch(f"{sched_url}/lines/{old_id}", json={"ended_on": "2026-12-21"}, headers=h).json()
        assert _row(sched, "Westpac")[1]["closure"]["closed_at"].startswith("2026-12-21")


# ── One asset sold off a loan that carries on ────────────────────────

TRUCK, TRAILER, OTHER = "1FTFW1ET5DFC10312", "1HGCM82633A004352", "6T1BF3EK5CX000001"


def _strike(tc, h, contact_id, line, **over):
    body = {"kind": "vin", "identifier": TRUCK, "outcome": "sold", "released_on": "2025-06-30", "amount_received": 42500.5} | over
    return tc.post(f"/api/commitment-schedules/contact/{contact_id}/lines/{line['id']}/releases", json=body, headers=h)


def _three_assets(tc, h, contact_id, **over):
    body = {"lender_name": "Fleet Bank", "amount": 200000, "repayment_amount": 4000, "start_date": "2024-01-10",
            "vin": f"{TRUCK}\n{TRAILER}", "serial_numbers": "HULL-9", "identifier_notes": "boat, dealer",
            "asset_description": "Kenworth truck\nKrueger trailer\nQuintrex boat"} | over
    res = tc.post(f"/api/commitment-schedules/contact/{contact_id}/lines", json=body, headers=h)
    assert res.status_code == 201, res.text
    return _row(res.json(), body["lender_name"])[1]


def test_striking_one_vin_off_keeps_the_loan_running():
    h, contact_id = _setup()
    base = f"/api/commitment-schedules/contact/{contact_id}"
    with TestClient(app) as tc:
        line = _three_assets(tc, h, contact_id)
        res = _strike(tc, h, contact_id, line, asset_description="Kenworth truck", notes=" auction ")
        assert res.status_code == 201, res.text
        status, row = _row(res.json(), "Fleet Bank")
        assert status == "running" and row["vin"] == f"{TRAILER}\nHULL-9"
        assert row["asset_description"] == "Krueger trailer\nQuintrex boat"
        assert (row["amount"], row["monthly_repayment"], res.json()["totals"]["amount"]) == (200000, 4000, 200000)
        [rel] = row["releases"]
        assert (rel["identifier"], rel["label"], rel["released_on"], rel["amount_received"], rel["notes"]) == (
            TRUCK, "Sold", "2025-06-30", 42500.5, "auction")
        assert row["released_assets"] == f"Kenworth truck · VIN {TRUCK} — Sold 30/06/2025, $42,500.50 received"

        # A serial number goes the same way; the last asset doesn't.
        res = _strike(tc, h, contact_id, line, kind="serial", identifier="hull-9", outcome="liquidated", amount_received=0)
        assert res.status_code == 201, res.text
        assert _row(res.json(), "Fleet Bank")[1]["vin"] == TRAILER
        res = _strike(tc, h, contact_id, line, identifier=TRAILER)
        assert res.status_code == 400 and "only asset left" in res.json()["detail"]

        # Typing it back in through the form is refused; undo restores it whole.
        res = tc.patch(f"{base}/lines/{line['id']}", json={"vin": f"{TRAILER}\n{TRUCK}"}, headers=h)
        assert res.status_code == 400 and "Undo" in res.json()["detail"]
        res = tc.delete(f"{base}/lines/{line['id']}/releases/{rel['id']}", headers=h)
        assert res.status_code == 200, res.text
        row = _row(res.json(), "Fleet Bank")[1]
        assert row["edit"]["vin"] == f"{TRAILER}\n{TRUCK}" and "Kenworth truck" in row["asset_description"]
        assert [r["identifier"] for r in row["releases"]] == ["HULL-9"]
        assert tc.delete(f"{base}/lines/{line['id']}/releases/{rel['id']}", headers=h).status_code == 404

        # The line can still be removed, taking its record with it.
        assert tc.delete(f"{base}/lines/{line['id']}", headers=h).status_code == 200


def test_strike_off_refusals():
    h, contact_id = _setup()
    outsider, _ = _setup()
    with TestClient(app) as tc:
        line = _three_assets(tc, h, contact_id)
        for over, code, said in (
            ({"identifier": OTHER}, 400, "not on this loan"),
            ({"released_on": "2023-01-01"}, 400, "sale date can't be before the loan started"),
            ({"released_on": "2999-01-01"}, 400, "sale date can't be in the future"),
            ({"asset_description": "Something else"}, 400, "asset details are not on this loan"),
            ({"amount_received": -1}, 422, ""), ({"amount_received": None}, 422, ""), ({"released_on": None}, 422, ""),
        ):
            res = _strike(tc, h, contact_id, line, **over)
            assert res.status_code == code and said in str(res.json()["detail"]), (over, res.text)
        assert _strike(tc, outsider, contact_id, line).status_code == 404
        sched = tc.get(f"/api/commitment-schedules/contact/{contact_id}", headers=h).json()
        assert _row(sched, "Fleet Bank")[1]["edit"]["vin"] == f"{TRUCK}\n{TRAILER}" and not _row(sched, "Fleet Bank")[1]["releases"]

        tc.patch(f"/api/commitment-schedules/contact/{contact_id}/lines/{line['id']}",
                 json={"contract_status": "paid_off", "ended_on": "2025-01-31"}, headers=h)
        res = _strike(tc, h, contact_id, line)
        assert res.status_code == 400 and "closed" in res.json()["detail"]


def test_a_struck_off_vin_is_free_but_still_traceable():
    h, contact_id = _setup()
    base = f"/api/commitment-schedules/contact/{contact_id}"
    with TestClient(app) as tc:
        line = _three_assets(tc, h, contact_id)
        buyer = {"lender_name": "Buyer Bank", "amount": 60000, "vin": TRUCK}
        assert tc.post(f"{base}/lines", json=buyer, headers=h).status_code == 409
        row = _row(_strike(tc, h, contact_id, line).json(), "Fleet Bank")[1]

        found = tc.get("/api/vin-check", params={"vin": TRUCK}, headers=h).json()
        assert any("Fleet Bank · sold 30/06/2025" in m["detail"] for m in found["matches"]), found

        res = tc.post(f"{base}/lines", json=buyer, headers=h)
        assert res.status_code == 201, res.text
        assert not _row(res.json(), "Buyer Bank")[1]["duplicates"]
        # It can't go back while it is on the buyer's loan.
        res = tc.delete(f"{base}/lines/{line['id']}/releases/{row['releases'][0]['id']}", headers=h)
        assert res.status_code == 409 and "Buyer Bank" in res.json()["detail"]
        sched = tc.get(base, headers=h).json()
        assert _row(sched, "Fleet Bank")[1]["edit"]["vin"] == TRAILER


def test_struck_off_assets_in_the_download():
    import io
    from openpyxl import load_workbook

    h, contact_id = _setup()
    with TestClient(app) as tc:
        _strike(tc, h, contact_id, _three_assets(tc, h, contact_id))

        def text(**params):
            res = tc.get(f"/api/commitment-schedules/contact/{contact_id}/xlsx", params=params, headers=h)
            assert res.status_code == 200
            return str([c.value for r in load_workbook(io.BytesIO(res.content)).active for c in r if c.value])

        plain = text()
        assert TRUCK not in plain and TRAILER in plain
        assert "$42,500.50 received" in text(columns="lender_name,vin,released_assets")


def test_importers_know_a_struck_off_vin():
    from app.models.lending_history_entry import LendingHistoryEntry
    from app.services.loan_sheet_import import _in_portal
    from app.services.ppsr_certificate import SOLD_OFF, _loan_for, fill

    h, contact_id = _setup()
    with TestClient(app) as tc:
        line = _three_assets(tc, h, contact_id)
        _strike(tc, h, contact_id, line)
    db = SessionLocal()
    try:
        entry = db.get(LendingHistoryEntry, line["id"])
        sheet = {"identifier": None, "vin": TRUCK, "serial_numbers": None, "ppsr_charge_number": None,
                 "amount": 1, "start_date": None, "repayment_amount": None}
        assert _in_portal(sheet, [entry], contact_id) == [(entry, SOLD_OFF)]
        assert _loan_for({}, set(), {TRUCK}, [entry]) == (entry, SOLD_OFF)
        entry.vin = None
        fill(entry, {"ppsr_charge_number": "202403150000129", "vin": TRUCK})
        assert entry.vin is None
    finally:
        db.rollback()
        db.close()


def test_a_loan_moves_between_ours_and_other_brokers():
    h, contact_id = _setup()
    base = f"/api/commitment-schedules/contact/{contact_id}/lines"

    def section(sched):
        return next(s["key"] for s in sched["sections"] if s["rows"])

    with TestClient(app) as tc:
        # Added straight into our own section, though no application stands behind it.
        sched = tc.post(base, json={"lender_name": "Bank", "amount": 100, "arranged_by_us": True}, headers=h).json()
        assert section(sched) == "ours"
        line = _row(sched, "Bank")[1]
        sched = tc.patch(f"{base}/{line['id']}", json={"other_broker_name": "Someone Else"}, headers=h).json()
        for ours, key in ((False, "other"), (True, "ours")):
            sched = tc.patch(f"{base}/{line['id']}", json={"arranged_by_us": ours}, headers=h).json()
            row = _row(sched, "Bank")[1]
            assert section(sched) == key and row["edit"]["other_broker_name"] == "Someone Else" and sched["totals"]["amount"] == 100
