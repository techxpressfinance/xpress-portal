"""Striking one asset off a loan that covers several.

A truck is sold off a contract that also covers two trailers: the VIN comes off
the loan with the day it went and the payment received, and the loan carries on
over the rest. The loan's amount, repayment and balloon are left alone — only
the lender can say what they became, so the desk edits them if they changed.

A loan's last asset is not struck off: the loan itself is marked paid off or
sold instead (services/contract_registry.py).
"""
from __future__ import annotations

from datetime import date
from typing import Optional

from app.models.lending_asset_release import LendingAssetRelease
from app.models.lending_history_entry import LendingHistoryEntry
from app.services import contract_registry as registry

OUTCOMES = {"sold": "Sold", "liquidated": "Liquidated"}
_FIELD = {"vin": "vin", "serial": "serial_numbers"}
_NAME = {"vin": "VIN", "serial": "Serial no."}


class ReleaseError(ValueError):
    """Why an asset can't be struck off or put back, in words for the desk."""


def _lines(value: Optional[str]) -> list[str]:
    return [line.strip() for line in (value or "").splitlines() if line.strip()]


def _same(a: str, b: str) -> bool:
    return registry.clean(a) == registry.clean(b)


def strike_off(
    entry: LendingHistoryEntry, *, kind: str, identifier: str, outcome: str, released_on: date,
    amount_received: float, asset_description: Optional[str], notes: Optional[str], user_id: str,
) -> LendingAssetRelease:
    if entry.closure_status:
        raise ReleaseError("That loan is closed — set it back to running first")
    field = _FIELD[kind]
    held = _lines(getattr(entry, field))
    gone = next((line for line in held if _same(line, identifier)), None)
    if gone is None:
        raise ReleaseError(f"{_NAME[kind]} {identifier} is not on this loan any more — reload the page")
    if len(registry.identifiers(entry)[0]) < 2:
        raise ReleaseError("That is the only asset left on this loan — change the loan's status to paid off instead")
    problem = registry.check_end_date(entry, released_on, "sale date")
    if problem:
        raise ReleaseError(problem)

    described = _lines(entry.asset_description)
    described_as = (asset_description or "").strip() or None
    if described_as:
        if described_as not in described:
            raise ReleaseError("Those asset details are not on this loan any more — reload the page")
        described.remove(described_as)
        entry.asset_description = "\n".join(described) or None
    setattr(entry, field, "\n".join(line for line in held if not _same(line, identifier)) or None)

    release = LendingAssetRelease(
        tenant_id=entry.tenant_id, kind=kind, identifier=gone, asset_description=described_as, outcome=outcome,
        released_on=released_on, amount_received=round(amount_received, 2),
        notes=(notes or "").strip() or None, created_by_user_id=user_id,
    )
    entry.asset_releases.append(release)
    return release


def put_back(entry: LendingHistoryEntry, release: LendingAssetRelease) -> None:
    """Undo a strike-off. Whether the VIN has since gone onto another running
    contract is the caller's check."""
    if entry.closure_status:
        raise ReleaseError("That loan is closed — set it back to running first")
    field = _FIELD[release.kind]
    setattr(entry, field, "\n".join([*_lines(getattr(entry, field)), release.identifier]))
    if release.asset_description:
        entry.asset_description = "\n".join([*_lines(entry.asset_description), release.asset_description])
    entry.asset_releases.remove(release)


def as_text(release: LendingAssetRelease) -> str:
    """How a download names it."""
    what = f"{release.asset_description} · " if release.asset_description else ""
    return (f"{what}{_NAME[release.kind]} {release.identifier} — {OUTCOMES.get(release.outcome, release.outcome)} "
            f"{release.released_on.strftime('%d/%m/%Y')}, ${release.amount_received:,.2f} received")


def as_dict(release: LendingAssetRelease) -> dict:
    return {
        "id": release.id,
        "kind": release.kind,
        "identifier": release.identifier,
        "asset_description": release.asset_description,
        "outcome": release.outcome,
        "label": OUTCOMES.get(release.outcome, release.outcome),
        "released_on": release.released_on,
        "amount_received": release.amount_received,
        "notes": release.notes,
    }
