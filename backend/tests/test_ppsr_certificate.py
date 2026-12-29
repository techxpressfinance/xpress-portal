"""Reading PPSR search certificates onto a client's PPSR schedule. Every
certificate here is made up, laid out as the register prints them."""
import shutil
import uuid
from datetime import date

import fitz
import pytest
from fastapi.testclient import TestClient

from app.database import SessionLocal
from app.main import app
from app.models.contact import Organization
from app.models.lender import Lender
from app.models.lending_history_entry import LendingHistoryEntry
from app.models.tenant import Tenant
from app.models.user import User, UserRole
from app.services import contract_registry as registry
from app.services import ocr
from app.services.auth import create_access_token, hash_password
from app.services.loan_sheet_import import lender_keys
from app.services.ppsr_certificate import (
    CertificateError,
    as_line,
    read_certificate,
    read_registrations,
)

VIN, VIN2 = "6F5000000TA000201", "6F5000000TA000202"
CHARGE, CHARGE2 = "202403150012345", "202405200054321"
ACN, GRANTOR_ACN = "004085616", "000000019"  # valid check digits
HEAD = ["Search certificate number:", "29258378441800000000001", "Serial Number Search Certificate",
        "Search Criteria Details", "Serial number search type:", "VIN", "Serial number:", "SEARCHEDFOR"]


def _registration(charge=CHARGE, start="15-03-2024", end="15-03-2099", vin=VIN, lender="Selfco Leasing Pty Ltd", acn=ACN,
                  change="41234567", state="Current", cls="Motor Vehicle", serial_type="VIN", extra=()):
    serial = ["Serial number:", vin, "Serial number type:", serial_type] if vin else []
    return ["Registration Details", "Registration number:", charge, "Change number:", change,
            "Registration kind:", "Security Interest", "Giving of notice identifier:", "REF-99",
            "Registration start time:", f"{start} 12:13:27 (Canberra Time)", "Registration end time:", f"{end} 23:59:59 (Canberra Time)",
            "Subordinate registration:", "Not stated", "Registration state:", state,
            "Grantor Details", "Organisation identifier:", GRANTOR_ACN, "Organisation identifier type:ACN", "Organisation name", "HAULAGE PTY LTD",
            "Collateral Details", *serial, "Collateral type:", "Commercial", "Collateral class:", cls, "Proceeds:", "Yes - All present and after acquired property.",
            "Secured Party Details", "Organisation identifier:", acn, "Organisation identifier type:ACN", "Organisation name", lender, *extra,
            "Address for Service", "Contact Name:", "Someone Else", "Email:", "Physical address:", "No address provided"]


def _pdf(*registrations, head=HEAD) -> bytes:
    doc = fitz.open()
    for lines in [head, *registrations]:
        page = doc.new_page()
        page.insert_text((50, 50), lines, fontsize=10)
    return doc.tobytes()


def _line(**kw):
    return as_line(read_registrations("\n".join(HEAD + _registration(**kw)))[0], "1", 1, "From test.pdf")


def _said(line):
    return " | ".join(i["text"] for i in line["issues"])


def test_reads_one_registration():
    [reg], scanned = read_certificate(_pdf(_registration()), ".pdf")
    assert not scanned
    line = as_line(reg, "1", 1, "From test.pdf")
    assert (line["ppsr_charge_number"], line["ppsr_change_number"]) == (CHARGE, "41234567")
    # The lender's ACN: not the client's, nor the giving-of-notice identifier.
    assert (line["ppsr_organisation_identifier"], line["lender_name"]) == (ACN, "Selfco Leasing Pty Ltd")
    assert (line["start_date"], line["registration_end"], line["vin"]) == ("2024-03-15", "2099-03-15", VIN)
    assert line["include"] and not line["issues"]


def test_a_company_certificate_lists_many_and_repeats_none():
    second = _registration(CHARGE2, "20-05-2024", vin=None, lender="Big Bank", cls="All PAP No Except")
    regs, _ = read_certificate(_pdf(_registration(), second, _registration()), ".pdf")
    assert [r["number"] for r in regs] == [CHARGE, CHARGE2]
    everything = as_line(regs[1], "2", 2, "x")
    assert everything["vin"] is None and everything["lender_name"] == "Big Bank" and "everything the client owns" in _said(everything)


