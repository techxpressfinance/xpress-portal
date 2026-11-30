"""A person's lender profile — stored on the contact, reused by every loan.

The address and employment histories are tables (contact_addresses,
contact_employments). Everything else — personal references, landlord,
accountant, monthly income and the statement of financial position — is one
encrypted JSON document on ``contacts.profile_data``, a section per key.
"""
from __future__ import annotations

import io
import json
from datetime import datetime, timezone
from typing import Optional

from sqlalchemy.orm import Session

from app.models.contact import Contact
from app.models.contact_history import ContactAddress, ContactEmployment
from app.models.loan_applicant import LoanApplicant
from app.models.loan_application import LoanApplication
from app.schemas.contact_profile import SECTIONS, FinancialPosition

# ── Storage ──────────────────────────────────────────────────────────────────


def load_sections(contact: Contact) -> dict:
    """Every profile section, validated, with defaults for the missing ones."""
    try:
        raw = json.loads(contact.profile_data) if contact.profile_data else {}
    except (TypeError, ValueError):
        raw = {}
    if not isinstance(raw, dict):
        raw = {}
    out = {}
    for key, model in SECTIONS.items():
        try:
            out[key] = model.model_validate(raw.get(key) or {})
        except ValueError:
            out[key] = model()
    return out


def save_section(contact: Contact, key: str, value) -> None:
    sections = load_sections(contact)
    sections[key] = value
    contact.profile_data = json.dumps({k: v.model_dump(mode="json") for k, v in sections.items()})


def _desc(month: Optional[str]) -> str:
    # Sort key putting later "YYYY-MM" months first and unknown ones last.
    return "".join(chr(ord("9") - int(ch) + ord("0")) if ch.isdigit() else ch for ch in month) if month else "~"


def history_order(rows: list) -> list:
    """Current first, then newest first."""
    return sorted(rows, key=lambda r: (r.to_month is not None, _desc(r.to_month), _desc(r.from_month)))


def addresses(db: Session, contact_id: str) -> list[ContactAddress]:
    return history_order(db.query(ContactAddress).filter(ContactAddress.contact_id == contact_id).all())


def employments(db: Session, contact_id: str) -> list[ContactEmployment]:
    return history_order(db.query(ContactEmployment).filter(ContactEmployment.contact_id == contact_id).all())


def address_out(r: ContactAddress) -> dict:
    return {"id": r.id, "address": r.address, "suburb": r.suburb, "state": r.state, "postcode": r.postcode,
            "from_month": r.from_month, "to_month": r.to_month}


def employment_out(r: ContactEmployment) -> dict:
    return {"id": r.id, "employer": r.employer, "occupation": r.occupation, "employment_type": r.employment_type,
            "employer_contact": r.employer_contact, "employer_phone": r.employer_phone,
            "employer_address": r.employer_address, "from_month": r.from_month, "to_month": r.to_month}


def basics(contact: Contact) -> dict:
    return {
        "first_name": contact.first_name, "middle_name": contact.middle_name, "last_name": contact.last_name,
        "email": contact.email, "phone": contact.phone, "date_of_birth": contact.date_of_birth,
        "drivers_license_number": contact.drivers_license_number,
    }


def snapshot(db: Session, contact: Contact) -> str:
    """The profile as it stands now, for freezing onto a signed application."""
    out = profile_out(db, contact)
    out = {k: (v.model_dump(mode="json") if hasattr(v, "model_dump") else v) for k, v in out.items()}
    return json.dumps({"taken_at": datetime.now(timezone.utc).isoformat(), "contact_id": contact.id, **out})


def profile_out(db: Session, contact: Contact) -> dict:
    return {
        "basics": basics(contact),
        "residential_status": contact.residential_status,
        "addresses": [address_out(r) for r in addresses(db, contact.id)],
        "address_history_note": contact.address_history_note,
        "employments": [employment_out(r) for r in employments(db, contact.id)],
        "employment_history_note": contact.employment_history_note,
        **load_sections(contact),
    }


# ── Statement of financial position ──────────────────────────────────────────

PER_MONTH = {"weekly": 52 / 12, "fortnightly": 26 / 12, "monthly": 1}

