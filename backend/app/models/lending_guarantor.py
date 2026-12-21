from __future__ import annotations

import uuid
from datetime import UTC, datetime

from sqlalchemy import DateTime, ForeignKey, Index, String
from sqlalchemy.orm import Mapped, mapped_column, relationship

from app.database import Base


class LendingGuarantor(Base):
    """A person guaranteeing a loan line on the lending history / commitment
    schedule (``LendingHistoryEntry``) — a loan held elsewhere, or one of ours
    the desk records guarantors against. A loan can have several.

    Guarantors on our own applications live on the application itself
    (``LoanApplicant`` with ``role == "guarantor"``, and the signatories of an
    ``ApplicationGuarantor``); the guarantee-exposure chart reads both
    (``services/org_chart.py``).
    """

    __tablename__ = "lending_guarantors"
    __table_args__ = (Index("uq_lending_guarantor", "entry_id", "contact_id", unique=True),)

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=lambda: str(uuid.uuid4()))
    tenant_id: Mapped[str | None] = mapped_column(String(36), ForeignKey("tenants.id"), index=True, nullable=True)
    entry_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("lending_history_entries.id", ondelete="CASCADE"), nullable=False, index=True
    )
    contact_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("contacts.id", ondelete="CASCADE"), nullable=False, index=True
    )
    created_at: Mapped[datetime] = mapped_column(DateTime, default=lambda: datetime.now(UTC), nullable=False)

    entry = relationship("LendingHistoryEntry", back_populates="guarantor_links")
    contact = relationship("Contact", foreign_keys=[contact_id])
