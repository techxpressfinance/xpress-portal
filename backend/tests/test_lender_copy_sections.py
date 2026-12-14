"""The sections chosen for the lender's copy: remembered per application at any
status, staff only, and not carried to a clone."""
import json
import uuid

import pytest
from fastapi.testclient import TestClient

from app.database import SessionLocal
from app.main import app
from app.models.loan_application import ApplicationStatus, LoanApplication, LoanType
from app.models.tenant import Tenant
from app.models.user import User, UserRole
from app.services.auth import create_access_token, hash_password


@pytest.fixture(scope="module")
def seeded():
    db = SessionLocal()
    out = {}
    for label in ("a", "b"):
        slug = f"l{label}{uuid.uuid4().hex[:8]}"
        tenant = Tenant(name=f"Lender Desk {label}", slug=slug)
        db.add(tenant)
        db.flush()
        users = {
            role: User(email=f"{role}-{slug}@example.com", password_hash=hash_password("Passw0rdOK"),
                       full_name=role.title(), role=UserRole(role), tenant_id=tenant.id, email_verified=True)
            for role in ("admin", "client")
        }
        db.add_all(users.values())
        db.flush()
        loan = LoanApplication(tenant_id=tenant.id, user_id=users["client"].id, loan_type=LoanType.vehicle,
                               amount=50000, status=ApplicationStatus.submitted)
        db.add(loan)
        db.flush()
        out[label] = {"app": loan.id, **{
            role: {"Authorization": f"Bearer {create_access_token(u.id, role, tenant.id)}", "X-Tenant-Slug": slug}
            for role, u in users.items()
        }}
    db.commit()
    db.close()
    return out


def _url(side):
    return f"/api/applications/{side['app']}/lender-copy-sections"


def test_choice_is_remembered_for_staff_and_hidden_from_the_client(seeded):
    a = seeded["a"]
    with TestClient(app) as tc:
        r = tc.patch(_url(a), json={"sections": ["documents", "personal", "personal"]}, headers=a["admin"])
        assert r.status_code == 200, r.text
        detail = tc.get(f"/api/applications/{a['app']}", headers=a["admin"]).json()
        assert json.loads(detail["lender_copy_sections"]) == ["personal", "documents"]  # print order, once each
        assert tc.get(f"/api/applications/{a['app']}", headers=a["client"]).json()["lender_copy_sections"] is None


@pytest.mark.parametrize("sections", [[], ["personal", "notes"]])
def test_empty_or_unknown_choice_is_refused(seeded, sections):
    a = seeded["a"]
    with TestClient(app) as tc:
        assert tc.patch(_url(a), json={"sections": sections}, headers=a["admin"]).status_code == 400


def test_only_this_desks_staff_can_set_it(seeded):
    a, b = seeded["a"], seeded["b"]
    with TestClient(app) as tc:
        body = {"sections": ["personal"]}
        assert tc.patch(_url(a), json=body, headers=a["client"]).status_code == 403
        assert tc.patch(_url(a), json=body, headers=b["admin"]).status_code == 404


def test_frontend_lists_the_same_sections():
    import re
    from pathlib import Path

    from app.routers.applications import LENDER_COPY_SECTIONS

    source = (Path(__file__).parents[2] / "frontend/src/lib/lenderCopy.ts").read_text()
    assert tuple(re.findall(r"\{ key: '(\w+)'", source)) == LENDER_COPY_SECTIONS
