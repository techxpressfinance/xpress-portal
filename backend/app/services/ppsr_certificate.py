"""Read PPSR search certificates into registrations for the PPSR schedule.

A certificate is titled sections of "Label: value" pairs, normally about one
registration: a company with several gets a certificate for each. The labels are
the register's own, so they are read by name: no guessing, and nothing leaves
the server. A PDF's text comes out in the order it was drawn, which can put
three labels before their three values, so it is read by position on the page
instead, as a person would. A scan or photo goes through the portal's OCR
(services/ocr.py).

A certificate says who holds a charge over what, and since when. It does not say
what was borrowed. So a registration either completes a loan already on the
schedule — matched by charge number, then VIN — or starts a new line the desk
adds the amount to. As with the loan sheets (services/loan_sheet_import.py),
nothing here writes, and a doubtful value is raised rather than quietly fixed.

"Organisation identifier" on the desk's sheet is the secured party's ACN, not
the giving-of-notice identifier, and its start date is the registration's. The
first eight digits of a charge number are the day it was registered, which is
what catches a misread number.
"""
from __future__ import annotations

import io
import logging
import re
from datetime import date, datetime
from typing import Any, Optional

import fitz
from PIL import Image
from sqlalchemy.orm import Session

from app.models.lender import Lender
from app.models.lending_history_entry import LendingHistoryEntry
from app.services import contract_registry as registry
from app.services import ocr
from app.services.acn import is_valid_acn
from app.services.commitment_schedule import holder_name
from app.services.loan_sheet_import import lender_keys, match_lender
from app.services.vin import VIN_LENGTH

logger = logging.getLogger(__name__)

MAX_PAGES = 400
# OCR takes seconds a page and the desk is waiting on it.
MAX_SCANNED_PAGES = 12
PPSR_WIDTH = 60  # the columns' width


class CertificateError(ValueError):
    """The file can't be read as a certificate; the message is for the desk."""


# ── Text ─────────────────────────────────────────────────────────────

def _open(content: bytes, ext: str) -> tuple[list[str], list]:
    """Each page's own text, and a way to OCR each page if that isn't enough."""
    if ext != ".pdf":
        return [], [lambda: ocr.ocr_image(Image.open(io.BytesIO(content)), rows=True)]
    doc = fitz.open(stream=content, filetype="pdf")
    if doc.needs_pass:
        raise CertificateError("That PDF is password protected — save a copy without the password and try again")
    if len(doc) > MAX_PAGES:
        raise CertificateError(f"That PDF has {len(doc)} pages — the most that can be read at once is {MAX_PAGES}")
    return [_as_read(p) for p in doc], [lambda p=p: ocr.ocr_page(p, rows=True) for p in doc]


def _as_read(page: fitz.Page) -> str:
    """A page's text row by row, each value beside the label it is printed next to."""
    pieces = []
    for block in page.get_text("dict")["blocks"]:
        for line in block.get("lines", ()):
            text = "".join(s["text"] for s in line["spans"]).strip()
            if text and abs(line["dir"][1]) < 0.01:  # not a watermark across the page
                x0, y0, _, y1 = line["bbox"]
                pieces.append(((y0 + y1) / 2, y1 - y0, x0, text))
    rows: list[list[tuple]] = []
    for piece in sorted(pieces):
        # A label and its value can sit a point or two apart.
        if rows and piece[0] - rows[-1][0][0] <= 0.4 * min(piece[1], rows[-1][0][1]):
            rows[-1].append(piece)
        else:
            rows.append([piece])
    out: list[str] = []
    for row in rows:
        beside = False  # the last piece is a label this row's next piece may answer
        for _, _, _, text in sorted(row, key=lambda p: p[2]):
            if _label(text):
                out.append(text if ":" in text else f"{text}:")
                beside = True
            elif beside:
                out[-1] += f" {text}"
                beside = False
            else:
                out.append(text)
    return "\n".join(out)


def read_certificate(content: bytes, ext: str) -> tuple[list[dict], bool]:
    """The registrations on a certificate, and whether they came from a scan."""
    try:
        pages, scans = _open(content, ext)
        text = "\n".join(pages)
        found = read_registrations(text)
        if found:
            return found, False
        if _is_certificate(text) or sum(len(p.strip()) >= ocr.MIN_TEXT_LENGTH for p in pages) > len(scans) / 2:
            raise _nothing_found(text)
        if len(scans) > MAX_SCANNED_PAGES:
            raise CertificateError(f"That scan has {len(scans)} pages — split it into files of {MAX_SCANNED_PAGES} pages or fewer")
        text = "\n".join(scan() for scan in scans)
    except CertificateError:
        raise
    except Exception as exc:  # fitz, Pillow and the OCR engine each raise their own
        # The type only: these messages can quote the document.
        logger.warning("PPSR certificate could not be read (%s)", type(exc).__name__)
        raise CertificateError("Couldn't read that file. Download the certificate again as a PDF and try that") from exc
    found = read_registrations(text)
    if not found:
        raise _nothing_found(text)
    return found, True


