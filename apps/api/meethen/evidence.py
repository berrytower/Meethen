from __future__ import annotations

import hashlib
import json
import os
import re
import tempfile
import wave
import xml.etree.ElementTree as ET
import zipfile
from collections.abc import Iterable
from pathlib import Path
from typing import Any

from opencc import OpenCC

SAMPLE_RATE = 16_000
CHUNK_SECONDS = 600.0
OVERLAP_SECONDS = 5.0
CHINESE_TRANSCRIPT_PROFILE = "s2tw"
_KANA_OR_HANGUL = re.compile(r"[\u3040-\u30ff\uff66-\uff9f\u1100-\u11ff\u3130-\u318f\uac00-\ud7af]")


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for block in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def config_hash(payload: dict[str, Any]) -> str:
    encoded = json.dumps(payload, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(encoded.encode()).hexdigest()


def audio_chunk_config(
    media_sha256: str,
    chunk_seconds: float = CHUNK_SECONDS,
    overlap_seconds: float = OVERLAP_SECONDS,
) -> dict[str, Any]:
    """Identify PCM artifacts by their source and exact decoding/chunking contract."""
    return {
        "schema_version": 1,
        "media_sha256": media_sha256,
        "format": "wav-pcm-s16le",
        "sample_rate": SAMPLE_RATE,
        "channels": 1,
        "chunk_seconds": float(chunk_seconds),
        "overlap_seconds": float(overlap_seconds),
    }


def write_json_atomic(path: Path, payload: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    encoded = json.dumps(payload, ensure_ascii=False, indent=2) + "\n"
    descriptor, temporary = tempfile.mkstemp(dir=path.parent, prefix=f".{path.name}.")
    try:
        with os.fdopen(descriptor, "w", encoding="utf-8") as handle:
            handle.write(encoded)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary, path)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def read_jsonl(path: Path) -> list[dict[str, Any]]:
    if not path.exists():
        return []
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line]


def write_jsonl_atomic(path: Path, rows: Iterable[dict[str, Any]]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    descriptor, temporary = tempfile.mkstemp(dir=path.parent, prefix=f".{path.name}.")
    try:
        with os.fdopen(descriptor, "w", encoding="utf-8") as handle:
            for row in rows:
                handle.write(json.dumps(row, ensure_ascii=False, separators=(",", ":")) + "\n")
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary, path)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def build_chunk_ranges(
    start: float,
    end: float,
    chunk_seconds: float = CHUNK_SECONDS,
    overlap_seconds: float = OVERLAP_SECONDS,
) -> list[dict[str, float | int]]:
    if end <= start:
        raise ValueError("end must be greater than start")
    if chunk_seconds <= 0 or overlap_seconds < 0 or overlap_seconds >= chunk_seconds:
        raise ValueError("invalid chunk or overlap duration")
    ranges: list[dict[str, float | int]] = []
    cursor = start
    index = 0
    while cursor < end:
        chunk_end = min(cursor + chunk_seconds, end)
        ranges.append({"index": index, "start": cursor, "end": chunk_end})
        if chunk_end >= end:
            break
        cursor = chunk_end - overlap_seconds
        index += 1
    return ranges


