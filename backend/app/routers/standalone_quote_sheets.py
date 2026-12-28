from __future__ import annotations

import json
import re
from datetime import datetime, timezone

from fastapi import APIRouter, Depends, HTTPException, status
from sqlalchemy import func
from sqlalchemy.orm import Session

from app.database import get_db
from app.middleware.auth import require_role
from app.models.loan_application import ApplicationStatus, LoanApplication
from app.models.quote_sheet import QuoteOption, QuoteSheet, QuoteSheetStatus, QuoteSheetType
from app.models.user import User
from app.schemas.quote_sheet import (
    QuoteOptionCreate,
    QuoteOptionUpdate,
    QuoteSheetCreate,
    QuoteSheetEmailRequest,
    QuoteSheetLinkApplication,
    QuoteSheetUpdate,
)
from app.services.email import send_quote_sheet_email
from app.services.lender_pricing import apply_lender_pricing
from app.services.quote_activity import log_quote, log_quote_edit, sheet_label, snapshot_sheet
from app.services.quote_display import client_lender_labels, client_repayments, parse_params, repayment_range
from app.services.quote_serializers import serialize_quote_option as _serialize_option, serialize_quote_sheet as _serialize
from app.services.tenant_scope import get_in_tenant, get_tenant_id

router = APIRouter(prefix="/api/quote-sheets", tags=["standalone-quote-sheets"])


def _get_sheet(db: Session, sheet_id: str, tenant_id: str) -> QuoteSheet:
    return get_in_tenant(db, QuoteSheet, sheet_id, tenant_id, QuoteSheet.application_id.is_(None), detail="Quote sheet not found")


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


def _next_version(db: Session) -> int:
    max_ver = (
        db.query(func.max(QuoteSheet.version))
        .filter(QuoteSheet.application_id.is_(None))
        .scalar()
    )
    return (max_ver or 0) + 1


# Settled, declined and not-proceeding deals are off the live board.
_CLOSED_STATUSES = (ApplicationStatus.settled, ApplicationStatus.rejected, ApplicationStatus.not_proceeding)


# ── List ──────────────────────────────────────────────────────────────

@router.get("")
def list_standalone_quote_sheets(
    db: Session = Depends(get_db),
    current_user: User = Depends(require_role("admin", "broker")),
    tenant_id: str = Depends(get_tenant_id),
):
    sheets = (
        db.query(QuoteSheet)
        .filter(QuoteSheet.application_id.is_(None), QuoteSheet.tenant_id == tenant_id)
        .order_by(QuoteSheet.created_at.desc())
        .all()
    )
    return [_serialize(s) for s in sheets]


# ── Create ────────────────────────────────────────────────────────────

@router.post("", status_code=status.HTTP_201_CREATED)
def create_standalone_quote_sheet(
    data: QuoteSheetCreate,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_role("admin", "broker")),
    tenant_id: str = Depends(get_tenant_id),
):
    sheet = QuoteSheet(
        application_id=None,
        version=_next_version(db),
        title=data.title,
        sheet_type=QuoteSheetType(data.sheet_type),
        broker_notes=data.broker_notes,
        input_parameters=data.input_parameters,
        recipient_name=data.recipient_name,
        recipient_email=data.recipient_email,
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
def get_standalone_quote_sheet(
    sheet_id: str,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_role("admin", "broker")),
    tenant_id: str = Depends(get_tenant_id),
):
    sheet = _get_sheet(db, sheet_id, tenant_id)
    return _serialize(sheet)


# ── Update ────────────────────────────────────────────────────────────

@router.patch("/{sheet_id}")
def update_standalone_quote_sheet(
    sheet_id: str,
    data: QuoteSheetUpdate,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_role("admin", "broker")),
    tenant_id: str = Depends(get_tenant_id),
):
    sheet = _get_sheet(db, sheet_id, tenant_id)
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
def delete_standalone_quote_sheet(
    sheet_id: str,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_role("admin", "broker")),
    tenant_id: str = Depends(get_tenant_id),
):
    sheet = _get_sheet(db, sheet_id, tenant_id)
    _require_draft(sheet)
    log_quote(db, current_user.id, "quote_sheet_deleted", sheet, tenant_id)
    db.delete(sheet)
    db.commit()


# ── Duplicate ─────────────────────────────────────────────────────────

@router.post("/{sheet_id}/duplicate", status_code=status.HTTP_201_CREATED)
def duplicate_standalone_quote_sheet(
    sheet_id: str,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_role("admin", "broker")),
    tenant_id: str = Depends(get_tenant_id),
):
    source = _get_sheet(db, sheet_id, tenant_id)

    new_sheet = QuoteSheet(
        application_id=None,
        version=_next_version(db),
        title=source.title,
        # Without this a duplicated lender pricing sheet came back as a client
        # quote, losing its lender and its figures with it.
        sheet_type=source.sheet_type,
        broker_notes=source.broker_notes,
        input_parameters=source.input_parameters,
        recipient_name=source.recipient_name,
        recipient_email=source.recipient_email,
        lender_id=source.lender_id,
        asset_price=source.asset_price,
        deposit_amount=source.deposit_amount,
        trade_in_amount=source.trade_in_amount,
        payout_amount=source.payout_amount,
        amount_borrowed=source.amount_borrowed,
        shortfall_accepted=source.shortfall_accepted,
        shortfall_bypassed=source.shortfall_bypassed,
        shortfall_notes=source.shortfall_notes,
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
def add_standalone_option(
    sheet_id: str,
    data: QuoteOptionCreate,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_role("admin", "broker")),
    tenant_id: str = Depends(get_tenant_id),
):
    sheet = _get_sheet(db, sheet_id, tenant_id)
    _require_draft(sheet)

    opt = QuoteOption(quote_sheet_id=sheet.id, **data.model_dump())
    db.add(opt)
    db.commit()
    db.refresh(opt)
    return _serialize_option(opt)


