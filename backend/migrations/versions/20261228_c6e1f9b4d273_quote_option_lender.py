"""say which of a quote sheet's lenders an option belongs to

Revision ID: c6e1f9b4d273
Revises: b4d7f2a8c315
Create Date: 2026-12-28 17:30:00

A client quote can compare up to four lenders. Each option carries its lender's
position on the sheet (0 = the first). Every existing sheet quotes one lender,
so its options are all position 0.
"""
from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "c6e1f9b4d273"
down_revision = "b4d7f2a8c315"
branch_labels = None
depends_on = None

TABLE = "quote_options"


def _has_column(name: str) -> bool:
    return name in {c["name"] for c in sa.inspect(op.get_bind()).get_columns(TABLE)}


def upgrade() -> None:
    if not _has_column("lender_index"):
        with op.batch_alter_table(TABLE) as batch:
            batch.add_column(sa.Column("lender_index", sa.Integer(), nullable=False, server_default="0"))


def downgrade() -> None:
    if _has_column("lender_index"):
        with op.batch_alter_table(TABLE) as batch:
            batch.drop_column("lender_index")
