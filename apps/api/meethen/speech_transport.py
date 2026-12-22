"""Native file transcription. Only bounded mono audio, language and opted-in names leave here."""

from __future__ import annotations

import base64
import hashlib
import io
import os
import re
import wave
from collections.abc import Generator, Iterator
from pathlib import Path
from threading import Event
from typing import Any, BinaryIO, Literal

import av
import httpx
import numpy as np

from .evidence import SAMPLE_RATE as RATE
from .speech_options import SpeechOptions
from .uploads import RECORDING_FORMATS

WINDOW = 26 * RATE
FRAME = RATE // 50


class Rejected(Exception):
    """A definite rejection. Timeouts and server failures have an unknown outcome."""


class RecordingError(Exception):
    """A local source problem detected before sending the next part."""

    def __init__(self, reason: Literal["recording_changed", "no_audio", "unreadable_media"]):
        super().__init__(reason)
        self.reason = reason


def _stamp(source: BinaryIO) -> tuple[int, int, int, int]:
    info = os.fstat(source.fileno())
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns


def audio_parts(
    path: Path, digest: str, skip: int, interrupt: Event, *, long: bool
) -> Generator[tuple[Any, int | None], None, None]:
    with path.open("rb") as source:
        # Verify and decode through one handle. Reopening after waiting for a
        # model could otherwise send a replacement file approved by nobody.
        stamp = _stamp(source)
        if hashlib.file_digest(source, "sha256").hexdigest() != digest:
            raise RecordingError("recording_changed")
        source.seek(0)
        try:
            with av.open(
                source,
                mode="r",
                options={"format_whitelist": RECORDING_FORMATS, "protocol_whitelist": "pipe"},
            ) as container:
                for part in _decoded_parts(container, skip, interrupt, long):
                    if _stamp(source) != stamp:
                        raise RecordingError("recording_changed")
                    yield part
        except av.FFmpegError as error:
            raise RecordingError("unreadable_media") from error


def _audio_frames(container: Any) -> Iterator[Any]:
    stream = container.streams.audio[0]
    resample = av.AudioResampler(format="flt", layout="mono", rate=RATE)
    for frame in container.decode(stream):
        for mono in resample.resample(frame):
            yield np.asarray(mono.to_ndarray()).ravel()
    for mono in resample.resample(None):
        yield np.asarray(mono.to_ndarray()).ravel()


def _chunks(container: Any, skip: int) -> Iterator[Any]:
    """Bound memory and cut a long conversation near a pause, not every N words."""
    pending: list[Any] = []
    size = 0
    for samples in _audio_frames(container):
        if skip:
            count = min(samples.size, skip)
            skip -= count
            samples = samples[count:]
        if not samples.size:
            continue
        pending.append(samples)
        size += samples.size
        while size >= WINDOW:
            window = np.concatenate(pending)
            # Prefer a quiet 200ms interval near the end of the current slice.
            search = np.abs(window[19 * RATE : WINDOW]).reshape((-1, FRAME)).mean(axis=1)
            quiet = np.convolve(search, np.ones(10), mode="valid")
            cut = 19 * RATE + (len(quiet) - 1 - int(np.argmin(quiet[::-1])) + 5) * FRAME
            yield window[:cut]
            pending = [window[cut:]]
            size -= cut
    if skip:
        raise ValueError("truncated")
    if size:
        yield np.concatenate(pending)


def _decoded_parts(
    container: Any, skip: int, interrupt: Event, long: bool
) -> Iterator[tuple[Any, int | None]]:
    if not container.streams.audio:
        raise RecordingError("no_audio")
    stream = container.streams.audio[0]
    total = (
        int(stream.duration * stream.time_base * 1000)
        if stream.duration and stream.time_base
        else (int(container.duration * 1000 / av.time_base) if container.duration else None)
    )
    batch: list[Any] = []
    count = 0
    # Longer Gemini parts preserve speaker labels within the inline payload limit.
    for samples in _chunks(container, skip):
        if interrupt.is_set():
            return
        batch.append(samples)
        count += samples.size
        if not long or count >= RATE * 270:
            yield np.concatenate(batch), total
            batch, count = [], 0
    if batch:
        yield np.concatenate(batch), total


