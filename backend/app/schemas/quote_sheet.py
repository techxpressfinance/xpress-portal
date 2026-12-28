from __future__ import annotations

import json
from datetime import datetime
from typing import Annotated, Literal, Optional

from pydantic import AfterValidator, BaseModel, Field

# Lenders one client quote can compare. Keep in step with MAX_QUOTE_LENDERS in
# frontend/src/lib/quoteLenders.ts.
MAX_QUOTE_LENDERS = 4


def _check_lender_count(raw: Optional[str]) -> Optional[str]:
    try:
        params = json.loads(raw) if raw else {}
    except ValueError:
        return raw  # unreadable parameters are dealt with where they are read
    extra = params.get("extra_lenders") if isinstance(params, dict) else None
    if isinstance(extra, list) and len(extra) > MAX_QUOTE_LENDERS - 1:
        raise ValueError(f"A quote sheet can compare up to {MAX_QUOTE_LENDERS} lenders")
    return raw


InputParameters = Annotated[Optional[str], AfterValidator(_check_lender_count)]


class QuoteOptionCreate(BaseModel):
    lender_index: int = Field(default=0, ge=0, lt=MAX_QUOTE_LENDERS)
    lender_name: str
    lender_product: Optional[str] = None
    sort_order: int = 0
    is_recommended: bool = False
    purchase_price: Optional[float] = None
    deposit: Optional[float] = None
    loan_amount: Optional[float] = None
    loan_term_months: Optional[int] = None
    balloon_residual: Optional[float] = None
    interest_rate: Optional[float] = None
    comparison_rate: Optional[float] = None
    client_interest_rate: Optional[float] = None
    establishment_fee: Optional[float] = None
    monthly_account_fee: Optional[float] = None
    application_fee: Optional[float] = None
    brokerage: Optional[float] = None
    repayment_monthly: Optional[float] = None
    repayment_fortnightly: Optional[float] = None
    repayment_weekly: Optional[float] = None
    total_repayments: Optional[float] = None
    total_interest: Optional[float] = None
    total_fees: Optional[float] = None
    features: Optional[str] = None
    notes: Optional[str] = None


class QuoteOptionUpdate(BaseModel):
    lender_index: Optional[int] = Field(default=None, ge=0, lt=MAX_QUOTE_LENDERS)
    lender_name: Optional[str] = None
    lender_product: Optional[str] = None
    sort_order: Optional[int] = None
    is_recommended: Optional[bool] = None
    purchase_price: Optional[float] = None
    deposit: Optional[float] = None
    loan_amount: Optional[float] = None
    loan_term_months: Optional[int] = None
    balloon_residual: Optional[float] = None
    interest_rate: Optional[float] = None
    comparison_rate: Optional[float] = None
    client_interest_rate: Optional[float] = None
    establishment_fee: Optional[float] = None
    monthly_account_fee: Optional[float] = None
    application_fee: Optional[float] = None
    brokerage: Optional[float] = None
    repayment_monthly: Optional[float] = None
    repayment_fortnightly: Optional[float] = None
    repayment_weekly: Optional[float] = None
    total_repayments: Optional[float] = None
    total_interest: Optional[float] = None
    total_fees: Optional[float] = None
    features: Optional[str] = None
    notes: Optional[str] = None


class QuoteOptionOut(BaseModel):
    id: str
    quote_sheet_id: str
    lender_index: int = 0
    sort_order: int
    is_recommended: bool
    lender_name: str
    lender_product: Optional[str]
    purchase_price: Optional[float]
    deposit: Optional[float]
    loan_amount: Optional[float]
    loan_term_months: Optional[int]
    balloon_residual: Optional[float]
    interest_rate: Optional[float]
    comparison_rate: Optional[float]
    client_interest_rate: Optional[float]
    establishment_fee: Optional[float]
    monthly_account_fee: Optional[float]
    application_fee: Optional[float]
    brokerage: Optional[float]
    repayment_monthly: Optional[float]
    repayment_fortnightly: Optional[float]
    repayment_weekly: Optional[float]
    total_repayments: Optional[float]
    total_interest: Optional[float]
    total_fees: Optional[float]
    features: Optional[str]
    notes: Optional[str]
    created_at: datetime

    model_config = {"from_attributes": True}


class QuoteSheetCreate(BaseModel):
    title: Optional[str] = None
    # client_quote (the comparison the client sees) or lender_pricing (the same
    # structure priced from the lender's side, locked in on invoice).
    sheet_type: Literal["client_quote", "lender_pricing"] = "client_quote"
    broker_notes: Optional[str] = None
    input_parameters: InputParameters = None  # JSON string of shared inputs
    options: list[QuoteOptionCreate] = []
    recipient_name: Optional[str] = None
    recipient_email: Optional[str] = None
    # Lender pricing only — the lender it was approved by, from the tenant's
    # lender list. The money figures are derived from input_parameters server
    # side rather than trusted from the caller.
    lender_id: Optional[str] = None


class QuoteSheetUpdate(BaseModel):
    title: Optional[str] = None
    status: Optional[str] = None
    broker_notes: Optional[str] = None
    input_parameters: InputParameters = None
    recipient_name: Optional[str] = None
    recipient_email: Optional[str] = None
    lender_id: Optional[str] = None
    # When given, replaces every option on the sheet in the same save.
    options: Optional[list[QuoteOptionCreate]] = None


class QuoteSheetLinkApplication(BaseModel):
    """Attach a standalone quote or lender pricing sheet to a live application."""

    application_id: str = Field(min_length=1, max_length=36)


class QuoteSheetEmailRequest(BaseModel):
    to_email: str
    to_name: Optional[str] = None
    include_terms: Optional[list[int]] = None  # which terms (months) to include; None = all
    client_facing: bool = True


class QuoteSheetOut(BaseModel):
    id: str
    application_id: Optional[str] = None
    version: int
    title: Optional[str]
    status: str
    sheet_type: str = "client_quote"
    created_by_id: str
    created_by_name: Optional[str] = None
    broker_notes: Optional[str]
    input_parameters: Optional[str] = None
    recipient_name: Optional[str] = None
    recipient_email: Optional[str] = None
    # Lender pricing only; None on a client quote.
    lender_id: Optional[str] = None
    lender_name: Optional[str] = None
    asset_price: Optional[float] = None
    deposit_amount: Optional[float] = None
    trade_in_amount: Optional[float] = None
    payout_amount: Optional[float] = None
    amount_borrowed: Optional[float] = None
    shortfall_accepted: Optional[str] = None
    shortfall_bypassed: bool = False
    shortfall_notes: Optional[str] = None
    sent_at: Optional[datetime]
    options: list[QuoteOptionOut] = []
    created_at: datetime
    updated_at: datetime

    model_config = {"from_attributes": True}
