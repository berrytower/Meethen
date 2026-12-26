"""Read versioned task guidance and deployment profiles from packaged text files."""

from __future__ import annotations

import hashlib
import re
from fnmatch import fnmatchcase
from functools import lru_cache
from pathlib import Path
from typing import Any, Literal, Self, cast

import yaml  # type: ignore[import-untyped]
from pydantic import BaseModel, ConfigDict, Field, TypeAdapter, model_validator

from ...schemas import Mode

DIRECTORY = Path(__file__).parent
PROFILES = DIRECTORY.parent / "profiles.yaml"

type Source = Literal[
    "openai",
    "subscription",
    "gemini",
    "anthropic",
    "compatible",
    "vllm",
    "managed",
    "claude_code",
    "antigravity",
]
type Task = Literal["assistant", "minutes"]


class _Config(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, frozen=True)


class Parameters(_Config):
    max_tokens: int | None = Field(default=None, ge=1, le=1_000_000)
    temperature: float | None = Field(default=None, ge=0, le=2)
    top_p: float | None = Field(default=None, gt=0, le=1)


class Prompt(_Config):
    append: str | None = None
    override: str | None = None


class ModelProfile(_Config):
    sources: list[Source] = Field(min_length=1)
    models: list[str] = Field(min_length=1)
    context: int = Field(default=8192, ge=512, le=10_000_000)
    audio: bool = False
    tools: bool = False
    parallel: bool = False
    thinking: list[Mode] = Field(default_factory=list)
    parameters: Parameters = Field(default_factory=Parameters)
    prompts: dict[Task, Prompt] = Field(default_factory=dict)

    @model_validator(mode="after")
    def supported(self) -> Self:
        if self.audio and set(self.sources) - {"openai", "compatible", "vllm"}:
            raise ValueError("Audio review requires a supported input protocol")
        if self.parallel and not self.tools:
            raise ValueError("Parallel calls require tools")
        if self.parameters.max_tokens and self.parameters.max_tokens >= self.context:
            raise ValueError("No space for input")
        if {"on", "off"}.intersection(self.thinking) and (
            set(self.sources) - {"managed", "vllm", "compatible"}
        ):
            raise ValueError("Thinking switches require a compatible chat template")
        return self

    def public(self) -> dict[str, Any]:
        return self.model_dump(include={"context", "thinking", "tools", "parallel"})

    def effort(self, requested: str | None) -> str | None:
        return requested if requested in self.thinking else None

    def digest(self) -> str:
        parts = [self.model_dump_json(), source_digest("assistant")]
        for prompt in self.prompts.values():
            parts.extend(_read(name) for name in (prompt.append, prompt.override) if name)
        return hashlib.sha256("\0".join(parts).encode()).hexdigest()


_profiles = TypeAdapter(list[ModelProfile])


@lru_cache(maxsize=2)
def _parse(data: bytes) -> list[ModelProfile]:
    return _profiles.validate_python(yaml.safe_load(data))


def resolve(source: str, model: str) -> ModelProfile:
    """Match the service protocol and actual model ID, never a displayed name."""
    if source == "gemini":
        model = model.removeprefix("models/")
    try:
        profiles = _parse(PROFILES.read_bytes())
    except (OSError, ValueError, yaml.YAMLError):
        raise ValueError("Invalid model profiles") from None
    for entry in profiles:
        if source in entry.sources and any(fnmatchcase(model, pattern) for pattern in entry.models):
            return entry
    return ModelProfile.model_validate({"sources": [source], "models": [model]})


def _read(name: str) -> str:
    if not re.fullmatch(r"[\w-]+\.md", name):
        raise ValueError("Invalid prompt filename")
    try:
        path = DIRECTORY / name
        if path.resolve().parent != DIRECTORY.resolve():
            raise ValueError("Invalid prompt path")
        text = path.read_text(encoding="utf-8-sig").strip()
    except (OSError, UnicodeError):
        raise ValueError("Missing prompt") from None
    if not text:
        raise ValueError("Empty prompt")
    return text


def source_digest(task: str) -> str:
    text = _read("core.md") + "\0" + _read(task + ".md")
    return hashlib.sha256(text.encode()).hexdigest()


def instructions(task: str, source: str, model: str) -> str:
    if task not in ("assistant", "minutes"):
        raise ValueError("Unknown task")
    prompt = resolve(source, model).prompts.get(cast(Task, task), Prompt())
    parts = [_read("core.md"), _read(prompt.override or task + ".md")]
    if prompt.append:
        parts.append(_read(prompt.append))
    return "\n\n".join(parts)
