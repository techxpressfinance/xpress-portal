"""signed profile snapshots on applications and their parties

Revision ID: f6b3d8e2a175
Revises: e2a7c5b1f846
Create Date: 2026-12-02 09:00:00

When an applicant or a party signs, their profile (histories, income,
expenses, statement of financial position…) is frozen onto the application
so the lender sees exactly what was signed, even if the profile changes later.
"""
from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision: str = 'f6b3d8e2a175'
down_revision: str | None = 'e2a7c5b1f846'
branch_labels = None
depends_on = None

ADD = {
    'loan_applications': (('profile_snapshot', sa.Text()), ('client_signed_at', sa.DateTime())),
    'loan_applicants': (('profile_snapshot', sa.Text()),),
}


def upgrade() -> None:
    # The frozen legacy path's create_all uses today's models.
    inspector = sa.inspect(op.get_bind())
    for table, columns in ADD.items():
        have = {c['name'] for c in inspector.get_columns(table)}
        missing = [(n, t) for n, t in columns if n not in have]
        if missing:
            with op.batch_alter_table(table, schema=None) as batch_op:
                for name, type_ in missing:
                    batch_op.add_column(sa.Column(name, type_, nullable=True))


def downgrade() -> None:
    for table, columns in ADD.items():
        with op.batch_alter_table(table, schema=None) as batch_op:
            for name, _ in reversed(columns):
                batch_op.drop_column(name)
