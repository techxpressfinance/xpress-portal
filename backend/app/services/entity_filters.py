"""The entity type filters and their counts, shared by the Entities list and the
search bar so both sort entities the same way."""
from __future__ import annotations

from typing import Optional

from fastapi import HTTPException, status
from sqlalchemy import func
from sqlalchemy.orm import Query

from app.models.contact import Organization

# The Entities list's type filters. A corporate trustee is a company, so it
# shows under Companies (and can still be picked on its own as "trustee").
# "none" finds entities whose structure was never set.
ENTITY_TYPE_FILTERS: dict[str, tuple[str, ...]] = {
    "sole_trader": ("sole_trader",),
    "company": ("company", "trustee"),
    "trust": ("trust",),
    "partnership": ("partnership",),
    "trustee": ("trustee",),
}


def entity_type_counts(entities: Query) -> dict[str, int]:
    """How many of these entities each filter would show."""
    by_type = dict(
        entities.order_by(None)
        .with_entities(Organization.entity_type, func.count(Organization.id))
        .group_by(Organization.entity_type)
        .all()
    )
    counts = {"all": sum(by_type.values()), "none": by_type.get(None, 0)}
    for key, types in ENTITY_TYPE_FILTERS.items():
        counts[key] = sum(by_type.get(t, 0) for t in types)
    return counts


def filter_entity_type(entities: Query, entity_type: Optional[str]) -> Query:
    if not entity_type:
        return entities
    if entity_type == "none":
        return entities.filter(Organization.entity_type.is_(None))
    if entity_type not in ENTITY_TYPE_FILTERS:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"entity_type must be one of: {', '.join([*ENTITY_TYPE_FILTERS, 'none'])}",
        )
    return entities.filter(Organization.entity_type.in_(ENTITY_TYPE_FILTERS[entity_type]))
