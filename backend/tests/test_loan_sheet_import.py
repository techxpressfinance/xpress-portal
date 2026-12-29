"""Importing the desk's loan spreadsheets into a client's commitment schedule.
The sheets here are made up, in the shapes the real ones come in."""
import io
import uuid
from datetime import datetime

from fastapi.testclient import TestClient
from openpyxl import Workbook

from app.database import SessionLocal
from app.main import app
from app.models.contact import Contact, Organization
from app.models.lender import Lender
from app.models.tenant import Tenant
from app.models.user import User, UserRole
from app.services.auth import create_access_token, hash_password
from app.services.loan_sheet_import import read_identifiers, read_workbook

HEAD = ["Sr no.", "Start Date", "Lender Name", "Application id / Contract no.", "asset details", "vin no.",
        "Amount Financed", "Brokerage Amount", "Monthly Repayments", "Loan Term", "Ballon", "Financeble ID"]
V = [f"6F5000000TA{i:06d}" for i in range(100, 130)]


def _book(*tabs) -> bytes:
    wb = Workbook()
    wb.remove(wb.active)
    for name, rows, merges in tabs:
        ws = wb.create_sheet(name)
        for row in rows:
            ws.append(row)
        for m in merges:
            ws.merge_cells(m)
    out = io.BytesIO()
    wb.save(out)
    return out.getvalue()


def _loans(rows, merges=()):
    return read_workbook(_book(("Sheet1", rows, merges)), "test.xlsx")[0]["loans"]


def _setup():
    db = SessionLocal()
    try:
        slug = f"imp{uuid.uuid4().hex[:8]}"
        tenant = Tenant(name="Importers", slug=slug)
        db.add(tenant)
        db.flush()
        broker = User(email=f"b-{uuid.uuid4().hex[:8]}@example.com", password_hash=hash_password("Passw0rdOK"),
                      full_name="Desk Broker", role=UserRole.broker, tenant_id=tenant.id, email_verified=True)
        client = User(email=f"c-{uuid.uuid4().hex[:8]}@example.com", password_hash=hash_password("Passw0rdOK"),
                      full_name="A Client", role=UserRole.client, tenant_id=tenant.id, email_verified=True)
        org = Organization(tenant_id=tenant.id, name="Haulage Pty Ltd")
        person = Contact(tenant_id=tenant.id, first_name="Pat", last_name="Holder")
        db.add_all([broker, client, org, person, Lender(tenant_id=tenant.id, name="Selfco")])
        db.commit()

        def headers(user):
            token = create_access_token(user.id, user.role.value, tenant.id)
            return {"Authorization": f"Bearer {token}", "X-Tenant-Slug": slug}
        return headers(broker), headers(client), org.id, person.id
    finally:
        db.close()


def _preview(tc, h, org_id, content, name="loans.xlsx"):
    return tc.post(f"/api/commitment-schedules/organization/{org_id}/import/preview",
                   files={"file": (name, content, "application/octet-stream")}, headers=h)


FIELDS = ("key", "lender_name", "identifier", "amount", "repayment_amount", "term_months", "balloon", "brokerage_amount",
          "start_date", "end_date", "asset_description", "vin", "serial_numbers", "identifier_notes", "notes", "arranged_by_us")


def _payload(loans, **extra):
    return {"file_name": "loans.xlsx", "loans": [{**{f: x[f] for f in FIELDS}, "repayment_frequency": "monthly", **extra} for x in loans]}


