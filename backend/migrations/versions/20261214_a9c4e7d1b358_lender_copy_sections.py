"""sections chosen for the lender's copy of the application PDF

Revision ID: a9c4e7d1b358
Revises: f6b3d8e2a175
Create Date: 2026-12-14 09:00:00
"""
from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision: str = 'a9c4e7d1b358'
down_revision: str | None = 'f6b3d8e2a175'
branch_labels = None
depends_on = None


def upgrade() -> None:
    # The frozen legacy path's create_all uses today's models.
    have = {c['name'] for c in sa.inspect(op.get_bind()).get_columns('loan_applications')}
    if 'lender_copy_sections' not in have:
        with op.batch_alter_table('loan_applications', schema=None) as batch_op:
            batch_op.add_column(sa.Column('lender_copy_sections', sa.Text(), nullable=True))


def downgrade() -> None:
    with op.batch_alter_table('loan_applications', schema=None) as batch_op:
        batch_op.drop_column('lender_copy_sections')
