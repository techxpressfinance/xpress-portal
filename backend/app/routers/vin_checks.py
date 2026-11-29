"""Is this VIN on file anywhere else? Staff only — see services/vin_lookup.py."""
from __future__ import annotations

from typing import Literal, Optional

from fastapi import APIRouter, Depends, HTTPException, Query, status
from sqlalchemy.orm import Session

from app.database import get_db
from app.middleware.auth import require_role
from app.models.loan_application import LoanApplication
from app.models.user import User
from app.services import vin_lookup
from app.services.access_control import check_application_access
from app.services.tenant_scope import get_tenant_id

router = APIRouter(prefix="/api", tags=["vin-checks"])


@router.get("/vin-check")
def check_vin(
    vin: str = Query(..., min_length=1, max_length=60),
    application_id: Optional[str] = Query(None, max_length=36),
    exclude_kind: Optional[Literal["application", "tax_invoice", "arrears", "commitment"]] = None,
    exclude_id: Optional[str] = Query(None, max_length=36),
    db: Session = Depends(get_db),
    _current_user: User = Depends(require_role("admin", "broker")),
    tenant_id: str = Depends(get_tenant_id),
):
    """Records already carrying this VIN — other than ``application_id``'s own
    deal and the record ``exclude_kind``/``exclude_id`` being edited."""
    return {
        "vin": vin_lookup.normalise(vin),
        "matches": vin_lookup.find(db, tenant_id, vin, application_id=application_id,
                                   exclude_kind=exclude_kind, exclude_id=exclude_id),
    }


@router.get("/applications/{app_id}/vin-matches")
def application_vin_matches(
    app_id: str,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_role("admin", "broker")),
    tenant_id: str = Depends(get_tenant_id),
):
    """Each VIN on this application that is also on file somewhere else."""
    app = db.query(LoanApplication).filter(
        LoanApplication.id == app_id, LoanApplication.tenant_id == tenant_id, LoanApplication.deleted_at.is_(None),
    ).first()
    if not app:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Application not found")
    check_application_access(app, current_user, db=db)
    return vin_lookup.for_application(db, app)