def _write_wav(path: Path, pcm: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    descriptor, temporary = tempfile.mkstemp(dir=path.parent, prefix=f".{path.name}.")
    try:
        with os.fdopen(descriptor, "wb") as handle:
            with wave.open(handle, "wb") as output:
                output.setnchannels(1)
                output.setsampwidth(2)
                output.setframerate(SAMPLE_RATE)
                output.writeframes(pcm)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary, path)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def prepare_audio_chunks(
    media_path: Path,
    output_dir: Path,
    chunk_seconds: float = CHUNK_SECONDS,
    overlap_seconds: float = OVERLAP_SECONDS,
) -> tuple[list[dict[str, Any]], float]:
    """Write bounded PCM chunks in a source/config-addressed subdirectory."""
    if chunk_seconds <= 0 or overlap_seconds < 0 or overlap_seconds >= chunk_seconds:
        raise ValueError("invalid chunk or overlap duration")
    chunk_samples = round(chunk_seconds * SAMPLE_RATE)
    overlap_samples = round(overlap_seconds * SAMPLE_RATE)
    if chunk_samples <= 0 or overlap_samples >= chunk_samples:
        raise ValueError("invalid chunk or overlap duration at the target sample rate")
    try:
        import av
        import numpy as np
    except ImportError as error:  # pragma: no cover - exercised by doctor and GPU integration
        raise RuntimeError("PyAV and NumPy are required to decode meeting media") from error

    cache_config = audio_chunk_config(sha256_file(media_path), chunk_seconds, overlap_seconds)
    output_dir = output_dir / config_hash(cache_config)
    output_dir.mkdir(parents=True, exist_ok=True)
    chunk_bytes = chunk_samples * 2
    overlap_bytes = overlap_samples * 2
    pending = bytearray()
    chunks: list[dict[str, Any]] = []
    start_sample = 0

    def append_chunk(data: bytes) -> None:
        index = len(chunks)
        path = output_dir / f"audio-{index:04d}.wav"
        if not path.exists():
            _write_wav(path, data)
        chunks.append(
            {
                "index": index,
                "path": path,
                "start": start_sample / SAMPLE_RATE,
                "end": (start_sample + len(data) // 2) / SAMPLE_RATE,
                "accept_start": start_sample / SAMPLE_RATE
                if index == 0
                else (start_sample + overlap_samples) / SAMPLE_RATE,
            }
        )

    def drain_full_chunks() -> None:
        nonlocal pending, start_sample
        while len(pending) >= chunk_bytes:
            data = bytes(pending[:chunk_bytes])
            append_chunk(data)
            overlap_tail = data[-overlap_bytes:] if overlap_bytes else b""
            pending = bytearray(overlap_tail) + pending[chunk_bytes:]
            start_sample += chunk_samples - overlap_samples

    container = av.open(str(media_path))
    try:
        audio_stream = next(
            (stream for stream in container.streams if stream.type == "audio"), None
        )
        if audio_stream is None:
            raise ValueError("media does not contain an audio stream")
        resampler = av.AudioResampler(format="s16", layout="mono", rate=SAMPLE_RATE)
        for frame in container.decode(audio_stream):
            if not isinstance(frame, av.AudioFrame):
                raise ValueError("media did not decode to audio frames")
            converted = resampler.resample(frame)
            converted_frames = converted if isinstance(converted, list) else [converted]
            for converted_frame in converted_frames:
                if converted_frame is None:
                    continue
                array = converted_frame.to_ndarray().reshape(-1).astype(np.dtype("<i2"), copy=False)
                pending.extend(array.tobytes())
                drain_full_chunks()
        flushed = resampler.resample(None)
        flushed_frames = flushed if isinstance(flushed, list) else [flushed]
        for converted_frame in flushed_frames:
            if converted_frame is not None:
                array = converted_frame.to_ndarray().reshape(-1).astype(np.dtype("<i2"), copy=False)
                pending.extend(array.tobytes())
                drain_full_chunks()
    finally:
        container.close()

    if pending and (not chunks or len(pending) > overlap_bytes):
        append_chunk(bytes(pending))
    if not chunks:
        raise ValueError("decoded audio is empty")
    return chunks, float(chunks[-1]["end"])


_VTT_TIME = re.compile(
    r"(?P<start>\d{1,2}:\d{2}(?::\d{2})?[.,]\d+)\s*-->\s*"
    r"(?P<end>\d{1,2}:\d{2}(?::\d{2})?[.,]\d+)"
)


def parse_timecode(value: str) -> float:
    parts = value.replace(",", ".").split(":")
    if len(parts) == 2:
        return int(parts[0]) * 60 + float(parts[1])
    if len(parts) == 3:
        return int(parts[0]) * 3600 + int(parts[1]) * 60 + float(parts[2])
    raise ValueError(f"invalid timecode: {value}")


def _speaker_from_text(text: str) -> str:
    cleaned = re.sub(r"<[^>]+>", "", text).strip()
    match = re.match(r"(?:<v\s+)?([^:>]{1,80})(?:>|:)", text.strip())
    return (
        match.group(1).strip()
        if match
        else (cleaned.split(":", 1)[0] if ":" in cleaned else "未辨識講者")
    )


def parse_teams_transcript(path: Path, offset_seconds: float = 0.0) -> list[dict[str, Any]]:
    """Extract only Teams speaker names and cue times; recognized text is discarded."""
    suffix = path.suffix.lower()
    turns: list[dict[str, Any]] = []
    if suffix == ".vtt":
        lines = path.read_text(encoding="utf-8-sig").splitlines()
        for index, line in enumerate(lines):
            match = _VTT_TIME.search(line)
            if not match:
                continue
            following: list[str] = []
            cursor = index + 1
            while cursor < len(lines) and lines[cursor].strip():
                following.append(lines[cursor].strip())
                cursor += 1
            turns.append(
                {
                    "speaker": _speaker_from_text(" ".join(following)),
                    "start": parse_timecode(match.group("start")) + offset_seconds,
                    "end": parse_timecode(match.group("end")) + offset_seconds,
                    "source": "teams",
                }
            )
    elif suffix == ".docx":
        with zipfile.ZipFile(path) as archive:
            root = ET.fromstring(archive.read("word/document.xml"))
        namespace = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"
        paragraphs = [
            "".join(node.text or "" for node in paragraph.iter(f"{namespace}t"))
            for paragraph in root.iter(f"{namespace}p")
        ]
        header = re.compile(
            r"^(?P<speaker>.+?)\s+(?P<start>\d{1,2}:\d{2}(?::\d{2})?)\s*[-–]\s*"
            r"(?P<end>\d{1,2}:\d{2}(?::\d{2})?)$"
        )
        for paragraph in paragraphs:
            match = header.match(paragraph.strip())
            if match:
                turns.append(
                    {
                        "speaker": match.group("speaker").strip(),
                        "start": parse_timecode(match.group("start") + ".000") + offset_seconds,
                        "end": parse_timecode(match.group("end") + ".000") + offset_seconds,
                        "source": "teams",
                    }
                )
    else:
        raise ValueError("Teams transcript must be .vtt or .docx")
    if not turns:
        raise ValueError("Teams transcript contains no parseable speaker cues")
    return sorted(turns, key=lambda row: float(row["start"]))


def _overlap(start: float, end: float, turn: dict[str, Any]) -> float:
    return max(0.0, min(end, float(turn["end"])) - max(start, float(turn["start"])))


def align_segments_to_speakers(
    segments: list[dict[str, Any]], speaker_turns: list[dict[str, Any]]
) -> list[dict[str, Any]]:
    aligned: list[dict[str, Any]] = []
    for sequence, segment in enumerate(sorted(segments, key=lambda row: float(row["start"]))):
        start = float(segment["start"])
        end = float(segment["end"])
        candidates = [
            (float(_overlap(start, end, turn)), str(turn["speaker"]))
            for turn in speaker_turns
            if _overlap(start, end, turn) > 0
        ]
        candidates.sort(reverse=True)
        speaker = candidates[0][1] if candidates else "未辨識講者"
        unique = list(dict.fromkeys(name for _, name in candidates))
        aligned.append(
            {
                "sequence": sequence,
                "speaker": speaker,
                "speaker_candidates": unique,
                "overlap": len(unique) > 1,
                "start": start,
                "end": end,
                "text": str(segment["text"]).strip() or "[聽不清]",
                "avg_logprob": segment.get("avg_logprob"),
                "evidence": {
                    "source": "whisper",
                    "raw_segment_index": segment.get("index", sequence),
                    "timestamp_granularity": segment.get("timestamp_granularity", "segment"),
                    **({"language": segment["language"]} if segment.get("language") else {}),
                },
            }
        )
    return aligned


def transcript_profile(script: str | None) -> str:
    if script is None:
        return CHINESE_TRANSCRIPT_PROFILE  # Persisted jobs from before script selection.
    return {"original": "original", "zh-CN": "t2s", "zh-TW": "s2tw"}[script]


def finalize_transcript(
    aligned: list[dict[str, Any]], language: str, script: str | None = None
) -> list[dict[str, Any]]:
    """Normalize Chinese utterances while retaining the original aligned evidence."""
    profile = transcript_profile(script)
    if profile == "original":
        return [dict(row) for row in aligned]
    converter = OpenCC(profile)
    requested = language.strip().casefold()
    final = []
    for row in aligned:
        text = row["text"]
        spoken = requested
        if requested in {"", "auto"}:
            spoken = (
                (row.get("detected_language") or row.get("evidence", {}).get("language") or "auto")
                .strip()
                .casefold()
            )
        primary = spoken.replace("_", "-").partition("-")[0]
        chinese = primary in {"zh", "zho", "cmn", "yue", "chinese", "mandarin", "cantonese"}
        # English-labelled chunks can contain Chinese too. Without a Chinese label,
        # leave Japanese and Korean writing alone when the script is ambiguous.
        if script is None and primary in {"", "auto", "unknown", "und", "en", "english"}:
            chinese = _KANA_OR_HANGUL.search(text) is None
        elif script and primary in {"", "auto", "unknown", "und"}:
            # Unlabelled mixed passages are ambiguous. Never convert kana or Hangul.
            chinese = not _KANA_OR_HANGUL.search(text) and not re.search(r"[a-zA-Z]", text)
        elif script and _KANA_OR_HANGUL.search(text):
            chinese = False
        if chinese and not text.isascii():
            text = converter.convert(text)
        final.append({**row, "text": text})
    return final


def build_qc_report(utterances: list[dict[str, Any]]) -> dict[str, Any]:
    issues: list[dict[str, Any]] = []
    previous_start = -1.0
    for utterance in utterances:
        start = float(utterance["start"])
        end = float(utterance["end"])
        if start < previous_start or end <= start:
            issues.append({"kind": "invalid_timestamp", "start": start, "end": end})
        previous_start = start
        if utterance.get("overlap"):
            issues.append(
                {
                    "kind": "overlapping_speakers",
                    "start": start,
                    "end": end,
                    "speakers": utterance.get("speaker_candidates", []),
                }
            )
        confidence = utterance.get("avg_logprob")
        if confidence is not None and float(confidence) < -1.0:
            issues.append({"kind": "low_confidence", "start": start, "end": end})
    return {
        "schema_version": 1,
        "utterance_count": len(utterances),
        "issue_count": len(issues),
        "issues": issues,
    }


def _clock(seconds: float) -> str:
    total = max(0, round(seconds))
    return f"{total // 3600:02d}:{(total % 3600) // 60:02d}:{total % 60:02d}"


def _caption_clock(seconds: float, separator: str) -> str:
    milliseconds = max(0, round(seconds * 1000))
    return (
        f"{milliseconds // 3_600_000:02d}:"
        f"{(milliseconds % 3_600_000) // 60_000:02d}:"
        f"{(milliseconds % 60_000) // 1000:02d}{separator}{milliseconds % 1000:03d}"
    )


def transcript_texts(title: str, utterances: Iterable[dict[str, Any]]) -> dict[str, str]:
    markdown = [f"# {title}", ""]
    srt: list[str] = []
    vtt = ["WEBVTT", ""]
    for index, utterance in enumerate(utterances, start=1):
        speaker = utterance["speaker"]
        text = utterance["text"]
        start = float(utterance["start"])
        end = float(utterance["end"])
        markdown.extend([f"**[{_clock(start)}] {speaker}**", "", text, ""])
        srt.extend(
            [
                str(index),
                f"{_caption_clock(start, ',')} --> {_caption_clock(end, ',')}",
                f"{speaker}: {text}",
                "",
            ]
        )
        vtt.extend(
            [
                f"{_caption_clock(start, '.')} --> {_caption_clock(end, '.')}",
                f"{speaker}: {text}",
                "",
            ]
        )
    return {
        name: "\n".join(lines).strip() + "\n"
        for name, lines in (("md", markdown), ("srt", srt), ("vtt", vtt))
    }


def render_transcript_outputs(
    output_dir: Path, title: str, utterances: list[dict[str, Any]]
) -> dict[str, Path]:
    output_dir.mkdir(parents=True, exist_ok=True)
    paths = {}
    for name, text in transcript_texts(title, utterances).items():
        paths[name] = output_dir / f"transcript.{name}"
        paths[name].write_text(text, encoding="utf-8")
    return paths
