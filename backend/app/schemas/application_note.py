from __future__ import annotations

from datetime import datetime
from typing import Literal, Optional

from pydantic import BaseModel


class ApplicationNoteCreate(BaseModel):
    content: str
    visibility: list[str] = ["broker"]
    category: str = "general"
    lender_submission_id: Optional[str] = None
    decline_reason_id: Optional[str] = None
    # Lender Q&A only: the answer, when it is known as the question is logged.
    answer: Optional[str] = None


class ApplicationNoteUpdate(BaseModel):
    content: Optional[str] = None
    visibility: Optional[list[str]] = None
    lender_submission_id: Optional[str] = None
    decline_reason_id: Optional[str] = None
    # Lender Q&A only. An empty string clears the answer (the question is open again).
    answer: Optional[str] = None


class NoteShareOut(BaseModel):
    type: Literal["contact", "organization"]
    id: str
    name: str
    relationship: Optional[str] = None
    shared_by_name: Optional[str] = None
    shared_at: Optional[datetime] = None


class NoteShareTarget(BaseModel):
    type: Literal["contact", "organization"]
    id: str


class NoteSharesUpdate(BaseModel):
    # The full list the note should be shared with; anything left out is unshared.
    targets: list[NoteShareTarget]


class ShareTargetOut(BaseModel):
    type: Literal["contact", "organization"]
    id: str
    name: str
    group: Literal["borrower", "trust", "guarantors", "individuals"]
    relationship: str


class ApplicationNoteOut(BaseModel):
    id: str
    application_id: str
    author_id: str
    author_name: Optional[str] = None
    author_role: Optional[str] = None
    content: str
    visibility: list[str]
    category: str = "general"
    lender_submission_id: Optional[str] = None
    lender_name: Optional[str] = None
    decline_reason_id: Optional[str] = None
    decline_reason: Optional[str] = None
    answer: Optional[str] = None
    answered_at: Optional[datetime] = None
    answered_by_name: Optional[str] = None
    shared_with: list[NoteShareOut] = []
    created_at: datetime
    updated_at: Optional[datetime] = None
    updated_by_name: Optional[str] = None

    model_config = {"from_attributes": True}


class ScratchpadOut(BaseModel):
    content: str
    updated_at: Optional[datetime] = None
    updated_by_name: Optional[str] = None


class ScratchpadUpdate(BaseModel):
    content: str
    # The updated_at the editor loaded. A save is refused (409) when someone
    # else has saved since, so two brokers never silently overwrite each other.
    base_updated_at: Optional[datetime] = None


class DeclineReasonOut(BaseModel):
    id: str
    label: str
    sort_order: int
    is_active: bool

    model_config = {"from_attributes": True}


class DeclineReasonCreate(BaseModel):
    label: str


class DeclineReasonUpdate(BaseModel):
    label: Optional[str] = None
    sort_order: Optional[int] = None
    is_active: Optional[bool] = None