def _is_certificate(text: str) -> bool:
    return bool(re.search(r"search certificate|personal property securit|data contained in the pps", text, re.I))


def _nothing_found(text: str) -> CertificateError:
    if re.search(r"there is no security interest", text, re.I):
        return CertificateError("That certificate shows nothing registered")
    if _is_certificate(text):
        return CertificateError("No registrations were found on that certificate — if it lists any, add them by hand")
    return CertificateError("That doesn't look like a PPSR search certificate")


# ── Labels and values ────────────────────────────────────────────────

_LABELS = {
    "Registration number": "number", "Change number": "change", "Registration kind": "kind",
    "Registration start time": "start", "Registration end time": "end", "Registration state": "state",
    "Serial number": "serial", "Serial number type": "serial_type",
    "Collateral type": "collateral_type", "Collateral class": "collateral_class", "Description": "description",
    "Organisation name": "org_name", "Organisation identifier": "org_id", "Organisation identifier type": "org_id_type",
    "Make": "make", "Model": "model", "Year of manufacture": "year",
}
_FIELD_OF = {k.lower(): v for k, v in _LABELS.items()}
_ANY_LABEL = "|".join(sorted((re.escape(k) for k in _LABELS), key=len, reverse=True))
_SECTION = re.compile(
    r"(?:ppsr )?(search criteria|registration|collateral|grantor|secured party|nevdis|vehicle) details(?: \d+(?: of \d+)?)?:?"
    r"|(result summary|address for service|privacy and terms and conditions|end of search (?:certificate|result)):?", re.I)
_NOT_REGISTRATIONS = ("search criteria", "result summary")
# Printed at the head and foot of every page.
_PAGE_FURNITURE = re.compile(r"--- Page \d+ ---|Page \d+( of \d+)?|This search (certificate )?reflects the data .*", re.I)
# Values that can wrap onto a second line.
_WRAPS = ("description", "collateral_class", "org_name")


def _lines(text: str) -> list[str]:
    # Certificates print dates with soft hyphens (17­12­2013).
    text = re.sub(r"[\u00ad\u2010-\u2015\u2212]", "-", text).replace("\u00a0", " ")
    # Older certificates say "Registration number", newer ones "PPSR Registration number".
    text = re.sub(r"\bPPSR (?=registration (?:number|kind|state|start time|end time)\b)", "", text, flags=re.I)
    # Two columns read as one line: put each label on its own.
    text = re.sub(rf"[ \t]+(?=(?:{_ANY_LABEL})[ \t]*:)", "\n", text, flags=re.I)
    lines = (re.sub(r"\s+", " ", line).strip() for line in text.splitlines())
    return [x for x in lines if x and not _PAGE_FURNITURE.fullmatch(x)]


def _label(line: str) -> Optional[tuple[str, str]]:
    """("registration number", value on the same line or "") if the line is a label."""
    m = re.fullmatch(r"([A-Za-z][A-Za-z /'-]{1,60}?)\s*:\s*(.*)", line)
    if m:
        return m[1].lower(), m[2].strip()
    return (line.lower(), "") if line.lower() in _FIELD_OF else None


def _pairs(text: str) -> list[tuple[str, str, str]]:
    """(section, field, value) in the order printed. A label's value is beside it
    or on the next line; a table prints several labels, then as many values."""
    out: list[tuple[str, str, str]] = []
    section, waiting, values = "", [], []

    def flush() -> None:
        if len(waiting) > 1 and len(values) == len(waiting):
            matched = list(zip(waiting, values))
        else:
            last = " ".join(values) if waiting and _FIELD_OF.get(waiting[-1]) in _WRAPS else (values or [""])[0]
            matched = [(w, "") for w in waiting[:-1]] + [(w, last) for w in waiting[-1:]]
        out.extend((section, _FIELD_OF[name], value) for name, value in matched if name in _FIELD_OF)
        waiting.clear()
        values.clear()

    for line in _lines(text):
        heading = _SECTION.fullmatch(line)
        if heading:
            flush()
            section = next(g for g in heading.groups() if g).lower()
            continue
        label = _label(line)
        if label is None:
            values.append(line)
            continue
        if values or label[1]:
            flush()
        waiting.append(label[0])
        if label[1]:
            values.append(label[1])
    flush()
    return out