def test_reads_loans_assets_and_skips_workings():
    loans = _loans([
        HEAD,
        [1, "18/07/2023", "Capital", "A20230714.1065246/052-001", "2017 Truck", V[0], 96942, 4490.45, 1778.1, "60 Months", 0, "ABC123"],
        # One loan over two assets: the amount is merged.
        [2, datetime(2025, 8, 4), "CBA", "AAU1740127", "Trailer A", V[1], 77787.75, 2841.99, 1567.29, "60 Months (5 Years)", 0, None],
        [None, None, None, None, "Trailer B", V[2], None, None, None, None, None, None],
        # Two loans under one date, lender and VIN cell.
        [3, datetime(2025, 10, 20), "Westpac", "104159686 - F1", "2 x Trailer", f"{V[3]}, {V[4]}", 78715.88, 2964.13, 1626.65, "60 months", None, None],
        [4, None, None, "104159686 - F2", None, None, 78715.88, 2964.13, 1626.65, "60 months", None, None],
        [None] * 12,
        [None, None, None, None, None, None, 332161.51, None, 6598.69, None, None, None],  # totals
        [None, None, 72000, "FMV", 15000, None, None, None, None, None, None, None],  # workings
        [None, None, "10% FMV", None, None, None, None, None, None, None, None, None],
    ], ["B3:B4", "C3:C4", "G3:G4", "B5:B6", "C5:C6", "E5:E6", "F5:F6"])
    assert [x["amount"] for x in loans] == [96942, 77787.75, 78715.88, 78715.88]
    assert all(x["include"] and x["arranged_by_us"] for x in loans)
    first, second, f1, f2 = loans
    assert (first["start_date"], first["term_months"], first["balloon"]) == ("2023-07-18", 60, 0)
    assert "Financeble ID: ABC123" in first["notes"]
    assert second["vin"] == f"{V[1]}\n{V[2]}" and second["asset_description"] == "Trailer A\nTrailer B"
    # The split loans stay two loans, and the shared VIN cell is raised.
    assert f2["lender_name"] == "Westpac" and f2["start_date"] == "2025-10-20" and f2["identifier"] == "104159686 - F2"
    assert any("Shares one VIN cell" in i["text"] for i in f1["issues"]) and any("Shares one VIN cell" in i["text"] for i in f2["issues"])


def test_doubtful_values_are_raised_not_guessed():
    loans = _loans([
        HEAD,
        [1, datetime(2022, 5, 7), "Westpac", "A20220630.937449", "Car", V[0], 43764, 2275, 887.8, 60, None, None],
        [2, datetime(2023, 10, 11), "Nissan", "AWQ900", "Car", V[1], None, None, 1921, 84, None, None],
        [3, "2022-october", "Metro", "M1", "Truck", "YV5RP90HD208075", 5000, None, 100, 0.0764, None, None],
        [None] * 12,
        ["Written Off", None, None, None, None, None, None, 62940, 44752, None, None, None],
        [4, datetime(2022, 6, 6), "NAB", "271422352", "Truck", V[2], 132000, 5808, 0, 48, 0, None],
    ])
    swapped, no_amount, messy, closed = loans
    # The sheet's date stands until the desk takes the suggestion.
    assert swapped["start_date"] == "2022-05-07"
    assert next(i for i in swapped["issues"] if i["field"] == "start_date")["value"] == "2022-07-05"
    assert no_amount["amount"] is None and no_amount["include"]
    assert messy["start_date"] is None and messy["term_months"] is None and "2022-october" in messy["notes"]
    assert messy["vin"] == "YV5RP90HD208075" and any("(15)" in i["text"] for i in messy["issues"])
    assert closed["listed_closed"] and not messy["listed_closed"]


def test_ours_from_label_then_section_then_brokerage():
    head = [None, *HEAD]
    loans = _loans([
        head,
        ["Done by others", 1, datetime(2024, 1, 1), "Shift", "C100001", "Truck", V[0], 1000, 50, 10, 60, None, None],
        ["Done by Us", 2, datetime(2024, 1, 1), "Shift", "C100002", "Truck", V[1], 1000, None, 10, 60, None, None],
        [None, "LOANS by other brokers"],
        [None, 3, datetime(2024, 1, 1), "Shift", "C100003", "Truck", V[2], 1000, 50, 10, 60, None, None],
    ])
    assert [x["arranged_by_us"] for x in loans] == [False, True, False]


