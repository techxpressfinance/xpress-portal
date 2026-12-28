from __future__ import annotations

import json
from datetime import datetime, timezone

from fastapi import APIRouter, Depends, HTTPException, status
from sqlalchemy import func
from sqlalchemy.orm import Session

from app.database import get_db
from app.middleware.auth import get_current_user, require_role
from app.models.loan_application import LoanApplication
from app.models.quote_sheet import QuoteOption, QuoteSheet, QuoteSheetStatus, QuoteSheetType
from app.models.user import User, UserRole
from app.services.access_control import check_application_access
from app.services.lender_pricing import apply_lender_pricing
from app.services.quote_activity import log_quote, log_quote_edit, sheet_label, snapshot_sheet
from app.services.quote_display import serialize_quote_sheet_for_client
from app.services.quote_serializers import serialize_quote_option as _serialize_option, serialize_quote_sheet as _serialize
from app.schemas.quote_sheet import (
    QuoteOptionCreate,
    QuoteOptionUpdate,
    QuoteSheetCreate,
    QuoteSheetUpdate,
)
from app.services.tenant_scope import get_tenant_id

router = APIRouter(prefix="/api/applications/{app_id}/quote-sheets", tags=["quote-sheets"])


def _get_application(db: Session, app_id: str, tenant_id: str) -> LoanApplication:
    app = db.query(LoanApplication).filter(LoanApplication.id == app_id, LoanApplication.tenant_id == tenant_id, LoanApplication.deleted_at.is_(None)).first()
    if not app:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Application not found")
    return app


def _get_sheet(db: Session, app_id: str, sheet_id: str) -> QuoteSheet:
    sheet = (
        db.query(QuoteSheet)
        .filter(QuoteSheet.id == sheet_id, QuoteSheet.application_id == app_id)
        .first()
    )
    if not sheet:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Quote sheet not found")
    return sheet


def _outside_the_desk(user: User) -> bool:
    """Clients, and referrers on the files credited to them: they see the quotes
    sent to the client, as the client sees them. Drafts, lender pricing and the
    desk's working are staff only."""
    return user.role in (UserRole.client, UserRole.referrer)


def _require_draft(sheet: QuoteSheet) -> None:
    if sheet.status != QuoteSheetStatus.draft:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Cannot modify a sent quote sheet",
        )


def _sync_lender_pricing(db: Session, sheet: QuoteSheet, raw_params: str | None, lender_id: str | None, tenant_id: str) -> None:
    """Validate and mirror a lender pricing sheet's figures onto its columns.

    Client quotes pass straight through — none of this applies to them."""
    if sheet.sheet_type != QuoteSheetType.lender_pricing:
        return
    try:
        params = json.loads(raw_params) if raw_params else {}
    except (TypeError, ValueError):
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Lender pricing parameters are not valid JSON")
    if not isinstance(params, dict):
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Lender pricing parameters are not valid JSON")
    apply_lender_pricing(db, sheet, params, lender_id, tenant_id)


def _next_version(db: Session, app_id: str) -> int:
    max_ver = (
        db.query(func.max(QuoteSheet.version))
        .filter(QuoteSheet.application_id == app_id)
        .scalar()
    )
    return (max_ver or 0) + 1


# ── List ──────────────────────────────────────────────────────────────

@router.get("")
def list_quote_sheets(
    app_id: str,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
    tenant_id: str = Depends(get_tenant_id),
):
    app = _get_application(db, app_id, tenant_id)
    check_application_access(app, current_user, db=db)
    query = db.query(QuoteSheet).filter(QuoteSheet.application_id == app_id)

    if _outside_the_desk(current_user):
        query = query.filter(
            QuoteSheet.status == QuoteSheetStatus.sent,
            QuoteSheet.sheet_type == QuoteSheetType.client_quote,
        )

    sheets = query.order_by(QuoteSheet.version.desc()).all()
    if _outside_the_desk(current_user):
        return [serialize_quote_sheet_for_client(s) for s in sheets]
    return [_serialize(s) for s in sheets]


# ── Create ────────────────────────────────────────────────────────────

