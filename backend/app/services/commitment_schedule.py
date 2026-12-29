"""Business commitment schedule — every loan a person or entity holds.

One schedule per holder (a contact, or an entity: company / trust / …), with
two sections in the same columns:

  ours  — loans we arranged, under the tenant's own name. A line is created
          from each settled deal the first time the schedule is drawn
          (`sync_our_loans`), prefilled from the deal and its lender pricing,
          and the desk's to correct from then on. Loans we arranged before the
          portal are here too, marked `arranged_by_us` (services/
          loan_sheet_import.py, or the line form).
  other — commitments held elsewhere, keyed in by the desk. Who arranged them
          is never printed: the schedule does not distinguish our competitors
          from the lenders' own direct business.

An entity's schedule is its own loans only. A director's personal loans are on
the director's schedule; a company applicant's deal is on the company's.

Lines are LendingHistoryEntry rows (see that model). Columns are chosen per
download; the PPSR columns are off unless switched on.

Paid off / sold / refinanced contracts leave the two sections and the totals.
A download can still list them (``include_closed``): after the totals, in two
sections of their own — paid off with us, and paid off with an outside broker
or direct — each with a Status column and a subtotal that is not in the total.
"""
from __future__ import annotations

import calendar
import io
import json
from datetime import date, datetime
from typing import Iterable, Optional

from fastapi import HTTPException
from sqlalchemy.orm import Session

from app.models.contact import Contact, Organization
from app.models.lender import Lender
from app.models.lending_history_entry import LendingHistoryEntry, RepaymentFrequency
from app.models.loan_application import APPLICANT_TYPE_COMPANY, ApplicationStatus, LoanApplication
from app.models.settled_deal_snapshot import SettledDealParty, SettledDealSnapshot
from app.models.tenant import Tenant
from app.models.user import User
from app.services.lending_guarantors import guarantor_refs
from app.services.lender_pricing import latest_for_application
from app.services.loan_category import application_asset_details
from app.services import asset_release
from app.services import contract_registry as registry
from app.services import schedule_arrears
from app.services.vin import application_identifier

# key, label, kind, picker group, shown by default. Kind drives formatting in
# both exports.
COLUMNS: list[dict] = [
    {"key": "sr", "label": "Sr no.", "kind": "int", "group": "loan", "default": True},
    {"key": "settled_date", "label": "Settled date", "kind": "date", "group": "loan", "default": True},
    {"key": "lender_name", "label": "Lender", "kind": "text", "group": "loan", "default": True},
    {"key": "contract_number", "label": "Application id / Contract no.", "kind": "text", "group": "loan", "default": True},
    {"key": "amount", "label": "Amount financed", "kind": "money", "group": "loan", "default": True},
    {"key": "monthly_repayment", "label": "Monthly repayment", "kind": "money", "group": "loan", "default": True},
    {"key": "term_months", "label": "Loan term", "kind": "term", "group": "loan", "default": True},
    {"key": "balloon", "label": "Balloon", "kind": "money", "group": "loan", "default": True},
    {"key": "interest_rate", "label": "Rate", "kind": "percent", "group": "loan", "default": True},
    # Commercially sensitive on a schedule that goes to a lender — opt in.
    {"key": "brokerage_amount", "label": "Brokerage amount", "kind": "money", "group": "loan", "default": False},
    {"key": "asset_description", "label": "Asset details", "kind": "multiline", "group": "loan", "default": True},
    # VINs and, for assets without one, serial / hull numbers — one per line.
    {"key": "vin", "label": "VIN / serial no.", "kind": "multiline", "group": "loan", "default": True},
    {"key": "identifier_notes", "label": "Asset notes", "kind": "multiline", "group": "loan", "default": False},
    # Assets sold off a loan that carries on, and what came in for each. The
    # current assets are the other columns' job, so this is opt in.
    {"key": "released_assets", "label": "Assets sold off", "kind": "multiline", "group": "loan", "default": False},
    {"key": "end_date", "label": "End date", "kind": "date", "group": "loan", "default": True},
    {"key": "ppsr_charge_number", "label": "PPSR charge no.", "kind": "text", "group": "ppsr", "default": False},
    {"key": "ppsr_change_number", "label": "PPSR change no.", "kind": "text", "group": "ppsr", "default": False},
    {"key": "ppsr_organisation_identifier", "label": "Organisation identifier", "kind": "text", "group": "ppsr", "default": False},
    {"key": "asset_price_ex_gst", "label": "Asset price ex GST", "kind": "money", "group": "ppsr", "default": False},
    {"key": "gst_claimed", "label": "GST claimed", "kind": "money", "group": "ppsr", "default": False},
    {"key": "tax_invoice_date", "label": "Tax invoice date", "kind": "date", "group": "ppsr", "default": False},
    # From the arrears book (services/schedule_arrears.py). A schedule goes to
    # lenders, so these are in a download only when it is asked for.
    {"key": "payments_missed", "label": "Payments missed", "kind": "text", "group": "arrears", "default": False, "download": "arrears"},
    {"key": "arrears_amount", "label": "Amount overdue", "kind": "money", "group": "arrears", "default": False, "download": "arrears"},
    {"key": "days_in_arrears", "label": "Days in arrears", "kind": "int", "group": "arrears", "default": False, "download": "arrears"},
    {"key": "in_arrears_since", "label": "In arrears since", "kind": "date", "group": "arrears", "default": False, "download": "arrears"},
    {"key": "rectified_on", "label": "Rectified date", "kind": "date", "group": "arrears", "default": False, "download": "arrears"},
    {"key": "arrears_status", "label": "Arrears status", "kind": "text", "group": "arrears", "default": False, "download": "arrears"},
    # The partner credited with the deal. On screen only. What they were paid is
    # the private ledger's and is never in this payload (routers/ledger.py).
    {"key": "referrer_name", "label": "Referrer", "kind": "text", "group": "referrer", "default": True, "download": "never"},
]
COLUMN_KEYS = [c["key"] for c in COLUMNS]
_DOWNLOAD_RULE = {c["key"]: c.get("download", "always") for c in COLUMNS}

