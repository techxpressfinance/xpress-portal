from __future__ import annotations

import uuid
from datetime import datetime, timezone
from typing import Optional

from sqlalchemy import DateTime, ForeignKey, String
from sqlalchemy.orm import Mapped, mapped_column

from app.database import Base
from app.models.encrypted_type import EncryptedString
from app.models.tenant_scoped import TenantScoped

# Lenders want three years of a person's addresses and employment (see
# frontend lib/addressHistory.ts for the coverage rule). Months are "YYYY-MM";
# a null to_month is the current address / job, a null from_month an unknown
# start (which can't count towards the three years).


def _now() -> datetime:
    return datetime.now(timezone.utc)


class ContactAddress(TenantScoped, Base):
    """One period at one home address. ``contacts.address`` and friends keep a
    copy of the current row, because applications and search read those."""

    __tablename__ = "contact_addresses"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=lambda: str(uuid.uuid4()))
    tenant_id: Mapped[Optional[str]] = mapped_column(String(36), ForeignKey("tenants.id"), index=True, nullable=True)
    contact_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("contacts.id", ondelete="CASCADE"), index=True, nullable=False
    )
    # A home address is personal information — encrypted like contacts.address.
    address: Mapped[str] = mapped_column(EncryptedString(), nullable=False)
    suburb: Mapped[Optional[str]] = mapped_column(EncryptedString(), nullable=True)
    state: Mapped[Optional[str]] = mapped_column(String(10), nullable=True)
    postcode: Mapped[Optional[str]] = mapped_column(EncryptedString(), nullable=True)
    from_month: Mapped[Optional[str]] = mapped_column(String(7), nullable=True)
    to_month: Mapped[Optional[str]] = mapped_column(String(7), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=_now, nullable=False)

    def one_line(self) -> str:
        locality = " ".join(p for p in (self.suburb, self.state, self.postcode) if p)
        return ", ".join(p for p in (self.address, locality) if p)


class ContactEmployment(TenantScoped, Base):
    """One job in a person's employment history."""

    __tablename__ = "contact_employments"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=lambda: str(uuid.uuid4()))
    tenant_id: Mapped[Optional[str]] = mapped_column(String(36), ForeignKey("tenants.id"), index=True, nullable=True)
    contact_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("contacts.id", ondelete="CASCADE"), index=True, nullable=False
    )
    employer: Mapped[str] = mapped_column(String(200), nullable=False)
    occupation: Mapped[Optional[str]] = mapped_column(String(200), nullable=True)
    # One of EMPLOYMENT_TYPES (app/schemas/contact_profile.py).
    employment_type: Mapped[Optional[str]] = mapped_column(String(30), nullable=True)
    employer_contact: Mapped[Optional[str]] = mapped_column(String(200), nullable=True)
    employer_phone: Mapped[Optional[str]] = mapped_column(String(50), nullable=True)
    employer_address: Mapped[Optional[str]] = mapped_column(String(300), nullable=True)
    from_month: Mapped[Optional[str]] = mapped_column(String(7), nullable=True)
    to_month: Mapped[Optional[str]] = mapped_column(String(7), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=_now, nullable=False)
