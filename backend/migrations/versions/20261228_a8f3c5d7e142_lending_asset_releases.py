"""assets struck off a loan that carries on, with the payment received

Revision ID: a8f3c5d7e142
Revises: c6e1f9b4d273
Create Date: 2026-12-28 21:00:00
"""
from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "a8f3c5d7e142"
down_revision = "c6e1f9b4d273"
branch_labels = None
depends_on = None

TABLE = "lending_asset_releases"


def upgrade() -> None:
    # The frozen legacy path's create_all uses today's models, so it may exist.
    if TABLE in sa.inspect(op.get_bind()).get_table_names():
        return
    op.create_table(
        TABLE,
        sa.Column("id", sa.String(length=36), nullable=False),
        sa.Column("tenant_id", sa.String(length=36), nullable=True),
        sa.Column("entry_id", sa.String(length=36), nullable=False),
        sa.Column("kind", sa.String(length=10), nullable=False),
        sa.Column("identifier", sa.String(length=200), nullable=False),
        sa.Column("asset_description", sa.Text(), nullable=True),
        sa.Column("outcome", sa.String(length=20), nullable=False),
        sa.Column("released_on", sa.Date(), nullable=False),
        sa.Column("amount_received", sa.Float(), nullable=False),
        sa.Column("notes", sa.Text(), nullable=True),
        sa.Column("created_by_user_id", sa.String(length=36), nullable=True),
        sa.Column("created_at", sa.DateTime(), nullable=False),
        sa.ForeignKeyConstraint(["entry_id"], ["lending_history_entries.id"], ondelete="CASCADE"),
        sa.ForeignKeyConstraint(["tenant_id"], ["tenants.id"]),
        sa.PrimaryKeyConstraint("id"),
    )
    for column in ("tenant_id", "entry_id", "identifier"):
        op.create_index(f"ix_{TABLE}_{column}", TABLE, [column], unique=False)


def downgrade() -> None:
    op.drop_table(TABLE)