def test_identifiers():
    ids = read_identifiers(f"{V[0]} / DAV3270")
    assert ids["vins"] == [V[0]] and ids["serials"] == ["DAV3270"]
    assert read_identifiers("1LV8FM/WDB96342420192945") == {"vins": ["WDB96342420192945"], "serials": [], "regos": ["1LV8FM"], "bad": []}
    assert read_identifiers("6LNHP25WAR0HP0 240/1UAV352")["vins"] == ["6LNHP25WAR0HP0240"]
    assert read_identifiers("308FG2592728")["serials"] == ["308FG2592728"]
    assert not any(read_identifiers(90000).values()) and not any(read_identifiers("Commercial property").values())


def test_preview_then_import_and_import_again():
    h, client_h, org_id, _ = _setup()
    content = _book(("Fleet", [
        HEAD,
        [1, datetime(2024, 1, 5), "Selfo", "CM260654", "Truck", V[0], 50000, 1800, 1600, 36, 0, None],
        [2, datetime(2024, 2, 5), "Private", "PX100200", "Car", V[1], 20000, None, 400, 60, None, None],
        [3, "2022-october", "Metro", None, "Truck", None, 120000, None, 2300, "5 yrs", "nil", None],
    ], []))
    with TestClient(app) as tc:
        base = f"/api/commitment-schedules/organization/{org_id}"
        assert _preview(tc, client_h, org_id, content).status_code == 403
        res = _preview(tc, h, org_id, content)
        assert res.status_code == 200, res.text
        loans = res.json()["sheets"][0]["loans"]
        assert next(i for i in loans[0]["issues"] if i["field"] == "lender_name")["value"] == "Selfco"
        # Looking saves nothing.
        assert not any(s["rows"] for s in tc.get(base, headers=h).json()["sections"])

        res = tc.post(f"{base}/import", json=_payload(loans), headers=h)
        assert res.status_code == 201, res.text
        assert res.json()["imported"] == 3
        ours, other = res.json()["schedule"]["sections"]
        assert [r["lender_name"] for r in ours["rows"]] == ["Selfo"] and [r["lender_name"] for r in other["rows"]] == ["Private", "Metro"]
        assert ours["rows"][0]["ours"] and ours["rows"][0]["application_id"] is None
        assert ours["rows"][0]["end_date"] == "2027-01-05"
        # Moving a loan between the sections, and removing an imported one of ours.
        line = f"{base}/lines/{ours['rows'][0]['id']}"
        assert len(tc.patch(line, json={"arranged_by_us": False}, headers=h).json()["sections"][1]["rows"]) == 3

        again = _preview(tc, h, org_id, content).json()["sheets"][0]["loans"]
        assert not any(x["include"] for x in again) and all(x["existing"] for x in again)
        assert tc.delete(line, headers=h).status_code == 200


def test_a_stale_preview_cannot_import_a_loan_twice():
    """A second tab or a retry sends loans the portal has gained since. Those with
    no VIN used to go in twice."""
    h, _, org_id, _ = _setup()
    loans = _loans([
        HEAD,
        [1, datetime(2024, 1, 5), "NAB", "NB100200", "Overdraft", None, 50000, 1800, 1600, 36, 0, None],
        [2, datetime(2024, 2, 5), "Metro", None, "Fitout", None, 20000, None, 400, 60, None, None],
        [3, datetime(2024, 3, 5), "Shift", None, "Forklift", None, 30000, None, 700, 48, None, None],
    ])
    loans[2].update(serial_numbers="FL-778", identifier_notes="Dealer")
    with TestClient(app) as tc:
        base = f"/api/commitment-schedules/organization/{org_id}"
        count = lambda: sum(len(s["rows"]) for s in tc.get(base, headers=h).json()["sections"])
        body = _payload(loans)
        assert tc.post(f"{base}/import", json=body, headers=h).status_code == 201
        # "Keep both with the same asset" doesn't wave the same loan through either.
        for again in (body, _payload(loans, keep_duplicates=True)):
            res = tc.post(f"{base}/import", json=again, headers=h)
            problems = res.json()["detail"]["problems"]
            assert res.status_code == 409 and len(problems) == 3 and count() == 3
        assert [p["existing"][0]["why"] for p in problems] == ["same contract no.", "same amount and start date", "same serial number"]
        # A loan paid off since is still the same loan.
        [line] = [r["id"] for s in tc.get(base, headers=h).json()["sections"] for r in s["rows"] if r["lender_name"] == "Metro"]
        assert tc.post(f"/api/commitment-schedules/contracts/{line}/close", json={"status": "paid_off", "ended_on": "2025-01-01"},
                       headers=h).status_code == 200
        only = {**body, "loans": [body["loans"][1]]}
        assert tc.post(f"{base}/import", json=only, headers=h).status_code == 409
        # Unless the desk, shown the match, says it is a different one.
        only["loans"][0]["known_matches"] = [line]
        assert tc.post(f"{base}/import", json=only, headers=h).status_code == 201


