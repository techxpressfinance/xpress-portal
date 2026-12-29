"""Read the desk's per-client loan spreadsheets into commitment schedule lines.

The sheets are hand-kept, so no two share a layout. What they do share:

* a heading row (columns in any order, spelt many ways — ``HEADINGS``), maybe
  several per tab, maybe several tabs with one client each;
* one row per asset. Rows under one merged amount are one loan with several
  assets; a row with an amount of its own is a loan of its own;
* totals and scratch workings around the table, which are skipped.

``read_workbook`` turns the file into loans plus the things about each the desk
should look at. ``annotate`` then checks them against the portal (lender names,
guarantors, loans already there). Nothing here writes, and nothing is guessed
quietly: a doubtful value is left as the sheet has it and raised as an issue,
with a suggestion where there is an obvious one. The desk fixes and saves from
the preview (routers/commitment_schedules.py).
"""
from __future__ import annotations

import difflib
import io
import re
import zipfile
from datetime import date, datetime
from typing import Any, Optional

from sqlalchemy.orm import Session

from app.models.contact import Contact
from app.models.lender import Lender
from app.models.lending_history_entry import LendingHistoryEntry
from app.services import contract_registry as registry
from app.services.lending_guarantors import contact_name
from app.services.vin import VIN_LENGTH

MAX_FILE_BYTES = 5 * 1024 * 1024
MAX_UNZIPPED_BYTES = 60 * 1024 * 1024
MAX_ROWS = 2000
MAX_COLUMNS = 60
MAX_LOANS = 500


class LoanSheetError(ValueError):
    """The file can't be read at all; the message is for the desk."""


# Heading (lowercase letters and digits only) → what the column holds.
HEADINGS: dict[str, str] = {
    **dict.fromkeys(("srno", "slno", "sno", "no"), "sr"),
    **dict.fromkeys(("startdate", "date", "settleddate", "settlementdate", "lenderstartdateofthecontract"), "start_date"),
    **dict.fromkeys(("lendername", "lender", "financier", "funderlender", "funder"), "lender_name"),
    **dict.fromkeys(("applicationidcontractno", "applicationid", "contractno", "contractnumber", "appno", "applicationno"), "identifier"),
    **dict.fromkeys(("assetdetails", "asset", "assets", "assetdescription"), "asset"),
    **dict.fromkeys(("vinno", "vin", "vinnumber", "vinnorego", "vinnoserialnumber", "assetcostvin", "vinserialno"), "vin"),
    **dict.fromkeys(("amountfinanced", "loanamount", "financeamount"), "amount"),
    **dict.fromkeys(("monthlyrepayments", "monthlyrepayment", "repayment", "repayments"), "repayment_amount"),
    **dict.fromkeys(("loanterm", "term", "terms"), "term_months"),
    **dict.fromkeys(("balloon", "ballon", "baloon", "residual"), "balloon"),
    **dict.fromkeys(("brokerageamount", "brokerage", "brokrage", "brokrageamount"), "brokerage_amount"),
    **dict.fromkeys(("rate", "interestrate"), "interest_rate"),
    **dict.fromkeys(("enddate",), "end_date"),
    **dict.fromkeys(("guarantor", "guarantors"), "guarantor"),
    **dict.fromkeys(("ppsrregistrationnumber", "ppsrno", "ppsrchargenumber", "ppsrchargeno"), "ppsr_charge_number"),
    **dict.fromkeys(("changenumber", "ppsrchangenumber", "ppsrchangeno"), "ppsr_change_number"),
    **dict.fromkeys(("givingofnoticeidentifier", "organisationidentifier"), "ppsr_organisation_identifier"),
    **dict.fromkeys(("assetpriceexgst",), "asset_price_ex_gst"),
    **dict.fromkeys(("gstclaimedbythebusiness", "gstclaimed"), "gst_claimed"),
    **dict.fromkeys(("taxinvoicedate",), "tax_invoice_date"),
}
_PPSR = ("ppsr_charge_number", "ppsr_change_number", "ppsr_organisation_identifier")
_MONEY = ("repayment_amount", "balloon", "brokerage_amount", "asset_price_ex_gst", "gst_claimed")
_FIELD_LABELS = {
    "start_date": "Start date", "repayment_amount": "Monthly repayment", "term_months": "Loan term", "balloon": "Balloon",
    "brokerage_amount": "Brokerage", "interest_rate": "Rate", "end_date": "End date", "asset_price_ex_gst": "Asset price ex GST",
    "gst_claimed": "GST claimed", "tax_invoice_date": "Tax invoice date", "amount": "Amount financed",
}
_NOTHING = {"na", "n/a", "nil", "none", "-", "--", "nan"}


