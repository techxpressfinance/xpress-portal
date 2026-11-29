"""Whose client alerts a file shows.

An alert belongs to the borrower, not to the account that owns the file. The
owner (``LoanApplication.user_id``) is the client only on files a client made
or was handed; on entity files and files the team created it is often a staff
member or a client who also has other files, and keying alerts on it showed
one alert on every file that account owned.
"""
from __future__ import annotations

from sqlalchemy.orm import Query, Session

from app.models.client_alert import ClientAlert
from app.models.loan_application import APPLICANT_TYPE_COMPANY, LoanApplication
from app.models.user import User, UserRole

SUBJECT_COLUMNS = ("organization_id", "client_id", "contact_id", "application_id")


def subject_for(db: Session, app: LoanApplication) -> tuple[str, str]:
    """(column, id) of the borrower an alert raised on this file is about.

    - A company application: the entity, so its alerts show on every file of
      that entity, whoever owns them.
    - Otherwise the person: the file's contact, or the owning client's contact
      (every client account is linked to one — services/client_identity.py),
      so a client's alerts show on every file of theirs, whether they made it
      or the team did.
    - A client account with no contact yet: that account. Anything else (a
      file with no person on it): that file alone.
    """
    if app.applicant_type == APPLICANT_TYPE_COMPANY and app.business_organization_id:
        return "organization_id", app.business_organization_id
    if app.contact_id:
        return "contact_id", app.contact_id
    owner = db.get(User, app.user_id) if app.user_id else None
    if owner is not None and owner.role == UserRole.client and owner.deleted_at is None:
        if owner.contact_id:
            return "contact_id", owner.contact_id
        return "client_id", owner.id
    return "application_id", app.id


def _only(q: Query, column: str) -> Query:
    for other in SUBJECT_COLUMNS:
        if other != column:
            q = q.filter(getattr(ClientAlert, other).is_(None))
    return q


def alerts_for(db: Session, app: LoanApplication) -> Query:
    """The alerts this file shows: those on its subject and nothing else.
    A person's alerts include ones still filed against their client account
    (from before alerts followed the person)."""
    column, value = subject_for(db, app)
    base = db.query(ClientAlert).filter(ClientAlert.tenant_id == app.tenant_id)
    mine = _only(base.filter(getattr(ClientAlert, column) == value), column)
    if column != "contact_id":
        return mine
    accounts = db.query(User.id).filter(User.contact_id == value, User.role == UserRole.client)
    legacy = _only(base.filter(ClientAlert.client_id.in_(accounts)), "client_id")
    return mine.union(legacy)


def new_alert(db: Session, app: LoanApplication, **fields) -> ClientAlert:
    """An alert on this file's subject (not yet added to the session)."""
    column, value = subject_for(db, app)
    return ClientAlert(tenant_id=app.tenant_id, **{column: value}, **fields)