def test_import_is_all_or_nothing():
    h, _, org_id, _ = _setup()
    loans = _loans([
        HEAD,
        [1, datetime(2023, 6, 14), "Nab", "231600216", "Truck", V[5], 364031, 9100, 7139, 36, 189155, None],
        [2, datetime(2026, 6, 29), "Nab", "261600216", "Truck", V[5], 182015, 9100, 5799, 36, 0, None],
        [3, datetime(2024, 6, 29), "ANZ", "AF-3238851", "Ute", V[6], 1000, 10, 50, 36, 0, None],
    ])
    loans.append(loans.pop(0))  # the refinanced loan last, as sheets list them
    with TestClient(app) as tc:
        base = f"/api/commitment-schedules/organization/{org_id}"
        body = _payload(loans)
        res = tc.post(f"{base}/import", json=body, headers=h)
        assert res.status_code == 409
        problems = res.json()["detail"]["problems"]
        assert {p["key"] for p in problems} == {loans[0]["key"], loans[2]["key"]} and all(p["duplicate"] for p in problems)
        assert not any(s["rows"] for s in tc.get(base, headers=h).json()["sections"])
        # Closing needs its date; with it, the refinanced loan frees the VIN.
        body["loans"][2]["contract_status"] = "refinanced"
        res = tc.post(f"{base}/import", json=body, headers=h)
        assert res.status_code == 409 and "date" in res.json()["detail"]["problems"][0]["message"]
        body["loans"][2]["ended_on"] = "2026-06-29"
        res = tc.post(f"{base}/import", json=body, headers=h)
        assert res.status_code == 201, res.text
        schedule = res.json()["schedule"]
        assert len(schedule["sections"][0]["rows"]) == 2 and len(schedule["closed_sections"][0]["rows"]) == 1


def test_keep_both_and_the_contact_page():
    h, _, _, contact_id = _setup()
    loans = _loans([
        HEAD,
        [1, datetime(2023, 6, 14), "Nab", "231600216", "Truck", V[7], 1000, 10, 50, 36, 0, None],
        [2, datetime(2024, 6, 29), "ANZ", "261600216", "Truck", V[7], 2000, None, 60, 36, 0, None],
    ])
    with TestClient(app) as tc:
        res = tc.post(f"/api/commitment-schedules/contact/{contact_id}/import", json=_payload(loans, keep_duplicates=True), headers=h)
        assert res.status_code == 201, res.text
        history = tc.get(f"/api/contacts/{contact_id}", headers=h).json()["lending_history"]
        assert {x["lender_name"]: x["arranged_by_us"] for x in history} == {"Nab": True, "ANZ": False}


def test_unusable_files_are_refused():
    h, _, org_id, _ = _setup()
    with TestClient(app) as tc:
        assert _preview(tc, h, org_id, b"not a workbook").status_code == 400
        assert _preview(tc, h, org_id, b"x", "loans.xls").status_code == 400
        res = _preview(tc, h, org_id, _book(("Empty", [["nothing here"]], [])))
        assert res.status_code == 400 and "No loans found" in res.json()["detail"]


SHEET_FIELDS = tuple(f for f in FIELDS if f not in ("key", "notes", "arranged_by_us"))


def _updates(loan, *fields, **extra):
    return {"key": loan["key"], "line_id": loan["update"]["line_id"], **extra,
            "changes": [{k: c[k] for k in ("field", "from", "to")} for c in loan["update"]["changes"] if not fields or c["field"] in fields]}


