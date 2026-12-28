from __future__ import annotations

import uuid
from datetime import date, datetime, timezone
from typing import Optional

from sqlalchemy import Date, DateTime, Float, ForeignKey, String, Text
from sqlalchemy.orm import Mapped, mapped_column, relationship

from app.database import Base


class LendingAssetRelease(Base):
    """One asset struck off a loan that carries on over the others: sold or
    liquidated, with the part payment that came in for it.

    While a row exists the asset is not on the loan (``LendingHistoryEntry.vin``
    / ``serial_numbers`` hold only what still secures it), so its VIN is free
    for another contract. Undoing puts it back and deletes the row
    (services/asset_release.py)."""

    __tablename__ = "lending_asset_releases"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=lambda: str(uuid.uuid4()))
    tenant_id: Mapped[Optional[str]] = mapped_column(String(36), ForeignKey("tenants.id"), index=True, nullable=True)
    entry_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("lending_history_entries.id", ondelete="CASCADE"), nullable=False, index=True
    )
    kind: Mapped[str] = mapped_column(String(10), nullable=False)  # vin | serial
    identifier: Mapped[str] = mapped_column(String(200), nullable=False, index=True)
    # The line taken out of the loan's asset details with it, if the desk chose one.
    asset_description: Mapped[Optional[str]] = mapped_column(Text, nullable=True)
    outcome: Mapped[str] = mapped_column(String(20), nullable=False)  # sold | liquidated
    released_on: Mapped[date] = mapped_column(Date, nullable=False)
    amount_received: Mapped[float] = mapped_column(Float, nullable=False)
    notes: Mapped[Optional[str]] = mapped_column(Text, nullable=True)
    created_by_user_id: Mapped[Optional[str]] = mapped_column(String(36), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=lambda: datetime.now(timezone.utc), nullable=False)

    entry = relationship("LendingHistoryEntry", back_populates="asset_releases")
