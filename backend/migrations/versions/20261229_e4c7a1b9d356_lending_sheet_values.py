"""what the client's loan sheet said when a loan was imported

Revision ID: e4c7a1b9d356
Revises: d2b8e6f4a917
Create Date: 2026-12-29 21:00:00

Lets a later upload of the same sheet tell a figure changed in the sheet from
one the desk corrected in the portal (services/loan_sheet_update.py). Empty on
loans imported before this.
"""
from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "e4c7a1b9d356"
down_revision = "d2b8e6f4a917"
branch_labels = None
depends_on = None

TABLE = "lending_history_entries"


def _has_column(name: str) -> bool:
    return name in {c["name"] for c in sa.inspect(op.get_bind()).get_columns(TABLE)}


def upgrade() -> None:
    if not _has_column("sheet_values"):
        with op.batch_alter_table(TABLE) as batch:
            batch.add_column(sa.Column("sheet_values", sa.Text(), nullable=True))


def downgrade() -> None:
    if _has_column("sheet_values"):
        with op.batch_alter_table(TABLE) as batch:
            batch.drop_column("sheet_values")