def _current_layout(grantor="HAULAGE PTY LTD (Verified)", grantor_acn=GRANTOR_ACN) -> fitz.Document:
    """The register's present certificate: columns, and text drawn out of order."""
    rows = [
        ("Search Criteria Details",), ("Grantor type:", "Organisation"), ("ACN:", grantor_acn), ("", grantor), ("Collateral class:", "All collateral classes"),
        ("Result Summary",), ("Collateral class:", "Motor vehicle", "Number of registrations:", "1"),
        ("PPSR Registration Details",), ("PPSR Registration number:", CHARGE, "Change number:", "8017563"),
        ("Registration kind:", "Security interest"), ("Registration start time:", "15/03/2024 16:00:39 (Canberra Time)"),
        ("Registration end time:", "15/03/2099 23:59:59 (Canberra Time)"), ("Subordinate registration:", "Not stated", "Transitional:", "No"),
        ("PPSR registration state:", "Current"),
        ("Grantor Details",), ("Organisation identifier:", grantor_acn, "Organisation identifier type:", "ACN"), ("Organisation name:", grantor),
        ("Collateral Details",), ("Collateral type:", "Commercial property"), ("Collateral class:", "Motor vehicle"), ("Description:", ""),
        ("Serial number:", VIN, "Serial number type:", "VIN"),
        ("Secured Party Details",), ("Organisation identifier:", ACN, "Organisation identifier type:", "ACN"),
        ("Organisation name:", "COMMONWEALTH BANK OF"), ("", "AUSTRALIA (Verified)"),
        ("Address for Service",), ("Contact name:", "Joe Bloggs"), ("Email:", ""), ("Physical address:", "No address provided"),
    ]
    doc = fitz.open()
    page = doc.new_page()
    page.insert_text((50, 30), "This search reflects the data contained in the PPSR at 16/03/2024 16:01:31 (Canberra Time).", fontsize=9)
    placed = [((50, 190, 330, 470)[i], 60 + n * 20 - (i % 2), text) for n, row in enumerate(rows) for i, text in enumerate(row) if text]
    for x, y, text in sorted(placed):  # column by column: all the labels, then all the values
        page.insert_text((x, y), text, fontsize=9)
    return doc


def _check_current(line):
    assert (line["ppsr_charge_number"], line["ppsr_change_number"], line["ppsr_organisation_identifier"]) == (CHARGE, "8017563", ACN)
    assert (line["lender_name"], line["vin"], line["start_date"]) == ("COMMONWEALTH BANK OF AUSTRALIA", VIN, "2024-03-15")
    assert line["registration_end"] == "2099-03-15" and not line["issues"]


def test_the_current_layout_is_read_by_position():
    doc = _current_layout()
    drawn = doc[0].get_text()
    assert drawn.index("Physical address:") < drawn.index(CHARGE)  # every label before any value
    [reg], scanned = read_certificate(doc.tobytes(), ".pdf")
    assert not scanned
    _check_current(as_line(reg, "1", 1, "x"))


def test_soft_hyphens_tables_and_merged_columns():
    text = "\n".join(HEAD + _registration()).replace("15-03-2024", "15\u00ad03\u00ad2024")
    text += "\nNEVDIS Details\nIdentifier number:\nMake:\nModel:\nYear of manufacture:\n" + VIN + "\nISUZU\nFVZ\n2021\nWritten off:\nno data"
    line = as_line(read_registrations(text)[0], "1", 1, "x")
    assert (line["start_date"], line["asset_description"]) == ("2024-03-15", "2021 ISUZU FVZ")
    joined = f"PPSR search certificate\nRegistration Details\nRegistration number: {CHARGE}   Change number: 41234567\nRegistration start time: 15/03/2024"
    [reg] = read_registrations(joined)
    assert (reg["number"], reg["change"], reg["start"]) == (CHARGE, "41234567", "15/03/2024")


