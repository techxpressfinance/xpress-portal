"""lender Q&A notes and sharing loan notes with related contacts/entities

Revision ID: d5b8e3f1a947
Revises: a9c4e7d1b358
Create Date: 2026-12-21 10:00:00

Lender Q&A notes keep the lender's question in ``content`` and the team's answer
in the new ``answer`` column (stamped with who answered and when).
``application_note_shares`` puts a loan note onto a related contact's or entity's
record. Nothing to backfill.
"""
from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision: str = 'd5b8e3f1a947'
down_revision: str | None = 'a9c4e7d1b358'
branch_labels = None
depends_on = None


def upgrade() -> None:
    bind = op.get_bind()
    # The frozen legacy path's create_all uses today's models, so any of this
    # may already exist.
    have = {c['name'] for c in sa.inspect(bind).get_columns('application_notes')}
    with op.batch_alter_table('application_notes', schema=None) as batch_op:
        if 'answer' not in have:
            batch_op.add_column(sa.Column('answer', sa.Text(), nullable=True))
        if 'answered_at' not in have:
            batch_op.add_column(sa.Column('answered_at', sa.DateTime(), nullable=True))
        if 'answered_by_id' not in have:
            batch_op.add_column(sa.Column('answered_by_id', sa.String(length=36), nullable=True))
            batch_op.create_foreign_key(
                'fk_application_notes_answered_by_id_users', 'users', ['answered_by_id'], ['id']
            )

    if 'application_note_shares' not in sa.inspect(bind).get_table_names():
        op.create_table(
            'application_note_shares',
            sa.Column('id', sa.String(length=36), nullable=False),
            sa.Column('tenant_id', sa.String(length=36), nullable=True),
            sa.Column('note_id', sa.String(length=36), nullable=False),
            sa.Column('contact_id', sa.String(length=36), nullable=True),
            sa.Column('organization_id', sa.String(length=36), nullable=True),
            sa.Column('relationship_label', sa.String(length=120), nullable=True),
            sa.Column('shared_by_id', sa.String(length=36), nullable=True),
            sa.Column('shared_at', sa.DateTime(), nullable=False),
            sa.CheckConstraint(
                '(contact_id IS NULL) <> (organization_id IS NULL)', name='ck_note_share_one_target'
            ),
            sa.ForeignKeyConstraint(['contact_id'], ['contacts.id'], ondelete='CASCADE'),
            sa.ForeignKeyConstraint(['note_id'], ['application_notes.id'], ondelete='CASCADE'),
            sa.ForeignKeyConstraint(['organization_id'], ['organizations.id'], ondelete='CASCADE'),
            sa.ForeignKeyConstraint(['shared_by_id'], ['users.id'], ondelete='SET NULL'),
            sa.ForeignKeyConstraint(['tenant_id'], ['tenants.id']),
            sa.PrimaryKeyConstraint('id'),
        )
        with op.batch_alter_table('application_note_shares', schema=None) as batch_op:
            batch_op.create_index(batch_op.f('ix_application_note_shares_contact_id'), ['contact_id'], unique=False)
            batch_op.create_index(batch_op.f('ix_application_note_shares_note_id'), ['note_id'], unique=False)
            batch_op.create_index(batch_op.f('ix_application_note_shares_organization_id'), ['organization_id'], unique=False)
            batch_op.create_index(batch_op.f('ix_application_note_shares_tenant_id'), ['tenant_id'], unique=False)
            batch_op.create_index('uq_note_share_contact', ['note_id', 'contact_id'], unique=True)
            batch_op.create_index('uq_note_share_org', ['note_id', 'organization_id'], unique=True)


def downgrade() -> None:
    op.drop_table('application_note_shares')
    with op.batch_alter_table('application_notes', schema=None) as batch_op:
        batch_op.drop_constraint('fk_application_notes_answered_by_id_users', type_='foreignkey')
        batch_op.drop_column('answered_by_id')
        batch_op.drop_column('answered_at')
        batch_op.drop_column('answer')