# ── Cells ────────────────────────────────────────────────────────────

def _key(value: Any) -> str:
    return re.sub(r"[^a-z0-9]", "", str(value).lower())


def _text(value: Any) -> str:
    """A cell as the desk reads it: whole numbers without ".0", one space."""
    if value is None:
        return ""
    if isinstance(value, datetime):
        return value.strftime("%d/%m/%Y")
    if isinstance(value, float) and value.is_integer():
        value = int(value)
    return re.sub(r"[ \t\u200b\xa0]+", " ", str(value)).strip().lstrip("'").strip()


def _money(value: Any) -> Optional[float]:
    if isinstance(value, bool) or isinstance(value, (datetime, date)):
        return None
    if isinstance(value, (int, float)):
        return round(float(value), 2) if value == value and value >= 0 else None
    cleaned = re.sub(r"[$,\s]", "", str(value or ""))
    return round(float(cleaned), 2) if re.fullmatch(r"\d+(\.\d+)?", cleaned) else None


def _date(value: Any) -> Optional[date]:
    if isinstance(value, datetime):
        return value.date()
    if isinstance(value, date):
        return value
    m = re.match(r"\s*(\d{1,2})\s*[/.-]\s*(\d{1,2})\s*[/.-]\s*(\d{4})(?!\d)", str(value or ""))
    if not m:
        return None
    try:
        return date(int(m[3]), int(m[2]), int(m[1]))
    except ValueError:
        return None


def _months(value: Any) -> Optional[int]:
    if isinstance(value, bool) or isinstance(value, (datetime, date)):
        return None
    if isinstance(value, (int, float)):
        return int(value) if float(value).is_integer() and 6 <= value <= 600 else None
    text = str(value or "").lower()
    m = re.search(r"(\d+)\s*(?:months?|mths?|m\b)", text)
    if m:
        months = int(m[1])
    elif m := re.search(r"(\d+)\s*(?:years?|yrs?)", text):
        months = int(m[1]) * 12
    elif re.fullmatch(r"\s*\d+\s*", text):
        months = int(text)
    else:
        return None
    return months if 1 <= months <= 600 else None


def _has_letter_and_digit(token: str) -> bool:
    return bool(re.search(r"[A-Z]", token) and re.search(r"\d", token))


def read_identifiers(value: Any) -> dict[str, list[str]]:
    """Sort what is in a VIN cell: 17-character VINs, serial numbers (agitator
    bodies, panels, forklifts), regos, and ``bad`` — something close to a VIN
    that isn't one, for the desk to correct."""
    out: dict[str, list[str]] = {"vins": [], "serials": [], "regos": [], "bad": []}
    text = re.sub(r"\(\d+\)", " ", _text(value).upper())
    tokens: list[str] = []
    for segment in re.split(r"[/,&;\n#:-]+", text):
        words = segment.split()
        joined = "".join(words)
        # "6LNHP25WAR0HP0 240" and "PDD 3804" are one identifier with a space in it.
        if not any(len(w) == VIN_LENGTH for w in words) and (
            (len(joined) == VIN_LENGTH and _has_letter_and_digit(joined)) or re.fullmatch(r"[A-Z]{3}\d{4}", joined)
        ):
            words = [joined]
        tokens += [w for w in (re.sub(r"[^A-Z0-9]", "", w) for w in words) if len(w) >= 5 and _has_letter_and_digit(w)]
    tokens = list(dict.fromkeys(tokens))
    out["vins"] = [t for t in tokens if len(t) == VIN_LENGTH]
    for t in tokens:
        n = len(t)
        if n == VIN_LENGTH:
            continue
        if n <= 8 and not re.fullmatch(r"[A-Z]{3}\d{4}", t):
            out["regos"].append(t)
        elif 15 <= n <= 20 or (n == 14 and not out["vins"]):
            out["bad"].append(t)
        else:
            out["serials"].append(t)
    return out


# ── Tables ───────────────────────────────────────────────────────────

