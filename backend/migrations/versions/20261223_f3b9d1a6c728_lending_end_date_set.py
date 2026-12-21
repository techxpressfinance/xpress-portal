"""mark whether a closed loan's end date was chosen by the desk

Revision ID: f3b9d1a6c728
Revises: e7a2c4d9b610
Create Date: 2026-12-23 09:00:00

Until the desk had to pick the day a loan was paid off / sold / refinanced,
closing it stamped the moment someone clicked. ``end_date_set`` tells the two
apart: those older closures read "date not set" until someone enters the real
day. A date entered by hand is stored at noon UTC, so closures already at
exactly noon are taken as chosen.
"""
from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "f3b9d1a6c728"
down_revision = "e7a2c4d9b610"
branch_labels = None
depends_on = None

TABLE = "lending_history_entries"


def _has_column(name: str) -> bool:
    return name in {c["name"] for c in sa.inspect(op.get_bind()).get_columns(TABLE)}


def upgrade() -> None:
    if not _has_column("end_date_set"):
        with op.batch_alter_table(TABLE) as batch:
            batch.add_column(sa.Column("end_date_set", sa.Boolean(), nullable=False, server_default=sa.false()))

    bind = op.get_bind()
    entries = sa.table(TABLE, sa.column("id", sa.String), sa.column("closure_status", sa.String),
                       sa.column("closed_at", sa.DateTime), sa.column("end_date_set", sa.Boolean))
    rows = bind.execute(sa.select(entries.c.id, entries.c.closed_at)
                        .where(entries.c.closure_status.isnot(None), entries.c.closed_at.isnot(None))).all()
    chosen = [r.id for r in rows
              if (r.closed_at.hour, r.closed_at.minute, r.closed_at.second, r.closed_at.microsecond) == (12, 0, 0, 0)]
    if chosen:
        bind.execute(entries.update().where(entries.c.id.in_(chosen)).values(end_date_set=True))


def downgrade() -> None:
    if _has_column("end_date_set"):
        with op.batch_alter_table(TABLE) as batch:
            batch.drop_column("end_date_set")
