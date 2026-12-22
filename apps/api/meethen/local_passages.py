"""Resolve only the exact, ordered transcript excerpts selected in the reader."""

import hashlib
from typing import Annotated

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field, StringConstraints, field_validator
from sqlalchemy.orm import Session

from .ai.agents.minutes import Source
from .meeting_minutes import selection

Identifier = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=36)]
Digest = Annotated[str, StringConstraints(pattern=r"^[0-9a-f]{64}$")]


class PassageSlice(BaseModel):
    """Half-open Unicode code point offsets into one exact version of a passage."""

    model_config = ConfigDict(extra="forbid", strict=True)
    id: Identifier
    number: int = Field(ge=1)
    digest: Digest
    start: int = Field(ge=0)
    end: int = Field(ge=1)


class PassageSelection(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    revision: int = Field(ge=0)
    total: int = Field(ge=1)
    passages: list[PassageSlice] = Field(min_length=1, max_length=8)

    @field_validator("passages")
    @classmethod
    def ordered(cls, rows: list[PassageSlice]) -> list[PassageSlice]:
        numbers = [r.number for r in rows]
        if numbers != sorted(set(numbers)) or len({r.id for r in rows}) != len(rows):
            raise ValueError("Choose each passage once in transcript order")
        return rows


def selected_passages(session: Session, meeting_id: str, q: PassageSelection) -> list[Source]:
    rows = []
    for part in q.passages:
        current = selection(session, meeting_id, part.number, part.number)
        source = current.sources[0]
        text = source.text[part.start : part.end]
        if (
            current.total != q.total
            or current.revision != q.revision
            or source.id != part.id
            or hashlib.sha256(source.text.encode()).hexdigest() != part.digest
            or part.end > len(source.text)
            or not text.strip()
        ):
            raise HTTPException(409, "preview_changed")
        rows.append(Source(id=source.id, number=source.number, text=text))
    if sum(len(row.text) for row in rows) > 60000:
        raise HTTPException(422, "minutes_range_too_large")
    return rows
