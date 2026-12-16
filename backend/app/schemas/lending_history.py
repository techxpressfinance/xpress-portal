from __future__ import annotations

from datetime import date, datetime
from typing import Literal, Optional

from pydantic import BaseModel, Field, field_validator

from app.services.vin import clean_text, normalise_serial_lines, normalise_vin_lines


RepaymentFrequencyLiteral = Literal["weekly", "fortnightly", "monthly"]


class LendingHistoryEntryCreate(BaseModel):
    lender_name: str = Field(min_length=1, max_length=200)
    amount: float = Field(ge=0)
    balloon: Optional[float] = Field(default=None, ge=0)
    other_broker_name: Optional[str] = Field(default=None, max_length=200)
    repayment_amount: Optional[float] = Field(default=None, ge=0)
    repayment_frequency: Optional[RepaymentFrequencyLiteral] = None
    start_date: Optional[date] = None
    identifier: Optional[str] = Field(default=None, max_length=200)
    guaranteed_by_contact_id: Optional[str] = None
    notes: Optional[str] = None


class LendingHistoryEntryUpdate(BaseModel):
    lender_name: Optional[str] = Field(default=None, min_length=1, max_length=200)
    amount: Optional[float] = Field(default=None, ge=0)
    balloon: Optional[float] = Field(default=None, ge=0)
    other_broker_name: Optional[str] = Field(default=None, max_length=200)
    repayment_amount: Optional[float] = Field(default=None, ge=0)
    repayment_frequency: Optional[RepaymentFrequencyLiteral] = None
    start_date: Optional[date] = None
    identifier: Optional[str] = Field(default=None, max_length=200)
    guaranteed_by_contact_id: Optional[str] = None
    notes: Optional[str] = None


class LendingHistoryEntryOut(BaseModel):
    id: str
    contact_id: Optional[str]
    lender_name: str
    amount: float
    balloon: Optional[float]
    other_broker_name: Optional[str]
    repayment_amount: Optional[float]
    repayment_frequency: Optional[RepaymentFrequencyLiteral]
    start_date: Optional[date]
    identifier: Optional[str]
    guaranteed_by_contact_id: Optional[str]
    guaranteed_by_name: Optional[str] = None
    notes: Optional[str]
    # None = running; otherwise how the contract ended (see ContractClosure).
    closure_status: Optional[str] = None
    closed_at: Optional[datetime] = None
    closure_notes: Optional[str] = None
    created_at: datetime
    updated_at: datetime

    model_config = {"from_attributes": True}


ClosureStatusLiteral = Literal["paid_off", "sold", "refinanced"]


class ContractClosure(BaseModel):
    """Mark a contract paid off / sold / refinanced, with the desk's notes."""

    status: ClosureStatusLiteral
    notes: Optional[str] = Field(default=None, max_length=2000)


class PreviousContractClosure(ContractClosure):
    line_id: str = Field(min_length=1, max_length=36)


class CommitmentLineUpdate(BaseModel):
    """A business commitment schedule line, ours or held elsewhere — see
    services/commitment_schedule.py. Rates are % p.a."""

    lender_name: Optional[str] = Field(default=None, min_length=1, max_length=200)
    amount: Optional[float] = Field(default=None, ge=0)
    balloon: Optional[float] = Field(default=None, ge=0)
    repayment_amount: Optional[float] = Field(default=None, ge=0)
    repayment_frequency: Optional[RepaymentFrequencyLiteral] = None
    start_date: Optional[date] = None
    interest_rate: Optional[float] = Field(default=None, ge=0, le=100)
    term_months: Optional[int] = Field(default=None, ge=1, le=600)
    end_date: Optional[date] = None
    asset_description: Optional[str] = Field(default=None, max_length=2000)
    vin: Optional[str] = Field(default=None, max_length=1000)
    serial_numbers: Optional[str] = Field(default=None, max_length=4000)
    identifier_notes: Optional[str] = Field(default=None, max_length=2000)
    ppsr_charge_number: Optional[str] = Field(default=None, max_length=60)
    ppsr_change_number: Optional[str] = Field(default=None, max_length=60)
    ppsr_organisation_identifier: Optional[str] = Field(default=None, max_length=60)
    asset_price_ex_gst: Optional[float] = Field(default=None, ge=0)
    gst_claimed: Optional[float] = Field(default=None, ge=0)
    tax_invoice_date: Optional[date] = None
    identifier: Optional[str] = Field(default=None, max_length=200)
    brokerage_amount: Optional[float] = Field(default=None, ge=0)
    notes: Optional[str] = None
    # Internal only — never printed on the schedule.
    other_broker_name: Optional[str] = Field(default=None, max_length=200)
    # Answers to the duplicate VIN/PPSR warning (see services/contract_registry.py):
    # close the earlier contract(s), or keep them active alongside this one.
    close_previous: Optional[list[PreviousContractClosure]] = Field(default=None, max_length=50)
    keep_duplicates: bool = False
    # Where the contract stands: running (on the schedule) or closed as paid
    # off / sold / refinanced (off the totals and exports). Omitted = unchanged.
    contract_status: Optional[Literal["running", "paid_off", "sold", "refinanced"]] = None

    @field_validator("vin")
    @classmethod
    def _vin(cls, v: Optional[str]) -> Optional[str]:
        return normalise_vin_lines(v)

    @field_validator("serial_numbers")
    @classmethod
    def _serials(cls, v: Optional[str]) -> Optional[str]:
        return normalise_serial_lines(v)

    @field_validator("identifier_notes")
    @classmethod
    def _notes(cls, v: Optional[str]) -> Optional[str]:
        return clean_text(v)


class CommitmentLineCreate(CommitmentLineUpdate):
    lender_name: str = Field(min_length=1, max_length=200)
    amount: float = Field(ge=0)