def test_uploading_a_changed_sheet_offers_only_what_changed():
    h, client_h, org_id, _ = _setup()

    def sheet(repayment=1600, term=36, balloon=0, amount=20000, contract="PX100200"):
        return _book(("Fleet", [
            HEAD,
            [1, datetime(2024, 1, 5), "Selfo", "CM260654", "Truck", V[20], 50000, 1800, repayment, term, balloon, None],
            [2, datetime(2024, 2, 5), "Private", contract, "Overdraft", None, amount, None, 400, 60, None, None],
        ], []))
    with TestClient(app) as tc:
        base = f"/api/commitment-schedules/organization/{org_id}"
        rows = lambda: {r["contract_number"]: r for s in tc.get(base, headers=h).json()["sections"] for r in s["rows"]}
        read = lambda **kw: _preview(tc, h, org_id, sheet(**kw)).json()["sheets"][0]["loans"]
        send = lambda *updates: tc.post(f"{base}/import", json={"file_name": "loans.xlsx", "updates": list(updates)}, headers=h)
        loans = read()
        assert all(x["update"] is None for x in loans)
        body = _payload(loans)
        for line, x in zip(body["loans"], loans):
            line["sheet"] = {f: x[f] for f in SHEET_FIELDS}
        body["loans"][0].update(lender_name="Selfco", amount=51000)  # corrected on the way in
        assert tc.post(f"{base}/import", json=body, headers=h).status_code == 201

        # The same sheet again: the correction is not offered back.
        assert all(x["existing"] and x["update"] is None for x in read())

        truck, overdraft = read(repayment=1650, term=48, amount=25000)
        assert [(c["field"], c["from"], c["to"]) for c in truck["update"]["changes"]] == [("term_months", 36, 48), ("repayment_amount", 1600, 1650)]
        assert truck["update"]["note"] and not truck["include"]
        # No VIN and a new amount: found by its contract number, not offered as a new loan.
        assert not overdraft["include"] and [c["field"] for c in overdraft["update"]["changes"]] == ["amount"]

        assert tc.post(f"{base}/import", json={"updates": [_updates(truck)]}, headers=client_h).status_code == 403
        assert tc.post(f"{base}/import", json={"loans": []}, headers=h).status_code == 422
        # Only the ticked one changes; the end date follows the term.
        res = send(_updates(truck, "term_months"))
        assert res.status_code == 201 and (res.json()["imported"], res.json()["updated"]) == (0, 1)
        row = rows()["CM260654"]
        assert (row["term_months"], row["monthly_repayment"], row["amount"], row["end_date"]) == (48, 1600, 51000, "2028-01-05")
        [left] = read(repayment=1650, term=48)[0]["update"]["changes"]
        assert left["field"] == "repayment_amount" and not left["edited_here"]

        # Changed here after the preview was read: refused, and nothing else goes through.
        line = f"{base}/lines/{row['id']}"
        assert tc.patch(line, json={"repayment_amount": 1700}, headers=h).status_code == 200
        res = send(_updates(truck, "repayment_amount"), _updates(overdraft))
        assert res.status_code == 409 and "Monthly repayment changed in the portal" in res.json()["detail"]["problems"][0]["message"]
        assert rows()["PX100200"]["amount"] == 20000
        assert read(repayment=1650, term=48)[0]["update"]["changes"][0]["edited_here"]
        assert send(_updates(overdraft)).status_code == 201 and rows()["PX100200"]["amount"] == 25000