def _heading_row(values: list[Any]) -> Optional[dict[int, str]]:
    """Column index → field, when this row is a table's headings."""
    cols: dict[int, str] = {}
    for i, v in enumerate(values):
        field = HEADINGS.get(_key(v)) if isinstance(v, str) else None
        if field and field not in cols.values():
            cols[i] = field
    found = set(cols.values())
    return cols if "lender_name" in found and found & {"amount", "repayment_amount"} and len(found) >= 4 else None


# Titles above a block of rows, and what they say about the loans below.
_SECTIONS: list[tuple[str, dict]] = [
    (r"loans? by us\b", {"ours": True}),
    (r"loans? by other|other brokers?", {"ours": False}),
    (r"^not with us", {"ours": False}),
    (r"written ?off|\bclosed\b|paid ?off|refinanced|previous deals", {"closed": True}),
]


def _section(text: str) -> Optional[dict]:
    for pattern, meaning in _SECTIONS:
        if re.search(pattern, text, re.I):
            return {"title": text, **meaning}
    return None


def _arranger_label(text: str) -> Optional[bool]:
    m = re.fullmatch(r"\s*(?:done|loans?)? *by (us|others?)\s*", text, re.I)
    return None if not m else m[1].lower() == "us"


def _names_a_loan(own: dict) -> bool:
    """Whether a row has enough of its own to be a loan (or a registration)
    rather than workings that happen to sit under the headings."""
    lender = bool(re.match(r"[A-Za-z]", _text(own.get("lender_name"))))
    dated = _date(own.get("start_date")) is not None
    vin = any(read_identifiers(own.get("vin")).values())
    figures = _money(own.get("amount")) is not None or _money(own.get("repayment_amount")) is not None
    if figures:
        return lender or dated or vin or "sr" in own
    return lender and (dated or vin or "ppsr_charge_number" in own)


def _continues(own: dict) -> bool:
    """Another asset of the loan above."""
    return "amount" not in own and isinstance(own.get("asset"), str)


class _Loan:
    def __init__(self, row: int) -> None:
        self.rows = [row]
        self.values: dict[str, Any] = {}
        self.assets: list[str] = []
        self.ids: dict[str, list[str]] = {"vins": [], "serials": [], "regos": [], "bad": []}
        self.ppsr: dict[str, list[str]] = {k: [] for k in _PPSR}
        self.contracts: list[str] = []
        self.guarantors: list[str] = []
        self.notes: list[str] = []
        self.issues: list[dict] = []
        self.vin_cell: Optional[tuple[int, int]] = None
        self.label: Optional[bool] = None
        self.section: Optional[dict] = None

    def issue(self, text: str, field: Optional[str] = None, value: Any = None) -> None:
        self.issues.append({"text": text, "field": field, "value": value})


def _add(items: list[str], *new: str) -> None:
    for v in new:
        if v and v not in items:
            items.append(v)