# Order and labels of the lender's form. Frontend mirror: lib/financialPosition.ts.
ROW_ORDER = (
    ("cash", None), ("property", "owner_occupied"), ("property", "investment"), ("credit_card", None),
    ("home_contents", None), ("vehicle", None), ("super", None), ("shares", None), ("other_asset", None),
    ("personal_loan", None), ("asset_loan", None), ("business_loan", None),
)
LABELS = {
    "cash": "Cash and bank",
    ("property", "owner_occupied"): "Home",
    ("property", "investment"): "Investment property",
    "credit_card": "Credit card",
    "home_contents": "Home contents (est. insured value)",
    "vehicle": "Motor vehicle",
    "super": "Superannuation",
    "shares": "Shares / term deposits",
    "other_asset": "Other asset",
    "personal_loan": "Personal loan",
    "asset_loan": "Secured car / asset / machinery loan",
    "business_loan": "Business loan / other liability",
}
OWNERSHIP_LABELS = {
    "sole": "Sole name", "joint_partner": "Joint with partner", "joint_other": "Joint (other)",
    "company": "Company", "trust": "Trust", "other": "Other",
}
# Kinds that are only ever a debt.
LIABILITY_ONLY = {"credit_card", "personal_loan", "business_loan"}
# Assets that may carry a loan against them.
LOAN_CAPABLE = {"property", "vehicle", "asset_loan"}


def monthly(amount: Optional[float], frequency: Optional[str]) -> Optional[float]:
    if amount is None:
        return None
    return round(amount * PER_MONTH.get(frequency or "monthly", 1), 2)


def _carries_debt(item) -> bool:
    if item.kind in LIABILITY_ONLY:
        return True
    if item.kind == "asset_loan":
        return item.has_loan is not False
    return item.kind in LOAN_CAPABLE and bool(item.has_loan)


LOAN_LABELS = {
    ("property", "owner_occupied"): "Home mortgage",
    ("property", "investment"): "Mortgage",
    "vehicle": "Car loan",
}


def statement(fp: FinancialPosition) -> dict:
    """The statement as the lender's form lays it out, in form order. A loan
    held against a property or vehicle is entered once, on the asset, but
    printed as its own row straight after it ("Home value" then "Home
    mortgage") — so it reads under what is owed as well as what is owned.
    Credit cards count at their limit, as lenders assess them; properties
    carry their LVR; totals at the end."""
    rows = []
    counters: dict = {}
    for kind, usage in ROW_ORDER:
        same = [i for i in fp.items if i.kind == kind and (not usage or (i.usage or "owner_occupied") == usage)]
        for item in same:
            key = (kind, usage) if usage else kind
            counters[key] = counters.get(key, 0) + 1
            number = f" {counters[key]}" if len(same) > 1 else ""
            label = LABELS[key] + number
            ownership = " — ".join(p for p in (OWNERSHIP_LABELS.get(item.ownership or ""), item.owners) if p) or None
            owes = _carries_debt(item)
            debt = (item.limit if item.kind == "credit_card" else item.debt) if owes else None
            details = item.details or ""
            if item.kind == "credit_card" and item.debt is not None:
                details = f"Outstanding ${item.debt:,.0f}" + (f" · {details}" if details else "")
            # A secured loan on a property or vehicle gets a row of its own.
            split = owes and item.kind in ("property", "vehicle")
            loan_fields = {
                "lender": item.lender, "repayment": item.repayment, "interest_rate": item.interest_rate,
                "start_month": item.start_month, "term_years": item.term_years, "balloon": item.balloon,
            }
            blank_loan = dict.fromkeys(loan_fields)
            asset_value = None if item.kind in LIABILITY_ONLY else item.value
            lvr = round(debt / item.value * 100, 1) if item.kind == "property" and item.value and debt is not None else None
            base = {
                "label": label, "value": asset_value, "debt": None if split else debt, "lvr": None if split else lvr,
                **(blank_loan if split or not owes else loan_fields),
                "details": details or None,
                "rental_monthly": monthly(item.rental_income, item.rental_frequency)
                if item.kind == "property" and item.usage == "investment" else None,
                "ownership": ownership, "notes": item.notes,
            }
            if not owes and item.kind in ("cash", "super", "shares", "other_asset"):
                base["lender"] = item.lender
            rows.append(base)
            if split:
                loan_label = LOAN_LABELS[key] + (f" — {LABELS[key].lower()}{number}" if item.kind == "property" and usage == "investment" else number)
                rows.append({
                    "label": loan_label, "value": None, "debt": debt, "lvr": lvr, **loan_fields,
                    "details": item.details or None, "rental_monthly": None, "ownership": ownership, "notes": None,
                })
    total = lambda k: round(sum(r[k] or 0 for r in rows), 2)  # noqa: E731
    totals = {
        "value": total("value"), "debt": total("debt"), "repayment": total("repayment"),
        "rental_monthly": total("rental_monthly"),
    }
    totals["net"] = round(totals["value"] - totals["debt"], 2)
    return {"rows": rows, "totals": totals, "notes": fp.notes}


