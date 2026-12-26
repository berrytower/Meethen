"""Draft only from reviewed passages. Translate ordinal references back to local IDs."""

from __future__ import annotations

import json
from typing import Literal

from pydantic import Field, field_validator

from ...schemas import TranscriptSearchHit
from .. import responses
from ..assignments import MeetingTask
from ..prompts.draft import DraftOutput, Previous, PromptSpec, StrictOutput, quoted_data


class InvalidDraft(ValueError):
    """The returned data cannot be supported by the selected evidence."""


class Claim(StrictOutput):
    text: str
    kind: Literal["fact", "caution"]
    citations: list[str] = Field(min_length=1, max_length=12)


class Draft(StrictOutput):
    draft: str = Field(min_length=1, max_length=4000)
    follow_up: str = Field(max_length=1000)
    claims: list[Claim] = Field(min_length=1, max_length=12)

    @field_validator("claims")
    @classmethod
    def check_claims(cls, claims: list[Claim]) -> list[Claim]:
        if any(not claim.text.strip() or len(claim.text) > 1200 for claim in claims):
            raise ValueError("Missing or excessively long evidence")
        return claims


def decode(raw: str, ids: list[str]) -> Draft:
    try:
        content = DraftOutput.model_validate_json(raw)
        points = []
        for point in content.claims:
            if any(not 1 <= number <= len(ids) for number in point.citations):
                raise ValueError("Unknown reference")
            points.append(
                Claim(
                    text=point.text.strip(),
                    kind=point.kind,
                    citations=list(dict.fromkeys(ids[i - 1] for i in point.citations)),
                )
            )
        return Draft(
            draft=content.draft.strip(), follow_up=content.follow_up.strip(), claims=points
        )
    except ValueError:
        raise InvalidDraft("invalid_draft") from None


async def generate(
    token: responses.Access | MeetingTask,
    model: str,
    spec: PromptSpec,
    question: str,
    rows: list[TranscriptSearchHit],
    previous: Previous | None = None,
) -> Draft:
    data = quoted_data(question, rows, previous)
    if isinstance(token, MeetingTask):
        return decode(await token.evidence(spec, data), [row.id for row in rows])
    raw = await responses.complete(
        token,
        model,
        instructions=spec.instructions,
        data=data,
        name="evidence_draft",
        schema=json.loads(spec.schema_json),
    )
    return decode(raw, [row.id for row in rows])
