"""Request-local previews of unverified prose. The agents still validate the final reply."""

from collections.abc import Awaitable, Callable, Iterator
from contextvars import ContextVar

from pydantic_core import from_json

sink: ContextVar[Callable[[str, int, str], Awaitable[None]] | None] = ContextVar(
    "live_text_sink", default=None
)

# Bound partial reparsing independently of the provider's completion checks.
# 49 rows of 1,200 UTF-8 characters plus ordinary JSON framing fit in this budget.
_MAX_PREVIEW_BYTES = 256 * 1024


def _lines(name: str, data: object) -> Iterator[tuple[str, int, object]]:
    if not isinstance(data, dict):
        return
    if name == "evidence_draft":
        yield "answer", 0, data.get("draft")
    elif name == "meeting_comparison":
        yield "answer", 0, data.get("answer")
    elif name == "meeting_minutes":
        summary = data.get("summary")
        if isinstance(summary, dict):
            yield "summary", 0, summary.get("text")
        for field in ("highlights", "decisions", "actions", "questions"):
            rows = data.get(field)
            if isinstance(rows, list):
                for index, row in enumerate(rows[:12]):
                    if isinstance(row, dict):
                        yield field, index, row.get("text")


def for_response(name: str) -> Callable[[str], Awaitable[None]] | None:
    send = sink.get()
    if send is None or name not in {
        "meeting_minutes",
        "meeting_comparison",
        "evidence_draft",
    }:
        return None
    prefix = bytearray()
    sent: dict[tuple[str, int], str] = {}
    stopped = False

    async def feed(delta: str) -> None:
        nonlocal stopped
        if stopped or not delta or (not prefix and not delta.strip(" \r\n\t")):
            return
        if len(prefix) + len(delta) > _MAX_PREVIEW_BYTES:
            stopped = True
            return
        try:
            prefix.extend(delta.encode())
            if len(prefix) > _MAX_PREVIEW_BYTES:
                stopped = True
                return
            data = from_json(prefix, allow_partial="trailing-strings", cache_strings=False)
        except ValueError:
            # Never fall back to raw fragments, including on malformed escapes.
            stopped = True
            return
        for field, index, value in _lines(name, data):
            if not isinstance(value, str):
                continue
            text = value.strip()
            if not text or len(text) > 1200 or sent.get((field, index)) == text:
                continue
            # The caller may revoke access or cancel between any two lines.
            await send(field, index, text)
            sent[field, index] = text

    return feed
