"""Validate fictional input for the two browser scenarios."""

import json
from pathlib import Path
from typing import Annotated

from pydantic import BaseModel, ConfigDict, Field


class Record(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)


MATERIALS = Path(__file__).resolve().parents[1] / "tests/fixtures/workspace-stories.json"
Text = Annotated[str, Field(min_length=1, pattern=r"\S")]


class ExercisePrompt(Record):
    intro: Text
    question: Text
    task: Text


class Exercise(Record):
    records: list[Text] = Field(min_length=6, max_length=6)
    prompts: list[ExercisePrompt] = Field(min_length=2, max_length=2)


def load_exercises() -> dict[str, Exercise]:
    """Only fictional records and example questions belong in the shared fixture."""
    data = json.loads(MATERIALS.read_text(encoding="utf-8"))
    if not isinstance(data, dict) or set(data) != {"A", "B"}:
        raise ValueError("Expected exactly two exercises, A and B")
    return {code: Exercise.model_validate(data[code]) for code in ("A", "B")}


def browser_materials() -> list[dict[str, object]]:
    return [
        {"code": code, "records": case.records, "prompts": [p.question for p in case.prompts]}
        for code, case in load_exercises().items()
    ]
