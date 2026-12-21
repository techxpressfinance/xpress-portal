from __future__ import annotations

import uuid
from datetime import datetime, timezone
from typing import Optional

from sqlalchemy import CheckConstraint, DateTime, ForeignKey, Index, String
from sqlalchemy.orm import Mapped, mapped_column, relationship

from app.database import Base
from app.models.tenant_scoped import TenantScoped


class ApplicationNoteShare(TenantScoped, Base):
    """A loan note shared onto a related record: a contact (an individual
    applicant, director, guarantor, trustee, beneficiary...) or an entity (the
    borrowing company, a trustee company, a guaranteeing company...).

    Shared notes stay staff-only. They show on that contact's or entity's page and
    in its notes-history export even when the record is not itself a party to the
    loan, as a trust's beneficiaries usually are not. Only records related to the
    loan can be chosen (``services/note_share_targets.py``).
    """

    __tablename__ = "application_note_shares"
    __table_args__ = (
        # NULLs are distinct on both dialects, so each index only bites on the
        # kind of target its row actually has.
        Index("uq_note_share_contact", "note_id", "contact_id", unique=True),
        Index("uq_note_share_org", "note_id", "organization_id", unique=True),
        CheckConstraint(
            "(contact_id IS NULL) <> (organization_id IS NULL)",
            name="ck_note_share_one_target",
        ),
    )

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=lambda: str(uuid.uuid4()))
    tenant_id: Mapped[Optional[str]] = mapped_column(String(36), ForeignKey("tenants.id"), index=True, nullable=True)
    note_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("application_notes.id", ondelete="CASCADE"), nullable=False, index=True
    )
    # Exactly one of these.
    contact_id: Mapped[Optional[str]] = mapped_column(
        String(36), ForeignKey("contacts.id", ondelete="CASCADE"), nullable=True, index=True
    )
    organization_id: Mapped[Optional[str]] = mapped_column(
        String(36), ForeignKey("organizations.id", ondelete="CASCADE"), nullable=True, index=True
    )
    # How the record related to the loan when the note was shared, e.g.
    # "Trustee (company)" or "Guarantor". Kept so the label survives the party
    # later being taken off the loan or the trust.
    relationship_label: Mapped[Optional[str]] = mapped_column(String(120), nullable=True)
    shared_by_id: Mapped[Optional[str]] = mapped_column(String(36), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    shared_at: Mapped[datetime] = mapped_column(DateTime, default=lambda: datetime.now(timezone.utc), nullable=False)

    note = relationship("ApplicationNote", back_populates="shares")
    contact = relationship("Contact", foreign_keys=[contact_id])
    organization = relationship("Organization", foreign_keys=[organization_id])
    shared_by = relationship("User", foreign_keys=[shared_by_id])
