"""A person's lender profile: histories, references, landlord, accountant,
monthly income and statement of financial position."""
from __future__ import annotations

from typing import Literal, Optional

from pydantic import BaseModel, Field, field_validator

_MONTH = r"^\d{4}-(0[1-9]|1[0-2])$"

RESIDENTIAL_STATUSES = ("own_outright", "mortgage", "renting", "boarding", "with_parents", "other")
EMPLOYMENT_TYPES = ("full_time", "part_time", "casual", "contract", "self_employed", "unemployed", "retired", "other")

# Statement of financial position rows, in the order of the lender's form.
# Frontend mirror: lib/financialPosition.ts.
ITEM_KINDS = (
    "cash", "property", "credit_card", "home_contents", "vehicle", "super", "shares", "other_asset",
    "personal_loan", "asset_loan", "business_loan",
)
GENDERS = ("male", "female", "other", "not_stated")
MARITAL_STATUSES = ("single", "married", "de_facto", "separated", "divorced", "widowed")

# Monthly living expenses, as the lender's HEM sheet groups them.
# Frontend mirror: lib/expenses.ts.
EXPENSE_KEYS = (
    # Basic living
    "groceries", "takeaway", "cigarettes_alcohol", "dining_out", "gas", "electricity", "water",
    "rates_owner", "rates_investment", "clothing", "grooming", "medical",
    # Child care and education
    "child_care", "school_fees", "school_costs",
    # Phone, internet, TV
    "home_phone", "mobile_phone", "internet", "pay_tv",
    # Insurance
    "home_insurance", "contents_insurance", "health_insurance", "proposed_asset_insurance", "other_insurance",
    # Transport
    "public_transport", "rego", "fuel", "car_maintenance",
    # Other
    "entertainment", "gifts", "maintenance_payments", "pets", "holidays", "gym",
)
OWNERSHIP = ("sole", "joint_partner", "joint_other", "company", "trust", "other")
FREQUENCIES = ("weekly", "fortnightly", "monthly")

Money = Optional[float]


def _money() -> Money:
    return Field(default=None, ge=0, le=1_000_000_000)


# ── Histories ────────────────────────────────────────────────────────────────

class ContactAddressIn(BaseModel):
    address: str = Field(min_length=1, max_length=300)
    suburb: Optional[str] = Field(default=None, max_length=100)
    state: Optional[str] = Field(default=None, max_length=10)
    postcode: Optional[str] = Field(default=None, max_length=10)
    from_month: Optional[str] = Field(default=None, pattern=_MONTH)
    to_month: Optional[str] = Field(default=None, pattern=_MONTH)


class ContactAddressesIn(BaseModel):
    addresses: list[ContactAddressIn] = Field(default_factory=list, max_length=30)
    note: Optional[str] = Field(default=None, max_length=2000)
    residential_status: Optional[Literal[RESIDENTIAL_STATUSES]] = None  # type: ignore[valid-type]


class ContactEmploymentIn(BaseModel):
    employer: str = Field(min_length=1, max_length=200)
    occupation: Optional[str] = Field(default=None, max_length=200)
    employment_type: Optional[Literal[EMPLOYMENT_TYPES]] = None  # type: ignore[valid-type]
    # Who the lender can call to confirm the job, and where it is.
    employer_contact: Optional[str] = Field(default=None, max_length=200)
    employer_phone: Optional[str] = Field(default=None, max_length=50)
    employer_address: Optional[str] = Field(default=None, max_length=300)
    from_month: Optional[str] = Field(default=None, pattern=_MONTH)
    to_month: Optional[str] = Field(default=None, pattern=_MONTH)


class ContactEmploymentsIn(BaseModel):
    employments: list[ContactEmploymentIn] = Field(default_factory=list, max_length=30)
    note: Optional[str] = Field(default=None, max_length=2000)


# ── Profile sections (stored as encrypted JSON on the contact) ───────────────