COLUMNS = (
    ("label", "Item", 34, None),
    ("value", "Asset value", 14, "money"),
    ("debt", "Current debt", 14, "money"),
    ("lvr", "LVR", 8, "pct"),
    ("lender", "Bank name", 18, None),
    ("repayment", "Repayments /mth", 14, "money"),
    ("interest_rate", "Interest rate", 10, "rate"),
    ("start_month", "Start date", 11, "month"),
    ("term_years", "Term (yrs)", 9, None),
    ("balloon", "Balloon", 12, "money"),
    ("details", "Details of the asset", 38, None),
    ("rental_monthly", "Rental income /mth", 14, "money"),
    ("ownership", "Ownership", 16, None),
    ("notes", "Notes", 30, None),
)


def to_xlsx(name: str, stmt: dict) -> bytes:
    from openpyxl import Workbook
    from openpyxl.styles import Alignment, Border, Font, PatternFill, Side
    from openpyxl.utils import get_column_letter

    wb = Workbook()
    ws = wb.active
    ws.title = "Financial position"
    bold = Font(bold=True)
    head_fill = PatternFill("solid", fgColor="1F2A44")
    band = PatternFill("solid", fgColor="EEF1F6")
    thin = Side(style="thin", color="C9CED8")
    box = Border(top=thin, bottom=thin, left=thin, right=thin)
    money = '"$"#,##0'

    ws.cell(row=1, column=1, value="Statement of Financial Position").font = Font(bold=True, size=14)
    ws.cell(row=2, column=1, value=name).font = bold
    ws.cell(row=3, column=1, value=f"Prepared {datetime.now(timezone.utc).strftime('%d/%m/%Y')}")
    r = 5
    for i, (_, label, width, _) in enumerate(COLUMNS, start=1):
        cell = ws.cell(row=r, column=i, value=label)
        cell.font = Font(bold=True, color="FFFFFF")
        cell.fill = head_fill
        cell.alignment = Alignment(wrap_text=True, vertical="center")
        ws.column_dimensions[get_column_letter(i)].width = width
    ws.row_dimensions[r].height = 30
    r += 1
    if not stmt["rows"]:
        ws.cell(row=r, column=1, value="Nothing recorded.").font = Font(italic=True, color="808080")
        r += 1
    for row in stmt["rows"]:
        for i, (key, _, _, kind) in enumerate(COLUMNS, start=1):
            value = row[key]
            if kind == "month" and value:
                value = datetime.strptime(value, "%Y-%m").strftime("%b %Y")
            cell = ws.cell(row=r, column=i, value=value)
            cell.border = box
            cell.alignment = Alignment(wrap_text=True, vertical="top")
            if kind == "money":
                cell.number_format = money
            elif kind == "pct" and value is not None:
                cell.value = value / 100
                cell.number_format = "0.0%"
            elif kind == "rate" and value is not None:
                cell.value = value / 100
                cell.number_format = "0.00%"
        r += 1
    totals = stmt["totals"]
    for label, key in (("TOTAL", None), ("Net position (assets less debts)", "net")):
        ws.cell(row=r, column=1, value=label).font = bold
        if key:
            c = ws.cell(row=r, column=2, value=totals["net"])
            c.number_format = money
            c.font = bold
        else:
            for col, k in ((2, "value"), (3, "debt"), (6, "repayment"), (12, "rental_monthly")):
                c = ws.cell(row=r, column=col, value=totals[k])
                c.number_format = money
                c.font = bold
        for i in range(1, len(COLUMNS) + 1):
            ws.cell(row=r, column=i).fill = band
        r += 1
    ws.cell(row=r, column=1, value="Credit cards are counted at their limit.").font = Font(italic=True, color="808080")
    r += 2
    ws.cell(row=r, column=1, value="Notes for the application").font = bold
    note = ws.cell(row=r + 1, column=1, value=stmt["notes"] or "")
    note.alignment = Alignment(wrap_text=True, vertical="top")
    ws.merge_cells(start_row=r + 1, start_column=1, end_row=r + 6, end_column=len(COLUMNS))
    ws.freeze_panes = "B6"
    buf = io.BytesIO()
    wb.save(buf)
    return buf.getvalue()


