from __future__ import annotations

import uuid
from datetime import datetime, timezone
from typing import Optional

from sqlalchemy import Boolean, DateTime, ForeignKey, String, Text, UniqueConstraint
from sqlalchemy.orm import Mapped, mapped_column, relationship

from app.database import Base
from app.models.tenant_scoped import TenantScoped
from app.models.encrypted_type import EncryptedString


class ContactOrganization(TenantScoped, Base):
    __tablename__ = "contact_organizations"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=lambda: str(uuid.uuid4()))
    tenant_id: Mapped[Optional[str]] = mapped_column(String(36), ForeignKey("tenants.id"), index=True, nullable=True)
    contact_id: Mapped[str] = mapped_column(String(36), ForeignKey("contacts.id"), nullable=False)
    organization_id: Mapped[str] = mapped_column(String(36), ForeignKey("organizations.id"), nullable=False)
    role: Mapped[Optional[str]] = mapped_column(String(100), nullable=True)  # e.g. director, guarantor, employee
    created_at: Mapped[datetime] = mapped_column(DateTime, default=lambda: datetime.now(timezone.utc), nullable=False)

    contact = relationship("Contact", back_populates="contact_organizations")
    organization = relationship("Organization", back_populates="contact_organizations")


class Organization(TenantScoped, Base):
    __tablename__ = "organizations"
    __table_args__ = (UniqueConstraint("abn", "tenant_id", name="uq_org_abn_tenant"),)

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=lambda: str(uuid.uuid4()))
    tenant_id: Mapped[Optional[str]] = mapped_column(String(36), ForeignKey("tenants.id"), index=True, nullable=True)
    name: Mapped[str] = mapped_column(String(200), nullable=False)
    # One of ENTITY_TYPES (app/constants.py). Null on rows created before entity
    # typing existed, and on organizations auto-created from application data.
    entity_type: Mapped[Optional[str]] = mapped_column(String(30), nullable=True)
    abn: Mapped[Optional[str]] = mapped_column(String(20), nullable=True)
    # Companies only. A company's ABN is two check digits followed by its ACN, but
    # the ABR is the authority on whether an entity has one at all, so it is stored
    # rather than always derived.
    acn: Mapped[Optional[str]] = mapped_column(String(20), nullable=True)
    industry: Mapped[Optional[str]] = mapped_column(String(200), nullable=True)
    # The current business address. With an address history recorded
    # (OrganizationAddress) this is a copy of its current row's text.
    address: Mapped[Optional[str]] = mapped_column(String(500), nullable=True)
    # Why the address history stops short of three years (records lost, the
    # client can't recall) — recording it closes the history off.
    address_history_note: Mapped[Optional[str]] = mapped_column(Text, nullable=True)
    notes: Mapped[Optional[str]] = mapped_column(Text, nullable=True)

    # The entity's accountant — a firm and the person there we deal with.
    accountant_firm: Mapped[Optional[str]] = mapped_column(String(200), nullable=True)
    accountant_name: Mapped[Optional[str]] = mapped_column(String(200), nullable=True)
    accountant_phone: Mapped[Optional[str]] = mapped_column(String(50), nullable=True)
    accountant_email: Mapped[Optional[str]] = mapped_column(String(200), nullable=True)
    accountant_address: Mapped[Optional[str]] = mapped_column(String(500), nullable=True)

    # Snapshot of the Australian Business Register record for ``abn`` (see
    # services/organizations.refresh_from_abr). Kept apart from the broker-edited
    # fields above: the register is re-read on demand and overwrites these, but
    # only ever fills blanks in entity_type/trust_type/acn. Dates are ISO strings.
    abr_entity_type_name: Mapped[Optional[str]] = mapped_column(String(100), nullable=True)  # e.g. "Australian Private Company"
    abn_status: Mapped[Optional[str]] = mapped_column(String(20), nullable=True)  # "Active" / "Cancelled"
    abn_active_from: Mapped[Optional[str]] = mapped_column(String(10), nullable=True)  # the register's stand-in for time trading
    gst_registered: Mapped[Optional[bool]] = mapped_column(Boolean, nullable=True)
    gst_from: Mapped[Optional[str]] = mapped_column(String(10), nullable=True)
    trading_names: Mapped[Optional[str]] = mapped_column(Text, nullable=True)  # JSON list
    abr_state: Mapped[Optional[str]] = mapped_column(String(10), nullable=True)
    abr_postcode: Mapped[Optional[str]] = mapped_column(String(10), nullable=True)
    # Null = never asked. Stamped on a found record and on a miss, not on an outage.
    abr_checked_at: Mapped[Optional[datetime]] = mapped_column(DateTime, nullable=True)
    # The register's history of the ABN (names, status and GST periods, trading
    # and business names, state moves) as JSON from services/abr.parse_history,
    # for the ABN in abr_history_abn — a changed ABN makes it stale.
    abr_history: Mapped[Optional[str]] = mapped_column(Text, nullable=True)
    abr_history_abn: Mapped[Optional[str]] = mapped_column(String(20), nullable=True)
    abr_history_checked_at: Mapped[Optional[datetime]] = mapped_column(DateTime, nullable=True)

    # Trust-only (entity_type == "trust"). A trust may legitimately have no ABN,
    # so the broker must tick the "checked with the accountant" acknowledgement
    # instead — recorded here rather than only shown as a UI prompt.
    trust_type: Mapped[Optional[str]] = mapped_column(String(30), nullable=True)  # TRUST_TYPES
    no_abn_confirmed: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    no_abn_confirmed_at: Mapped[Optional[datetime]] = mapped_column(DateTime, nullable=True)
    no_abn_confirmed_by_id: Mapped[Optional[str]] = mapped_column(String(36), ForeignKey("users.id"), nullable=True)

    created_at: Mapped[datetime] = mapped_column(DateTime, default=lambda: datetime.now(timezone.utc), nullable=False)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime,
        default=lambda: datetime.now(timezone.utc),
        onupdate=lambda: datetime.now(timezone.utc),
        nullable=False,
    )

    contact_organizations = relationship("ContactOrganization", back_populates="organization", cascade="all, delete-orphan")
    # Trust structure — only populated on entity_type == "trust" rows.
    trust_parties = relationship(
        "TrustParty",
        back_populates="trust",
        foreign_keys="TrustParty.organization_id",
        cascade="all, delete-orphan",
        lazy="selectin",
    )