def _read_sheet(ws) -> list[_Loan]:
    height, width = min(ws.max_row or 0, MAX_ROWS), min(ws.max_column or 0, MAX_COLUMNS)
    # Cells under a merge read as empty; this says which cell holds their value.
    merged: dict[tuple[int, int], tuple[int, int]] = {}
    for rng in ws.merged_cells.ranges:
        if rng.min_col > MAX_COLUMNS or rng.min_row > MAX_ROWS:
            continue
        for r in range(rng.min_row, min(rng.max_row, height) + 1):
            for c in range(rng.min_col, min(rng.max_col, width) + 1):
                merged[(r, c)] = (rng.min_row, rng.min_col)

    loans: list[_Loan] = []
    cols: Optional[dict[int, str]] = None
    titles: dict[int, str] = {}
    section: Optional[dict] = None
    current: Optional[_Loan] = None

    for r in range(1, height + 1):
        raw = [ws.cell(row=r, column=c).value for c in range(1, width + 1)]
        raw = [None if isinstance(v, str) and not _text(v) else v for v in raw]
        if all(v is None for v in raw):
            current = None  # a gap ends the loan above
            continue
        heading = _heading_row(raw)
        if heading:
            cols, current = heading, None
            titles = {i: _text(v) for i, v in enumerate(raw) if v is not None and i not in heading}
            continue

        own = {f: raw[i] for i, f in (cols or {}).items() if raw[i] is not None}
        texts = [_text(v) for v in raw if isinstance(v, str)]
        label = next((x for x in map(_arranger_label, texts) if x is not None), None)
        # A row that only titles the block below it (it may carry the block's
        # totals). Any other lone title ends the block before. A lone cell beside
        # a merge from above is another asset of that loan, not a title.
        beside_merge = any(merged.get((r, c), (r, 0))[0] < r for c in range(1, width + 1))
        if len(texts) == 1 and not beside_merge and not any(read_identifiers(own.get("vin")).values()):
            title = _section(texts[0])
            if title or sum(v is not None for v in raw) == 1:
                section, current = title, None
                continue
        if cols is None:
            continue
        index = {f: i for i, f in cols.items()}

        def covering(field: str, r: int = r, index: dict[str, int] = index) -> Optional[tuple[int, int]]:
            """The cell above whose merge covers this row's `field`."""
            i = index.get(field)
            top = merged.get((r, i + 1)) if i is not None else None
            return top if top and top[0] < r else None

        # Totals, and workings beside or below the table.
        inherits = current is not None and any(covering(f) for f in ("lender_name", "identifier", "amount", "start_date"))
        if any(re.match(r"\s*(grand |sub)?total\b", t, re.I) for t in texts) or not (
            inherits or _names_a_loan(own) or (current is not None and _continues(own))
        ):
            current = None
            continue

        amount = _money(own.get("amount"))
        contract = _text(own.get("identifier"))
        # One loan, several assets: the amount is merged over the rows, or the
        # row names no amount and no contract of its own.
        same_loan = current is not None and "amount" not in own and (
            bool(covering("amount"))
            or not contract and "lender_name" not in own
            or bool(contract) and contract in current.contracts
        )
        if same_loan:
            loan = current
            loan.rows.append(r)
        else:
            previous, loan = current, _Loan(r)
            loans.append(loan)
            loan.section = section
            # Several drawdowns under one lender / contract / date cell.
            if previous is not None and ("sr" not in own or inherits):
                for f in ("lender_name", "start_date"):
                    if f not in own and f in previous.values and (covering(f) or "sr" not in own):
                        loan.values[f] = previous.values[f]
                if not contract and covering("identifier"):
                    loan.contracts = list(previous.contracts)
            current = loan
        if label is not None:
            loan.label = label
        if amount is not None:
            loan.values["amount"] = amount
        _read_row(loan, own, r, raw, titles, index, covering, ws)
        if len(loans) > MAX_LOANS:
            raise LoanSheetError(f"“{ws.title}” has more than {MAX_LOANS} loans — split it into smaller files")
    return loans


def _read_row(loan: _Loan, own: dict, r: int, raw: list, titles: dict[int, str], index: dict[str, int], covering, ws) -> None:
    for field, value in own.items():
        text = _text(value)
        if field in ("sr", "amount"):
            if field == "amount" and _money(value) is None:
                loan.issue(f"Amount financed reads “{text}” in the sheet", "amount")
            continue
        if field == "lender_name":
            loan.values.setdefault("lender_name", text)
        elif field == "identifier":
            _add(loan.contracts, text.replace("'", ""))
        elif field == "asset":
            _add(loan.assets, *(re.sub(r"\s+", " ", line).strip(" ,&") for line in re.split(r"\n| {4,}", str(value))))
        elif field == "vin":
            _read_vin(loan, value)
            loan.vin_cell = (r, index["vin"] + 1)
        elif field in _PPSR:
            if field == "ppsr_charge_number" and not re.search(r"\d", text):
                _add(loan.notes, f"PPSR: {text}")
            else:
                _add(loan.ppsr[field], text)
        elif field == "guarantor":
            _add(loan.guarantors, *_names(text))
        elif field not in loan.values:
            _read_figure(loan, field, value, text)
    # A VIN cell merged over several loans belongs to all of them, or one each.
    top = covering("vin")
    if top and top != loan.vin_cell and not any(loan.ids.values()):
        _read_vin(loan, ws.cell(*top).value)
        loan.vin_cell = top
    # So do a term, end date or guarantors written once over several loans.
    # Money is not carried over: a merged figure may be the loans' total.
    for field in ("term_months", "end_date"):
        top = covering(field)
        if top and field not in loan.values:
            value = ws.cell(*top).value
            parsed = _months(value) if field == "term_months" else _date(value)
            if parsed:
                loan.values[field] = parsed
    top = covering("guarantor")
    if top and not loan.guarantors:
        _add(loan.guarantors, *_names(_text(ws.cell(*top).value)))
    top = covering("asset")
    if top and not loan.assets:
        _add(loan.assets, re.sub(r"\s+", " ", _text(ws.cell(*top).value)))
    # Columns the portal has no field for are kept as internal notes.
    known = set(index.values())
    for i, value in enumerate(raw):
        if value is None or i in known:
            continue
        text = re.sub(r"\s+", " ", _text(value))
        if _arranger_label(text) is not None or text.lower() in _NOTHING:
            continue
        title = titles.get(i)
        if title or isinstance(value, str):
            _add(loan.notes, f"{title}: {text}" if title else text)