# ── Suggestions from the person's applications ───────────────────────────────

APP_RESIDENTIAL = {
    "renting": "renting", "owner (mortgage)": "mortgage", "owner (no mortgage)": "own_outright",
    "living with family": "with_parents", "boarding": "boarding",
}


def _norm(*parts: Optional[str]) -> str:
    text = " ".join(p or "" for p in parts).lower()
    return " ".join("".join(ch for ch in text if ch.isalnum() or ch == " ").split())


def suggestions(db: Session, contact: Contact) -> dict:
    """Addresses and jobs the person gave on their applications (as the main
    applicant or as a director/co-applicant), newest first and de-duplicated —
    for the broker to add to the history with dates."""
    apps = (
        db.query(LoanApplication)
        .filter(LoanApplication.contact_id == contact.id, LoanApplication.deleted_at.is_(None))
        .all()
    )
    parties = (
        db.query(LoanApplicant, LoanApplication.created_at)
        .join(LoanApplication, LoanApplicant.application_id == LoanApplication.id)
        .filter(LoanApplicant.contact_id == contact.id, LoanApplication.deleted_at.is_(None))
        .all()
    )
    seen = [(a, a.created_at) for a in apps] + [(p, created) for p, created in parties]
    seen.sort(key=lambda pair: pair[1] or datetime.min, reverse=True)

    known_addresses = {_norm(r.address, r.suburb) for r in addresses(db, contact.id)}
    known_jobs = {_norm(r.employer) for r in employments(db, contact.id)}
    out_addresses, out_jobs = [], []
    residential = None
    for src, created in seen:
        month = (created or datetime.now(timezone.utc)).strftime("%Y-%m")
        addr = (src.applicant_address or "").strip()
        key = _norm(addr, src.applicant_suburb)
        if addr and key not in known_addresses:
            known_addresses.add(key)
            out_addresses.append({
                "address": addr, "suburb": src.applicant_suburb, "state": src.applicant_state,
                "postcode": src.applicant_postcode, "seen_month": month,
                "time_at_address": getattr(src, "time_at_address", None),
            })
        employer = (src.employer_name or "").strip()
        if employer and _norm(employer) not in known_jobs:
            known_jobs.add(_norm(employer))
            out_jobs.append({
                "employer": employer, "occupation": src.job_title,
                "employment_type": "self_employed" if src.employment_category == "self_employed" else None,
                "seen_month": month,
            })
        if residential is None:
            residential = APP_RESIDENTIAL.get((getattr(src, "residential_status", None) or "").strip().lower())
    return {"addresses": out_addresses, "employments": out_jobs, "residential_status": residential}


# ── Import from an application (forms filled before profiles existed) ───────

def _num(value) -> Optional[float]:
    try:
        n = float(str(value).replace(",", "").replace("$", "").strip())
    except (TypeError, ValueError):
        return None
    return n if n > 0 else None


_FREQ_PER_MONTH = {"weekly": 52 / 12, "fortnightly": 26 / 12, "monthly": 1, "annually": 1 / 12, "yearly": 1 / 12}


def _to_monthly(amount, frequency) -> Optional[float]:
    n = _num(amount)
    if n is None:
        return None
    return round(n * _FREQ_PER_MONTH.get(str(frequency or "monthly").strip().lower(), 1), 2)


def _months_from_text(text: Optional[str]) -> Optional[int]:
    """ "3 years", "2 years 6 months", "18 months" → months."""
    import re

    if not text:
        return None
    t = text.lower()
    years = re.search(r"(\d+(?:\.\d+)?)\s*(?:y|yr|yrs|year|years)\b", t)
    months = re.search(r"(\d+)\s*(?:m|mo|mth|mths|month|months)\b", t)
    if not years and not months:
        bare = re.fullmatch(r"\s*(\d+(?:\.\d+)?)\s*", t)
        return int(float(bare.group(1)) * 12) if bare else None
    return int(float(years.group(1)) * 12 if years else 0) + int(months.group(1) if months else 0)