def read_registrations(text: str) -> list[dict]:
    """Every registration in a certificate's text, as printed."""
    found: list[dict] = []
    vehicle: dict[str, str] = {}
    current: Optional[dict] = None
    for section, field, value in _pairs(text):
        if section in ("nevdis", "vehicle"):
            if field in ("make", "model", "year") and value and not re.match(r"no data|not stated|-+$", value, re.I) \
                    and (field != "year" or re.fullmatch(r"\d{4}", value)):
                vehicle.setdefault(field, value)
            continue
        if field == "number" and section not in _NOT_REGISTRATIONS:
            current = {"number": value, "serials": [], "parties": [], "grantors": []}
            found.append(current)
            continue
        if current is None or section in _NOT_REGISTRATIONS or not value:
            continue
        if field == "serial":
            current["serials"].append({"value": value, "type": None})
        elif field == "serial_type":
            if current["serials"]:
                current["serials"][-1]["type"] = value
        elif field.startswith("org_"):
            parties = {"secured party": current["parties"], "grantor": current["grantors"]}.get(section)
            if parties is None:
                continue
            if not parties or field in parties[-1]:
                parties.append({})
            parties[-1][field] = re.sub(r"\s*\((not )?verified[^)]*\)$", "", value, flags=re.I)
        else:
            current.setdefault(field, value)
    out: dict[str, dict] = {}
    for n, reg in enumerate(found):
        reg["vehicle"] = vehicle
        digits = re.sub(r"\s", "", reg["number"])
        # A registration carried over a page is printed twice.
        first = out.setdefault(digits or f"?{n}", reg)
        if first is not reg:
            for k, v in reg.items():
                if v and not first.get(k):
                    first[k] = v
    return list(out.values())


# ── A registration as a schedule line ────────────────────────────────

def _day(value: Optional[str]) -> Optional[date]:
    m = re.match(r"(\d{1,2})[-/. ](\d{1,2}|[A-Za-z]{3,9})[-/. ](\d{4})", value or "")
    if not m:
        return None
    for fmt in ("%d %m %Y", "%d %b %Y", "%d %B %Y"):
        try:
            return datetime.strptime(" ".join(m.groups()), fmt).date()
        except ValueError:
            continue
    return None


def _all_assets(reg: dict) -> bool:
    return bool(re.search(r"all\s*(pap|present and after)", reg.get("collateral_class", ""), re.I))


