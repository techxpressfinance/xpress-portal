"""employment history: employer contact, phone and address

Revision ID: e2a7c5b1f846
Revises: c8d2f4a6e913
Create Date: 2026-12-01 15:00:00

The lender's form asks, for each job, who to call to confirm it (contact or
supervisor and their number) and the employer's address.
"""
from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision: str = 'e2a7c5b1f846'
down_revision: str | None = 'c8d2f4a6e913'
branch_labels = None
depends_on = None

NEW_COLUMNS = (
    ('employer_contact', sa.String(length=200)),
    ('employer_phone', sa.String(length=50)),
    ('employer_address', sa.String(length=300)),
)


def upgrade() -> None:
    # The frozen legacy path's create_all uses today's models.
    have = {c['name'] for c in sa.inspect(op.get_bind()).get_columns('contact_employments')}
    missing = [(n, t) for n, t in NEW_COLUMNS if n not in have]
    if missing:
        with op.batch_alter_table('contact_employments', schema=None) as batch_op:
            for name, type_ in missing:
                batch_op.add_column(sa.Column(name, type_, nullable=True))


def downgrade() -> None:
    with op.batch_alter_table('contact_employments', schema=None) as batch_op:
        for name, _ in reversed(NEW_COLUMNS):
            batch_op.drop_column(name)
