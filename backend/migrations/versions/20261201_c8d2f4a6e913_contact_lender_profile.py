"""contact lender profile: address and employment history, profile sections

Revision ID: c8d2f4a6e913
Revises: b4e7a1c9d352
Create Date: 2026-12-01 10:00:00

A person's profile now carries what lenders ask for on every loan: three
years of home addresses and employment (contact_addresses,
contact_employments), the living situation, notes explaining a short history,
and an encrypted JSON document (contacts.profile_data) with personal
references, landlord, accountant, monthly income and the statement of
financial position. Nothing is backfilled — the profile page offers the
addresses and employers from the person's applications to add with dates.
"""
from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision: str = 'c8d2f4a6e913'
down_revision: str | None = 'b4e7a1c9d352'
branch_labels = None
depends_on = None

NEW_COLUMNS = (
    ('residential_status', sa.String(length=30)),
    ('address_history_note', sa.Text()),
    ('employment_history_note', sa.Text()),
    ('profile_data', sa.Text()),
)


def _history_table(name: str, columns: list) -> None:
    op.create_table(
        name,
        sa.Column('id', sa.String(length=36), nullable=False),
        sa.Column('tenant_id', sa.String(length=36), nullable=True),
        sa.Column('contact_id', sa.String(length=36), nullable=False),
        *columns,
        sa.Column('from_month', sa.String(length=7), nullable=True),
        sa.Column('to_month', sa.String(length=7), nullable=True),
        sa.Column('created_at', sa.DateTime(), nullable=False),
        sa.ForeignKeyConstraint(['contact_id'], ['contacts.id'], ondelete='CASCADE'),
        sa.ForeignKeyConstraint(['tenant_id'], ['tenants.id']),
        sa.PrimaryKeyConstraint('id'),
    )
    with op.batch_alter_table(name, schema=None) as batch_op:
        batch_op.create_index(batch_op.f(f'ix_{name}_contact_id'), ['contact_id'], unique=False)
        batch_op.create_index(batch_op.f(f'ix_{name}_tenant_id'), ['tenant_id'], unique=False)


def upgrade() -> None:
    # The frozen legacy path's create_all uses today's models, so any of this
    # may already exist.
    inspector = sa.inspect(op.get_bind())
    have = {c['name'] for c in inspector.get_columns('contacts')}
    missing = [(n, t) for n, t in NEW_COLUMNS if n not in have]
    if missing:
        with op.batch_alter_table('contacts', schema=None) as batch_op:
            for name, type_ in missing:
                batch_op.add_column(sa.Column(name, type_, nullable=True))
    tables = set(inspector.get_table_names())
    if 'contact_addresses' not in tables:
        _history_table('contact_addresses', [
            sa.Column('address', sa.Text(), nullable=False),
            sa.Column('suburb', sa.Text(), nullable=True),
            sa.Column('state', sa.String(length=10), nullable=True),
            sa.Column('postcode', sa.Text(), nullable=True),
        ])
    if 'contact_employments' not in tables:
        _history_table('contact_employments', [
            sa.Column('employer', sa.String(length=200), nullable=False),
            sa.Column('occupation', sa.String(length=200), nullable=True),
            sa.Column('employment_type', sa.String(length=30), nullable=True),
        ])


def downgrade() -> None:
    for name in ('contact_employments', 'contact_addresses'):
        with op.batch_alter_table(name, schema=None) as batch_op:
            batch_op.drop_index(batch_op.f(f'ix_{name}_tenant_id'))
            batch_op.drop_index(batch_op.f(f'ix_{name}_contact_id'))
        op.drop_table(name)
    with op.batch_alter_table('contacts', schema=None) as batch_op:
        for name, _ in reversed(NEW_COLUMNS):
            batch_op.drop_column(name)