class Dependant(BaseModel):
    date_of_birth: Optional[str] = Field(default=None, pattern=r"^\d{4}-\d{2}-\d{2}$")


class Personal(BaseModel):
    """Details the lender's form asks for beyond the contact's own fields."""

    gender: Optional[Literal[GENDERS]] = None  # type: ignore[valid-type]
    marital_status: Optional[Literal[MARITAL_STATUSES]] = None  # type: ignore[valid-type]
    dependants: list[Dependant] = Field(default_factory=list, max_length=15)
    licence_expiry: Optional[str] = Field(default=None, pattern=r"^\d{4}-\d{2}-\d{2}$")
    licence_state: Optional[str] = Field(default=None, max_length=10)


class Expenses(BaseModel):
    """Monthly living expenses by HEM category (EXPENSE_KEYS)."""

    amounts: dict[str, float] = Field(default_factory=dict)
    notes: Optional[str] = Field(default=None, max_length=2000)

    @field_validator("amounts")
    @classmethod
    def _known(cls, value: dict[str, float]) -> dict[str, float]:
        unknown = set(value) - set(EXPENSE_KEYS)
        if unknown:
            raise ValueError(f"unknown expense: {', '.join(sorted(unknown))}")
        if any(v is None or v < 0 or v > 10_000_000 for v in value.values()):
            raise ValueError("expenses must be between 0 and 10,000,000")
        return {k: v for k, v in value.items() if v}


class PersonalReference(BaseModel):
    name: str = Field(default="", max_length=200)
    address: Optional[str] = Field(default=None, max_length=300)
    phone: Optional[str] = Field(default=None, max_length=50)
    relationship: Optional[str] = Field(default=None, max_length=100)


class References(BaseModel):
    # The form asks for two, "not living with you".
    items: list[PersonalReference] = Field(default_factory=list, max_length=4)


class Landlord(BaseModel):
    agency_or_owner: Optional[str] = Field(default=None, max_length=200)
    contact_name: Optional[str] = Field(default=None, max_length=200)
    phone: Optional[str] = Field(default=None, max_length=50)
    address: Optional[str] = Field(default=None, max_length=300)
    rent_amount: Money = _money()
    rent_frequency: Optional[Literal[FREQUENCIES]] = None  # type: ignore[valid-type]


class Accountant(BaseModel):
    name: Optional[str] = Field(default=None, max_length=200)
    firm: Optional[str] = Field(default=None, max_length=200)
    phone: Optional[str] = Field(default=None, max_length=50)
    email: Optional[str] = Field(default=None, max_length=200)


class Income(BaseModel):
    """Net monthly income. PAYG and business income can both apply — an
    employee with a business on the side, or a director who also works for
    someone else."""

    payg_net: Money = _money()
    business_net: Money = _money()
    business_details: Optional[str] = Field(default=None, max_length=500)
    spouse_net: Money = _money()
    spouse_job: Optional[str] = Field(default=None, max_length=500)
    other_net: Money = _money()
    other_details: Optional[str] = Field(default=None, max_length=500)


class FinancialItem(BaseModel):
    id: str = Field(min_length=1, max_length=40)
    kind: Literal[ITEM_KINDS]  # type: ignore[valid-type]
    # property: owner-occupied home or investment
    usage: Optional[Literal["owner_occupied", "investment"]] = None
    # Address of a property, make/model of a vehicle or asset, what a business loan is for…
    details: Optional[str] = Field(default=None, max_length=500)
    # How it is held (sole, joint with spouse, company…) and by whom by name.
    ownership: Optional[Literal[OWNERSHIP]] = None  # type: ignore[valid-type]
    owners: Optional[str] = Field(default=None, max_length=300)
    value: Money = _money()
    # Assets that can carry a loan (property, vehicle, asset loan) say so here.
    has_loan: Optional[bool] = None
    debt: Money = _money()
    limit: Money = _money()  # credit cards
    lender: Optional[str] = Field(default=None, max_length=200)
    repayment: Money = _money()  # per month
    interest_rate: Optional[float] = Field(default=None, ge=0, le=100)
    start_month: Optional[str] = Field(default=None, pattern=_MONTH)
    term_years: Optional[float] = Field(default=None, ge=0, le=50)
    balloon: Money = _money()
    rental_income: Money = _money()
    rental_frequency: Optional[Literal[FREQUENCIES]] = None  # type: ignore[valid-type]
    notes: Optional[str] = Field(default=None, max_length=2000)