@router.patch("/{sheet_id}/options/{opt_id}")
def update_standalone_option(
    sheet_id: str,
    opt_id: str,
    data: QuoteOptionUpdate,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_role("admin", "broker")),
    tenant_id: str = Depends(get_tenant_id),
):
    sheet = _get_sheet(db, sheet_id, tenant_id)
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
def delete_standalone_option(
    sheet_id: str,
    opt_id: str,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_role("admin", "broker")),
    tenant_id: str = Depends(get_tenant_id),
):
    sheet = _get_sheet(db, sheet_id, tenant_id)
    _require_draft(sheet)

    opt = db.query(QuoteOption).filter(QuoteOption.id == opt_id, QuoteOption.quote_sheet_id == sheet.id).first()
    if not opt:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Option not found")

    db.delete(opt)
    db.commit()


# ── Send Email ────────────────────────────────────────────────────────

@router.post("/{sheet_id}/send-email")
def send_standalone_quote_email(
    sheet_id: str,
    data: QuoteSheetEmailRequest,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_role("admin", "broker")),
    tenant_id: str = Depends(get_tenant_id),
):
    sheet = _get_sheet(db, sheet_id, tenant_id)

    # Lender pricing is internal — it never goes to a client.
    if sheet.sheet_type == QuoteSheetType.lender_pricing:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Lender pricing is internal and can't be emailed",
        )

    if not sheet.options:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Quote sheet has no options to send",
        )

    # Build the quote summary for the email
    input_params = parse_params(sheet.input_parameters)
    asset_description = input_params.get("asset_description", "Asset")
    range_delta = repayment_range(input_params)
    lenders = client_lender_labels(input_params)

    # Filter options by selected terms if specified
    options = sheet.options
    if data.include_terms:
        options = [o for o in options if (o.loan_term_months or 0) in data.include_terms]

    # Build summary rows for the email
    summary_rows = []
    for opt in sorted(options, key=lambda o: (o.loan_term_months or 0, o.sort_order)):
        months = opt.loan_term_months or 0
        term_label = f"{months // 12} Year" if months % 12 == 0 else f"{months} Month"
        has_balloon = (opt.balloon_residual or 0) > 0
        # lender_name is "5 Year (28.13% Balloon)" — keep only the balloon part
        # so the row doesn't repeat the term.
        balloon_label = ""
        if has_balloon:
            match = re.search(r"\(([^)]*Balloon[^)]*)\)", opt.lender_name or "")
            balloon_label = f" ({match.group(1)})" if match else " (Balloon)"
        repayments = client_repayments(
            float(opt.repayment_monthly) if opt.repayment_monthly else 0,
            float(opt.repayment_weekly) if opt.repayment_weekly else 0,
            range_delta,
        )
        summary_rows.append({
            # Only a comparison says whose quote each row is.
            "term": f"{lenders[opt.lender_index]} — {term_label}{balloon_label}"
            if len(lenders) > 1 and opt.lender_index < len(lenders) else f"{term_label}{balloon_label}",
            "loan_amount": float(opt.loan_amount) if opt.loan_amount else 0,
            "monthly": repayments["monthly"],
            "weekly": repayments["weekly"],
            "balloon": float(opt.balloon_residual) if opt.balloon_residual else 0,
        })

    send_quote_sheet_email(
        to_email=data.to_email,
        to_name=data.to_name or sheet.recipient_name or "",
        sender_name=current_user.full_name,
        sheet_title=sheet.title or f"Quote Sheet v{sheet.version}",
        asset_description=asset_description,
        summary_rows=summary_rows,
        show_weekly=input_params.get("show_weekly") is not False,
    )

    # Update recipient info on the sheet
    sheet.recipient_email = data.to_email
    if data.to_name:
        sheet.recipient_name = data.to_name
    log_quote(db, current_user.id, "quote_sheet_emailed", sheet, tenant_id, recipient=data.to_name or data.to_email)
    db.commit()

    return {"detail": "Quote sheet email sent"}


# ── Link to an application ────────────────────────────────────────────

@router.post("/{sheet_id}/link-application")
def link_quote_sheet_to_application(
    sheet_id: str,
    data: QuoteSheetLinkApplication,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_role("admin", "broker")),
    tenant_id: str = Depends(get_tenant_id),
):
    """Move a standalone quote or lender pricing sheet onto a live application
    on the board. It leaves the standalone list and becomes the next version on
    the application, where its lender pricing feeds the tax invoice and
    settlement steps like any sheet made there."""
    sheet = _get_sheet(db, sheet_id, tenant_id)
    app = get_in_tenant(
        db, LoanApplication, data.application_id, tenant_id,
        LoanApplication.deleted_at.is_(None), detail="Application not found",
    )
    if app.status in _CLOSED_STATUSES:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Only a live application can take a quote — this one is settled, declined or not proceeding.",
        )
    next_version = (
        db.query(func.max(QuoteSheet.version)).filter(QuoteSheet.application_id == app.id).scalar() or 0
    ) + 1
    sheet.application_id = app.id
    sheet.version = next_version
    # Logged against the application now, as its sheets are.
    log_quote(db, current_user.id, "quote_sheet_linked", sheet, tenant_id)
    db.commit()
    db.refresh(sheet)
    return _serialize(sheet)
