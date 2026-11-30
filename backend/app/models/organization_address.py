from __future__ import annotations

import uuid
from datetime import datetime, timezone
from typing import Optional

from sqlalchemy import DateTime, ForeignKey, String
from sqlalchemy.orm import Mapped, mapped_column

from app.database import Base
from app.models.tenant_scoped import TenantScoped


class OrganizationAddress(TenantScoped, Base):
    """One period at one address in an entity's business address history.

    Lenders want the last three years of addresses, or every address since the
    business started if it is younger than that. Months are "YYYY-MM" strings:
    the precision a borrower actually knows. ``to_month`` is null on the current
    address; ``from_month`` is null when the start isn't known yet (such a row
    can't count towards the three years).

    ``organizations.address`` keeps a copy of the current row's text, because
    applications, search and the printed forms read that one field."""

    __tablename__ = "organization_addresses"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=lambda: str(uuid.uuid4()))
    tenant_id: Mapped[Optional[str]] = mapped_column(String(36), ForeignKey("tenants.id"), index=True, nullable=True)
    organization_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("organizations.id", ondelete="CASCADE"), index=True, nullable=False
    )
    address: Mapped[str] = mapped_column(String(300), nullable=False)
    suburb: Mapped[Optional[str]] = mapped_column(String(100), nullable=True)
    state: Mapped[Optional[str]] = mapped_column(String(10), nullable=True)
    postcode: Mapped[Optional[str]] = mapped_column(String(10), nullable=True)
    from_month: Mapped[Optional[str]] = mapped_column(String(7), nullable=True)
    to_month: Mapped[Optional[str]] = mapped_column(String(7), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=lambda: datetime.now(timezone.utc), nullable=False)

    def one_line(self) -> str:
        locality = " ".join(p for p in (self.suburb, self.state, self.postcode) if p)
        return ", ".join(p for p in (self.address, locality) if p)
