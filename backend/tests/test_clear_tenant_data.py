"""clear_tenant_data.py: what goes, what stays, and that it stops rather than guess."""
import uuid

import pytest
from sqlalchemy import insert, select, text

import clear_tenant_data as ctd
from app.database import Base, SessionLocal, engine
from app.models import Contact, Lender, Tenant, User
from app.models.application_broker import ApplicationBroker
from app.models.document import DocType, Document
from app.models.ledger import LedgerSettings
from app.models.loan_application import LoanApplication, LoanType
from app.models.quote_sheet import QuoteOption, QuoteSheet
from app.models.service_request import ServiceRequest
from app.models.service_request_broker import ServiceRequestBroker
from app.models.tracking_link import TrackingLink
from app.models.user import UserRole


def _desk(db, label):
    slug = f"c{label}{uuid.uuid4().hex[:8]}"
    tenant = Tenant(name=slug, slug=slug)
    db.add(tenant)
    db.flush()
    contact = Contact(tenant_id=tenant.id, first_name="Cli", last_name="Ent")
    db.add(contact)
    db.flush()
    users = {r: User(email=f"{r}-{slug}@example.com", full_name=r, role=UserRole(r), tenant_id=tenant.id,
                     contact_id=contact.id if r == "client" else None) for r in ("admin", "broker", "referrer", "client")}
    db.add_all(users.values())
    db.flush()
    users["broker"].invited_by_id = users["client"].id  # a kept row naming a removed one
    db.add(Lender(tenant_id=tenant.id, name="Big Bank", logo_path=f"uploads/{slug}-logo.png"))
    first = LoanApplication(tenant_id=tenant.id, user_id=users["client"].id, contact_id=contact.id,
                            referrer_id=users["referrer"].id, loan_type=LoanType.vehicle, amount=1)
    db.add(first)
    db.flush()
    clone = LoanApplication(tenant_id=tenant.id, user_id=users["client"].id, loan_type=LoanType.vehicle, amount=1,
                            cloned_from_id=first.id)
    db.add(clone)
    db.add(Document(tenant_id=tenant.id, application_id=first.id, doc_type=next(iter(DocType)),
                    original_filename="id.pdf", file_path=f"uploads/{slug}-id.pdf"))
    # Saved without a tenant, as some child rows are in production.
    quote = QuoteSheet(tenant_id=tenant.id, application_id=first.id, version=1, created_by_id=users["broker"].id)
    request = ServiceRequest(tenant_id=tenant.id, client_id=users["client"].id, request_type="Payout")
    db.add_all([quote, request])
    db.flush()
    db.add_all([
        QuoteOption(quote_sheet_id=quote.id, lender_name="5 Year"),
        ApplicationBroker(application_id=first.id, broker_id=users["broker"].id),
        ServiceRequestBroker(service_request_id=request.id, broker_id=users["broker"].id),
    ])
    db.add(LedgerSettings(tenant_id=tenant.id, owner_user_id=users["admin"].id))
    for kind, target in (("referrer", {"referrer_id": users["referrer"].id}), ("deal", {"application_id": first.id})):
        db.add(TrackingLink(tenant_id=tenant.id, kind=kind, token="t", token_hash=uuid.uuid4().hex, **target))
    db.commit()
    return tenant.id, slug


@pytest.fixture
def desks():
    with SessionLocal() as db:
        return _desk(db, "a"), _desk(db, "b")


def _rows(conn, tenant_id):
    return {n: ctd.count(conn, t, t.c.tenant_id == tenant_id) for n, t in Base.metadata.tables.items() if "tenant_id" in t.c}


def test_every_table_is_listed_once():
    assert set(ctd.TABLES) == ctd.KEEP | ctd.PARTIAL | ctd.CLEAR
    assert not (ctd.KEEP & ctd.CLEAR or ctd.KEEP & ctd.PARTIAL or ctd.PARTIAL & ctd.CLEAR)


def test_clears_one_desk_and_keeps_lenders_referrers_and_staff(desks):
    (a, slug_a), (b, _) = desks
    with engine.begin() as conn:
        if engine.dialect.name == "sqlite":
            conn.execute(text("PRAGMA defer_foreign_keys=ON"))
        before_b = _rows(conn, b)
        assert ctd.doomed_files(conn, a) == [f"uploads/{slug_a}-id.pdf"]  # never the lender's logo
        ctd.clear(conn, a)
    with engine.connect() as conn:
        left = {n: c for n, c in _rows(conn, a).items() if c}
        assert left == {"users": 3, "lenders": 1, "tracking_links": 1}
        users = ctd.TABLES["users"]
        assert set(conn.scalars(select(users.c.role).where(users.c.tenant_id == a))) == {
            UserRole.admin, UserRole.broker, UserRole.referrer}
        links = ctd.TABLES["tracking_links"]
        assert conn.scalars(select(links.c.kind).where(links.c.tenant_id == a)).all() == ["referrer"]
        assert _rows(conn, b) == before_b


