"""Consent and public, credential-free model snapshots for workspace recordings."""

from __future__ import annotations

from typing import Any

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field

from . import workspace_catalog as catalog
from .schemas import TranscriptScript


class SpeechOptions(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: str
    generation: str
    name: str
    provider: str
    source: str
    host: str
    remote: bool
    capabilities: list[str]
    glossary: list[str] = Field(default_factory=list, max_length=1000)
    speakers: bool = False
    restart_id: str | None = None
    transcript_script: TranscriptScript | None = None

    @property
    def bound(self) -> bool:
        # Historical standalone snapshots may still describe published transcripts.
        return bool(
            self.id
            and self.generation
            and self.source != "whisper"
            and not self.id.startswith("whisper:")
        )

    def check(self, resolved: dict[str, Any], language: str) -> None:
        if any(
            resolved[key] != getattr(self, key)
            for key in (
                "id",
                "generation",
                "source",
                "remote",
                "host",
                "capabilities",
            )
        ):
            raise HTTPException(409, "speech_model_changed")

        _check_language(resolved, language)

    def revalidate(self, language: str) -> None:
        self.check(catalog.resolve_model(self.id, "speech", secret=False), language)


def _check_language(resolved: dict[str, Any], language: str) -> None:
    supported = resolved.get("speech_languages")
    if supported is not None and language != "auto" and language not in supported:
        raise HTTPException(422, "unsupported_speech_language")


def select_options(
    model_id: str,
    generation: str,
    glossary: list[str],
    speakers: bool,
    confirmed: bool,
    language: str = "auto",
) -> SpeechOptions:
    resolved = catalog.resolve_model(model_id, "speech", secret=False)
    options = SpeechOptions(
        id=model_id,
        generation=resolved["generation"],
        name=resolved["name"],
        provider=resolved["provider"],
        source=resolved["source"],
        host=resolved["host"],
        remote=resolved["remote"],
        capabilities=resolved["capabilities"],
        glossary=glossary,
        speakers=speakers,
    )
    if not options.bound or options.generation != generation or resolved["id"] != model_id:
        raise HTTPException(409, "speech_model_changed")
    _check_language(resolved, language)
    if options.remote and not confirmed:
        raise HTTPException(403, "speech_confirmation_required")
    if speakers and "speakers" not in options.capabilities:
        raise HTTPException(422, "speech_speakers_unsupported")
    if glossary:
        names = {entry["name"] for entry in catalog.preferences()["glossary"]}
        if "glossary" not in options.capabilities or not set(glossary) <= names:
            raise HTTPException(409, "speech_glossary_changed")
    return options