# The two ways the desk reads the same lines, from the two sheets of its
# "business commitment Schedule.xlsx": the loan-by-loan commitment schedule, and
# the PPSR sheet (registrations, tax-invoice and GST figures, in that sheet's
# column order). Each view lists its default columns in display order.
VIEWS: dict[str, dict] = {
    "schedule": {
        "label": "Commitment schedule",
        "title": "Business Commitment Schedule",
        "columns": [c["key"] for c in COLUMNS if c["default"]],
    },
    "ppsr": {
        "label": "PPSR",
        "title": "PPSR Schedule",
        "columns": [
            "sr", "ppsr_charge_number", "ppsr_change_number", "ppsr_organisation_identifier",
            "settled_date", "end_date", "asset_description", "vin", "lender_name",
            "monthly_repayment", "asset_price_ex_gst", "gst_claimed", "amount", "tax_invoice_date",
            "payments_missed", "arrears_amount", "days_in_arrears", "rectified_on", "arrears_status",
        ],
    },
}
DEFAULT_VIEW = "schedule"
_TOTALLED = ("amount", "monthly_repayment", "balloon", "arrears_amount")

# Fields the desk may edit on a line, ours or other.
EDITABLE_FIELDS = (
    "lender_name", "amount", "balloon", "repayment_amount", "repayment_frequency", "start_date",
    "interest_rate", "term_months", "end_date", "asset_description", "vin", "serial_numbers", "identifier_notes",
    "ppsr_charge_number", "ppsr_change_number", "ppsr_organisation_identifier",
    "asset_price_ex_gst", "gst_claimed", "tax_invoice_date", "identifier", "brokerage_amount",
    "notes", "other_broker_name", "arranged_by_us",
)


# ── Holders ──────────────────────────────────────────────────────────

def get_holder(db: Session, holder_type: str, holder_id: str, tenant_id: str):
    if holder_type == "contact":
        holder = db.query(Contact).filter(Contact.id == holder_id, Contact.tenant_id == tenant_id).first()
    elif holder_type == "organization":
        holder = db.query(Organization).filter(Organization.id == holder_id, Organization.tenant_id == tenant_id).first()
    else:
        raise HTTPException(status_code=404, detail="Not found")
    if not holder:
        raise HTTPException(status_code=404, detail="Not found")
    return holder


def holder_name(holder) -> str:
    if isinstance(holder, Contact):
        return f"{holder.first_name} {holder.last_name}".strip()
    return holder.name