def _shift_month(month: str, delta: int) -> str:
    y, m = (int(p) for p in month.split("-"))
    total = y * 12 + (m - 1) + delta
    return f"{total // 12:04d}-{total % 12 + 1:02d}"


def application_source(db: Session, contact: Contact, application_id: str):
    """This person's own record on the application: the application itself when
    they are its main applicant, else their party row (director, co-applicant,
    guarantor). None when they aren't on it."""
    app = db.query(LoanApplication).filter(
        LoanApplication.id == application_id, LoanApplication.tenant_id == contact.tenant_id,
        LoanApplication.deleted_at.is_(None),
    ).first()
    if not app:
        return None, None
    if app.contact_id == contact.id:
        return app, app
    party = db.query(LoanApplicant).filter(
        LoanApplicant.application_id == app.id, LoanApplicant.contact_id == contact.id,
    ).first()
    return app, party


def import_from_application(db: Session, contact: Contact, app: LoanApplication, src) -> list[str]:
    """Copy what the person gave on an application into the empty parts of
    their profile. Returns the sections filled. Caller commits."""
    from app.schemas.contact_profile import (
        Expenses, FinancialItem, Income, Personal,
    )

    try:
        extra = json.loads(src.lend_extra_data) if src.lend_extra_data else {}
    except (TypeError, ValueError):
        extra = {}
    if not isinstance(extra, dict):
        extra = {}
    seen = (app.created_at or datetime.now(timezone.utc)).strftime("%Y-%m")
    sections = load_sections(contact)
    done: list[str] = []

    # Current address, dated back by "time at address" where it was given.
    if not addresses(db, contact.id) and (src.applicant_address or "").strip():
        span = _months_from_text(getattr(src, "time_at_address", None))
        db.add(ContactAddress(
            tenant_id=contact.tenant_id, contact_id=contact.id, address=src.applicant_address.strip(),
            suburb=src.applicant_suburb or None, state=src.applicant_state or None,
            postcode=src.applicant_postcode or None,
            from_month=_shift_month(seen, -span) if span else None, to_month=None,
        ))
        contact.address, contact.suburb = src.applicant_address.strip(), src.applicant_suburb or None
        contact.state, contact.postcode = src.applicant_state or None, src.applicant_postcode or None
        done.append("addresses")
    status = APP_RESIDENTIAL.get((getattr(src, "residential_status", None) or extra.get("living_status") or "").strip().lower())
    if status and not contact.residential_status:
        contact.residential_status = status

    jobs = extra.get("employments") if isinstance(extra.get("employments"), list) else []
    job = jobs[0] if jobs and isinstance(jobs[0], dict) else {}
    employer = (src.employer_name or job.get("employer_name") or "").strip()
    if not employments(db, contact.id) and employer:
        start = str(job.get("start_date") or "")[:7]
        db.add(ContactEmployment(
            tenant_id=contact.tenant_id, contact_id=contact.id, employer=employer[:200],
            occupation=(src.job_title or job.get("job_title") or None),
            employment_type="self_employed" if src.employment_category == "self_employed" else None,
            employer_contact=(job.get("contact_details") or None),
            from_month=start if len(start) == 7 and start[4] == "-" else None, to_month=None,
        ))
        done.append("employments")

    if sections["personal"] == Personal():
        ids = extra.get("identification") if isinstance(extra.get("identification"), list) else []
        licence = next((i for i in ids if isinstance(i, dict) and "licen" in str(i.get("type", "")).lower()), {})
        dependants = getattr(src, "applicant_num_dependants", None) or extra.get("dependants") or 0
        gender = (src.applicant_gender or "").strip().lower()
        marital = (src.applicant_marital_status or "").strip().lower().replace(" ", "_").replace("-", "_")
        expiry = str(licence.get("expiry_date") or getattr(src, "id_expiry_date", "") or "")[:10]
        personal = Personal(
            gender=gender if gender in ("male", "female", "other") else None,
            marital_status=marital if marital in ("single", "married", "de_facto", "separated", "divorced", "widowed") else None,
            dependants=[{} for _ in range(min(int(dependants or 0), 15))],
            licence_expiry=expiry if len(expiry) == 10 and expiry[4] == "-" else None,
            licence_state=(licence.get("state") or None),
        )
        if personal != Personal():
            save_section(contact, "personal", personal)
            done.append("personal")

    if sections["income"] == Income():
        income = Income()
        for inc in extra.get("incomes") or []:
            if not isinstance(inc, dict):
                continue
            monthly_amount = _to_monthly(inc.get("amount"), inc.get("frequency"))
            kind = str(inc.get("income_type") or "").lower()
            if monthly_amount is None or "rental" in kind:
                continue  # rent belongs on the investment property
            if kind in ("salary", "wages"):
                income.payg_net = round((income.payg_net or 0) + monthly_amount, 2)
            elif "business" in kind:
                income.business_net = round((income.business_net or 0) + monthly_amount, 2)
            else:
                income.other_net = round((income.other_net or 0) + monthly_amount, 2)
                income.other_details = ", ".join(p for p in (income.other_details, inc.get("income_type")) if p)
        if income != Income():
            income.other_details = "; ".join(p for p in (income.other_details, "Copied from an application — check it is net") if p)
            save_section(contact, "income", income)
            done.append("income")

    if not sections["financial_position"].items:
        items: list[FinancialItem] = []
        assets = extra.get("assets") if isinstance(extra.get("assets"), dict) else {}
        ownership = {"sole": "sole", "joint": "joint_other", "other": "other"}
        for n, a in enumerate(assets.get("real_estate") or []):
            if not isinstance(a, dict):
                continue
            financed = str(a.get("is_financed") or "").lower() == "yes"
            investment = "invest" in str(a.get("property_type") or "").lower()
            items.append(FinancialItem(
                id=f"imp-re-{n}", kind="property", usage="investment" if investment else "owner_occupied",
                details=a.get("address") or None, value=_num(a.get("estimated_value")),
                ownership=ownership.get(str(a.get("ownership_type") or "").lower()),
                has_loan=financed, debt=_num(a.get("amount_owing")) if financed else None,
                lender=a.get("lender") or None, repayment=_num(a.get("monthly_repayment")) if financed else None,
                rental_income=_num(a.get("rental_income")) if investment else None,
                rental_frequency="monthly" if investment and _num(a.get("rental_income")) else None,
            ))
        other_kinds = {"vehicles": "vehicle", "savings": "cash", "shares": "shares"}
        for n, a in enumerate(assets.get("other") or []):
            if isinstance(a, dict) and _num(a.get("value")):
                kind = other_kinds.get(str(a.get("asset_type") or "").lower(), "other_asset")
                items.append(FinancialItem(id=f"imp-oa-{n}", kind=kind, value=_num(a.get("value")),
                                           has_loan=False if kind == "vehicle" else None,
                                           details=None if kind != "other_asset" else a.get("asset_type")))
        liability_kinds = {"personal loans": "personal_loan", "business loans": "business_loan", "credit cards": "credit_card"}
        for n, li in enumerate(extra.get("liabilities") or []):
            if not isinstance(li, dict):
                continue
            label = str(li.get("liability_type") or "Other")
            kind = liability_kinds.get(label.lower(), "business_loan")
            if not (_num(li.get("balance")) or _num(li.get("limit"))):
                continue
            items.append(FinancialItem(
                id=f"imp-li-{n}", kind=kind, lender=li.get("lender") or None, debt=_num(li.get("balance")),
                limit=_num(li.get("limit")) if kind == "credit_card" else None,
                repayment=_num(li.get("monthly_repayment")),
                details=label if kind == "business_loan" else None,
            ))
        if items:
            save_section(contact, "financial_position", FinancialPosition(items=items))
            done.append("financial_position")

    if sections["expenses"] == Expenses():
        old = extra.get("expenses") if isinstance(extra.get("expenses"), dict) else {}
        amounts = {"maintenance_payments": _num(old.get("child_support"))}
        totals = [f"{label} ${_num(old.get(key)):,.0f}" for key, label in (
            ("monthly_living", "living expenses"), ("rent_mortgage", "rent / mortgage"),
            ("other_commitments", "other commitments"),
        ) if _num(old.get(key))]
        expenses = Expenses(
            amounts={k: v for k, v in amounts.items() if v},
            notes=("From an application (totals only): " + ", ".join(totals) + " per month") if totals else None,
        )
        if expenses != Expenses():
            save_section(contact, "expenses", expenses)
            done.append("expenses")
    return done
