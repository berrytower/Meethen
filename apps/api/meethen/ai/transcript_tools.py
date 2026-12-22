"""Bounded read-only tools for one transcript. Validate all arguments before dispatch."""

import json
import re
from typing import Any

from pydantic import BaseModel, ConfigDict, Field, ValidationError

from .evidence import compact_segment


class ToolRejected(RuntimeError):
    """Never include model-supplied names, arguments or exception text."""


class NoArgs(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")


class Search(NoArgs):
    query: str = Field(min_length=1, max_length=500, pattern=r"\S")
    max_results: int = Field(ge=1, le=12)


class Window(NoArgs):
    start_ms: int = Field(ge=0, lt=86_400_000)
    end_ms: int = Field(gt=0, le=86_400_000)


def _unique(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError("Duplicate key")
    return result


class TranscriptTools:
    def __init__(self, segments: list[dict[str, Any]], sections: list[dict[str, Any]]) -> None:
        self.segments = segments
        self.sections = sections

    def search_transcript(self, query: str, max_results: int = 8) -> dict[str, Any]:
        words = [word.casefold() for word in re_split(query) if word]
        ranked: list[tuple[int, dict[str, Any]]] = []
        for segment in self.segments:
            text = str(segment["text"]).casefold()
            score = sum(2 if word in text else 0 for word in words)
            if query.casefold() in text:
                score += 4
            if score:
                ranked.append((score, segment))
        ranked.sort(key=lambda item: (-item[0], int(item[1]["sequence"])))
        return {"results": [compact_segment(item[1]) for item in ranked[:max_results]]}

    def get_transcript_window(self, start_ms: int, end_ms: int) -> dict[str, Any]:
        bounded_start = max(0, start_ms)
        bounded_end = min(max(bounded_start + 1, end_ms), 86_400_000)
        return {
            "segments": [
                compact_segment(segment)
                for segment in self.segments
                if int(segment["end_ms"]) > bounded_start and int(segment["start_ms"]) < bounded_end
            ][:80]
        }

    def list_speakers(self) -> dict[str, Any]:
        labels = sorted({str(segment.get("speaker", "未辨識講者")) for segment in self.segments})
        return {"speakers": labels}

    def list_sections(self) -> dict[str, Any]:
        return {"sections": self.sections}

    def dispatch(self, name: str, raw: str) -> dict[str, Any]:
        if not isinstance(raw, str) or len(raw) > 4096:
            raise ToolRejected("Invalid tool arguments")
        try:
            parsed = json.loads(raw, object_pairs_hook=_unique)
        except (ValueError, RecursionError):
            raise ToolRejected("Invalid tool arguments") from None
        return self.call(name, parsed)

    def call(self, name: str, arguments: dict[str, Any]) -> dict[str, Any]:
        try:
            if name == "search_transcript":
                query = Search.model_validate(arguments)
                return self.search_transcript(query.query, query.max_results)
            if name == "get_transcript_window":
                window = Window.model_validate(arguments)
                if window.end_ms <= window.start_ms:
                    raise ToolRejected("Invalid time range")
                return self.get_transcript_window(window.start_ms, window.end_ms)
            if name in ("list_speakers", "list_sections"):
                NoArgs.model_validate(arguments)
                if name == "list_speakers":
                    return self.list_speakers()
                return self.list_sections()
        except ValidationError:
            raise ToolRejected("Invalid tool arguments") from None
        raise ToolRejected("Tool unavailable")


def re_split(query: str) -> list[str]:
    return re.split(r"[\s,，。；;、]+", query.strip())
