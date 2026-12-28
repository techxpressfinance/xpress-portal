"""Where else a VIN is on file in the tenant.

A VIN can sit in four places: an application's asset details (encrypted, read
through services/search_cache), a tax invoice, an arrears record, and a
commitment schedule line. The desk is warned when a VIN being entered — or on
a file being looked at — is already on any of them, other than records of the
same deal.

Staff only: a match names another borrower, so this never reaches clients or
referrers.
"""
from __future__ import annotations

from typing import Optional

from sqlalchemy.orm import Session

from app.models.arrears import ArrearsRecord
from app.models.contact import Contact, Organization
from app.models.lending_history_entry import LendingHistoryEntry
from app.models.lending_asset_release import LendingAssetRelease
from app.models.loan_application import APPLICANT_TYPE_COMPANY, LoanApplication
from app.models.tax_invoice import TaxInvoice
from app.services import contract_registry
from app.services.search_cache import get_application_vins

KINDS = ("application", "tax_invoice", "arrears", "commitment")


def normalise(vin: Optional[str]) -> str:
    return "".join((vin or "").split()).upper()


def _app_label(fields: dict) -> str:
    if fields.get("applicant_type") == APPLICANT_TYPE_COMPANY and fields.get("business_name"):
        return fields["business_name"]
    return fields.get("applicant_name") or fields.get("business_name") or "Application"


def _holder(db: Session, contact_id: Optional[str], organization_id: Optional[str]) -> tuple[str, Optional[str]]:
    if organization_id:
        org = db.get(Organization, organization_id)
        return (org.name if org else "Entity"), f"/admin/companies/{organization_id}"
    if contact_id:
        c = db.get(Contact, contact_id)
        name = " ".join(p for p in [c.first_name, c.last_name] if p) if c else ""
        return (name or "Contact"), f"/admin/contacts/{contact_id}"
    return "—", None


def find(
    db: Session,
    tenant_id: str,
    vin: Optional[str],
    *,
    application_id: Optional[str] = None,
    exclude_kind: Optional[str] = None,
    exclude_id: Optional[str] = None,
) -> list[dict]:
    """Every record carrying this VIN. ``application_id`` is the deal being
    worked on: it and its own tax invoice / arrears / schedule line are not
    "elsewhere". ``exclude_kind``/``exclude_id`` leave out the record itself."""
    vin = normalise(vin)
    # Nothing a VIN or chassis number contains can break the LIKE below.
    if not vin or any(c in vin for c in "%_\\"):
        return []
    same_deal = {application_id} if application_id else set()
    # VINs are letters and digits only, so this is a safe LIKE prefilter; the
    # exact match is checked on the normalised value below.
    like = f"%{vin}%"
    out: list[dict] = []

    def skip(kind: str, rid: str, app_id: Optional[str]) -> bool:
        return (kind == exclude_kind and rid == exclude_id) or (app_id is not None and app_id in same_deal)

    names: dict[str, str] = {}
    for app_id, fields in get_application_vins(db, tenant_id).items():
        names[app_id] = _app_label(fields)
        if vin in fields["vins"] and not skip("application", app_id, app_id):
            out.append({
                "kind": "application", "id": app_id, "application_id": app_id,
                "name": names[app_id], "detail": f"Application · {(fields.get('status') or '').replace('_', ' ')}",
                "href": f"/admin/applications/{app_id}",
            })

    for inv in db.query(TaxInvoice).filter(TaxInvoice.tenant_id == tenant_id, TaxInvoice.asset_vin.ilike(like)).all():
        if normalise(inv.asset_vin) != vin or skip("tax_invoice", inv.id, inv.application_id):
            continue
        status = inv.status.value if hasattr(inv.status, "value") else inv.status
        out.append({
            "kind": "tax_invoice", "id": inv.id, "application_id": inv.application_id,
            "name": names.get(inv.application_id) or "Application",
            "detail": f"Tax invoice · {status}", "href": f"/admin/applications/{inv.application_id}",
        })

    for rec in db.query(ArrearsRecord).filter(ArrearsRecord.tenant_id == tenant_id, ArrearsRecord.vin.ilike(like)).all():
        if normalise(rec.vin) != vin or skip("arrears", rec.id, rec.application_id):
            continue
        name, href = _holder(db, rec.contact_id, rec.organization_id)
        out.append({
            "kind": "arrears", "id": rec.id, "application_id": rec.application_id, "name": name,
            "detail": f"Arrears · {rec.lender_name}{' · resolved' if rec.resolved else ''}", "href": href,
        })

    lines = db.query(LendingHistoryEntry).filter(
        LendingHistoryEntry.tenant_id == tenant_id, LendingHistoryEntry.vin.ilike(like),
    ).all()
    for line in lines:
        if vin not in contract_registry.vins_of(line.vin) or skip("commitment", line.id, line.application_id):
            continue
        name, href = _holder(db, line.contact_id, line.organization_id)
        closed = contract_registry.CLOSURE_STATUSES.get(line.closure_status or "", "")
        out.append({
            "kind": "commitment", "id": line.id, "application_id": line.application_id, "name": name,
            "detail": f"Commitment schedule · {line.lender_name}{f' · {closed.lower()}' if closed else ''}",
            "href": href,
        })

    # Sold off a loan that carries on: no longer on it, but still its history.
    for rel in db.query(LendingAssetRelease).filter(
        LendingAssetRelease.tenant_id == tenant_id, LendingAssetRelease.kind == "vin", LendingAssetRelease.identifier.ilike(like),
    ).all():
        line = rel.entry
        if normalise(rel.identifier) != vin or skip("commitment", line.id, line.application_id):
            continue
        name, href = _holder(db, line.contact_id, line.organization_id)
        out.append({
            "kind": "commitment", "id": line.id, "application_id": line.application_id, "name": name,
            "detail": f"Commitment schedule · {line.lender_name} · {rel.outcome} {rel.released_on.strftime('%d/%m/%Y')}",
            "href": href,
        })
    return out


def for_application(db: Session, app: LoanApplication) -> list[dict]:
    """Each VIN on this application with the other records carrying it."""
    fields = get_application_vins(db, app.tenant_id).get(app.id)
    vins = sorted(fields["vins"]) if fields else []
    return [
        {"vin": v, "matches": matches}
        for v in vins
        if (matches := find(db, app.tenant_id, v, application_id=app.id))
    ]
