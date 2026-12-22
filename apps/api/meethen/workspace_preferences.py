"""Typed, local preferences. Credential material never belongs to these rows."""

from __future__ import annotations

import hashlib
from collections.abc import Callable
from typing import Annotated, Any, Literal, Self

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field, model_validator

from .ai.profile import Reasoning
from .db import SessionLocal, begin_write
from .models import WorkspaceSetting
from .schemas import OutputLanguage, TranscriptScript

Name = Annotated[str, Field(min_length=1, max_length=100)]
ModelID = Annotated[str, Field(max_length=128)]


class Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, str_strip_whitespace=True)


class Term(Strict):
    name: Name
    note: str = Field(default="", max_length=300)
    category: str = Field(default="", max_length=100)


class Template(Strict):
    name: Name
    sections: list[Name] = Field(max_length=20)
    instructions: str = Field(default="", max_length=2000)


class AIPreferences(Strict):
    language: OutputLanguage = "ui"
    tone: Literal["natural", "formal", "professional"] = "natural"
    detail: Literal["short", "normal", "full"] = "normal"
    format: Literal["bullet", "text", "group"] = "group"
    conclusionFirst: bool = True
    timestamps: bool = True
    terms: Literal["keep", "translate"] = "keep"
    reasoning: Reasoning = "auto"
    organize_reasoning: Reasoning = "auto"
    instructions: str = Field(default="", max_length=2000)
    template: str = Field(default="", max_length=100)


def managed_id(value: str) -> str:
    if not value.startswith("whisper:"):
        return value
    repo = value.removeprefix("whisper:")
    return "managed:" + (repo if "/" in repo else "openai/" + repo)


class Preferences(Strict):
    revision: int = Field(default=0, ge=0)
    llm: ModelID = ""
    organize_llm: ModelID = ""
    extend: bool = False
    preload: bool = False
    voice: ModelID = ""
    transcript_script: TranscriptScript | None = None
    spoken: Literal["auto", "zh", "en", "ja"] = "auto"
    ai: AIPreferences = Field(default_factory=AIPreferences)
    glossary: list[Term] = Field(default_factory=list, max_length=500)
    templates: list[Template] = Field(default_factory=list, max_length=50)
    favorites: list[ModelID] = Field(default_factory=list, max_length=100)
    recent: list[ModelID] = Field(default_factory=list, max_length=20)

    @model_validator(mode="after")
    def local_voice(self) -> Self:
        # Old desks persisted the factory Large V3 choice even with only Turbo installed.
        # Normalize preferences only. Submitted jobs keep their original destination.
        if self.voice == "whisper:whisper-large-v3":
            self.voice = ""
        elif self.voice.startswith("whisper:"):
            self.voice = managed_id(self.voice)
        self.favorites = list(dict.fromkeys(map(managed_id, self.favorites)))
        return self

    @model_validator(mode="after")
    def unique_names(self) -> Self:
        if any(model and ":" not in model for model in (self.llm, self.organize_llm)):
            raise ValueError("Subscription choices belong to an account")
        for values in (self.templates, self.glossary):
            if len({x.name.casefold() for x in values}) != len(values):
                raise ValueError("Names must be unique")
        if self.ai.template and self.ai.template not in {x.name for x in self.templates}:
            raise ValueError("Unknown template")
        return self


type Document = dict[str, Any]


def read(name: str) -> Document:
    with SessionLocal() as session:
        row = session.get(WorkspaceSetting, name)
        return dict(row.value) if row else {}


def update(name: str, change: Callable[[Document], Document]) -> Document:
    with SessionLocal() as session:
        begin_write(session)
        row = session.get(WorkspaceSetting, name)
        value = change(dict(row.value) if row else {})
        if row:
            row.value = value
        else:
            session.add(WorkspaceSetting(name=name, value=value))
        session.commit()
        return value


def initialize_script(script: TranscriptScript) -> Document:
    """One browser wins initialization. Never overwrite saved or restored settings."""
    with SessionLocal.begin() as session:
        begin_write(session)
        marker = session.get(WorkspaceSetting, "initial-script")
        if marker and marker.value.get("pending"):
            if session.get(WorkspaceSetting, "preferences") is None:
                session.add(
                    WorkspaceSetting(name="preferences", value={"transcript_script": script})
                )
            session.delete(marker)
    return preferences()


def preferences() -> Document:
    result = Preferences.model_validate(read("preferences")).model_dump()
    result["recent"] = list(dict.fromkeys(map(managed_id, read("recent").get("items", []))))
    return result


def _account_key(account_id: str) -> str:
    return "subscription_model:" + hashlib.sha256(account_id.encode()).hexdigest()


def subscription_model(account_id: str) -> str | None:
    model = read(_account_key(account_id)).get("model")
    return model if isinstance(model, str) and model else None


class SubscriptionChoice(Strict):
    account: str = Field(min_length=1, max_length=512)
    model: str = Field(min_length=1, max_length=256)


def save_preferences(data: Preferences, choice: SubscriptionChoice | None = None) -> Document:
    # The shared route and its account-scoped choice have one optimistic revision.
    with SessionLocal.begin() as session:
        begin_write(session)
        row = session.get(WorkspaceSetting, "preferences")
        if data.revision != (row.value.get("revision", 0) if row else 0):
            raise HTTPException(409, "preferences_changed")
        session.merge(
            WorkspaceSetting(
                name="preferences",
                value=data.model_dump(exclude={"recent"}) | {"revision": data.revision + 1},
            )
        )
        if choice:
            session.merge(
                WorkspaceSetting(name=_account_key(choice.account), value={"model": choice.model})
            )
    return preferences()


def record_use(model: str) -> None:
    update(
        "recent", lambda old: {"items": list(dict.fromkeys([model, *old.get("items", [])]))[:20]}
    )