def as_line(reg: dict, key: str, row: int, source: str) -> dict:
    """The registration in the schedule's fields, with what the desk should check."""
    issues: list[dict] = []

    def issue(text: str, field: Optional[str] = None, value: Any = None) -> None:
        issues.append({"text": text, "field": field, "value": value})

    include = True
    number = re.sub(r"\s", "", reg["number"])
    start, end = _day(reg.get("start")), _day(reg.get("end"))
    if not re.fullmatch(r"\d{15}", number):
        issue(f"Charge number reads “{number or 'blank'}” — it should be 15 digits", "ppsr_charge_number")
        include = False
    elif start and number[:8] != f"{start:%Y%m%d}":
        issue(f"Charge number should begin {start:%Y%m%d}, the day it was registered — check both against the certificate", "ppsr_charge_number")
        include = False
    if reg.get("start") and not start:
        issue(f"Registration start reads “{reg['start']}” — left blank", "start_date")

    change = re.sub(r"\s", "", reg.get("change", ""))
    if not change.isdigit():
        issue(f"Change number reads “{change or 'blank'}” — check it", "ppsr_change_number")

    party = reg["parties"][0] if reg["parties"] else {}
    acn = re.sub(r"\s", "", party.get("org_id", ""))
    if acn and not is_valid_acn(acn) and party.get("org_id_type", "ACN").upper() == "ACN":
        issue(f"Lender ACN “{acn}” isn't a valid ACN — check it", "ppsr_organisation_identifier")
    if len(reg["parties"]) > 1:
        issue("Secured to several parties: " + ", ".join(p.get("org_name", "unnamed") for p in reg["parties"])
              + " — the first is used", "lender_name")
    if not party.get("org_name"):
        issue("No lender could be read", "lender_name")

    vins, serials = [], []
    for s in reg["serials"]:
        value = re.sub(r"\s", "", s["value"]).upper()
        if (s["type"] or "VIN").upper() != "VIN":
            serials.append(s["value"])
        elif value not in vins:
            vins.append(value)
    for vin in vins:
        if len(vin) != VIN_LENGTH:
            issue(f"VIN {vin} has {len(vin)} characters, not {VIN_LENGTH}", "vin")
        elif re.search(r"[IOQ]", vin):
            fixed = vin.translate(str.maketrans("IOQ", "100"))
            issue(f"VIN {vin} has an I, O or Q, which VINs never use — likely misread", "vin",
                  "\n".join(fixed if v == vin else v for v in vins))
    if serials:
        issue("Has a serial number — add to the asset notes whether it was a private sale or dealer", "identifier_notes")

    vehicle = " ".join(reg["vehicle"][k] for k in ("year", "make", "model") if reg["vehicle"].get(k)) if vins else ""
    asset = vehicle or reg.get("description") or ""
    if _all_assets(reg):
        issue("A charge over everything the client owns, not one asset", "asset_description")
        asset = asset or "All present and after-acquired property"

    state = reg.get("state", "Current")
    if not re.match(r"current|registered", state, re.I):
        issue(f"The certificate lists this registration as {state.lower()}")
        include = False
    elif end and end < date.today():
        issue(f"This registration ended on {end:%d/%m/%Y}")
        include = False

    notes = [f"{source}: registered {start:%d/%m/%Y}" if start else source]
    if reg.get("end"):
        notes.append(f"PPSR registration ends {end:%d/%m/%Y}" if end else f"PPSR registration end: {reg['end']}")
    return {
        "key": key, "row": row, "include": include,
        "ppsr_charge_number": number[:PPSR_WIDTH] or None,
        "ppsr_change_number": change[:PPSR_WIDTH] or None,
        "ppsr_organisation_identifier": acn[:PPSR_WIDTH] or None,
        "lender_name": party.get("org_name", "")[:200],
        "start_date": start.isoformat() if start else None,
        "registration_end": end.isoformat() if end else None,
        "vin": "\n".join(vins) or None,
        "serial_numbers": "\n".join(serials)[:4000] or None,
        "asset_description": asset[:2000] or None,
        "collateral": " · ".join(reg[k] for k in ("collateral_type", "collateral_class") if reg.get(k)) or None,
        "notes": "\n".join(notes),
        "line_id": None, "match": None, "issues": issues, "_grantors": reg["grantors"],
    }


# ── Against the portal ───────────────────────────────────────────────

def _same_deal(line: dict, entry: LendingHistoryEntry) -> bool:
    """The client's loan from the same lender, registered within a fortnight of
    settling, that carries nothing to match on."""
    if entry.closure_status or entry.vin or entry.ppsr_charge_number or not entry.start_date or not line["start_date"]:
        return False
    return abs((date.fromisoformat(line["start_date"]) - entry.start_date).days) <= 14 \
        and bool(lender_keys(line["lender_name"]) & lender_keys(entry.lender_name))


def _someone_else(grantors: list[dict], holder) -> Optional[str]:
    """Who the charge is against, if every company named is plainly not this client."""
    ours = {re.sub(r"\D", "", n or "") for n in (getattr(holder, "acn", None), getattr(holder, "abn", None))} - {""}
    ours |= {n[2:] for n in ours if len(n) == 11}  # a company's ABN ends in its ACN
    theirs = [(re.sub(r"\D", "", g.get("org_id", "")), g) for g in grantors]
    if not ours or not theirs or any(not n or n in ours or n[2:] in ours for n, _ in theirs):
        return None
    return ", ".join(f"{g.get('org_name') or 'a company'} ({g.get('org_id_type') or 'no.'} {n})" for n, g in theirs)


SOLD_OFF = "same VIN, since sold off that loan"


def _loan_for(line: dict, charge: set[str], vins: set[str],
              loans: list[LendingHistoryEntry]) -> tuple[Optional[LendingHistoryEntry], str]:
    """The client's loan this registration belongs to, by the surest sign there is."""
    for e in loans:
        if charge & registry.ppsr_of(e.ppsr_charge_number):
            return e, "same charge number"
    for e in loans:
        if vins & registry.vins_of(e.vin):
            return e, "same VIN"
    for e in loans:
        if {f"VIN {v}" for v in vins} & registry.struck_off(e):
            return e, SOLD_OFF
    for e in loans:
        if _same_deal(line, e):
            return e, "same lender, settled around then"
    return None, ""