@router.post("", status_code=status.HTTP_201_CREATED)
def create_quote_sheet(
    app_id: str,
    data: QuoteSheetCreate,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_role("admin", "broker")),
    tenant_id: str = Depends(get_tenant_id),
):
    app = _get_application(db, app_id, tenant_id)
    check_application_access(app, current_user, db=db)

    sheet = QuoteSheet(
        application_id=app_id,
        version=_next_version(db, app_id),
        title=data.title,
        sheet_type=QuoteSheetType(data.sheet_type),
        broker_notes=data.broker_notes,
        input_parameters=data.input_parameters,
        created_by_id=current_user.id,
        tenant_id=tenant_id,
    )
    _sync_lender_pricing(db, sheet, data.input_parameters, data.lender_id, tenant_id)
    db.add(sheet)
    db.flush()

    for opt_data in data.options:
        opt = QuoteOption(
            quote_sheet_id=sheet.id,
            **opt_data.model_dump(),
        )
        db.add(opt)

    log_quote(db, current_user.id, "quote_sheet_created", sheet, tenant_id)
    db.commit()
    db.refresh(sheet)
    return _serialize(sheet)


# ── Get One ───────────────────────────────────────────────────────────

@router.get("/{sheet_id}")
def get_quote_sheet(
    app_id: str,
    sheet_id: str,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
    tenant_id: str = Depends(get_tenant_id),
):
    app = _get_application(db, app_id, tenant_id)
    check_application_access(app, current_user, db=db)
    sheet = _get_sheet(db, app_id, sheet_id)

    if _outside_the_desk(current_user) and (
        sheet.status != QuoteSheetStatus.sent or sheet.sheet_type != QuoteSheetType.client_quote
    ):
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Quote sheet not found")

    if _outside_the_desk(current_user):
        return serialize_quote_sheet_for_client(sheet)
    return _serialize(sheet)


# ── Update ────────────────────────────────────────────────────────────

@router.patch("/{sheet_id}")
def update_quote_sheet(
    app_id: str,
    sheet_id: str,
    data: QuoteSheetUpdate,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_role("admin", "broker")),
    tenant_id: str = Depends(get_tenant_id),
):
    app = _get_application(db, app_id, tenant_id)
    check_application_access(app, current_user, db=db)
    sheet = _get_sheet(db, app_id, sheet_id)
    _require_draft(sheet)

    update_data = data.model_dump(exclude_unset=True)
    before = snapshot_sheet(sheet)

    if "status" in update_data:
        try:
            new_status = QuoteSheetStatus(update_data["status"])
        except ValueError:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=f"Invalid status: {update_data['status']}",
            )
        update_data["status"] = new_status
        if new_status == QuoteSheetStatus.sent:
            update_data["sent_at"] = datetime.now(timezone.utc)

    update_data.pop("options", None)
    if data.options is not None:
        sheet.options = [QuoteOption(**opt.model_dump()) for opt in data.options]

    lender_id = update_data.pop("lender_id", sheet.lender_id)
    for field, value in update_data.items():
        setattr(sheet, field, value)
    # Re-derive from whatever the parameters now say — a PATCH that only touches
    # the title must not leave stale figures behind either.
    if sheet.sheet_type == QuoteSheetType.lender_pricing:
        _sync_lender_pricing(db, sheet, sheet.input_parameters, lender_id, tenant_id)

    log_quote_edit(db, current_user.id, sheet, before, tenant_id)
    if sheet.status == QuoteSheetStatus.sent:  # only drafts get this far
        log_quote(db, current_user.id, "quote_sheet_sent", sheet, tenant_id)
    db.commit()
    db.refresh(sheet)
    return _serialize(sheet)


# ── Delete ────────────────────────────────────────────────────────────

@router.delete("/{sheet_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_quote_sheet(
    app_id: str,
    sheet_id: str,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_role("admin", "broker")),
    tenant_id: str = Depends(get_tenant_id),
):
    app = _get_application(db, app_id, tenant_id)
    check_application_access(app, current_user, db=db)
    sheet = _get_sheet(db, app_id, sheet_id)
    _require_draft(sheet)
    log_quote(db, current_user.id, "quote_sheet_deleted", sheet, tenant_id)
    db.delete(sheet)
    db.commit()


# ── Duplicate ─────────────────────────────────────────────────────────

