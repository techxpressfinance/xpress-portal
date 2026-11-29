"""Client alerts, read and written through the file they are raised on.

The file decides whose alert it is (services/client_alerts.py) — the entity on
a company application, else the client — so an alert raised on one borrower's
file never shows on another's that happens to share an owner account.
"""
from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import BaseModel
from sqlalchemy.orm import Session

from app.database import get_db
from app.middleware.auth import require_role
from app.models.client_alert import ClientAlert
from app.models.loan_application import LoanApplication
from app.models.user import User
from app.services import client_alerts as svc
from app.services.access_control import check_application_access
from app.services.activity_log import log_activity
from app.services.tenant_scope import get_tenant_id

router = APIRouter(prefix="/api/applications", tags=["client-alerts"])


class ClientAlertCreate(BaseModel):
    content: str
    is_high_priority: bool = False


def _alert_out(alert: ClientAlert) -> dict:
    return {
        "id": alert.id,
        "client_id": alert.client_id,
        "organization_id": alert.organization_id,
        "contact_id": alert.contact_id,
        "application_id": alert.application_id,
        "author_id": alert.author_id,
        "author_name": alert.author.full_name if alert.author else None,
        "author_role": alert.author.role.value if alert.author else None,
        "content": alert.content,
        "is_high_priority": alert.is_high_priority,
        "created_at": alert.created_at,
    }


def _application(db: Session, app_id: str, tenant_id: str, user: User) -> LoanApplication:
    app = db.query(LoanApplication).filter(
        LoanApplication.id == app_id, LoanApplication.tenant_id == tenant_id, LoanApplication.deleted_at.is_(None),
    ).first()
    if not app:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Application not found")
    check_application_access(app, user, db=db)
    return app


@router.get("/{app_id}/alerts")
def list_alerts(
    app_id: str,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_role("admin", "broker")),
    tenant_id: str = Depends(get_tenant_id),
):
    app = _application(db, app_id, tenant_id, current_user)
    return [_alert_out(a) for a in svc.alerts_for(db, app).order_by(ClientAlert.created_at.asc()).all()]


@router.post("/{app_id}/alerts", status_code=status.HTTP_201_CREATED)
def create_alert(
    app_id: str,
    data: ClientAlertCreate,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_role("admin", "broker")),
    tenant_id: str = Depends(get_tenant_id),
):
    if not data.content.strip():
        raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail="Content required")
    app = _application(db, app_id, tenant_id, current_user)
    alert = svc.new_alert(db, app, author_id=current_user.id, content=data.content.strip(),
                          is_high_priority=data.is_high_priority)
    db.add(alert)
    db.flush()
    column, subject_id = svc.subject_for(db, app)
    log_activity(db, current_user.id, "alert_created", "client_alert", alert.id,
                 {"application_id": app.id, column: subject_id}, tenant_id=tenant_id)
    db.commit()
    db.refresh(alert)
    return _alert_out(alert)


@router.delete("/{app_id}/alerts/{alert_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_alert(
    app_id: str,
    alert_id: str,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_role("admin", "broker")),
    tenant_id: str = Depends(get_tenant_id),
):
    app = _application(db, app_id, tenant_id, current_user)
    alert = svc.alerts_for(db, app).filter(ClientAlert.id == alert_id).first()
    if not alert:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Alert not found")
    log_activity(db, current_user.id, "alert_deleted", "client_alert", alert_id,
                 {"application_id": app.id}, tenant_id=tenant_id)
    db.delete(alert)
    db.commit()
