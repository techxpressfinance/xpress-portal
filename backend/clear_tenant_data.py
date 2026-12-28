"""
Clear a tenant's client data, keeping its lenders, referrers, staff and setup.

There is no undo. Take an RDS snapshot first, and stop the backend while it runs.

    source venv/bin/activate

    # 1. Look: counts only, changes nothing.
    python3 clear_tenant_data.py --tenant-slug default

    # 2. Clear the database. Asks you to type a confirmation. All or nothing:
    #    any problem rolls the whole thing back.
    python3 clear_tenant_data.py --tenant-slug default --execute --snapshot <RDS snapshot name>

    # 3. Later, once you are sure: delete the uploaded files those records
    #    owned, from the list step 2 wrote. An RDS snapshot can't bring files back.
    python3 clear_tenant_data.py --tenant-slug default --delete-files <list written by step 2>

Kept: lenders and their contacts; referrer, admin and broker logins; boards,
stages, gates, notification rules and decline reasons; broker groups; each
referrer's own tracking link. Everything else goes, the private ledger included.
"""
from __future__ import annotations

import argparse
import json
import os
import sys
from datetime import UTC, datetime
from pathlib import Path

from sqlalchemy import (
    ColumnElement,
    Table,
    and_,
    delete,
    false,
    func,
    inspect,
    or_,
    select,
    tuple_,
    update,
)
from sqlalchemy.engine import Connection
from sqlalchemy.exc import IntegrityError

import app.models  # noqa: F401 — registers every model on Base.metadata
from app.database import Base, engine
from app.models.user import UserRole

TABLES = Base.metadata.tables

# Every table is in exactly one of these. A new one belongs to neither until
# someone decides, and the script refuses to run meanwhile.
KEEP = frozenset({
    "tenants", "lenders", "lender_contacts",
    "kanban_boards", "kanban_columns", "kanban_column_gates", "stage_notification_rules",
    "decline_reasons", "broker_groups", "broker_group_members",
    # Logged-out sessions: dropping these would let an old token back in.
    "token_blacklist",
})
PARTIAL = frozenset({
    "users",           # client logins go
    "tracking_links",  # deal links go, each referrer's own link stays
})
CLEAR = frozenset({
    "activity_logs", "application_brokers", "application_calculators", "application_clawbacks",
    "application_guarantors", "application_note_shares", "application_notes", "application_referrer_changes", "application_stage_placements",
    "approval_conditions", "arrears_attachments", "arrears_contact_attempts", "arrears_events",
    "arrears_record_lenders", "arrears_records", "arrears_snapshots", "checklist_items", "client_alerts",
    "client_messages", "contact_addresses", "contact_employments", "contact_organizations", "contacts",
    "direct_messages", "document_requests", "documents", "entity_notes", "external_referrals",
    "lead_stage_placements", "leads", "ledger_audit_events", "ledger_deal_shares", "ledger_deals", "ledger_grants",
    "ledger_invoices", "ledger_months", "ledger_payees", "ledger_payments", "ledger_receipts", "ledger_settings",
    "lender_submissions", "lending_asset_releases", "lending_guarantors", "lending_history_entries", "loan_applicants", "loan_applications", "notification_outbox",
    "notifications", "organization_addresses", "organizations", "quote_options", "quote_sheets", "referrals",
    "service_request_attachments", "service_request_brokers", "service_request_checklist_items",
    "service_request_notes", "service_request_orders", "service_requests", "settled_deal_parties",
    "settled_deal_snapshots", "settlement_checklists", "stage_transitions", "task_attachments", "tasks",
    "tax_invoices", "trust_parties",
})
# Columns naming a stored file, on any table.
FILE_COLUMNS = ("file_path", "logo_path", "business_logo_path", "business_letterhead_path")


class ClearError(Exception):
    """Stops the run; nothing is committed."""


def check_tables(conn: Connection) -> None:
    unsorted = set(TABLES) ^ (KEEP | PARTIAL | CLEAR)
    if unsorted:
        raise ClearError(f"Not listed as kept or cleared in this script: {sorted(unsorted)}")
    strangers = set(inspect(conn).get_table_names()) - set(TABLES) - {"alembic_version"}
    if strangers:
        raise ClearError(f"The database has tables this build doesn't know: {sorted(strangers)}. Check them first.")


def is_only_tenant(conn: Connection) -> bool:
    return conn.scalar(select(func.count()).select_from(TABLES["tenants"])) == 1


def stray(table: Table):
    """Rows naming no tenant, or one that has since been deleted. The portal
    never shows them, but they can still hold a client's details."""
    return or_(table.c.tenant_id.is_(None), table.c.tenant_id.not_in(select(TABLES["tenants"].c.id)))