def _names(text: str) -> list[str]:
    return [n.strip() for n in re.split(r",| and |\n", text)]


def _read_vin(loan: _Loan, value: Any) -> None:
    found = read_identifiers(value)
    if not any(found.values()):
        if _text(value).lower() not in _NOTHING:
            _add(loan.notes, f"VIN column: {re.sub(r'\\s+', ' ', _text(value))}")
        return
    for k, items in found.items():
        _add(loan.ids[k], *items)


def _read_figure(loan: _Loan, field: str, value: Any, text: str) -> None:
    if text.lower() in _NOTHING:
        if field == "balloon":
            loan.values[field] = 0.0
        return
    if field in _MONEY:
        parsed: Any = _money(value)
    elif field == "term_months":
        parsed = _months(value)
    elif field == "interest_rate":
        rate = _money(re.sub(r"%", "", text)) if text else None
        parsed = rate if rate is not None and rate <= 100 else None
        if parsed is not None and isinstance(value, float) and value < 1:
            parsed = round(value * 100, 4)  # a cell formatted as a percentage
    else:
        parsed = _date(value)
    if parsed is None:
        label = _FIELD_LABELS.get(field, field)
        _add(loan.notes, f"{label}: {text}")
        loan.issue(f"{label} reads “{text}” in the sheet — left blank and kept in the notes", field)
        return
    loan.values[field] = parsed


# ── Loans, and what to look at ───────────────────────────────────────

def _lodged_on(contracts: list[str]) -> Optional[date]:
    """Lenders' application ids that start with the day it was lodged (A20220630.…)."""
    for c in contracts:
        m = re.search(r"\bA(20\d{2})(\d{2})(\d{2})(?!\d)", c)
        if m:
            try:
                return date(int(m[1]), int(m[2]), int(m[3]))
            except ValueError:
                continue
    return None


def _check_dates(loan: _Loan) -> None:
    v = loan.values
    start, end, lodged = v.get("start_date"), v.get("end_date"), _lodged_on(loan.contracts)
    if start and lodged and start < lodged:
        try:
            swapped = date(start.year, start.day, start.month)
        except ValueError:
            swapped = None
        fits = swapped and 0 <= (swapped - lodged).days <= 180
        loan.issue(
            f"Starts {start:%d/%m/%Y}, before the application was lodged ({lodged:%d/%m/%Y})"
            + (" — the day and month look swapped" if fits else ""),
            "start_date", swapped.isoformat() if fits else None,
        )
    if start and start > date.today():
        loan.issue(f"Starts in the future ({start:%d/%m/%Y})", "start_date")
    if start and end and end <= start:
        _add(loan.notes, f"End date in the sheet: {end:%d/%m/%Y}")
        loan.issue(f"End date {end:%d/%m/%Y} is before the loan started — left out", "end_date")
        v.pop("end_date")