def annotate(db: Session, lines: list[dict], holder, tenant_id: str) -> list[dict]:
    """Find the loan each registration belongs to, and match lender names to the
    book. One with no loan starts unticked: it needs an amount. Issues about the
    loan it matched are filed under "line_id", as they go if another is chosen."""
    book = [n for (n,) in db.query(Lender.name).filter(Lender.tenant_id == tenant_id)]
    entries = db.query(LendingHistoryEntry).filter(LendingHistoryEntry.tenant_id == tenant_id).all()
    # Running loans first, so a refinanced asset lands on the loan that has it now.
    entries.sort(key=lambda e: bool(e.closure_status))
    here = [e for e in entries if holder.id in (e.contact_id, e.organization_id)]
    for line in lines:
        charge, vins = registry.ppsr_of(line["ppsr_charge_number"]), registry.vins_of(line["vin"])
        entry, why = _loan_for(line, charge, vins, here)
        other_client = _someone_else(line.pop("_grantors"), holder)
        if other_client:
            line["issues"].insert(0, {"text": f"This charge is against {other_client}, not {holder_name(holder)}", "field": None, "value": None})
        for other in entries:
            if other in here or other.closure_status:
                continue
            if charge & registry.ppsr_of(other.ppsr_charge_number) or vins & registry.vins_of(other.vin):
                line["issues"].append({"text": f"Also on {registry.holder_label(other)}'s running {other.lender_name} loan",
                                       "field": None, "value": None})
                line["include"] = False
        if entry is None:
            match_lender(line, book)
            line["include"] = False
            if line["registration_end"]:
                line["issues"].append({"text": "The end date is left blank, as the registration can outlast the loan",
                                       "field": "end_date", "value": line["registration_end"]})
            continue
        line["line_id"], line["match"] = entry.id, why
        held = registry.ppsr_of(entry.ppsr_charge_number)
        if entry.closure_status:
            line["include"] = False
            line["issues"].append({"text": "That loan is closed", "field": "line_id", "value": None})
        elif why == SOLD_OFF:
            line["include"] = False
            line["issues"].append({"text": "That asset was struck off the loan, so its charge shouldn't be needed", "field": "line_id", "value": None})
        elif why.startswith("same lender"):
            line["include"] = False
            line["issues"].append({"text": "Matched on lender and date only — tick it if this is the right loan", "field": "line_id", "value": None})
        elif held and not charge & held:
            line["include"] = False
            line["issues"].append({"text": f"That loan already has charge {entry.ppsr_charge_number} — ticking this adds a second",
                                   "field": "line_id", "value": None})
        elif charge & held and entry.ppsr_change_number and entry.ppsr_change_number != line["ppsr_change_number"]:
            line["issues"].append({"text": f"The loan has change number {entry.ppsr_change_number}; it will be updated", "field": "line_id", "value": None})
        if other_client:
            line["include"] = False
    return lines


def _joined(held: Optional[str], new: Optional[str], label: str) -> Optional[str]:
    parts = [p.strip() for p in (held or "").split(",") if p.strip()]
    if new and new not in parts:
        parts.append(new)
    text = ", ".join(parts)
    if len(text) > PPSR_WIDTH:
        raise ValueError(f"There is no room for another {label} on that loan")
    return text or None


def fill(entry: LendingHistoryEntry, values: dict) -> bool:
    """Put a registration on a loan already on the schedule: its PPSR numbers,
    and the VIN and asset where the loan has none. The loan's lender, dates and
    figures are never touched. True if anything changed."""
    fields = ("ppsr_charge_number", "ppsr_change_number", "ppsr_organisation_identifier", "vin", "asset_description")
    before = [getattr(entry, f) for f in fields]
    charge = (values.get("ppsr_charge_number") or "").strip() or None
    if not charge:
        raise ValueError("Enter the charge number")
    change = (values.get("ppsr_change_number") or "").strip() or None
    if registry.ppsr_of(entry.ppsr_charge_number) == registry.ppsr_of(charge):
        entry.ppsr_change_number = change or entry.ppsr_change_number  # amended since
    elif not registry.ppsr_of(charge) <= registry.ppsr_of(entry.ppsr_charge_number):
        entry.ppsr_charge_number = _joined(entry.ppsr_charge_number, charge, "charge number")
        entry.ppsr_change_number = _joined(entry.ppsr_change_number, change, "change number")
    entry.ppsr_organisation_identifier = _joined(
        entry.ppsr_organisation_identifier, (values.get("ppsr_organisation_identifier") or "").strip(), "organisation identifier")
    if not registry.asset_ids_of(values.get("vin"), None) & registry.struck_off(entry):
        entry.vin = entry.vin or values.get("vin")
    entry.asset_description = entry.asset_description or values.get("asset_description")
    return before != [getattr(entry, f) for f in fields]
