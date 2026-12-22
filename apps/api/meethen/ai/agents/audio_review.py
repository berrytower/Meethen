"""Offline request construction and validation. Callers own scope and authorization."""

import base64
import io
import json
import wave
from dataclasses import dataclass
from typing import Any

from ..prompts.audio_review import INSTRUCTIONS, VERSION, BatchReview, Review

MAX_MS = 30_000
SAMPLE_RATE = 16_000


@dataclass(frozen=True)
class Passage:
    segment_id: str
    revision: int
    start_ms: int
    end_ms: int
    text: str
    partial: bool = False
    previous: str = ""
    next: str = ""

    def __post_init__(self) -> None:
        if (
            not self.segment_id.strip()
            or self.revision < 0
            or self.start_ms < 0
            or not 0 < self.end_ms - self.start_ms <= MAX_MS
            or not self.text.strip()
        ):
            raise ValueError("invalid_audio_passage")


def request(model: str, passage: Passage, pcm: bytes) -> dict[str, Any]:
    """Encode only preselected mono 16 kHz signed little-endian 16-bit samples."""
    frames = (passage.end_ms - passage.start_ms) * SAMPLE_RATE // 1000
    if not model or len(pcm) != frames * 2:
        raise ValueError("invalid_audio_request")
    buffer = io.BytesIO()
    with wave.open(buffer, "wb") as audio:
        audio.setparams((1, 2, SAMPLE_RATE, frames, "NONE", "not compressed"))
        audio.writeframes(pcm)
    encoded = base64.b64encode(buffer.getvalue()).decode("ascii")
    content = [
        {
            "type": "input_text",
            "text": json.dumps(
                {
                    "transcript": passage.text,
                    **({"previous": passage.previous} if passage.previous else {}),
                    **({"next": passage.next} if passage.next else {}),
                    **({"partial_audio": True} if passage.partial else {}),
                },
                ensure_ascii=False,
            ),
        },
        {"type": "input_audio", "audio_url": f"data:audio/wav;base64,{encoded}"},
    ]
    return {
        "model": model,
        "store": False,
        "instructions": INSTRUCTIONS,
        "input": [{"role": "user", "content": content}],
        "text": {
            "format": {
                "type": "json_schema",
                "name": VERSION,
                "strict": True,
                "schema": Review.model_json_schema(),
            }
        },
    }


def validate(output_text: str, requested: Passage, current: Passage | None) -> Review:
    """Check completed output against the original and freshly reloaded local evidence."""
    if current != requested:
        raise ValueError("stale_audio_passage")
    try:
        review = Review.model_validate_json(output_text)
    except ValueError:
        raise ValueError("invalid_audio_review") from None
    quote, replacement = review.quote, review.replacement
    if review.verdict == "correction":
        index = requested.text.find(quote)
        if (
            not quote.strip()
            or index < 0
            or index != requested.text.rfind(quote)
            or not replacement.strip()
            or replacement.strip() == quote.strip()
            or max(len(quote), len(replacement)) > 200
        ):
            raise ValueError("invalid_audio_correction")
    elif quote or replacement:
        raise ValueError("unexpected_audio_correction")
    return review


def batch_input(model: str, clips: list[tuple[Passage, bytes]]) -> list[dict[str, Any]]:
    parts: list[dict[str, Any]] = []
    for number, (passage, pcm) in enumerate(clips, 1):
        text, audio = request(model, passage, pcm)["input"][0]["content"]
        parts.extend(
            [
                {
                    "type": "text",
                    "text": json.dumps(
                        {"number": number, **json.loads(text["text"])}, ensure_ascii=False
                    ),
                    "text_elements": [],
                },
                {"type": "audio", "url": audio["audio_url"]},
            ]
        )
    return parts


def batch_output(raw: str, count: int) -> list[str]:
    rows = BatchReview.model_validate_json(raw).results
    if sorted(r.number for r in rows) != list(range(1, count + 1)):
        raise ValueError("incomplete_audio_batch")
    return [row.model_dump_json(exclude={"number"}) for row in sorted(rows, key=lambda r: r.number)]