def wav(samples: Any) -> bytes:
    data = io.BytesIO()
    with wave.open(data, "wb") as writer:
        writer.setparams((1, 2, RATE, 0, "NONE", ""))
        writer.writeframes((np.clip(samples, -1, 1) * 32767).astype("<i2").tobytes())
    return data.getvalue()


def activity(samples: Any) -> tuple[int, int]:
    """Bound approximate Qwen3-ASR and text-only spans by active 20 ms frames."""
    pad = (-len(samples)) % FRAME
    frames = np.abs(np.pad(samples, (0, pad))).reshape((-1, FRAME)).mean(axis=1)
    active = np.flatnonzero(frames >= max(0.0001, float(np.max(frames)) * 0.02))
    if not active.size:
        return 0, len(samples)
    return int(active[0]) * FRAME, min(len(samples), int(active[-1] + 1) * FRAME)


def request_audio(
    client: httpx.Client,
    model: dict[str, Any],
    options: SpeechOptions,
    audio: bytes,
    language: str,
) -> dict[str, Any]:
    key = model.get("key")
    name = model["model"]
    root = model["url"].rstrip("/")
    if options.source == "gemini":
        mode: dict[str, Any] = {"type": "verbatim", "timestamp_granularities": ["word"]}
        if options.speakers:
            mode["diarization_mode"] = "speaker"
        transcription: dict[str, Any] = {"mode": mode}
        if language != "auto":
            transcription["language_codes"] = [
                {"en": "en-US", "zh": "cmn-Hans-CN", "ja": "ja-JP"}[language]
            ]
        if options.glossary:
            transcription["custom_vocabulary"] = options.glossary
        response = client.post(
            root + "/interactions",
            headers={"x-goog-api-key": str(key)},
            json={
                "model": name,
                "store": False,
                "input": [
                    {
                        "type": "audio",
                        "mime_type": "audio/wav",
                        "data": base64.b64encode(audio).decode(),
                    }
                ],
                "generation_config": {"transcription_config": transcription},
            },
        )
    else:
        headers = {"Authorization": f"Bearer {key}"} if key else {}
        form: dict[str, Any] = {"model": name, "response_format": "json"}
        if name == "gpt-transcribe":
            if language != "auto":
                form["languages[]"] = [language]
            if options.glossary:
                form["keywords[]"] = options.glossary
        else:
            if options.speakers:
                form["response_format"] = "diarized_json"
            elif "timestamps" in options.capabilities:
                form["response_format"] = "verbose_json"
            if language != "auto":
                form["language"] = language
            if options.glossary:
                form["prompt"] = ", ".join(options.glossary)
        response = client.post(
            root + "/audio/transcriptions",
            headers=headers,
            data=form,
            files={"file": ("audio.wav", audio, "audio/wav")},
        )
    if response.is_client_error and response.status_code != 408:
        raise Rejected
    response.raise_for_status()
    result = response.json()
    if not isinstance(result, dict) or "error" in result:
        raise ValueError("invalid_response")
    return result


def _millis(seconds: Any) -> int:
    if isinstance(seconds, str):
        if not re.fullmatch(r"\d+(?:\.\d+)?s", seconds):
            raise ValueError("invalid_response")
        return round(float(seconds[:-1]) * 1000)
    if type(seconds) not in (float, int):
        raise ValueError("invalid_response")
    return round(float(seconds) * 1000)


