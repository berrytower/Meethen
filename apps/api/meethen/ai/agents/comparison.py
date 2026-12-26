"""Send only approved excerpts, then resolve temporary numbers to local citations."""

import json
from typing import Annotated, Literal

from pydantic import Field, StringConstraints, field_validator

from .. import responses
from ..assignments import MeetingTask
from ..prompts import comparison as prompt
from ..prompts.draft import StrictOutput
from ..prompts.minutes import Language
from .draft import InvalidDraft


class Record(StrictOutput):
    key: str = Field(min_length=1)
    group: int = Field(ge=0)
    kind: Literal["note", "passage", "minutes"]
    text: str = Field(min_length=1)


class Result(StrictOutput):
    answer: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=1200)]
    citations: list[str] = Field(min_length=1, max_length=8)
    question: Annotated[str, StringConstraints(strip_whitespace=True, max_length=500)]
    suggestion: Annotated[str, StringConstraints(strip_whitespace=True, max_length=1200)]

    @field_validator("citations")
    @classmethod
    def distinct(cls, keys: list[str]) -> list[str]:
        if len(set(keys)) != len(keys):
            raise ValueError("Repeated citation")
        return keys


async def generate(
    token: responses.Access | MeetingTask,
    model: str,
    language: Language,
    records: list[Record],
    question: str,
    history: list[prompt.Turn],
) -> Result:
    keys = {number: row.key for number, row in enumerate(records, 1)}
    if not keys or len(set(keys.values())) != len(records) or len(history) > 2:
        raise InvalidDraft("invalid_draft")
    data = {
        "question": question,
        "history": [
            turn.model_dump(include=set(prompt.Turn.model_fields), exclude_defaults=True)
            for turn in history
        ],
        "records": [
            {"number": number, "group": row.group, "kind": row.kind, "text": row.text}
            for number, row in enumerate(records, 1)
        ],
    }
    if isinstance(token, MeetingTask):
        raw = await token.compare(language, data)
    else:
        raw = await responses.complete(
            token,
            model,
            instructions=prompt.instructions(language),
            data=json.dumps(data, ensure_ascii=False),
            name="meeting_comparison",
            schema=prompt.Output.model_json_schema(),
        )
    try:
        output = prompt.Output.model_validate_json(raw)
        return Result(
            answer=output.answer,
            citations=[keys[n] for n in output.citations],
            question=output.question,
            suggestion=output.suggestion,
        )
    except (KeyError, ValueError):
        raise InvalidDraft("invalid_draft") from None