class FinancialPosition(BaseModel):
    items: list[FinancialItem] = Field(default_factory=list, max_length=200)
    # "Notes for the application"
    notes: Optional[str] = Field(default=None, max_length=5000)


SECTIONS: dict[str, type[BaseModel]] = {
    "personal": Personal,
    "references": References,
    "landlord": Landlord,
    "accountant": Accountant,
    "income": Income,
    "financial_position": FinancialPosition,
    "expenses": Expenses,
}


# ── Out ──────────────────────────────────────────────────────────────────────

class ContactAddressOut(ContactAddressIn):
    id: str


class ContactEmploymentOut(ContactEmploymentIn):
    id: str


class ContactBasics(BaseModel):
    first_name: str = ""
    middle_name: Optional[str] = None
    last_name: str = ""
    email: Optional[str] = None
    phone: Optional[str] = None
    date_of_birth: Optional[str] = None
    drivers_license_number: Optional[str] = None


class ContactBasicsIn(BaseModel):
    """The contact's own fields. Email is only changed by staff."""

    first_name: Optional[str] = Field(default=None, min_length=1, max_length=100)
    middle_name: Optional[str] = Field(default=None, max_length=100)
    last_name: Optional[str] = Field(default=None, min_length=1, max_length=100)
    email: Optional[str] = Field(default=None, max_length=200)
    phone: Optional[str] = Field(default=None, max_length=50)
    date_of_birth: Optional[str] = Field(default=None, max_length=20)
    drivers_license_number: Optional[str] = Field(default=None, max_length=50)


class SignIn(BaseModel):
    """The applicant's declaration and signature."""

    signature_name: str = Field(min_length=2, max_length=200)
    previously_declined: Optional[bool] = None
    change_of_circumstances: Optional[bool] = None
    agree: bool


class ContactProfileOut(BaseModel):
    basics: ContactBasics = ContactBasics()
    residential_status: Optional[str] = None
    addresses: list[ContactAddressOut] = []
    address_history_note: Optional[str] = None
    employments: list[ContactEmploymentOut] = []
    employment_history_note: Optional[str] = None
    personal: Personal = Personal()
    references: References = References()
    landlord: Landlord = Landlord()
    accountant: Accountant = Accountant()
    income: Income = Income()
    financial_position: FinancialPosition = FinancialPosition()
    expenses: Expenses = Expenses()


class AddressSuggestion(BaseModel):
    address: str
    suburb: Optional[str] = None
    state: Optional[str] = None
    postcode: Optional[str] = None
    # When an application recorded it, and what it said about time there.
    seen_month: str
    time_at_address: Optional[str] = None


class EmploymentSuggestion(BaseModel):
    employer: str
    occupation: Optional[str] = None
    employment_type: Optional[str] = None
    seen_month: str


class HistorySuggestions(BaseModel):
    addresses: list[AddressSuggestion] = []
    employments: list[EmploymentSuggestion] = []
    # Living situation on the newest application, mapped to RESIDENTIAL_STATUSES.
    residential_status: Optional[str] = None


class ImportResult(BaseModel):
    profile: ContactProfileOut
    # What was copied in: "addresses", "employments", "personal", "income",
    # "financial_position", "expenses". Sections that already held something
    # are left alone.
    imported: list[str] = []
