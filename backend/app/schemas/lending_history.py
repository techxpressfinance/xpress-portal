from __future__ import annotations

from datetime import date, datetime
from typing import Annotated, Literal, Optional, Union

from pydantic import BaseModel, Field, field_validator, model_validator

from app.services.vin import clean_text, normalise_serial_lines, normalise_vin_lines


RepaymentFrequencyLiteral = Literal["weekly", "fortnightly", "monthly"]
ContractStatusLiteral = Literal["running", "paid_off", "sold", "refinanced"]


class LendingHistoryEntryCreate(BaseModel):
    lender_name: str = Field(min_length=1, max_length=200)
    amount: float = Field(ge=0)
    balloon: Optional[float] = Field(default=None, ge=0)
    other_broker_name: Optional[str] = Field(default=None, max_length=200)
    repayment_amount: Optional[float] = Field(default=None, ge=0)
    repayment_frequency: Optional[RepaymentFrequencyLiteral] = None
    start_date: Optional[date] = None
    identifier: Optional[str] = Field(default=None, max_length=200)
    # The people guaranteeing the loan; on update, the full new list (omitted =
    # unchanged, [] = none).
    guarantor_contact_ids: Optional[list[str]] = Field(default=None, max_length=20)
    notes: Optional[str] = None
    # Already paid off / sold / refinanced, and the day it ended (required then).
    contract_status: Optional[ContractStatusLiteral] = None
    ended_on: Optional[date] = None


class LendingHistoryEntryUpdate(BaseModel):
    lender_name: Optional[str] = Field(default=None, min_length=1, max_length=200)
    amount: Optional[float] = Field(default=None, ge=0)
    balloon: Optional[float] = Field(default=None, ge=0)
    other_broker_name: Optional[str] = Field(default=None, max_length=200)
    repayment_amount: Optional[float] = Field(default=None, ge=0)
    repayment_frequency: Optional[RepaymentFrequencyLiteral] = None
    start_date: Optional[date] = None
    identifier: Optional[str] = Field(default=None, max_length=200)
    # The people guaranteeing the loan; on update, the full new list (omitted =
    # unchanged, [] = none).
    guarantor_contact_ids: Optional[list[str]] = Field(default=None, max_length=20)
    notes: Optional[str] = None
    # Running / paid off / sold / refinanced; omitted = unchanged. ``ended_on``
    # alone moves the end date of a loan that is already closed.
    contract_status: Optional[ContractStatusLiteral] = None
    ended_on: Optional[date] = None


class GuarantorRef(BaseModel):
    id: str
    name: str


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
    guarantors: list[GuarantorRef] = []
    notes: Optional[str]
    arranged_by_us: bool = False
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
    # The day the contract ended — required; the desk picks it.
    ended_on: Optional[date] = None


class AssetStrikeOff(BaseModel):
    """One asset sold or liquidated off a loan that carries on over the rest."""

    kind: Literal["vin", "serial"]
    identifier: str = Field(min_length=1, max_length=200)
    outcome: Literal["sold", "liquidated"]
    # The desk picks the day and enters the payment (0 if nothing came in).
    released_on: date
    amount_received: float = Field(ge=0, le=1_000_000_000, allow_inf_nan=False)
    # The line of the loan's asset details that goes with it, if any.
    asset_description: Optional[str] = Field(default=None, max_length=2000)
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
    # We arranged it although no portal application stands behind it. A line
    # made from a settled deal is ours either way.
    arranged_by_us: Optional[bool] = None
    # Who guarantees the loan: the full new list (omitted = unchanged).
    guarantor_contact_ids: Optional[list[str]] = Field(default=None, max_length=20)
    # Answers to the duplicate VIN/PPSR warning (see services/contract_registry.py):
    # close the earlier contract(s), or keep them active alongside this one.
    close_previous: Optional[list[PreviousContractClosure]] = Field(default=None, max_length=50)
    keep_duplicates: bool = False
    # Where the contract stands: running (on the schedule) or closed as paid
    # off / sold / refinanced (off the totals and exports). Omitted = unchanged.
    contract_status: Optional[ContractStatusLiteral] = None
    # The day a closed contract ended (paid off / sold / refinanced); required
    # when closing a running one. Given alone, it moves a closed contract's date.
    ended_on: Optional[date] = None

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


SheetValue = Union[Annotated[float, Field(allow_inf_nan=False)], Annotated[str, Field(max_length=4000)], None]
LoanSheetField = Literal[
    "lender_name", "identifier", "amount", "start_date", "term_months", "end_date", "repayment_amount", "balloon",
    "interest_rate", "brokerage_amount", "asset_description", "vin", "serial_numbers", "identifier_notes",
    "ppsr_charge_number", "ppsr_change_number", "ppsr_organisation_identifier", "asset_price_ex_gst", "gst_claimed",
    "tax_invoice_date",
]


class LoanSheetLine(CommitmentLineCreate):
    """One loan from an imported sheet, as the desk left it in the preview."""

    # Names the loan in the preview, so a problem can be shown against it.
    key: str = Field(min_length=1, max_length=40)
    # What the sheet itself said, before the desk's corrections.
    sheet: Optional[dict[LoanSheetField, SheetValue]] = None
    # Loans already in the portal that look like this one, which the desk has seen
    # and says are different loans. Any other match refuses the save.
    known_matches: list[str] = Field(default_factory=list, max_length=500)


class LoanSheetChange(BaseModel):
    """One figure the sheet has differently, as the preview showed it."""

    model_config = {"populate_by_name": True}

    field: LoanSheetField
    was: SheetValue = Field(default=None, alias="from")
    to: SheetValue


class LoanSheetUpdate(BaseModel):
    """The changes the desk ticked for a loan already in the portal."""

    key: str = Field(min_length=1, max_length=40)
    line_id: str = Field(min_length=1, max_length=36)
    changes: list[LoanSheetChange] = Field(min_length=1, max_length=30)
    # Leave another running loan with the same VIN or PPSR charge as it is.
    keep_duplicates: bool = False


class LoanSheetImport(BaseModel):
    file_name: Optional[str] = Field(default=None, max_length=300)
    loans: list[LoanSheetLine] = Field(default_factory=list, max_length=500)
    updates: list[LoanSheetUpdate] = Field(default_factory=list, max_length=500)

    @model_validator(mode="after")
    def _something(self) -> "LoanSheetImport":
        if not self.loans and not self.updates:
            raise ValueError("Tick at least one loan")
        return self


class PpsrRegistrationLine(CommitmentLineUpdate):
    """One registration from a PPSR certificate, as the desk left it."""

    key: str = Field(min_length=1, max_length=40)
    # The loan it goes on; without one it becomes a new line.
    line_id: Optional[str] = Field(default=None, max_length=36)
    # Loans already in the portal that look like this one, which the desk has seen
    # and says are different loans. Any other match refuses the save.
    known_matches: list[str] = Field(default_factory=list, max_length=500)


class PpsrImport(BaseModel):
    file_names: list[str] = Field(default_factory=list, max_length=50)
    registrations: list[PpsrRegistrationLine] = Field(min_length=1, max_length=500)