def _holder_filter(holder):
    if isinstance(holder, Contact):
        return LendingHistoryEntry.contact_id == holder.id
    return LendingHistoryEntry.organization_id == holder.id


# ── Our loans: created from settled deals ────────────────────────────

def _add_months(d: date, months: int) -> date:
    month = d.month - 1 + months
    year = d.year + month // 12
    month = month % 12 + 1
    return date(year, month, min(d.day, calendar.monthrange(year, month)[1]))


def _num(value) -> Optional[float]:
    try:
        n = float(value)
    except (TypeError, ValueError):
        return None
    return n


def _asset_text(details: dict) -> Optional[str]:
    if details.get("description"):
        return str(details["description"])
    parts = [str(details[k]) for k in ("condition", "year", "make", "model") if details.get(k)]
    if not parts and details.get("equipment_type"):
        parts = [str(details["equipment_type"])]
    return " ".join(parts) or None


def prefill_from_application(db: Session, app: LoanApplication) -> dict:
    """What a settled deal says about its loan. Only figures the desk actually
    recorded — the monthly repayment is taken only where the lender's figure was
    typed in, never re-derived, because a wrong number on a client's schedule is
    worse than a blank the desk fills in."""
    pricing = latest_for_application(db, app.id)
    params: dict = {}
    if pricing and pricing.input_parameters:
        try:
            params = json.loads(pricing.input_parameters) or {}
        except ValueError:
            params = {}
    lender = app.approval_lender_name or (pricing.lender.name if pricing and pricing.lender else None) or params.get("lender_name")
    term = params.get("term_months")
    term = int(term) if isinstance(term, (int, float)) and term > 0 else None
    balloon = _num(params.get("balloon_amount"))
    if balloon is None and params.get("balloon_on_total_price") and _num(params.get("balloon_percent")):
        balloon = round((_num(params.get("asset_price")) or 0) * _num(params["balloon_percent"]) / 100, 2)
    rate = _num(params.get("interest_rate"))
    monthly = _num(params.get("monthly_repayment_override_balloon") if balloon else params.get("monthly_repayment_override"))
    brokerage = _num(params.get("brokerage_amount"))
    if brokerage and params.get("gst_on_brokerage"):
        brokerage = round(brokerage * 1.1, 2)
    settled = app.settled_at.date() if app.settled_at else None
    asset = application_asset_details(app)
    return {
        "lender_name": lender or "—",
        "amount": float(app.amount),
        "balloon": balloon if balloon is not None else (0.0 if params else None),
        "repayment_amount": monthly if monthly and monthly > 0 else None,
        "repayment_frequency": RepaymentFrequency.monthly if monthly and monthly > 0 else None,
        "start_date": settled,
        "interest_rate": rate if rate and rate > 0 else None,
        "brokerage_amount": brokerage if brokerage and brokerage > 0 else None,
        "term_months": term,
        "end_date": _add_months(settled, term) if settled and term else None,
        "asset_description": _asset_text(asset) or params.get("asset_description") or None,
        # Only a VIN that passes the 17-character rule; a malformed one (rego
        # stuck on, two VINs in one) is left blank and flagged as missing. An
        # asset recorded by serial number carries its serial and notes.
        **_identifier_prefill(asset),
        "asset_price_ex_gst": round(float(pricing.asset_price) / 1.1, 2) if pricing and pricing.asset_price else None,
    }


def _identifier_prefill(asset: dict) -> dict:
    ident = application_identifier(asset)
    return {
        "vin": ident["vin"],
        "serial_numbers": ident["serial_number"],
        "identifier_notes": ident["identifier_notes"],
    }


def _settled_deals(db: Session, holder, tenant_id: str) -> list[LoanApplication]:
    q = db.query(LoanApplication).filter(
        LoanApplication.tenant_id == tenant_id,
        LoanApplication.deleted_at.is_(None),
        LoanApplication.status == ApplicationStatus.settled,
    )
    if isinstance(holder, Contact):
        # The person borrowed it themselves — a company applicant's deal is the
        # company's, even though the person is its deal contact.
        q = q.filter(LoanApplication.contact_id == holder.id, LoanApplication.applicant_type != APPLICANT_TYPE_COMPANY)
    else:
        q = q.filter(LoanApplication.business_organization_id == holder.id, LoanApplication.applicant_type == APPLICANT_TYPE_COMPANY)
    return q.all()