def _finish(loan: _Loan, key: str, source: str) -> dict:
    v = loan.values
    _check_dates(loan)
    vins, serials = loan.ids["vins"], loan.ids["serials"]
    if not vins and not serials and not loan.ids["bad"]:
        # Some tabs write the VIN into the asset details.
        in_text = [t for a in loan.assets for t in re.findall(r"\b(?=[A-Z0-9]*\d)(?=[A-Z0-9]*[A-Z])[A-Z0-9]{17}\b", a.upper())]
        _add(vins, *in_text)
    if loan.ids["bad"]:
        loan.issue("Not 17 characters: " + ", ".join(f"{b} ({len(b)})" for b in loan.ids["bad"])
                   + (" — check it; it is in the notes" if vins else " — correct it, or move it to serial no."), "vin")
        if vins:
            _add(loan.notes, *(f"Unclear identifier in the sheet: {b}" for b in loan.ids["bad"]))
        else:
            vins = list(loan.ids["bad"])
    if loan.ids["regos"]:
        _add(loan.notes, "Rego: " + ", ".join(loan.ids["regos"]))
    description = "\n".join(loan.assets)
    if serials:
        loan.issue("Has a serial number — add to the asset notes whether it was a private sale or dealer", "identifier_notes")

    raw_lender = v.get("lender_name") or ""
    lender = re.sub(r"\s+F\s*-?\s*\d+$", "", raw_lender).strip(" -")
    if lender != raw_lender:
        _add(loan.notes, f"Lender in the sheet: {raw_lender}")

    # Whose loan it is: the row's own label, then the block's title, then
    # whether we were paid brokerage on it.
    if loan.label is not None:
        ours, why = loan.label, "labelled in the sheet"
    elif loan.section and "ours" in loan.section:
        ours, why = loan.section["ours"], f"under “{loan.section['title']}”"
    elif v.get("brokerage_amount"):
        ours, why = True, "has brokerage"
    else:
        ours, why = False, "no brokerage in the sheet"

    closed = bool(loan.section and loan.section.get("closed"))
    if closed:
        loan.issue(f"Listed under “{loan.section['title']}” — choose how it ended and the date", "contract_status")
    if v.get("amount") == 0:
        loan.issue("Amount financed is zero in the sheet", "amount")
    # A registration with no figures at all is a PPSR entry, not a loan.
    is_loan = "amount" in v or "repayment_amount" in v
    if not is_loan:
        loan.issue("No amount or repayment — a PPSR entry rather than a loan, so it starts unticked", "amount")

    _add(loan.notes, source + f", row{'s' if len(loan.rows) > 1 else ''} "
         + (f"{loan.rows[0]}–{loan.rows[-1]}" if len(loan.rows) > 1 else str(loan.rows[0])))
    iso = {f: v[f].isoformat() if v.get(f) else None for f in ("start_date", "end_date", "tax_invoice_date")}
    joined = {k: ", ".join(items) or None for k, items in loan.ppsr.items()}
    for k, text in joined.items():
        if text and len(text) > 60:  # the column's width
            _add(loan.notes, f"PPSR {k.removeprefix('ppsr_').replace('_', ' ')}: {text}")
            joined[k] = loan.ppsr[k][0][:60]
    return {
        "key": key,
        "row": loan.rows[0],
        "include": is_loan,
        "lender_name": lender[:200],
        "identifier": " / ".join(loan.contracts)[:200] or None,
        "amount": v.get("amount"),
        "repayment_amount": v.get("repayment_amount"),
        "term_months": v.get("term_months"),
        "balloon": v.get("balloon"),
        "interest_rate": v.get("interest_rate"),
        "brokerage_amount": v.get("brokerage_amount"),
        **iso,
        "asset_description": description[:2000] or None,
        "vin": "\n".join(vins) or None,
        "serial_numbers": "\n".join(serials)[:4000] or None,
        "identifier_notes": description[:2000] or None if serials else None,
        **joined,
        "asset_price_ex_gst": v.get("asset_price_ex_gst"),
        "gst_claimed": v.get("gst_claimed"),
        "notes": "\n".join(loan.notes),
        "arranged_by_us": ours,
        "arranged_reason": why,
        "listed_closed": closed,
        "guarantors": [],
        "_guarantor_names": loan.guarantors,
        "_vin_cell": loan.vin_cell,
        "issues": loan.issues,
        "existing": [],
    }


