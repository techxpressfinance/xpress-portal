"""The people guaranteeing a loan line (``LendingGuarantor``) — set from the
lending-history form and the commitment schedule's line form."""
from __future__ import annotations

from fastapi import HTTPException
from sqlalchemy.orm import Session

from app.models.contact import Contact
from app.models.lending_guarantor import LendingGuarantor
from app.models.lending_history_entry import LendingHistoryEntry


def contact_name(contact: Contact | None) -> str:
    if contact is None:
        return ""
    return " ".join(p for p in (contact.first_name, contact.last_name) if p) or "Unnamed contact"


def guarantor_refs(entry: LendingHistoryEntry) -> list[dict]:
    return [
        {"id": link.contact_id, "name": contact_name(link.contact)}
        for link in entry.guarantor_links
        if link.contact is not None
    ]


def set_guarantors(db: Session, entry: LendingHistoryEntry, contact_ids: list[str] | None, tenant_id: str) -> bool:
    """Make ``contact_ids`` the line's guarantors, in that order. ``None`` leaves
    them as they are. Returns whether anything changed."""
    if contact_ids is None:
        return False
    wanted = list(dict.fromkeys(i for i in contact_ids if i))
    if entry.contact_id and entry.contact_id in wanted:
        raise HTTPException(status_code=400, detail="The borrower can't also guarantee their own loan")
    if wanted:
        found = {
            c.id for c in db.query(Contact.id).filter(Contact.id.in_(wanted), Contact.tenant_id == tenant_id)
        }
        if len(found) != len(wanted):
            raise HTTPException(status_code=400, detail="Guarantor contact not found")
    current = {link.contact_id: link for link in entry.guarantor_links}
    changed = False
    for contact_id, link in current.items():
        if contact_id not in wanted:
            entry.guarantor_links.remove(link)
            changed = True
    for contact_id in wanted:
        if contact_id not in current:
            entry.guarantor_links.append(LendingGuarantor(tenant_id=tenant_id, contact_id=contact_id))
            changed = True
    if changed:
        db.flush()
        db.expire(entry, ["guarantor_links"])
    return changed