def sync_our_loans(db: Session, holder, tenant_id: str) -> int:
    """Create a line for each settled deal of the holder that has none yet.
    Existing lines are never rewritten — the desk may have corrected them."""
    have = {
        app_id for (app_id,) in db.query(LendingHistoryEntry.application_id).filter(
            LendingHistoryEntry.tenant_id == tenant_id, LendingHistoryEntry.application_id.isnot(None),
        )
    }
    holder_cols = {"contact_id": holder.id} if isinstance(holder, Contact) else {"organization_id": holder.id}
    created = 0
    for app in _settled_deals(db, holder, tenant_id):
        if app.id in have:
            continue
        db.add(LendingHistoryEntry(tenant_id=tenant_id, application_id=app.id, **holder_cols, **prefill_from_application(db, app)))
        have.add(app.id)
        created += 1
    # Settled deals since archived and purged survive as snapshots naming the
    # person as main applicant; entities aren't on snapshots.
    if isinstance(holder, Contact):
        rows = (
            db.query(SettledDealSnapshot, Lender.name)
            .join(SettledDealParty, (SettledDealParty.application_id == SettledDealSnapshot.application_id)
                  & (SettledDealParty.tenant_id == SettledDealSnapshot.tenant_id))
            .outerjoin(Lender, (Lender.id == SettledDealSnapshot.lender_id) & (Lender.tenant_id == tenant_id))
            .filter(SettledDealSnapshot.tenant_id == tenant_id, SettledDealParty.contact_id == holder.id,
                    SettledDealParty.role == "Main applicant")
            .all()
        )
        for snap, lender in rows:
            if snap.application_id in have:
                continue
            db.add(LendingHistoryEntry(
                tenant_id=tenant_id, application_id=snap.application_id, contact_id=holder.id,
                lender_name=lender or "—", amount=float(snap.amount),
                start_date=snap.settled_at.date() if snap.settled_at else None,
            ))
            have.add(snap.application_id)
            created += 1
    if created:
        db.flush()
    return created


# ── The schedule ─────────────────────────────────────────────────────

def monthly_repayment(entry: LendingHistoryEntry) -> Optional[float]:
    if entry.repayment_amount is None:
        return None
    freq = entry.repayment_frequency or RepaymentFrequency.monthly
    if freq == RepaymentFrequency.weekly:
        return round(entry.repayment_amount * 52 / 12, 2)
    if freq == RepaymentFrequency.fortnightly:
        return round(entry.repayment_amount * 26 / 12, 2)
    return entry.repayment_amount


def _row(entry: LendingHistoryEntry, sr: int) -> dict:
    missing = [label for label, value in (
        ("monthly repayment", entry.repayment_amount), ("term", entry.term_months), ("rate", entry.interest_rate),
    ) if value is None]
    # A line with an asset on it should carry its VIN (or serial number).
    if entry.asset_description and not entry.vin and not entry.serial_numbers:
        missing.append("VIN or serial no.")
    if entry.serial_numbers and not entry.identifier_notes:
        missing.append("asset notes")
    return {
        "id": entry.id,
        "application_id": entry.application_id,
        "ours": entry.is_ours,
        "sr": sr,
        "settled_date": entry.start_date,
        "lender_name": entry.lender_name,
        "contract_number": entry.identifier,
        "amount": entry.amount,
        "monthly_repayment": monthly_repayment(entry),
        "term_months": entry.term_months,
        "balloon": entry.balloon,
        "interest_rate": entry.interest_rate,
        "brokerage_amount": entry.brokerage_amount,
        "asset_description": entry.asset_description,
        # Display: VINs then serial numbers, one per line. The raw fields are
        # under "edit".
        "vin": "\n".join(v for v in (entry.vin, entry.serial_numbers) if v) or None,
        "identifier_notes": entry.identifier_notes,
        "released_assets": "\n".join(asset_release.as_text(r) for r in entry.asset_releases) or None,
        "releases": [asset_release.as_dict(r) for r in entry.asset_releases],
        "end_date": entry.end_date,
        "ppsr_charge_number": entry.ppsr_charge_number,
        "ppsr_change_number": entry.ppsr_change_number,
        "ppsr_organisation_identifier": entry.ppsr_organisation_identifier,
        "asset_price_ex_gst": entry.asset_price_ex_gst,
        "gst_claimed": entry.gst_claimed,
        "tax_invoice_date": entry.tax_invoice_date,
        # Editing only — never exported.
        "edit": {
            "repayment_amount": entry.repayment_amount,
            "repayment_frequency": entry.repayment_frequency.value if entry.repayment_frequency else None,
            "notes": entry.notes,
            "other_broker_name": entry.other_broker_name,
            "vin": entry.vin,
            "serial_numbers": entry.serial_numbers,
            "identifier_notes": entry.identifier_notes,
        },
        # Who guarantees it — on screen only, never on the printed schedule.
        "guarantors": guarantor_refs(entry),
        "missing": missing,
        "closure": None,
    }