def doomed_rows(conn: Connection, tenant_id: str) -> dict[str, ColumnElement[bool]]:
    """{table: the WHERE for its rows that go}, for every table."""
    only_tenant = is_only_tenant(conn)
    where: dict[str, ColumnElement[bool]] = {}
    for table in Base.metadata.sorted_tables:  # parents first
        if table.name in KEEP:
            where[table.name] = false()
            continue
        # Spelt out so a row with no tenant is a plain no, not SQL's "unknown".
        mine = and_(table.c.tenant_id.isnot(None), table.c.tenant_id == tenant_id)
        if only_tenant:
            # There is nobody else a stray row could belong to.
            mine = or_(mine, stray(table))
        elif table.name in CLEAR:
            # Some child rows were saved without a tenant (a quote's options, an
            # application's brokers). They go with the record they hang off.
            parents = [
                col.in_(select(fk.column).where(where[fk.column.table.name]))
                for col in table.c for fk in col.foreign_keys
                if fk.column.table is not table and fk.column.table.name in CLEAR
            ]
            if parents:
                pk = list(table.primary_key)
                followers = conn.execute(select(*pk).where(stray(table), or_(*parents))).all()
                if followers:
                    mine = or_(mine, tuple_(*pk).in_([tuple(row) for row in followers]))
        if table.name == "users":
            mine = and_(mine, table.c.role == UserRole.client)
        elif table.name == "tracking_links":
            mine = and_(mine, or_(table.c.kind != "referrer", table.c.referrer_id.is_(None)))
        where[table.name] = mine
    return where


def count(conn: Connection, table: Table, where=None) -> int:
    stmt = select(func.count()).select_from(table)
    return conn.scalar(stmt if where is None else stmt.where(where))


def preview(conn: Connection, tenant_id: str) -> dict[str, tuple[int, int]]:
    """{table: (rows that go, rows in the table)}"""
    check_tables(conn)
    where = doomed_rows(conn, tenant_id)
    return {name: (count(conn, t, where[name]), count(conn, t)) for name, t in sorted(TABLES.items())}


def stray_rows(conn: Connection, tenant_id: str) -> dict[str, int]:
    """Stray rows left alone: several tenants share the database, and nothing
    ties these to a record of this one."""
    where = doomed_rows(conn, tenant_id)
    found = {n: count(conn, TABLES[n], and_(stray(TABLES[n]), ~where[n])) for n in sorted(CLEAR)}
    return {n: c for n, c in found.items() if c}


def doomed_files(conn: Connection, tenant_id: str) -> list[str]:
    where = doomed_rows(conn, tenant_id)
    paths: set[str] = set()
    for table in TABLES.values():
        for col in (table.c[c] for c in FILE_COLUMNS if c in table.c):
            paths.update(conn.scalars(select(col).where(where[table.name], col.isnot(None))))
    return sorted(paths - files_in_use(conn, tenant_id, after_clear=True))


def files_in_use(conn: Connection, tenant_id: str, after_clear: bool = False) -> set[str]:
    where = doomed_rows(conn, tenant_id) if after_clear else {}
    paths: set[str] = set()
    for table in TABLES.values():
        for col in (table.c[c] for c in FILE_COLUMNS if c in table.c):
            stmt = select(col).where(col.isnot(None))
            if after_clear:
                stmt = stmt.where(~where[table.name])
            paths.update(conn.scalars(stmt))
    return paths


def clear(conn: Connection, tenant_id: str) -> dict[str, int]:
    """Delete inside the caller's transaction. Raises if what is left isn't
    exactly what the preview said would be."""
    plan = preview(conn, tenant_id)
    where = doomed_rows(conn, tenant_id)

    # Let go of doomed rows from rows that stay, and from each other within a table.
    for table in Base.metadata.sorted_tables:
        for col in table.c:
            for fk in col.foreign_keys:
                target = fk.column.table
                if target.name in KEEP or (table.name in CLEAR and target is not table):
                    continue
                points_at_doomed = col.in_(select(fk.column).where(where[target.name]))
                if col.nullable:
                    conn.execute(update(table).where(points_at_doomed).values({col.name: None}))
                elif count(conn, table, and_(points_at_doomed, ~where[table.name])):
                    raise ClearError(f"{table.name}.{col.name} must name a user, and names a client login being removed")

    for table in reversed(Base.metadata.sorted_tables):
        if table.name not in KEEP:
            conn.execute(delete(table).where(where[table.name]))

    for name, (going, total) in plan.items():
        left = count(conn, TABLES[name])
        if left != total - going:
            raise ClearError(f"{name}: expected {total - going} rows to remain, found {left}")
    return {name: going for name, (going, _) in plan.items() if going}


def confirm(phrase: str) -> bool:
    try:
        return input(f'Type "{phrase}" to go ahead: ').strip() == phrase
    except EOFError:
        return False