@router.post("/{sheet_id}/duplicate", status_code=status.HTTP_201_CREATED)
def duplicate_quote_sheet(
    app_id: str,
    sheet_id: str,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_role("admin", "broker")),
    tenant_id: str = Depends(get_tenant_id),
):
    app = _get_application(db, app_id, tenant_id)
    check_application_access(app, current_user, db=db)
    source = _get_sheet(db, app_id, sheet_id)

    new_sheet = QuoteSheet(
        application_id=app_id,
        version=_next_version(db, app_id),
        title=source.title,
        sheet_type=source.sheet_type,
        broker_notes=source.broker_notes,
        input_parameters=source.input_parameters,
        created_by_id=current_user.id,
        tenant_id=tenant_id,
    )
    db.add(new_sheet)
    db.flush()

    for opt in source.options:
        new_opt = QuoteOption(
            quote_sheet_id=new_sheet.id,
            lender_index=opt.lender_index,
            sort_order=opt.sort_order,
            is_recommended=opt.is_recommended,
            lender_name=opt.lender_name,
            lender_product=opt.lender_product,
            purchase_price=opt.purchase_price,
            deposit=opt.deposit,
            loan_amount=opt.loan_amount,
            loan_term_months=opt.loan_term_months,
            balloon_residual=opt.balloon_residual,
            interest_rate=opt.interest_rate,
            comparison_rate=opt.comparison_rate,
            client_interest_rate=opt.client_interest_rate,
            establishment_fee=opt.establishment_fee,
            monthly_account_fee=opt.monthly_account_fee,
            application_fee=opt.application_fee,
            brokerage=opt.brokerage,
            repayment_monthly=opt.repayment_monthly,
            repayment_fortnightly=opt.repayment_fortnightly,
            repayment_weekly=opt.repayment_weekly,
            total_repayments=opt.total_repayments,
            total_interest=opt.total_interest,
            total_fees=opt.total_fees,
            features=opt.features,
            notes=opt.notes,
        )
        db.add(new_opt)

    log_quote(db, current_user.id, "quote_sheet_duplicated", new_sheet, tenant_id, copied_from=sheet_label(source))
    db.commit()
    db.refresh(new_sheet)
    return _serialize(new_sheet)


# ── Option CRUD ───────────────────────────────────────────────────────

@router.post("/{sheet_id}/options", status_code=status.HTTP_201_CREATED)
def add_option(
    app_id: str,
    sheet_id: str,
    data: QuoteOptionCreate,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_role("admin", "broker")),
    tenant_id: str = Depends(get_tenant_id),
):
    app = _get_application(db, app_id, tenant_id)
    check_application_access(app, current_user, db=db)
    sheet = _get_sheet(db, app_id, sheet_id)
    _require_draft(sheet)

    opt = QuoteOption(quote_sheet_id=sheet.id, **data.model_dump())
    db.add(opt)
    db.commit()
    db.refresh(opt)
    return _serialize_option(opt)


@router.patch("/{sheet_id}/options/{opt_id}")
def update_option(
    app_id: str,
    sheet_id: str,
    opt_id: str,
    data: QuoteOptionUpdate,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_role("admin", "broker")),
    tenant_id: str = Depends(get_tenant_id),
):
    app = _get_application(db, app_id, tenant_id)
    check_application_access(app, current_user, db=db)
    sheet = _get_sheet(db, app_id, sheet_id)
    _require_draft(sheet)

    opt = db.query(QuoteOption).filter(QuoteOption.id == opt_id, QuoteOption.quote_sheet_id == sheet.id).first()
    if not opt:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Option not found")

    for field, value in data.model_dump(exclude_unset=True).items():
        setattr(opt, field, value)

    db.commit()
    db.refresh(opt)
    return _serialize_option(opt)


@router.delete("/{sheet_id}/options/{opt_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_option(
    app_id: str,
    sheet_id: str,
    opt_id: str,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_role("admin", "broker")),
    tenant_id: str = Depends(get_tenant_id),
):
    app = _get_application(db, app_id, tenant_id)
    check_application_access(app, current_user, db=db)
    sheet = _get_sheet(db, app_id, sheet_id)
    _require_draft(sheet)

    opt = db.query(QuoteOption).filter(QuoteOption.id == opt_id, QuoteOption.quote_sheet_id == sheet.id).first()
    if not opt:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Option not found")

    db.delete(opt)
    db.commit()