def _referrer_names(db: Session, entries: Iterable[LendingHistoryEntry]) -> dict[str, str]:
    """The referrer credited with each line's application, by application id —
    from the settlement snapshot once the application itself has been purged."""
    ids = {e.application_id for e in entries if e.application_id}
    if not ids:
        return {}
    credited = dict(db.query(LoanApplication.id, LoanApplication.referrer_id).filter(LoanApplication.id.in_(ids)))
    gone = ids - set(credited)
    if gone:
        credited.update(db.query(SettledDealSnapshot.application_id, SettledDealSnapshot.referrer_id)
                        .filter(SettledDealSnapshot.application_id.in_(gone)).all())
    names = dict(db.query(User.id, User.full_name).filter(User.id.in_({u for u in credited.values() if u})))
    return {app_id: names[uid] for app_id, uid in credited.items() if uid in names}


def _totals(rows: Iterable[dict]) -> dict:
    rows = list(rows)
    totals = {k: round(sum(r[k] or 0 for r in rows), 2) for k in _TOTALLED}
    totals["annual_repayment"] = round(totals["monthly_repayment"] * 12, 2)
    return totals


def build(db: Session, holder, tenant_id: str) -> dict:
    sync_our_loans(db, holder, tenant_id)
    db.commit()
    entries = (
        db.query(LendingHistoryEntry)
        .filter(LendingHistoryEntry.tenant_id == tenant_id, _holder_filter(holder))
        .order_by(LendingHistoryEntry.start_date.asc().nullslast(), LendingHistoryEntry.created_at.asc())
        .all()
    )
    tenant = db.query(Tenant).filter(Tenant.id == tenant_id).first()
    arranger = tenant.name if tenant else "Us"
    # Paid off / sold / refinanced contracts are no longer commitments: they
    # leave the sections, totals and exports, and list separately on screen.
    active = [e for e in entries if not e.closure_status]
    closed_entries = [e for e in entries if e.closure_status]
    ours = [e for e in active if e.is_ours]
    other = [e for e in active if not e.is_ours]
    duplicates = registry.duplicate_index(db, tenant_id)
    referrers = _referrer_names(db, entries)
    arrears_by_line, loose = schedule_arrears.tie(db, tenant_id)

    def full_row(e: LendingHistoryEntry, sr: int) -> dict:
        return {
            **_row(e, sr),
            "referrer_name": referrers.get(e.application_id or ""),
            **schedule_arrears.row_fields(e, arrears_by_line.get(e.id, [])),
        }

    sections = []
    # The split is the point of the schedule: what we arranged against what
    # someone else did (another broker, or the lender direct — never named).
    for key, title, group in (("ours", f"Loans by {arranger}", ours), ("other", "Loans by other brokers / direct", other)):
        rows = []
        for i, e in enumerate(group):
            row = full_row(e, i + 1)
            row["duplicates"] = [registry.describe(o, m) for o, m in duplicates.get(e.id, [])]
            rows.append(row)
        sections.append({"key": key, "title": title, "rows": rows, "totals": _totals(rows)})
    all_rows = [r for s in sections for r in s["rows"]]
    successor_ids = {e.superseded_by_id for e in closed_entries if e.superseded_by_id}
    successors = {
        e.id: e for e in db.query(LendingHistoryEntry).filter(
            LendingHistoryEntry.tenant_id == tenant_id, LendingHistoryEntry.id.in_(successor_ids),
        )
    } if successor_ids else {}

    def closed_row(e: LendingHistoryEntry, sr: int) -> dict:
        row = full_row(e, sr)
        row["duplicates"] = []
        successor = successors.get(e.superseded_by_id) if e.superseded_by_id else None
        row["closure"] = {
            "status": e.closure_status,
            "label": registry.CLOSURE_STATUSES.get(e.closure_status, e.closure_status),
            "closed_at": registry.end_date(e),  # None = date not set
            "notes": e.closure_notes,
            "superseded_by": registry.describe(successor) if successor else None,
        }
        return row

    # Newest closed first, for the desk's list on screen.
    closed = [closed_row(e, i + 1) for i, e in enumerate(
        sorted(closed_entries, key=lambda x: x.closed_at or x.created_at, reverse=True))]
    # In settled order like the live sections, split the same way, for downloads.
    closed_sections = []
    for key, title, group in (
        ("ours", f"Paid off — loans by {arranger}", [e for e in closed_entries if e.is_ours]),
        ("other", "Paid off — loans by other brokers / direct", [e for e in closed_entries if not e.is_ours]),
    ):
        rows = [closed_row(e, i + 1) for i, e in enumerate(group)]
        closed_sections.append({"key": key, "title": title, "rows": rows, "totals": _totals(rows)})
    return {
        "holder": {
            "type": "contact" if isinstance(holder, Contact) else "organization",
            "id": holder.id,
            "name": holder_name(holder),
            "abn": getattr(holder, "abn", None),
        },
        "arranger": arranger,
        "generated_at": datetime.now().date(),
        "columns": COLUMNS,
        "views": [{"key": k, "label": v["label"], "title": v["title"], "columns": v["columns"]} for k, v in VIEWS.items()],
        "sections": sections,
        "closed": closed,
        "closed_sections": closed_sections,
        "closure_statuses": [{"value": k, "label": v} for k, v in registry.CLOSURE_STATUSES.items()],
        "totals": _totals(all_rows),
        # This holder's arrears records that couldn't be placed on a loan.
        "arrears_untied": [
            schedule_arrears.describe(r) for r in loose
            if holder.id in (r.contact_id, r.organization_id)
        ],
    }


