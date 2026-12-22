"""Map provider ordinals to stable local citations. No storage or account access."""

import json
from collections.abc import Iterator
from dataclasses import dataclass
from typing import Annotated

from pydantic import Field, PrivateAttr, StringConstraints, field_validator

from .. import responses
from ..prompts import minutes as prompt
from ..prompts.draft import StrictOutput
from .draft import InvalidDraft


class Source(StrictOutput):
    id: str
    number: int
    text: str
    speaker: str | None = None
    meeting_date: str | None = None
    start_ms: int | None = None
    end_ms: int | None = None

    def record(self) -> dict[str, object]:
        return self.model_dump(exclude={"id"}, exclude_none=True)


class Fragment(Source):
    offset: int


class Item(StrictOutput):
    text: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=1200)]
    # The selected source IDs bound the evidence. A longer valid list must not
    # invalidate an entire draft or silently drop any supporting passages.
    citations: list[Annotated[str, StringConstraints(min_length=1, max_length=36)]] = Field(
        min_length=1
    )
    # Index terms never become editable evidence or client-supplied write parameters.
    _terms: list[str] = PrivateAttr(default_factory=list)

    @property
    def terms(self) -> list[str]:
        return self._terms

    @field_validator("citations")
    @classmethod
    def distinct(cls, ids: list[str]) -> list[str]:
        if len(set(ids)) != len(ids):
            raise ValueError("Repeated citation")
        return ids


Section = Annotated[list[Item], Field(max_length=12)]


class Content(StrictOutput):
    summary: Item
    highlights: Section
    decisions: Section
    actions: Section
    questions: Section

    def sections(self) -> Iterator[tuple[str, list[Item]]]:
        for field in Content.model_fields:
            yield field, [self.summary] if field == "summary" else getattr(self, field)

    def references(self) -> list[list[list[str]]]:
        return [[point.citations for point in section] for _, section in self.sections()]


@dataclass(frozen=True)
class Note:
    """One provisional claim and the exact original passages it cites."""

    number: int
    section: str
    text: str
    evidence: list[Source]
    compact: bool = False

    def record(self) -> dict[str, object]:
        data: dict[str, object] = {
            "number": self.number,
            "section": self.section,
            "text": self.text,
        }
        if not self.compact:
            data["evidence"] = [
                {
                    "original": row.number,
                    **row.model_dump(
                        include={"speaker", "meeting_date", "start_ms", "end_ms"}, exclude_none=True
                    ),
                }
                for row in self.evidence
            ]
        return data


def notes(parts: list[Content], sources: dict[str, Source]) -> list[Note]:
    """Preserve batch order, then original source order within each batch."""
    output: list[Note] = []
    for part in parts:
        items = [
            (
                field,
                point.text,
                sorted((sources[s] for s in point.citations), key=lambda s: s.number),
            )
            for field, section in part.sections()
            for point in section
        ]
        for field, text, evidence in sorted(items, key=lambda entry: entry[2][0].number):
            output.append(Note(len(output) + 1, field, text, evidence))
    return output


def decode(raw: str, sources: list[Source] | list[Note]) -> Content:
    records = {row.number: row for row in sources}

    def point(item: prompt.Point) -> Item:
        if len(set(item.citations)) != len(item.citations):
            raise ValueError("Repeated citation")
        # A citation to a note always restores its complete original evidence.
        evidence: dict[int, str] = {}
        for number in item.citations:
            record = records[number]
            for row in record.evidence if isinstance(record, Note) else [record]:
                evidence[row.number] = row.id
        result = Item(text=item.text, citations=[evidence[n] for n in sorted(evidence)])
        result._terms = list(
            dict.fromkeys(term.strip() for term in item.terms if 0 < len(term.strip()) <= 80)
        )[:10]
        return result

    try:
        data = prompt.Output.model_validate_json(raw)
        return Content(
            summary=point(data.summary),
            highlights=[point(row) for row in data.highlights],
            decisions=[point(row) for row in data.decisions],
            actions=[point(row) for row in data.actions],
            questions=[point(row) for row in data.questions],
        )
    except (ValueError, KeyError):
        raise InvalidDraft("invalid_draft") from None


async def generate(
    token: responses.Access,
    model: str,
    language: prompt.Language,
    sources: list[Source] | list[Note],
    *,
    stage: prompt.Stage = "full",
) -> Content:
    data = {"records": [row.record() for row in sources]}
    source = "subscription" if isinstance(token, str) else token.source
    raw = await responses.complete(
        token,
        model,
        instructions=prompt.instructions(language, source, model, stage),
        data=json.dumps(data, ensure_ascii=False, separators=(",", ":")),
        # Never stream provisional fragments as if they were the final edition.
        name="meeting_minutes_partial" if stage in ("chunk", "reduce") else "meeting_minutes",
        schema=prompt.schema(),
    )
    return decode(raw, sources)