def test_doubtful_values_are_raised_not_fixed():
    assert "15 digits" in _said(_line(charge="20240315001234"))
    moved = _line(charge="202403160012345")  # one digit misread: no longer the day it was registered
    assert "should begin 20240315" in _said(moved) and not moved["include"]
    letter = _line(vin="6F5OO0000TA000201")
    assert letter["vin"] == "6F5OO0000TA000201"
    assert next(i["value"] for i in letter["issues"] if i["field"] == "vin") == "6F5000000TA000201"
    assert "isn't a valid ACN" in _said(_line(acn="004085617"))
    assert "several parties" in _said(_line(extra=["Organisation identifier:", GRANTOR_ACN, "Organisation name", "Second Lender"]))
    for over in (_line(state="Discharged"), _line(end="15-03-2025")):
        assert not over["include"] and over["issues"]
    boat = _line(vin="HULL-77", serial_type="Hull identification number")
    assert (boat["vin"], boat["serial_numbers"]) == (None, "HULL-77")


def test_files_that_are_not_certificates():
    for content, says in (
        (_pdf(["Some other letter entirely, about nothing much"], head=["Dear sir or madam, please find enclosed"]), "doesn't look like"),
        (_pdf(["There is no security interest or other registration kind registered on the PPSR against the grantor"]), "nothing registered"),
        (_pdf(["Something the reader does not know"]), "No registrations"),
        (b"%PDF-broken", "Couldn't read"),
    ):
        with pytest.raises(CertificateError, match=says):
            read_certificate(content, ".pdf")


@pytest.mark.skipif(not shutil.which("tesseract"), reason="needs the tesseract program")
def test_reads_a_scan(monkeypatch):
    monkeypatch.setattr(ocr, "OCR_ENGINE", "tesseract")
    page = fitz.open()
    sheet = page.new_page()
    sheet.insert_text((50, 40), ["PPSR search certificate", *_registration()], fontsize=9)
    picture = sheet.get_pixmap(dpi=200).tobytes("png")
    scan = fitz.open()
    scan.new_page().insert_image(fitz.Rect(0, 0, 595, 842), stream=picture)
    for content, ext in ((picture, ".png"), (scan.tobytes(), ".pdf")):
        [reg], scanned = read_certificate(content, ext)
        line = as_line(reg, "1", 1, "x")
        assert scanned
        assert (line["ppsr_charge_number"], line["vin"], line["start_date"]) == (CHARGE, VIN, "2024-03-15")
    [reg], _ = read_certificate(_current_layout()[0].get_pixmap(dpi=200).tobytes("png"), ".png")
    _check_current(as_line(reg, "1", 1, "x"))


# ── Through the API ──────────────────────────────────────────────────

@pytest.fixture
def desk():
    db = SessionLocal()
    slug = f"pp{uuid.uuid4().hex[:8]}"
    tenant = Tenant(name="Registers", slug=slug)
    db.add(tenant)
    db.flush()
    users = {r: User(email=f"{r}-{slug}@example.com", password_hash=hash_password("Passw0rdOK"), full_name=r.title(),
                     role=UserRole(r), tenant_id=tenant.id, email_verified=True) for r in ("broker", "client", "referrer")}
    org, other = (Organization(tenant_id=tenant.id, name=n) for n in ("Haulage Pty Ltd", "Other Pty Ltd"))
    db.add_all([*users.values(), org, other, Lender(tenant_id=tenant.id, name="Selfco")])
    db.commit()
    heads = {r: {"Authorization": f"Bearer {create_access_token(u.id, r, tenant.id)}", "X-Tenant-Slug": slug} for r, u in users.items()}

    def loan(holder=org, **kw):
        entry = LendingHistoryEntry(id=str(uuid.uuid4()), tenant_id=tenant.id, organization_id=holder.id,
                                    **{"lender_name": "Selfco", "amount": 90000, **kw})
        db.add(entry)
        db.commit()
        return entry
    yield {"heads": heads, "url": f"/api/commitment-schedules/organization/{org.id}/ppsr", "loan": loan, "other": other, "db": db}
    db.close()