class Contact(TenantScoped, Base):
    __tablename__ = "contacts"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=lambda: str(uuid.uuid4()))
    tenant_id: Mapped[Optional[str]] = mapped_column(String(36), ForeignKey("tenants.id"), index=True, nullable=True)
    needs_identity_review: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    first_name: Mapped[str] = mapped_column(EncryptedString(), nullable=False)
    last_name: Mapped[str] = mapped_column(EncryptedString(), nullable=False)
    middle_name: Mapped[Optional[str]] = mapped_column(EncryptedString(), nullable=True)
    email: Mapped[Optional[str]] = mapped_column(String(200), nullable=True)
    phone: Mapped[Optional[str]] = mapped_column(EncryptedString(), nullable=True)
    date_of_birth: Mapped[Optional[str]] = mapped_column(EncryptedString(), nullable=True)
    drivers_license_number: Mapped[Optional[str]] = mapped_column(EncryptedString(), nullable=True)
    address: Mapped[Optional[str]] = mapped_column(EncryptedString(), nullable=True)
    suburb: Mapped[Optional[str]] = mapped_column(EncryptedString(), nullable=True)
    state: Mapped[Optional[str]] = mapped_column(String(10), nullable=True)
    postcode: Mapped[Optional[str]] = mapped_column(EncryptedString(), nullable=True)
    notes: Mapped[Optional[str]] = mapped_column(Text, nullable=True)
    # Lender profile (see routers/contact_profile.py). Living situation at the
    # current address — "renting" brings in the landlord details.
    residential_status: Mapped[Optional[str]] = mapped_column(String(30), nullable=True)
    # Why the address / employment history stops short of three years.
    address_history_note: Mapped[Optional[str]] = mapped_column(Text, nullable=True)
    employment_history_note: Mapped[Optional[str]] = mapped_column(Text, nullable=True)
    # JSON, encrypted: personal references, landlord, accountant, monthly
    # income and the statement of financial position (services/contact_profile.py).
    # Deferred: only the profile endpoints read it, so contact lists don't pay
    # for decrypting it.
    profile_data: Mapped[Optional[str]] = mapped_column(EncryptedString(), nullable=True, deferred=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=lambda: datetime.now(timezone.utc), nullable=False)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime,
        default=lambda: datetime.now(timezone.utc),
        onupdate=lambda: datetime.now(timezone.utc),
        nullable=False,
    )

    # Relationships
    applications = relationship("LoanApplication", back_populates="contact", foreign_keys="LoanApplication.contact_id")
    contact_organizations = relationship("ContactOrganization", back_populates="contact", cascade="all, delete-orphan")