def parse_view(value: Optional[str]) -> str:
    view = value or DEFAULT_VIEW
    if view not in VIEWS:
        raise HTTPException(status_code=400, detail="Unknown schedule view")
    return view


def parse_columns(value: Optional[str], view: str = DEFAULT_VIEW, include_arrears: bool = False) -> list[str]:
    """The requested columns for a download, in the order asked for (a view
    orders its own). On-screen-only columns are dropped whoever asks for them."""
    known = {k for k, rule in _DOWNLOAD_RULE.items() if rule == "always" or (rule == "arrears" and include_arrears)}
    if not value:
        return [k for k in VIEWS[view]["columns"] if k in known]
    keys = list(dict.fromkeys(k.strip() for k in value.split(",") if k.strip() in known))
    if not keys:
        raise HTTPException(status_code=400, detail="Choose at least one column")
    return keys


# ── Excel ────────────────────────────────────────────────────────────

def _closure_text(row: dict) -> str:
    c = row.get("closure") or {}
    when = c.get("closed_at")
    return f"{c.get('label') or 'Closed'} {when.strftime('%d/%m/%Y') if when else '— date not set'}"


def to_xlsx(schedule: dict, columns: list[str], view: str = DEFAULT_VIEW, include_closed: bool = False) -> bytes:
    from openpyxl import Workbook
    from openpyxl.styles import Alignment, Border, Font, PatternFill, Side
    from openpyxl.utils import get_column_letter

    spec = {c["key"]: c for c in COLUMNS}
    cols = [spec[k] for k in columns]
    wb = Workbook()
    ws = wb.active
    title = VIEWS[view]["title"]
    ws.title = title[:31]
    bold = Font(bold=True)
    # Ours in navy, elsewhere in amber, so the two never read as one list.
    section_fill = {"ours": PatternFill("solid", fgColor="1F2A44"), "other": PatternFill("solid", fgColor="7A5A12")}
    section_tint = {"ours": PatternFill("solid", fgColor="E3E8F2"), "other": PatternFill("solid", fgColor="F6EEDC")}
    # Paid-off loans in grey: history, not commitments.
    closed_fill = PatternFill("solid", fgColor="5B6472")
    closed_tint = PatternFill("solid", fgColor="ECEDEF")
    band_fill = PatternFill("solid", fgColor="EEF1F6")
    thin = Side(style="thin", color="C9CED8")
    box = Border(top=thin, bottom=thin, left=thin, right=thin)
    fmt = {"money": '"$"#,##0.00', "percent": "0.00%", "date": "DD/MM/YYYY", "int": "0"}

    ws.cell(row=1, column=1, value=title).font = Font(bold=True, size=14)
    holder = schedule["holder"]
    ws.cell(row=2, column=1, value=holder["name"] + (f"  ·  ABN {holder['abn']}" if holder.get("abn") else "")).font = bold
    ws.cell(row=3, column=1, value=f"Prepared {schedule['generated_at'].strftime('%d/%m/%Y')}")
    r = 5

    # Totals labels sit in the first column that isn't itself a total.
    label_col = next((i for i, c in enumerate(cols, start=1) if c["key"] not in _TOTALLED), 1)

    def write_totals(label: str, totals: dict, row: int, strong: bool = False) -> None:
        ws.cell(row=row, column=label_col, value=label).font = bold
        for i, c in enumerate(cols, start=1):
            if c["key"] in _TOTALLED:
                cell = ws.cell(row=row, column=i, value=totals[c["key"]])
                cell.number_format = fmt["money"]
                cell.font = bold
            if strong:
                ws.cell(row=row, column=i).fill = band_fill

    def write_section(section: dict, r: int, head_fill, tint, closed: bool = False) -> int:
        width = len(cols) + (1 if closed else 0)
        for i in range(1, width + 1):
            ws.cell(row=r, column=i).fill = head_fill
        ws.cell(row=r, column=1, value=section["title"].upper()).font = Font(bold=True, size=12, color="FFFFFF")
        ws.row_dimensions[r].height = 22
        r += 1
        for i, label in enumerate([c["label"] for c in cols] + (["Status"] if closed else []), start=1):
            cell = ws.cell(row=r, column=i, value=label)
            cell.font = Font(bold=True)
            cell.fill = tint
            cell.alignment = Alignment(wrap_text=True, vertical="center")
            cell.border = box
        r += 1
        if not section["rows"]:
            ws.cell(row=r, column=1, value="None recorded.").font = Font(italic=True, color="808080")
            return r + 2
        for row in section["rows"]:
            for i, c in enumerate(cols, start=1):
                value = row[c["key"]]
                if c["kind"] == "percent" and value is not None:
                    value = value / 100
                elif c["kind"] == "term" and value is not None:
                    value = f"{value} months"
                cell = ws.cell(row=r, column=i, value=value)
                cell.border = box
                cell.alignment = Alignment(wrap_text=True, vertical="top")
                if c["kind"] in fmt:
                    cell.number_format = fmt[c["kind"]]
            if closed:
                cell = ws.cell(row=r, column=len(cols) + 1, value=_closure_text(row))
                cell.border = box
                cell.alignment = Alignment(wrap_text=True, vertical="top")
            r += 1
        write_totals("Subtotal", section["totals"], r)
        return r + 2

    for section in schedule["sections"]:
        r = write_section(section, r, section_fill[section["key"]], section_tint[section["key"]])

    write_totals("TOTAL", schedule["totals"], r, strong=True)
    ws.cell(row=r + 1, column=label_col, value="Annual repayments").font = bold
    annual_col = next((i for i, c in enumerate(cols, start=1) if c["key"] == "monthly_repayment"), 2)
    cell = ws.cell(row=r + 1, column=annual_col, value=schedule["totals"]["annual_repayment"])
    cell.number_format = fmt["money"]
    cell.font = bold

    if include_closed:
        r += 4
        ws.cell(row=r, column=1, value="Paid off loans — not included in the totals above").font = Font(bold=True, size=12)
        r += 2
        for section in schedule.get("closed_sections", []):
            r = write_section(section, r, closed_fill, closed_tint, closed=True)

    widths = {"int": 7, "date": 12, "money": 15, "percent": 8, "term": 11, "text": 22, "multiline": 38}
    for i, c in enumerate(cols, start=1):
        ws.column_dimensions[get_column_letter(i)].width = widths[c["kind"]]
    if include_closed:
        ws.column_dimensions[get_column_letter(len(cols) + 1)].width = 20
    ws.page_setup.orientation = "landscape"
    ws.page_setup.fitToWidth = 1
    ws.sheet_properties.pageSetUpPr.fitToPage = True

    out = io.BytesIO()
    wb.save(out)
    return out.getvalue()
