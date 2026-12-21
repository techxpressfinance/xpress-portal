"""Org charts — a loan's structure, a person's guarantees, an entity's
guarantors. Staff only (services/org_chart.py)."""
from __future__ import annotations

import re

from fastapi import APIRouter, Depends, HTTPException, Query, Response
from sqlalchemy.orm import Session

from app.database import get_db
from app.middleware.auth import require_role
from app.models.contact import Contact, Organization
from app.models.loan_application import LoanApplication
from app.models.user import User
from app.services import org_chart
from app.services.access_control import check_application_access
from app.services.activity_log import log_activity
from app.services.tenant_scope import get_tenant_id

router = APIRouter(prefix="/api", tags=["org-charts"])


def _contact(db: Session, contact_id: str, tenant_id: str) -> Contact:
    contact = db.query(Contact).filter(Contact.id == contact_id, Contact.tenant_id == tenant_id).first()
    if not contact:
        raise HTTPException(status_code=404, detail="Contact not found")
    return contact


@router.get("/applications/{app_id}/structure")
def application_structure(
    app_id: str,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_role("admin", "broker")),
    tenant_id: str = Depends(get_tenant_id),
):
    """The loan's borrower and guarantors, as a tree."""
    app = db.query(LoanApplication).filter(
        LoanApplication.id == app_id, LoanApplication.tenant_id == tenant_id, LoanApplication.deleted_at.is_(None)
    ).first()
    if not app:
        raise HTTPException(status_code=404, detail="Application not found")
    check_application_access(app, current_user, db=db)
    return org_chart.application_structure(db, app)


@router.get("/contacts/{contact_id}/guarantee-exposure")
def guarantee_exposure(
    contact_id: str,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_role("admin", "broker")),
    tenant_id: str = Depends(get_tenant_id),
):
    """The entities a person is linked to and the loans they guarantee."""
    return org_chart.guarantee_exposure(db, _contact(db, contact_id, tenant_id))


@router.get("/contacts/{contact_id}/guarantee-exposure/xlsx")
def guarantee_exposure_xlsx(
    contact_id: str,
    stages: str = Query("active", max_length=40),
    include_party: bool = Query(False),
    db: Session = Depends(get_db),
    current_user: User = Depends(require_role("admin", "broker")),
    tenant_id: str = Depends(get_tenant_id),
):
    contact = _contact(db, contact_id, tenant_id)
    buckets = [b for b in stages.split(",") if b in org_chart.BUCKETS] or ["active"]
    exposure = org_chart.guarantee_exposure(db, contact)
    content = org_chart.exposure_xlsx(exposure, buckets, include_party)
    log_activity(db, current_user.id, "guarantee_exposure_downloaded", "contact", contact.id,
                 {"format": "xlsx", "stages": buckets, "include_party": include_party}, tenant_id=tenant_id)
    db.commit()
    safe = re.sub(r"[^\w\s-]", "", exposure["person"]["name"]).strip().replace(" ", "-") or "person"
    return Response(
        content=content,
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={"Content-Disposition": f'attachment; filename="Guarantees-{safe}.xlsx"'},
    )


@router.get("/organizations/{org_id}/guarantors")
def entity_guarantors(
    org_id: str,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_role("admin", "broker")),
    tenant_id: str = Depends(get_tenant_id),
):
    """The people guaranteeing this entity's loans, or signing for it as a guarantor."""
    org = db.query(Organization).filter(Organization.id == org_id, Organization.tenant_id == tenant_id).first()
    if not org:
        raise HTTPException(status_code=404, detail="Entity not found")
    return org_chart.entity_guarantors(db, org)
