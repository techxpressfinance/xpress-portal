"""mark a loan as arranged by us without a portal application behind it

Revision ID: b4d7f2a8c315
Revises: f3b9d1a6c728
Create Date: 2026-12-25 09:00:00

A lending line counted as ours only when it came from a settled application in
the portal. Loans we arranged before the portal (imported from the desk's
spreadsheets) have none, so they carry this flag instead. Lines that do have an
application stay ours through it; the flag is only for those without.
"""
from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "b4d7f2a8c315"
down_revision = "f3b9d1a6c728"
branch_labels = None
depends_on = None

TABLE = "lending_history_entries"


def _has_column(name: str) -> bool:
    return name in {c["name"] for c in sa.inspect(op.get_bind()).get_columns(TABLE)}


def upgrade() -> None:
    if not _has_column("arranged_by_us"):
        with op.batch_alter_table(TABLE) as batch:
            batch.add_column(sa.Column("arranged_by_us", sa.Boolean(), nullable=False, server_default=sa.false()))


def downgrade() -> None:
    if _has_column("arranged_by_us"):
        with op.batch_alter_table(TABLE) as batch:
            batch.drop_column("arranged_by_us")