def test_preview_is_the_default_and_changes_nothing(desks, capsys):
    (a, slug), _ = desks
    with engine.connect() as conn:
        before = _rows(conn, a)
    assert ctd.main(["--tenant-slug", slug]) == 0
    assert "nothing was changed" in capsys.readouterr().out
    with engine.connect() as conn:
        assert _rows(conn, a) == before


def test_wrong_confirmation_changes_nothing(desks, monkeypatch):
    (a, slug), _ = desks
    monkeypatch.setattr("builtins.input", lambda _: "yes")
    with engine.connect() as conn:
        before = _rows(conn, a)
    assert ctd.main(["--tenant-slug", slug, "--execute", "--snapshot", "snap"]) == 1
    with engine.connect() as conn:
        assert _rows(conn, a) == before


def test_execute_needs_a_snapshot_name(desks):
    with pytest.raises(SystemExit):
        ctd.main(["--tenant-slug", desks[0][1], "--execute"])


def test_execute_then_delete_files(desks, monkeypatch, tmp_path):
    (_, slug), _ = desks
    monkeypatch.chdir(tmp_path)
    monkeypatch.setattr("builtins.input", lambda _: f"clear {slug}")
    assert ctd.main(["--tenant-slug", slug, "--execute", "--snapshot", "snap"]) == 0
    [manifest] = tmp_path.glob("cleared-files-*.json")
    gone = []
    monkeypatch.setattr("app.services.s3_storage.delete_file", gone.append)
    monkeypatch.setattr("builtins.input", lambda _: f"delete files {slug}")
    assert ctd.main(["--tenant-slug", slug, "--delete-files", str(manifest)]) == 0
    assert gone == [f"uploads/{slug}-id.pdf"]


def test_a_board_made_by_a_client_login_stops_the_run(desks):
    (a, _), _ = desks
    users, boards = ctd.TABLES["users"], ctd.TABLES["kanban_boards"]
    with engine.connect() as conn:  # rolled back on exit
        client = conn.scalar(select(users.c.id).where(users.c.tenant_id == a, users.c.role == UserRole.client))
        conn.execute(insert(boards).values(tenant_id=a, name="Odd", created_by_id=client))
        with pytest.raises(ctd.ClearError, match="kanban_boards.created_by_id"):
            ctd.clear(conn, a)


def test_stray_rows_go_only_when_there_is_one_tenant(desks):
    (a, _), _ = desks
    activity, tenants = ctd.TABLES["activity_logs"], ctd.TABLES["tenants"]
    with engine.connect() as conn:  # rolled back on exit
        users = ctd.TABLES["users"]
        admin = conn.scalar(select(users.c.id).where(users.c.tenant_id == a, users.c.role == UserRole.admin))
        conn.execute(insert(activity).values(tenant_id=None, user_id=admin, action="x", entity_type="contact", entity_id="x"))
        before = ctd.count(conn, activity, ctd.stray(activity))
        assert before and ctd.stray_rows(conn, a)["activity_logs"] == before
        ctd.clear(conn, a)
        assert ctd.count(conn, activity, ctd.stray(activity)) == before
        # Now as if this were the only tenant.
        if engine.dialect.name == "sqlite":
            conn.execute(tenants.delete().where(tenants.c.id != a))
            assert ctd.stray_rows(conn, a) == {}
            ctd.clear(conn, a)
            assert ctd.count(conn, activity) == 0
            assert ctd.count(conn, ctd.TABLES["contacts"]) == 0


def test_children_without_a_tenant_go_with_their_parent(desks):
    (a, _), (b, _) = desks
    children = {"quote_options": ("quote_sheet_id", "quote_sheets"),
                "application_brokers": ("application_id", "loan_applications"),
                "service_request_brokers": ("service_request_id", "service_requests")}

    def left(conn, tenant_id):
        out = {}
        for name, (col, parent) in children.items():
            t, p = ctd.TABLES[name], ctd.TABLES[parent]
            out[name] = conn.execute(t.join(p, t.c[col] == p.c.id).select().where(
                t.c.tenant_id.is_(None), p.c.tenant_id == tenant_id)).all()
        return {n: len(rows) for n, rows in out.items()}

    one_each = dict.fromkeys(children, 1)
    with engine.begin() as conn:
        assert left(conn, a) == left(conn, b) == one_each
        total = {n: ctd.count(conn, ctd.TABLES[n]) for n in children}
        plan = ctd.preview(conn, a)
        assert {n: plan[n][0] for n in children} == one_each
        ctd.clear(conn, a)
        # Counted directly: the parents are gone, so a join would hide a leftover.
        assert {n: total[n] - ctd.count(conn, ctd.TABLES[n]) for n in children} == one_each
        assert left(conn, b) == one_each


def test_preview_names_the_other_tenants(desks, capsys):
    (_, slug), (_, other) = desks
    assert ctd.main(["--tenant-slug", slug]) == 0
    out = capsys.readouterr().out
    assert f"tenant '{other}', with 4 logins and 2 applications" in out
    assert "Logins kept: 1 admin, 1 broker, 1 referrer" in out
