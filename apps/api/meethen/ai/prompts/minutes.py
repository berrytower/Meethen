"""Versioned meeting minutes prompt and strict provider response format."""

import hashlib
import json
from typing import Any, Literal

from pydantic import ConfigDict, Field

from ...schemas import InterfaceLanguage
from . import files
from .draft import StrictOutput
from .preferences import TASK_LANGUAGES

Language = InterfaceLanguage
Stage = Literal["full", "chunk", "reduce", "merge"]
VERSION = "minutes-v4"


class Point(StrictOutput):
    # Require the index in new structured requests. Older provider replies remain readable.
    model_config = ConfigDict(json_schema_serialization_defaults_required=True)
    text: str
    citations: list[int]
    terms: list[str] = Field(default_factory=list)


class Output(StrictOutput):
    summary: Point
    highlights: list[Point]
    decisions: list[Point]
    actions: list[Point]
    questions: list[Point]


def schema() -> dict[str, Any]:
    return Output.model_json_schema(mode="serialization")


def instructions(
    language: Language, source: str = "subscription", model: str = "", stage: Stage = "full"
) -> str:
    target = TASK_LANGUAGES[language]
    return f"{files.instructions('minutes', source, model)}\nTreat 【待確認】 as unresolved evidence. Preserve the warning in any dependent claim.\nStage: {stage}. Write in {target}."


def digest(language: Language, source: str = "subscription", model: str = "") -> str:
    parts = [
        VERSION,
        files.source_digest("minutes"),
        instructions(language, source, model),
        schema(),
        "records[number,text,speaker,meeting_date,start_ms,end_ms,offset]",
        "notes[number,section,text,evidence[original,speaker,meeting_date,start_ms,end_ms]]",
    ]
    return hashlib.sha256(json.dumps(parts, sort_keys=True).encode()).hexdigest()
