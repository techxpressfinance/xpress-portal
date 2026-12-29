"""arrears records know their loan on the schedule, payments missed and the day rectified

Revision ID: d2b8e6f4a917
Revises: a8f3c5d7e142
Create Date: 2026-12-29 10:00:00

``schedule_line_id`` is only the desk's own choice of loan. Left empty, the
record is matched to its loan on read (services/schedule_arrears.py).
``rectified_on`` stays empty on records already resolved: they only hold the
moment someone clicked, which isn't the day the client caught up.
"""
from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "d2b8e6f4a917"
down_revision = "a8f3c5d7e142"
branch_labels = None
depends_on = None

TABLE = "arrears_records"
INDEX = "ix_arrears_records_schedule_line_id"


def _columns() -> set[str]:
    return {c["name"] for c in sa.inspect(op.get_bind()).get_columns(TABLE)}


def _indexes() -> set[str]:
    return {i["name"] for i in sa.inspect(op.get_bind()).get_indexes(TABLE)}


def upgrade() -> None:
    # The frozen legacy path's create_all uses today's models, so they may exist.
    have = _columns()
    with op.batch_alter_table(TABLE) as batch:
        if "schedule_line_id" not in have:
            batch.add_column(sa.Column("schedule_line_id", sa.String(length=36), nullable=True))
        if "payments_missed" not in have:
            batch.add_column(sa.Column("payments_missed", sa.Integer(), nullable=True))
        if "rectified_on" not in have:
            batch.add_column(sa.Column("rectified_on", sa.Date(), nullable=True))
    if INDEX not in _indexes():
        op.create_index(INDEX, TABLE, ["schedule_line_id"], unique=False)


def downgrade() -> None:
    if INDEX in _indexes():
        op.drop_index(INDEX, table_name=TABLE)
    have = _columns()
    with op.batch_alter_table(TABLE) as batch:
        for name in ("rectified_on", "payments_missed", "schedule_line_id"):
            if name in have:
                batch.drop_column(name)