def delete_files(conn: Connection, tenant_id: str, slug: str, manifest: Path) -> int:
    from app.services.s3_storage import delete_file

    data = json.loads(manifest.read_text())
    if data.get("tenant_id") != tenant_id:
        raise ClearError("That file list belongs to another tenant")
    in_use = files_in_use(conn, tenant_id)
    skipped = [p for p in data["files"] if p in in_use]
    files = [p for p in data["files"] if p not in in_use]
    print(f"{len(files)} files to delete for good; {len(skipped)} skipped because a record still uses them.")
    if not files:
        return 0
    if not confirm(f"delete files {slug}"):
        print("Nothing deleted.")
        return 1
    failed = 0
    for path in files:
        try:
            delete_file(path)
        except Exception as exc:  # noqa: BLE001 — one bad file mustn't strand the rest
            failed += 1
            print(f"  could not delete {path}: {exc}", file=sys.stderr)
    print(f"Deleted {len(files) - failed} files" + (f"; {failed} failed — run this again to retry." if failed else "."))
    return 1 if failed else 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--tenant-slug", required=True)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--execute", action="store_true", help="Delete the records (default: only show counts)")
    mode.add_argument("--delete-files", type=Path, metavar="LIST", help="Delete the files listed by an earlier --execute")
    parser.add_argument("--snapshot", help="Name of the snapshot you took; required with --execute")
    args = parser.parse_args(argv)
    if args.execute and not args.snapshot:
        parser.error("--execute needs --snapshot: take a database snapshot first and give its name")

    tenants = TABLES["tenants"]
    try:
        with engine.connect() as conn:
            tenant_id = conn.scalar(select(tenants.c.id).where(tenants.c.slug == args.tenant_slug))
            if not tenant_id:
                print(f"No tenant with slug {args.tenant_slug!r}", file=sys.stderr)
                return 1
            print(f"Database: {engine.url.render_as_string(hide_password=True)}")
            print(f"Tenant:   {args.tenant_slug}\n")

            if args.delete_files:
                return delete_files(conn, tenant_id, args.tenant_slug, args.delete_files)

            plan = preview(conn, tenant_id)
            files = doomed_files(conn, tenant_id)
            print(f"{'Table':<34}{'Delete':>8}{'Keep':>8}")
            for name, (going, total) in plan.items():
                if total:
                    print(f"{name:<34}{going:>8}{total - going:>8}")
            print(f"\n{sum(g for g, _ in plan.values())} records to delete, owning {len(files)} uploaded files.")
            users = TABLES["users"]
            staying = conn.execute(
                select(users.c.role, func.count())
                .where(~doomed_rows(conn, tenant_id)["users"], or_(users.c.tenant_id == tenant_id, stray(users)))
                .group_by(users.c.role)
            ).all()
            print("Logins kept: " + ", ".join(f"{n} {role.value}" for role, n in sorted(staying, key=lambda r: r[0].value)))
            for other_id, other_slug in conn.execute(
                select(tenants.c.id, tenants.c.slug).where(tenants.c.id != tenant_id).order_by(tenants.c.slug)
            ):
                apps = TABLES["loan_applications"]
                print(f"Not touched: tenant {other_slug!r}, with "
                      f"{count(conn, users, users.c.tenant_id == other_id)} logins and "
                      f"{count(conn, apps, apps.c.tenant_id == other_id)} applications.")
            for name, n in stray_rows(conn, tenant_id).items():
                print(f"Note: {n} rows in {name} name no tenant and belong to nothing being cleared; left alone.")

        if not args.execute:
            print("\nPreview only — nothing was changed.")
            return 0

        print(f"\nThis cannot be undone except by restoring the snapshot {args.snapshot!r}.")
        if not confirm(f"clear {args.tenant_slug}"):
            print("Nothing deleted.")
            return 1

        stamp = datetime.now(UTC).strftime("%Y%m%d-%H%M%S")
        manifest = Path(f"cleared-files-{args.tenant_slug}-{stamp}.json").resolve()
        with engine.begin() as conn:
            files = doomed_files(conn, tenant_id)
            removed = clear(conn, tenant_id)
            # Written before the commit: without it the files could never be found again.
            with os.fdopen(os.open(manifest, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w") as f:
                json.dump({"tenant_id": tenant_id, "snapshot": args.snapshot, "files": files}, f, indent=1)
    except ClearError as exc:
        print(f"Stopped, nothing was changed: {exc}", file=sys.stderr)
        return 1
    except IntegrityError as exc:
        print(f"Stopped, nothing was changed. The database refused because a record that stays still needs one "
              f"that goes:\n{exc.orig}", file=sys.stderr)
        return 1

    print(f"\nDone: {sum(removed.values())} records deleted.")
    print(f"Their {len(files)} uploaded files are still stored, listed in {manifest}")
    print("Delete them with --delete-files when you are sure.")
    print("The ledger has no owner now: run set_ledger_owner.py to start a new one.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