def _gemini_rows(data: dict[str, Any]) -> Iterator[dict[str, Any]]:
    if data.get("status") != "completed":
        raise ValueError("invalid_response")
    outputs = data.get("outputs", [])
    if "steps" in data:
        outputs = [
            content
            for step in data["steps"]
            if step["type"] == "model_output"
            for content in step["content"]
        ]
    if not outputs:
        raise ValueError("invalid_response")
    for content in outputs:
        text = content["text"]
        if content["type"] != "text" or not isinstance(text, str):
            raise ValueError("invalid_response")
        words = [item for item in content.get("annotations", []) if item["type"] == "word_info"]
        encoded = text.encode()
        cursor = 0
        for i, word in enumerate(words):
            # Gemini indices count UTF-8 bytes. Preserve punctuation and whitespace
            # from the original output, including when only word.text is present.
            literal = word.get("text")
            if "start_index" in word and "end_index" in word:
                start = word["start_index"]
                end = word["end_index"]
            elif isinstance(literal, str) and literal:
                start = encoded.find(literal.encode(), cursor)
                end = start + len(literal.encode())
            else:
                raise ValueError("invalid_response")
            if not cursor <= start < end <= len(encoded):
                raise ValueError("invalid_response")
            yield {
                "start": word["start_offset"],
                "end": word["end_offset"],
                "speaker": word.get("speaker"),
                "text": encoded[cursor : end if i + 1 < len(words) else None].decode(),
            }
            cursor = end
        if not words and text.strip():
            raise ValueError("invalid_response")


def _aligned_words(data: dict[str, Any]) -> list[dict[str, Any]]:
    """Keep the transcript authoritative. A timing hint cannot remove a word."""
    raw = data["words"]
    text = data.get("text", "")
    if not isinstance(text, str) or not isinstance(raw, list):
        raise ValueError("invalid_response")
    rows: list[dict[str, Any]] = []
    cursor = 0
    for word in raw:
        literal = word.get("text", word.get("word"))
        if not isinstance(literal, str) or not literal.strip():
            raise ValueError("invalid_response")
        if text:
            pos = text.find(literal.strip(), cursor)
            if pos < 0 or any(c.isalnum() for c in text[cursor:pos]):
                return []
            end = pos + len(literal.strip())
            literal = text[cursor:end]
            cursor = end
        elif (
            rows
            and re.search(r"[a-zA-Z0-9]$", rows[-1]["text"])
            and re.match(r"[a-zA-Z0-9]", literal)
        ):
            literal = " " + literal
        rows.append({**word, "text": literal})
    if text:
        if any(c.isalnum() for c in text[cursor:]):
            return []
        rows[-1]["text"] += text[cursor:]
    return rows


def _language(data: dict[str, Any]) -> dict[str, str]:
    value = data.get("language")
    if isinstance(value, str) and re.fullmatch(r"[a-zA-Z][a-zA-Z0-9_-]{0,31}", value):
        return {"detected_language": value}
    return {}