def _shared_within(loans: list[dict]) -> None:
    """Loans of one tab that carry the same VIN: a refinance, a slip, or one
    cell written across two loans. The desk says which."""
    by_vin: dict[str, list[dict]] = {}
    for loan in loans:
        for vin in (loan["vin"] or "").splitlines():
            by_vin.setdefault(vin, []).append(loan)
    said: set[tuple[str, str]] = set()
    for vin, group in by_vin.items():
        for loan in group:
            others = [o for o in group if o is not loan]
            for o in others:
                if (loan["key"], o["key"]) in said:
                    continue
                said.add((loan["key"], o["key"]))
                if loan["_vin_cell"] and loan["_vin_cell"] == o["_vin_cell"]:
                    text = f"Shares one VIN cell with the loan on row {o['row']} — leave each loan its own VIN"
                else:
                    text = (f"VIN {vin} is also on the loan on row {o['row']} ({o['lender_name'] or 'no lender'}) — "
                            "if one was refinanced, mark it; if it is a slip, correct it")
                loan["issues"].append({"text": text, "field": "vin", "value": None})
                # The same loan listed twice (a second table in the tab).
                shared_cell = loan["_vin_cell"] and loan["_vin_cell"] == o["_vin_cell"]
                if not shared_cell and o["row"] < loan["row"] and loan["repayment_amount"] \
                        and loan["repayment_amount"] == o["repayment_amount"] and not (loan["identifier"] and o["identifier"]):
                    _listed_again(loan, o)
    # The same row twice. Two assets bought alike on one day differ by VIN, or by
    # what they are where there is no contract number either.
    firsts: dict[tuple, dict] = {}
    for loan in loans:
        if not loan["include"] or not loan["amount"]:
            continue
        contract = registry.clean(loan["identifier"])
        same = (_key(loan["lender_name"]), contract, loan["amount"], loan["start_date"], loan["repayment_amount"],
                frozenset(registry.asset_ids_of(loan["vin"], loan["serial_numbers"])),
                None if contract else _key(loan["asset_description"] or ""))
        first = firsts.setdefault(same, loan)
        if first is not loan:
            _listed_again(loan, first)
    # An overdraft or business loan has no lender or VIN to go by.
    bare = [x for x in loans if not x["lender_name"] and x["amount"]]
    for i, loan in enumerate(bare):
        first = next((o for o in bare[:i] if o["amount"] == loan["amount"]), None)
        if first and loan["include"]:
            _listed_again(loan, first)


def _listed_again(loan: dict, first: dict) -> None:
    loan["include"] = False
    loan["issues"].append({"text": f"Looks like the loan on row {first['row']} listed again, so it starts unticked",
                           "field": None, "value": None})


def read_workbook(content: bytes, file_name: str = "") -> list[dict]:
    """Every tab with its loans, in the file's order."""
    from openpyxl import load_workbook

    if len(content) > MAX_FILE_BYTES:
        raise LoanSheetError("The file is over 5 MB — loan sheets are far smaller; check it is the right one")
    unreadable = LoanSheetError("Couldn't read that file. Save it as an Excel workbook (.xlsx) and try again")
    try:
        with zipfile.ZipFile(io.BytesIO(content)) as z:
            if sum(i.file_size for i in z.infolist()) > MAX_UNZIPPED_BYTES:
                raise LoanSheetError("The file is too large to read")
        wb = load_workbook(io.BytesIO(content), data_only=True)
    except LoanSheetError:
        raise
    except Exception as exc:  # openpyxl raises whatever the broken part raised
        raise unreadable from exc

    sheets = []
    for n, ws in enumerate(wb.worksheets):
        source = f"Imported from {file_name or 'a loan sheet'}, “{ws.title.strip()}”"
        loans = [_finish(loan, f"{n}:{loan.rows[0]}", source) for loan in _read_sheet(ws)]
        _shared_within(loans)
        sheets.append({"name": ws.title.strip(), "loans": loans})
    return sheets


# ── Against the portal ───────────────────────────────────────────────

_LENDER_SHORT = {
    "cba": "commonwealthbankofaustralia", "commbank": "commonwealthbankofaustralia", "nab": "nationalaustraliabank",
    "boq": "bankofqueensland", "anz": "australiaandnewzealandbankinggroup",
}
_LENDER_FILLER = re.compile(
    r"\b(pty|ltd|limited|corporation|australia|finance|financial|financing|commercial|money|bank|banking|group|asset|capital|loans?|lending"
    r"|leasing|services)\b", re.I)
_COMPANY = re.compile(r"\b(pty|ltd|limited)\b", re.I)


def lender_keys(name: str) -> set[str]:
    full = _key(name)
    core = _key(_LENDER_FILLER.sub(" ", name))
    # Its registered name, as a PPSR certificate has it ("National Australia Bank Limited").
    named = _key(_COMPANY.sub(" ", name))
    keys = {full, named, _LENDER_SHORT.get(full, full), _LENDER_SHORT.get(core, core)}
    return {k for k in keys if len(k) >= 3}


