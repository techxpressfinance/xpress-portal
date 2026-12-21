"""several guarantors per lending-history / commitment line

Revision ID: e7a2c4d9b610
Revises: d5b8e3f1a947
Create Date: 2026-12-22 09:00:00

A loan line could name one guarantor (``lending_history_entries.
guaranteed_by_contact_id``). ``lending_guarantors`` holds any number; each line's
existing guarantor is carried over, then the old column is dropped.
"""
from __future__ import annotations

import uuid
from datetime import datetime, timezone

import sqlalchemy as sa
from alembic import op

revision: str = 'e7a2c4d9b610'
down_revision: str | None = 'd5b8e3f1a947'
branch_labels = None
depends_on = None


def upgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    # The frozen legacy path's create_all uses today's models, so the table may
    # already exist and the old column may never have been made.
    if 'lending_guarantors' not in inspector.get_table_names():
        op.create_table(
            'lending_guarantors',
            sa.Column('id', sa.String(length=36), nullable=False),
            sa.Column('tenant_id', sa.String(length=36), nullable=True),
            sa.Column('entry_id', sa.String(length=36), nullable=False),
            sa.Column('contact_id', sa.String(length=36), nullable=False),
            sa.Column('created_at', sa.DateTime(), nullable=False),
            sa.ForeignKeyConstraint(['contact_id'], ['contacts.id'], ondelete='CASCADE'),
            sa.ForeignKeyConstraint(['entry_id'], ['lending_history_entries.id'], ondelete='CASCADE'),
            sa.ForeignKeyConstraint(['tenant_id'], ['tenants.id']),
            sa.PrimaryKeyConstraint('id'),
        )
        with op.batch_alter_table('lending_guarantors', schema=None) as batch_op:
            batch_op.create_index(batch_op.f('ix_lending_guarantors_contact_id'), ['contact_id'], unique=False)
            batch_op.create_index(batch_op.f('ix_lending_guarantors_entry_id'), ['entry_id'], unique=False)
            batch_op.create_index(batch_op.f('ix_lending_guarantors_tenant_id'), ['tenant_id'], unique=False)
            batch_op.create_index('uq_lending_guarantor', ['entry_id', 'contact_id'], unique=True)

    columns = {c['name'] for c in sa.inspect(bind).get_columns('lending_history_entries')}
    if 'guaranteed_by_contact_id' not in columns:
        return

    # Carry each line's one guarantor over (only to a contact that still exists).
    entries = sa.table('lending_history_entries', sa.column('id'), sa.column('tenant_id'),
                       sa.column('guaranteed_by_contact_id'))
    contacts = sa.table('contacts', sa.column('id'))
    rows = bind.execute(
        sa.select(entries.c.id, entries.c.tenant_id, entries.c.guaranteed_by_contact_id)
        .where(entries.c.guaranteed_by_contact_id.isnot(None))
        .where(entries.c.guaranteed_by_contact_id.in_(sa.select(contacts.c.id)))
    ).fetchall()
    if rows:
        now = datetime.now(timezone.utc).replace(tzinfo=None)
        guarantors = sa.table('lending_guarantors', sa.column('id'), sa.column('tenant_id'), sa.column('entry_id'),
                              sa.column('contact_id'), sa.column('created_at'))
        op.bulk_insert(guarantors, [
            {'id': str(uuid.uuid4()), 'tenant_id': tenant_id, 'entry_id': entry_id, 'contact_id': contact_id,
             'created_at': now}
            for entry_id, tenant_id, contact_id in rows
        ])

    indexes = {i['name'] for i in sa.inspect(bind).get_indexes('lending_history_entries')}
    foreign_keys = [fk['name'] for fk in sa.inspect(bind).get_foreign_keys('lending_history_entries')
                    if fk['constrained_columns'] == ['guaranteed_by_contact_id'] and fk.get('name')]
    with op.batch_alter_table('lending_history_entries', schema=None) as batch_op:
        if 'ix_lending_history_entries_guaranteed_by_contact_id' in indexes:
            batch_op.drop_index('ix_lending_history_entries_guaranteed_by_contact_id')
        for name in foreign_keys:
            batch_op.drop_constraint(name, type_='foreignkey')
        batch_op.drop_column('guaranteed_by_contact_id')


def downgrade() -> None:
    bind = op.get_bind()
    with op.batch_alter_table('lending_history_entries', schema=None) as batch_op:
        batch_op.add_column(sa.Column('guaranteed_by_contact_id', sa.String(length=36), nullable=True))
        batch_op.create_foreign_key(
            'fk_lending_history_entries_guaranteed_by_contact_id_contacts', 'contacts',
            ['guaranteed_by_contact_id'], ['id'],
        )
        batch_op.create_index('ix_lending_history_entries_guaranteed_by_contact_id', ['guaranteed_by_contact_id'])
    # Each line keeps its earliest guarantor; any others are lost.
    bind.execute(sa.text(
        "UPDATE lending_history_entries SET guaranteed_by_contact_id = ("
        " SELECT g.contact_id FROM lending_guarantors g WHERE g.entry_id = lending_history_entries.id"
        " ORDER BY g.created_at LIMIT 1)"
    ))
    op.drop_table('lending_guarantors')