def _preview(tc, desk, *regs, role="broker"):
    return tc.post(f"{desk['url']}/preview", headers=desk["heads"][role], files={"file": ("cert.pdf", _pdf(*regs), "application/pdf")})


def _save(tc, desk, lines, **extra):
    fields = ("key", "line_id", "ppsr_charge_number", "ppsr_change_number", "ppsr_organisation_identifier", "lender_name",
              "start_date", "vin", "asset_description", "notes")
    return tc.post(desk["url"], headers=desk["heads"]["broker"],
                   json={"file_names": ["cert.pdf"], "registrations": [{**{f: x[f] for f in fields}, **extra} for x in lines]})


def test_completes_the_loan_already_on_the_schedule(desk):
    loan = desk["loan"](vin=VIN, start_date=date(2024, 3, 12), notes="ours")
    with TestClient(app) as tc:
        [line] = _preview(tc, desk, _registration()).json()["registrations"]
        assert (line["line_id"], line["match"], line["include"]) == (loan.id, "same VIN", True)
        desk["db"].refresh(loan)
        assert loan.ppsr_charge_number is None  # a preview saves nothing
        assert _save(tc, desk, [line]).json()["updated"] == 1
        desk["db"].refresh(loan)
        assert (loan.ppsr_charge_number, loan.ppsr_change_number, loan.ppsr_organisation_identifier) == (CHARGE, "41234567", ACN)
        assert (loan.lender_name, loan.amount, loan.start_date, loan.end_date, loan.notes) == ("Selfco", 90000, date(2024, 3, 12), None, "ours")

        # The same certificate again changes nothing; a later one brings its change number.
        [again] = _preview(tc, desk, _registration()).json()["registrations"]
        assert again["match"] == "same charge number" and _save(tc, desk, [again]).json() | {"schedule": 0} == {"added": 0, "updated": 0, "schedule": 0}
        [later] = _preview(tc, desk, _registration(change="59999999")).json()["registrations"]
        assert "it will be updated" in _said(later) and _save(tc, desk, [later]).status_code == 201
        desk["db"].refresh(loan)
        assert (loan.ppsr_charge_number, loan.ppsr_change_number) == (CHARGE, "59999999")


def test_a_certificate_for_another_company_starts_unticked(desk):
    loan = desk["loan"](vin=VIN)
    company = desk["db"].get(Organization, loan.organization_id)
    with TestClient(app) as tc:
        for number, theirs in ((None, False), (GRANTOR_ACN, False), ("004085616", True)):
            company.acn = number
            desk["db"].commit()
            [line] = _preview(tc, desk, _registration()).json()["registrations"]
            assert (not line["include"], "is against HAULAGE PTY LTD (ACN 000000019), not Haulage" in _said(line)) == (theirs, theirs)
            assert line["line_id"] == loan.id and "_grantors" not in line


def test_a_truck_and_trailer_carry_a_charge_each(desk):
    loan = desk["loan"](vin=f"{VIN}\n{VIN2}")
    with TestClient(app) as tc:
        lines = _preview(tc, desk, _registration(), _registration(CHARGE2, "20-05-2024", vin=VIN2, change="42222222")).json()["registrations"]
        assert _save(tc, desk, lines).json()["updated"] == 2
        desk["db"].refresh(loan)
        assert (loan.ppsr_charge_number, loan.ppsr_change_number) == (f"{CHARGE}, {CHARGE2}", "41234567, 42222222")
        assert registry.ppsr_of(loan.ppsr_charge_number) == {CHARGE, CHARGE2}
        # Either charge on another loan is a clash.
        [line] = _preview(tc, desk, _registration(CHARGE2, "20-05-2024", vin=None)).json()["registrations"]
        refused = _save(tc, desk, [{**line, "line_id": None}], amount=1000)
        assert refused.status_code == 409 and refused.json()["detail"]["problems"][0]["duplicate"]