def match_lender(loan: dict, book: list[str]) -> None:
    name = loan["lender_name"]
    if not name or any(name == b for b in book):
        return
    # "Metro -Milad", "CBA - REPLACEMENT": the lender, then a remark.
    head = re.split(r"\s*-\s*", name)[0].strip()
    for candidate in dict.fromkeys((name, head)):
        keys = lender_keys(candidate)
        hits = [b for b in book if keys & lender_keys(b)]
        if len(hits) == 1:
            if _key(hits[0]) == _key(name):
                loan["lender_name"] = hits[0]  # only the capitals or spacing differ
            else:
                loan["issues"].append({"text": f"Lender “{name}” — is it {hits[0]} in the lender book?", "field": "lender_name", "value": hits[0]})
            return
    by_key = {_key(b): b for b in book}
    close = difflib.get_close_matches(_key(head), list(by_key), n=1, cutoff=0.8)
    if close:
        loan["issues"].append({"text": f"Lender “{name}” — is it {by_key[close[0]]} in the lender book?",
                               "field": "lender_name", "value": by_key[close[0]]})


def _in_portal(loan: dict, entries: list[LendingHistoryEntry], holder_id: str) -> list[tuple[LendingHistoryEntry, str]]:
    contracts, vins = registry.contract_keys(loan["identifier"]), registry.vins_of(loan["vin"])
    assets, charges = registry.asset_ids_of(loan["vin"], loan["serial_numbers"]), registry.ppsr_of(loan["ppsr_charge_number"])
    out = []
    for e in entries:
        here = holder_id in (e.contact_id, e.organization_id)
        if contracts & registry.contract_keys(e.identifier) and (
            # Facilities under one contract number are told apart by amount.
            loan["amount"] is None or abs((e.amount or 0) - loan["amount"]) < 1 or vins & registry.vins_of(e.vin)
        ):
            out.append((e, "same contract no."))
        elif vins & registry.vins_of(e.vin):
            out.append((e, "same VIN"))
        elif assets & registry.identifiers(e)[0]:
            out.append((e, "same serial number"))
        elif charges & registry.ppsr_of(e.ppsr_charge_number):
            out.append((e, "same PPSR charge"))
        elif sold := assets & registry.struck_off(e):
            kind = "VIN" if any(a.startswith("VIN ") for a in sold) else "serial number"
            out.append((e, f"same {kind}, since sold off that loan"))
        elif here and loan["amount"] is not None and abs((e.amount or 0) - loan["amount"]) < 1:
            started = e.start_date.isoformat() if e.start_date else None
            if loan["start_date"] and started == loan["start_date"]:
                out.append((e, "same amount and start date"))
            elif not loan["start_date"] and not started and e.repayment_amount == loan["repayment_amount"]:
                out.append((e, "same amount and repayment, neither dated"))
    return out


def portal_matches(loan: dict, entries: list[LendingHistoryEntry], holder_id: str) -> list[dict]:
    """Loans already in the portal that look like this one, as the preview lists
    them. The save repeats the check: a preview can be out of date by then."""
    from app.services.loan_sheet_update import describe_match

    return [describe_match(entry, why) for entry, why in _in_portal(loan, entries, holder_id)]


def annotate(db: Session, sheets: list[dict], holder, tenant_id: str) -> list[dict]:
    """Check the loans against the tenant's lender book, contacts and existing
    schedule lines. A loan already in the portal starts unticked, so importing
    a file twice adds nothing; what its row now says differently is offered as
    changes to it."""
    from app.services import loan_sheet_update

    book = [n for (n,) in db.query(Lender.name).filter(Lender.tenant_id == tenant_id)]
    entries = db.query(LendingHistoryEntry).filter(LendingHistoryEntry.tenant_id == tenant_id).all()
    people: dict[str, list[Contact]] = {}
    if any(loan["_guarantor_names"] for s in sheets for loan in s["loans"]):
        for c in db.query(Contact).filter(Contact.tenant_id == tenant_id):
            people.setdefault(_key(contact_name(c)), []).append(c)
    for sheet in sheets:
        for loan in sheet["loans"]:
            match_lender(loan, book)
            unmatched = []
            for name in loan.pop("_guarantor_names"):
                found = people.get(_key(name), [])
                if len(found) == 1 and found[0].id != holder.id:
                    loan["guarantors"].append({"id": found[0].id, "name": contact_name(found[0])})
                else:
                    unmatched.append(name)
            if unmatched:
                loan["notes"] = "Guaranteed by (from the sheet): " + ", ".join(unmatched) + "\n" + loan["notes"]
            loan.pop("_vin_cell")
            loan["existing"] = portal_matches(loan, entries, holder.id)
        loan_sheet_update.offer(sheet["loans"], entries, holder.id, lambda x: _in_portal(x, entries, holder.id))
        for loan in sheet["loans"]:
            loan["include"] = loan["include"] and not loan["existing"]
    return sheets
