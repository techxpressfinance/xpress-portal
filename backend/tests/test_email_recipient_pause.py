"""Staff always get their email; clients and referral partners each have their
own pause. With both paused (the defaults) the portal emails staff only — so a
broker can still reset their password while the client data migration runs."""
import uuid

import pytest

from app.database import SessionLocal
from app.models.tenant import Tenant
from app.models.user import User, UserRole
from app.services import email as email_service


@pytest.fixture(scope="module")
def people():
    db = SessionLocal()
    try:
        slug = f"ep{uuid.uuid4().hex[:8]}"
        tenant = Tenant(name="Email Pause", slug=slug)
        db.add(tenant)
        db.flush()
        out = {}
        for role in ("admin", "broker", "referrer", "client"):
            addr = f"{role}-{slug}@example.com"
            db.add(User(email=addr, password_hash="x", full_name=role.title(), role=UserRole(role),
                        tenant_id=tenant.id, email_verified=True))
            out[role] = addr
        out["contact"] = f"contact-{slug}@example.com"  # no account at all
        db.commit()
        return out
    finally:
        db.close()


def _kept(monkeypatch, people, *, clients, referrers):
    monkeypatch.setattr(email_service, "CLIENT_EMAILS_ENABLED", clients)
    monkeypatch.setattr(email_service, "REFERRER_EMAILS_ENABLED", referrers)
    everyone = [people[k] for k in ("admin", "broker", "referrer", "client", "contact")]
    kept = set(email_service._allowed_recipients(everyone))
    return {k for k, addr in people.items() if addr in kept}


def test_staff_only_while_both_paused(monkeypatch, people):
    assert _kept(monkeypatch, people, clients=False, referrers=False) == {"admin", "broker"}


def test_each_pause_lifts_on_its_own(monkeypatch, people):
    assert _kept(monkeypatch, people, clients=False, referrers=True) == {"admin", "broker", "referrer"}
    assert _kept(monkeypatch, people, clients=True, referrers=False) == {"admin", "broker", "client", "contact"}
    assert _kept(monkeypatch, people, clients=True, referrers=True) == {"admin", "broker", "referrer", "client", "contact"}


def test_address_case_does_not_matter(monkeypatch, people):
    monkeypatch.setattr(email_service, "CLIENT_EMAILS_ENABLED", False)
    monkeypatch.setattr(email_service, "REFERRER_EMAILS_ENABLED", False)
    assert email_service._allowed_recipients([people["broker"].upper()]) == [people["broker"].upper()]


def test_recipient_paused(monkeypatch, people):
    monkeypatch.setattr(email_service, "EMAIL_ENABLED", True)
    monkeypatch.setattr(email_service, "CLIENT_EMAILS_ENABLED", False)
    monkeypatch.setattr(email_service, "REFERRER_EMAILS_ENABLED", False)
    assert email_service.recipient_paused(people["referrer"])
    assert email_service.recipient_paused(people["contact"])
    assert not email_service.recipient_paused(people["broker"])
    # Email not set up at all is a different answer, not a pause.
    monkeypatch.setattr(email_service, "EMAIL_ENABLED", False)
    assert not email_service.recipient_paused(people["referrer"])