def _whisper_rows(
    segments: list[dict[str, Any]], samples: Any, offset: int
) -> list[dict[str, Any]]:
    """Keep valid local Whisper timestamps. A collapsed cue can still contain speech."""
    base = offset * 1000 // RATE
    limit = (offset + len(samples)) * 1000 // RATE
    rows: list[dict[str, Any]] = []
    pending: list[str] = []
    pending_languages: set[str] = set()

    def pending_label() -> dict[str, str]:
        if len(pending_languages) > 1:
            return {"detected_language": "mixed"}
        return {"detected_language": next(iter(pending_languages))} if pending_languages else {}

    def fill_gap(until: int) -> None:
        if not pending:
            return
        left = rows[-1]["end_ms"] if rows else base
        if until <= left:
            return
        # Estimate only within the unclaimed audio between two trusted boundaries.
        lo = (left - base) * RATE // 1000
        hi = min(len(samples), (until - base) * RATE // 1000)
        first, last = activity(samples[lo:hi])
        start = left + first * 1000 // RATE
        end = min(until, left + (last * 1000 + RATE - 1) // RATE)
        rows.append(
            {
                "start_ms": start,
                "end_ms": end,
                "text": " ".join(pending),
                "estimated": True,
                **pending_label(),
            }
        )
        pending.clear()
        pending_languages.clear()

    for segment in segments:
        text = segment["text"]
        if not isinstance(text, str) or not text.strip():
            raise ValueError("invalid_response")
        start = base + _millis(segment["start"])
        end = base + _millis(segment["end"])
        previous = rows[-1]["end_ms"] if rows else base
        if not previous <= start < end <= limit:
            pending.append(text.strip())
            pending_languages.update(_language(segment).values())
            continue
        fill_gap(start)
        row: dict[str, Any] = {
            "start_ms": start,
            "end_ms": end,
            "text": text.strip(),
            "speaker": None,
            **_language(segment),
        }
        if pending:
            pending_languages.update(_language(segment).values())
            row.update(pending_label())
            pending_languages.clear()
            # Adjacent timestamps leave no space for a separate cue. Keep the
            # words in order without inventing milliseconds or overlapping cues.
            row.update(text=" ".join([*pending, text.strip()]), estimated=True)
            pending.clear()
        rows.append(row)
    fill_gap(limit)
    if pending:
        if not rows:
            raise ValueError("invalid_response")
        if rows[-1].get("detected_language"):
            pending_languages.add(rows[-1]["detected_language"])
        rows[-1].update(
            text=" ".join([rows[-1]["text"], *pending]), estimated=True, **pending_label()
        )
    return rows


def passages(
    data: dict[str, Any],
    options: SpeechOptions,
    samples: Any,
    offset: int,
) -> list[dict[str, Any]]:
    base = offset * 1000 // RATE
    gemini = options.source == "gemini"
    aligned = False
    segments: list[dict[str, Any]] = []
    if gemini:
        segments = list(_gemini_rows(data))
    elif "segments" in data:
        segments = data["segments"]
        if not isinstance(segments, list) or (not segments and data.get("text")):
            raise ValueError("invalid_response")
        if (
            options.source == "managed"
            and not options.remote
            and not options.speakers
            and "timestamps" in options.capabilities
        ):
            return [
                {**_language(data), **row, "part_id": str(offset)}
                for row in _whisper_rows(segments, samples, offset)
            ]
    elif data.get("words") and options.source in ("vllm", "managed", "compatible"):
        segments = _aligned_words(data)
        aligned = bool(segments)
    if not gemini and "segments" not in data and not aligned:
        text = data["text"]
        if not isinstance(text, str) or options.speakers or "timestamps" in options.capabilities:
            raise ValueError("invalid_response")
        if not text.strip():
            return []
        first, last = activity(samples)
        return [
            {
                "text": text.strip(),
                "start_ms": (offset + first) * 1000 // RATE,
                "end_ms": (offset + last) * 1000 // RATE,
                "estimated": True,
                "part_id": str(offset),
                **_language(data),
            }
        ]
    rows: list[dict[str, Any]] = []
    labels: dict[str, str] = {}
    for segment in segments:
        start = base + _millis(segment["start"])
        end = base + _millis(segment["end"])
        text = segment["text"]
        if not isinstance(text, str) or not text.strip() or end <= start:
            raise ValueError("invalid_response")
        speaker = None
        if options.speakers:
            label = segment["speaker"]
            if not isinstance(label, str) or not label.strip():
                raise ValueError("invalid_response")
            # Speaker IDs are request-local. Never link identities across parts.
            speaker = labels.setdefault(
                label, f"{base // 60000}:{(base // 1000) % 60:02} 起・講者 {len(labels) + 1}"
            )
        detected = _language(segment) or _language(data)
        prev = rows[-1] if rows else None
        if (
            (gemini or aligned)
            and prev
            and speaker == prev["speaker"]
            and detected.get("detected_language") == prev.get("detected_language")
            and 0 <= start - prev["end_ms"] <= 900
            and end - prev["start_ms"] <= 15000
            and not re.search(r"[。！？!?\.]$", prev["text"])
        ):
            prev["text"] += text
            prev["end_ms"] = end
        else:
            rows.append(
                {"text": text, "start_ms": start, "end_ms": end, "speaker": speaker, **detected}
            )
    return [{**row, "text": row["text"].strip(), "part_id": str(offset)} for row in rows]