def test_a_registration_with_no_loan_needs_an_amount(desk):
    with TestClient(app) as tc:
        [line] = _preview(tc, desk, _registration()).json()["registrations"]
        assert (line["line_id"], line["include"]) == (None, False)
        assert next(i["value"] for i in line["issues"] if i["field"] == "end_date") == "2099-03-15"
        assert next(i["value"] for i in line["issues"] if i["field"] == "lender_name") == "Selfco"
        refused = _save(tc, desk, [line])
        assert refused.status_code == 409 and "amount financed" in refused.json()["detail"]["problems"][0]["message"]
        assert _save(tc, desk, [line], amount=75000).json()["added"] == 1
        saved = desk["db"].query(LendingHistoryEntry).filter_by(ppsr_charge_number=CHARGE, vin=VIN, amount=75000).one()
        assert (saved.start_date, saved.end_date) == (date(2024, 3, 15), None)


def test_a_registration_saved_twice_adds_one_loan(desk):
    with TestClient(app) as tc:
        [line] = _preview(tc, desk, _registration()).json()["registrations"]
        assert _save(tc, desk, [line], amount=75000).json()["added"] == 1
        # The same preview sent again, even once that loan is closed.
        saved = desk["db"].query(LendingHistoryEntry).filter_by(tenant_id=desk["other"].tenant_id, ppsr_charge_number=CHARGE).one()
        saved.closure_status = "paid_off"
        desk["db"].commit()
        refused = _save(tc, desk, [line], amount=75000)
        assert refused.status_code == 409 and refused.json()["detail"]["problems"][0]["existing"][0]["id"] == saved.id
        # Read afresh, it goes on the loan it made.
        [line] = _preview(tc, desk, _registration()).json()["registrations"]
        assert line["line_id"] == saved.id
        assert _save(tc, desk, [line]).json()["added"] == 0


def test_doubtful_matches_start_unticked(desk):
    bare = desk["loan"](start_date=date(2024, 3, 12))
    with TestClient(app) as tc:
        [line] = _preview(tc, desk, _registration()).json()["registrations"]
        assert (line["line_id"], line["include"]) == (bare.id, False) and "lender and date only" in _said(line)
        desk["loan"](vin=VIN, closure_status="paid_off")
        [line] = _preview(tc, desk, _registration()).json()["registrations"]
        assert not line["include"] and "closed" in _said(line)
        desk["loan"](holder=desk["other"], vin=VIN)
        [line] = _preview(tc, desk, _registration()).json()["registrations"]
        assert "Also on Other Pty Ltd" in _said(line)


def test_lenders_go_by_their_registered_names():
    for printed, book in (("NATIONAL AUSTRALIA BANK LIMITED", "NAB"), ("Westpac Banking Corporation", "Westpac"),
                          ("COMMONWEALTH BANK OF AUSTRALIA", "CBA"), ("TOYOTA FINANCE AUSTRALIA LTD", "Toyota")):
        assert lender_keys(printed) & lender_keys(book), printed
    assert not lender_keys("Westpac Banking Corporation") & lender_keys("National Australia Bank Limited")


def test_all_or_nothing_and_only_this_clients_loans(desk):
    mine, theirs = desk["loan"](vin=VIN), desk["loan"](holder=desk["other"])
    with TestClient(app) as tc:
        lines = _preview(tc, desk, _registration(), _registration(CHARGE2, "20-05-2024", vin=VIN2)).json()["registrations"]
        refused = _save(tc, desk, [lines[0], {**lines[1], "line_id": theirs.id}])
        assert refused.status_code == 409 and [p["key"] for p in refused.json()["detail"]["problems"]] == ["2"]
        desk["db"].refresh(mine)
        assert mine.ppsr_charge_number is None


def test_staff_only(desk):
    with TestClient(app) as tc:
        for role in ("client", "referrer"):
            assert _preview(tc, desk, _registration(), role=role).status_code == 403
            body = {"registrations": [{"key": "1", "lender_name": "x", "amount": 1}]}
            assert tc.post(desk["url"], headers=desk["heads"][role], json=body).status_code == 403
        wrong = tc.post(f"{desk['url']}/preview", headers=desk["heads"]["broker"], files={"file": ("a.xlsx", b"PK", "x")})
        assert wrong.status_code == 400