def test_sheet_changes_blanks_other_clients_and_shared_vins():
    h, _, org_id, person_id = _setup()

    def sheet(*rows):
        return _book(("Fleet", [HEAD, *rows], []))
    one = [1, datetime(2024, 1, 5), "Selfco", "CM300100", "Truck", V[21], 50000, 1800, 1600, 36, 9000, None]
    two = [2, datetime(2024, 2, 5), "Metro", "CM300200", "Trailer", V[22], 30000, None, 900, 48, None, None]
    with TestClient(app) as tc:
        base = f"/api/commitment-schedules/organization/{org_id}"
        first = _preview(tc, h, org_id, sheet(one, two)).json()["sheets"][0]["loans"]
        assert tc.post(f"{base}/import", json=_payload(first), headers=h).status_code == 201
        # A blank clears nothing.
        blank = _preview(tc, h, org_id, sheet([*one[:8], None, None, None, None])).json()["sheets"][0]["loans"][0]
        assert blank["existing"] and blank["update"] is None
        # On another client's page the loan is matched but can't be changed from there.
        url = f"/api/commitment-schedules/contact/{person_id}/import"
        res = tc.post(f"{url}/preview", files={"file": ("x.xlsx", sheet([*one[:8], 1999, *one[9:]]), "application/octet-stream")}, headers=h)
        there = res.json()["sheets"][0]["loans"][0]
        assert there["update"] is None and "another client" in there["update_note"]
        # A new VIN that another running loan carries is held until the desk says keep both.
        swapped = _preview(tc, h, org_id, sheet([*two[:5], V[21], *two[6:]])).json()["sheets"][0]["loans"][0]
        assert [c["field"] for c in swapped["update"]["changes"]] == ["vin"]
        mine = next(r["id"] for s in tc.get(base, headers=h).json()["sections"] for r in s["rows"] if r["contract_number"] == "CM300200")
        change = {"key": "0:2", "line_id": mine, "changes": [{"field": "vin", "from": V[22], "to": V[21]}]}
        assert tc.post(url, json={"updates": [change]}, headers=h).status_code == 409  # not this holder's loan
        res = tc.post(f"{base}/import", json={"updates": [change]}, headers=h)
        assert res.status_code == 409 and res.json()["detail"]["problems"][0]["duplicate"]
        assert tc.post(f"{base}/import", json={"updates": [{**change, "keep_duplicates": True}]}, headers=h).status_code == 201
        # A refinance written over the old row is a new loan, not a change to the old one.
        refi = _preview(tc, h, org_id, sheet([1, datetime(2025, 6, 5), "Shift", "SH900900", "Truck", V[21], 42000, None, 1500, 36, None, None]))
        refi = refi.json()["sheets"][0]["loans"][0]
        assert refi["update"] is None and "newer loan" in refi["update_note"]
        # An overdraft with no date, contract or VIN: a new repayment doesn't make it a new loan.
        bare = lambda repayment: sheet([3, None, "Metro", None, "Overdraft", None, 77000, None, repayment, None, None, None])
        loans = _preview(tc, h, org_id, bare(500)).json()["sheets"][0]["loans"]
        assert tc.post(f"{base}/import", json=_payload(loans), headers=h).status_code == 201
        [again] = _preview(tc, h, org_id, bare(550)).json()["sheets"][0]["loans"]
        assert not again["include"] and [c["field"] for c in again["update"]["changes"]] == ["repayment_amount"]


def test_a_row_listed_twice_in_one_sheet_starts_unticked():
    def ticked(*rows):
        return [x["include"] for x in _loans([HEAD, *rows])]
    day = datetime(2024, 1, 5)
    # With a contract number, a VIN, both or neither, dated or not.
    for contract, vin, start in (("CN700200", None, day), (None, V[23], day), ("CN700100", V[23], day), (None, None, day), (None, None, None)):
        row = [1, start, "NAB", contract, "Overdraft", vin, 50000, None, 1600, 36, None, None]
        assert ticked(row, row, row) == [True, False, False], (contract, vin, start)
    row = [1, day, "NAB", None, "Truck", None, 50000, None, 1600, 36, None, None]
    [_, again] = _loans([HEAD, row, row])
    assert [i["text"] for i in again["issues"]] == ["Looks like the loan on row 2 listed again, so it starts unticked"]
    # Alike but not the same: another VIN, asset, amount, date or contract.
    for column, other in ((4, "Trailer"), (6, 51000), (1, datetime(2024, 2, 5)), (3, "CN700300")):
        assert ticked(row, [*row[:column], other, *row[column + 1:]]) == [True, True], column
    assert ticked([*row[:5], V[24], *row[6:]], [*row[:5], V[25], *row[6:]]) == [True, True]
