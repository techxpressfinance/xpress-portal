"""client alerts belong to the borrower, not the file's owner account

Revision ID: 7d2e5b9c4a18
Revises: a6c41e9b7d20
Create Date: 2026-11-29 12:00:00

An alert was keyed on the owning user of the file it was raised on
(client_alerts.client_id), so every file sharing that owner showed it — an
alert raised on an entity's file also showed on the owner's personal file, and
on files a staff member created, on every file of theirs. Alerts now carry one
subject: organization_id (entity files), contact_id (the person — the file's
contact, or the owning client's linked contact), client_id (a client with no
contact yet), or application_id. client_id becomes optional.

Existing alerts are moved where the file they came from is known: a clawback's
alert to its file's subject; any other alert whose owner's live files all point
at one subject, to that subject. An alert whose owner has files for several
borrowers can't be placed and keeps client_id as it was.
"""
from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision: str = '7d2e5b9c4a18'
down_revision: str | None = 'a6c41e9b7d20'
branch_labels = None
depends_on = None

NEW = (
    ('organization_id', 'organizations'),
    ('contact_id', 'contacts'),
    ('application_id', 'loan_applications'),
)


def _columns() -> dict[str, dict]:
    return {c["name"]: c for c in sa.inspect(op.get_bind()).get_columns('client_alerts')}


def _indexes() -> set[str]:
    return {i["name"] for i in sa.inspect(op.get_bind()).get_indexes('client_alerts')}


def upgrade() -> None:
    # SQLite runs batch_alter_table as copy-to-temp-table + rename without
    # transactional DDL, so a run killed midway (e.g. a --reload restart)
    # leaves _alembic_tmp_client_alerts behind and every retry fails on it.
    # The temp table is only ever a partial copy; the real table is intact.
    bind = op.get_bind()
    if bind.dialect.name == 'sqlite' and '_alembic_tmp_client_alerts' in sa.inspect(bind).get_table_names():
        op.drop_table('_alembic_tmp_client_alerts')

    # The frozen legacy path's create_all uses today's models, so the columns
    # may already exist; add only what is missing.
    have = _columns()
    with op.batch_alter_table('client_alerts', schema=None) as batch_op:
        for name, table in NEW:
            if name not in have:
                batch_op.add_column(sa.Column(name, sa.String(length=36), nullable=True))
                batch_op.create_foreign_key(f'fk_client_alerts_{name}_{table}', table, [name], ['id'],
                                            ondelete='CASCADE')
        if not have['client_id'].get('nullable', False):
            batch_op.alter_column('client_id', existing_type=sa.String(length=36), nullable=True)
    indexes = _indexes()
    with op.batch_alter_table('client_alerts', schema=None) as batch_op:
        for name, _ in NEW:
            if f'ix_client_alerts_{name}' not in indexes:
                batch_op.create_index(batch_op.f(f'ix_client_alerts_{name}'), [name], unique=False)

    _backfill()


def _backfill() -> None:
    bind = op.get_bind()
    clients = {r[0]: r[1] for r in bind.execute(sa.text(
        "SELECT id, contact_id FROM users WHERE role = 'client' AND deleted_at IS NULL"))}
    apps = {
        r[0]: r for r in bind.execute(sa.text(
            "SELECT id, user_id, applicant_type, business_organization_id, contact_id, deleted_at "
            "FROM loan_applications"))
    }

    def subject(app_id: str) -> tuple[str, str]:
        # Mirrors app/services/client_alerts.subject_for.
        _, user_id, applicant_type, org_id, contact_id, _ = apps[app_id]
        if applicant_type == 'company' and org_id:
            return 'organization_id', org_id
        if contact_id:
            return 'contact_id', contact_id
        if user_id in clients:
            return ('contact_id', clients[user_id]) if clients[user_id] else ('client_id', user_id)
        return 'application_id', app_id

    live_by_owner: dict[str, list[str]] = {}
    for app_id, row in apps.items():
        if row[5] is None and row[1]:
            live_by_owner.setdefault(row[1], []).append(app_id)

    clawback_app = {r[0]: r[1] for r in bind.execute(sa.text(
        "SELECT client_alert_id, application_id FROM application_clawbacks WHERE client_alert_id IS NOT NULL"))}

    alerts = bind.execute(sa.text(
        "SELECT id, client_id FROM client_alerts WHERE client_id IS NOT NULL "
        "AND organization_id IS NULL AND contact_id IS NULL AND application_id IS NULL")).fetchall()
    for alert_id, owner_id in alerts:
        if alert_id in clawback_app and clawback_app[alert_id] in apps:
            target = subject(clawback_app[alert_id])
        else:
            subjects = {subject(a) for a in live_by_owner.get(owner_id, [])}
            if len(subjects) != 1:
                # Several borrowers (or none): can't tell which it was about.
                # A client's alert stays on their account, which their own
                # files still show (see services/client_alerts.alerts_for).
                continue
            target = subjects.pop()
        column, value = target
        if column == 'client_id' or (column == 'contact_id' and clients.get(owner_id) == value):
            continue  # the owning client's own files already show it
        bind.execute(
            sa.text(f"UPDATE client_alerts SET {column} = :v, client_id = NULL WHERE id = :id"),
            {"v": value, "id": alert_id},
        )


def downgrade() -> None:
    # Alerts with no client_id (entity/contact/file alerts) can't go back to a
    # NOT NULL client_id; give them the owner of a file they belong to.
    bind = op.get_bind()
    bind.execute(sa.text(
        "UPDATE client_alerts SET client_id = ("
        "  SELECT la.user_id FROM loan_applications la WHERE la.id = client_alerts.application_id"
        ") WHERE client_id IS NULL AND application_id IS NOT NULL"))
    bind.execute(sa.text(
        "UPDATE client_alerts SET client_id = ("
        "  SELECT la.user_id FROM loan_applications la WHERE la.business_organization_id = client_alerts.organization_id"
        "  ORDER BY la.created_at LIMIT 1"
        ") WHERE client_id IS NULL AND organization_id IS NOT NULL"))
    bind.execute(sa.text(
        "UPDATE client_alerts SET client_id = ("
        "  SELECT la.user_id FROM loan_applications la WHERE la.contact_id = client_alerts.contact_id"
        "  ORDER BY la.created_at LIMIT 1"
        ") WHERE client_id IS NULL AND contact_id IS NOT NULL"))
    bind.execute(sa.text("DELETE FROM client_alerts WHERE client_id IS NULL"))
    with op.batch_alter_table('client_alerts', schema=None) as batch_op:
        for name, table in reversed(NEW):
            batch_op.drop_index(batch_op.f(f'ix_client_alerts_{name}'))
            batch_op.drop_constraint(f'fk_client_alerts_{name}_{table}', type_='foreignkey')
            batch_op.drop_column(name)
        batch_op.alter_column('client_id', existing_type=sa.String(length=36), nullable=False)
