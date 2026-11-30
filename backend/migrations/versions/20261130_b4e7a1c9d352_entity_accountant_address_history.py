"""entity accountant details and business address history

Revision ID: b4e7a1c9d352
Revises: 7d2e5b9c4a18
Create Date: 2026-11-30 12:00:00

Lenders want an entity's accountant and every business address over the last
three years (or since registration, for a younger business). Adds the
accountant columns and a note explaining a short address history to
organizations, and an organization_addresses table holding the history.
organizations.address stays as the current address everything else reads.
"""
from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision: str = 'b4e7a1c9d352'
down_revision: str | None = '7d2e5b9c4a18'
branch_labels = None
depends_on = None

NEW_COLUMNS = (
    ('address_history_note', sa.Text()),
    ('accountant_firm', sa.String(length=200)),
    ('accountant_name', sa.String(length=200)),
    ('accountant_phone', sa.String(length=50)),
    ('accountant_email', sa.String(length=200)),
    ('accountant_address', sa.String(length=500)),
)


def upgrade() -> None:
    # The frozen legacy path's create_all uses today's models, so any of this
    # may already exist.
    inspector = sa.inspect(op.get_bind())
    have = {c['name'] for c in inspector.get_columns('organizations')}
    missing = [(name, type_) for name, type_ in NEW_COLUMNS if name not in have]
    if missing:
        with op.batch_alter_table('organizations', schema=None) as batch_op:
            for name, type_ in missing:
                batch_op.add_column(sa.Column(name, type_, nullable=True))

    if 'organization_addresses' not in inspector.get_table_names():
        op.create_table(
            'organization_addresses',
            sa.Column('id', sa.String(length=36), nullable=False),
            sa.Column('tenant_id', sa.String(length=36), nullable=True),
            sa.Column('organization_id', sa.String(length=36), nullable=False),
            sa.Column('address', sa.String(length=300), nullable=False),
            sa.Column('suburb', sa.String(length=100), nullable=True),
            sa.Column('state', sa.String(length=10), nullable=True),
            sa.Column('postcode', sa.String(length=10), nullable=True),
            sa.Column('from_month', sa.String(length=7), nullable=True),
            sa.Column('to_month', sa.String(length=7), nullable=True),
            sa.Column('created_at', sa.DateTime(), nullable=False),
            sa.ForeignKeyConstraint(['organization_id'], ['organizations.id'], ondelete='CASCADE'),
            sa.ForeignKeyConstraint(['tenant_id'], ['tenants.id']),
            sa.PrimaryKeyConstraint('id'),
        )
        with op.batch_alter_table('organization_addresses', schema=None) as batch_op:
            batch_op.create_index(batch_op.f('ix_organization_addresses_organization_id'), ['organization_id'], unique=False)
            batch_op.create_index(batch_op.f('ix_organization_addresses_tenant_id'), ['tenant_id'], unique=False)


def downgrade() -> None:
    with op.batch_alter_table('organization_addresses', schema=None) as batch_op:
        batch_op.drop_index(batch_op.f('ix_organization_addresses_tenant_id'))
        batch_op.drop_index(batch_op.f('ix_organization_addresses_organization_id'))
    op.drop_table('organization_addresses')
    with op.batch_alter_table('organizations', schema=None) as batch_op:
        for name, _ in reversed(NEW_COLUMNS):
            batch_op.drop_column(name)
