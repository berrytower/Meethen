"""Offline speaker turns and compatible, local-only speaker embeddings."""

import hashlib
import importlib.util
import json
import os
import subprocess
import sys
from collections import defaultdict
from collections.abc import Iterable, Sequence
from contextlib import closing
from functools import lru_cache
from pathlib import Path
from threading import Event, Lock
from time import monotonic
from typing import Any

import numpy as np
from fastapi import HTTPException
from sqlalchemy import select
from sqlalchemy.orm import Session

from .evidence import SAMPLE_RATE as RATE
from .models import Meeting, TranscriptSegment
from .people_tables import Person, VoiceSample
from .speech_transport import RecordingError, audio_parts

PREPROCESS = "pyannote4-mono16k-f32-l2-v1"
_engine = Lock()
_background = Event()
_interrupt = Event()


@lru_cache(maxsize=2)
def _version(path: Path, stamp: tuple[int, ...]) -> str:
    with path.open("rb") as weights:
        return "pyannote4:" + hashlib.file_digest(weights, "sha256").hexdigest()


def version(path: Path) -> str:
    stat = path.stat()
    return _version(path, (stat.st_ino, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns))


def interrupt_background() -> None:
    if _background.is_set():
        _interrupt.set()


def model_file(diarize: bool) -> Path | None:
    source = os.environ.get("MEETHEN_DIARIZATION_DIR" if diarize else "MEETHEN_VOICE_MODEL")
    path = Path(source) if source else None
    try:
        if (
            not path
            or not path.is_absolute()
            or not (path / "config.yaml" if diarize else path).is_file()
        ):
            return None
        return path if importlib.util.find_spec("pyannote.audio") else None
    except (OSError, ModuleNotFoundError):
        return None


def infer(path: Path, clips: dict[str, bytes], *, diarize: bool) -> dict[str, Any]:
    if not clips:
        return {}
    header = json.dumps([(key, len(data)) for key, data in clips.items()]).encode() + b"\n"
    env = dict(os.environ)
    env.update(
        HF_HUB_OFFLINE="1",
        HF_HUB_DISABLE_TELEMETRY="1",
        PYANNOTE_METRICS_ENABLED="0",
        HF_HUB_DISABLE_IMPLICIT_TOKEN="1",
    )
    with subprocess.Popen(
        [
            sys.executable,
            str(Path(__file__).with_name("people_worker.py")),
            "diarize" if diarize else "embed",
            str(path),
        ],
        env=env,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
    ) as proc:
        deadline = monotonic() + 1800
        payload: bytes | None = header + b"".join(clips.values())
        try:
            while True:
                if _interrupt.is_set() or monotonic() >= deadline:
                    raise HTTPException(409, "speaker_model_interrupted")
                try:
                    output, _ = proc.communicate(payload, timeout=0.5)
                    break
                except subprocess.TimeoutExpired:
                    payload = None
            if proc.returncode:
                raise HTTPException(409, "speaker_model_failed")
            return dict(json.loads(output))
        finally:
            if proc.poll() is None:
                proc.kill()


def eligible(row: TranscriptSegment) -> bool:
    return (
        row.start_ms >= 0
        and 2000 <= row.end_ms - row.start_ms <= 30000
        and not row.overlap
        and not row.evidence.get("estimated")
        and not row.evidence.get("mixed_turns")
        and not row.locator
    )


def _audible(signal: Any) -> bool:
    frames = np.abs(signal[: len(signal) // 320 * 320]).reshape(-1, 320)
    return bool(
        np.isfinite(signal).all()
        and (frames.mean(axis=1) > 0.003).sum() >= 75
        and (frames >= 0.999).mean() < 0.03
    )


def _clips(meeting: Meeting, rows: Sequence[TranscriptSegment], diarize: bool) -> dict[str, bytes]:
    recording = meeting.recording
    if not recording or not meeting.media_sha256 or meeting.speaker_mode == "written":
        raise HTTPException(409, "recording_unavailable")
    selected = sorted((row for row in rows if eligible(row)), key=lambda row: row.start_ms)
    if not selected and not diarize:
        return {}
    audio = bytearray()
    clips: dict[str, bytes] = {}
    position = 0
    with closing(audio_parts(recording, meeting.media_sha256, 0, _interrupt, long=False)) as parts:
        for samples, _ in parts:
            audio.extend(samples.astype("<f4", copy=False).tobytes())
            if diarize:
                continue
            while selected and selected[0].end_ms * RATE // 1000 * 4 <= position + len(audio):
                row = selected.pop(0)
                start = row.start_ms * RATE // 1000 * 4 - position
                end = row.end_ms * RATE // 1000 * 4 - position
                clip = bytes(audio[start:end])
                if _audible(np.frombuffer(clip, dtype="<f4")):
                    clips[row.id] = clip
            if not selected:
                break
            discard = min(len(audio), selected[0].start_ms * RATE // 1000 * 4 - position)
            del audio[:discard]
            position += discard
    return {"turns": bytes(audio)} if diarize else clips


def analyze(
    meeting: Meeting,
    rows: Sequence[TranscriptSegment],
    *,
    diarize: bool = False,
    background: bool = False,
) -> tuple[str, dict[str, Any]]:
    path = model_file(diarize)
    if not path:
        raise HTTPException(409, "speaker_model_unavailable")
    if not background:
        interrupt_background()
    if not _engine.acquire(timeout=0 if background else 3):
        raise HTTPException(409, "speaker_model_busy")
    try:
        if background:
            _background.set()
        model = "" if diarize else version(path)
        clips = _clips(meeting, rows, diarize)
        if _interrupt.is_set():
            raise HTTPException(409, "speaker_model_interrupted")
        results = infer(path, clips, diarize=diarize)
        if diarize:
            if not results.get("turns"):
                raise ValueError("empty turns")
            return model, results
        if model != version(path) or path != model_file(False):
            raise HTTPException(409, "speaker_model_changed")
        normalized = {}
        for key in clips:
            vector = np.asarray(results.get(key), dtype="<f4")
            length = np.linalg.norm(vector)
            if vector.ndim == 1 and vector.size and np.isfinite(length) and length > 0:
                normalized[key] = (vector / length).astype("<f4").tobytes()
        return model, normalized
    except (subprocess.SubprocessError, OSError, ValueError, RecordingError) as error:
        raise HTTPException(409, "speaker_model_failed") from error
    finally:
        _background.clear()
        _interrupt.clear()
        _engine.release()


def match(session: Session, model: str, clip: bytes) -> str | None:
    return matches(session, model, {"one": clip}).get("one")


def matches(session: Session, model: str, clips: dict[str, bytes]) -> dict[str, str]:
    query = (
        select(VoiceSample)
        .join(Person)
        .where(
            Person.remember.is_(True),
            VoiceSample.model == model,
            VoiceSample.preprocessing == PREPROCESS,
            VoiceSample.dimension.in_({len(clip) // 4 for clip in clips.values()}),
        )
    )
    samples = session.scalars(query).all()
    return {key: pid for key, clip in clips.items() if (pid := _best(samples, clip))}


def _best(samples: Sequence[VoiceSample], clip: bytes) -> str | None:
    voice = np.frombuffer(clip, dtype="<f4")
    scores: dict[str, float] = {}
    for sample in samples:
        reference = np.frombuffer(sample.features, dtype="<f4")
        if reference.shape == voice.shape:
            score = float(np.dot(reference, voice))
            scores[sample.person_id] = max(scores.get(sample.person_id, -1.0), score)
    choices = sorted(scores, key=scores.__getitem__, reverse=True)
    if not choices or scores[choices[0]] < 0.75:
        return None
    if len(choices) > 1 and scores[choices[0]] - scores[choices[1]] < 0.10:
        return None
    return choices[0]


def align(rows: Iterable[TranscriptSegment], turns: list[list[Any]]) -> dict[str, dict[str, Any]]:
    """Keep actual turn boundaries. A switch or overlap is never a clean single voice."""
    result = {}
    ordered = sorted(turns)
    cursor = 0
    for row in sorted(rows, key=lambda x: x.start_ms):
        if row.evidence.get("estimated") or row.locator:
            continue
        while cursor < len(ordered) and ordered[cursor][1] <= row.start_ms:
            cursor += 1
        durations: dict[str, int] = defaultdict(int)
        active: list[list[Any]] = []
        overlap = False
        until = row.start_ms
        for i in range(cursor, len(ordered)):
            start, end, label = ordered[i]
            if start >= row.end_ms:
                break
            if end <= row.start_ms:
                continue
            start, end = max(row.start_ms, start), min(row.end_ms, end)
            active.append([start, end, label])
            durations[label] += end - start
            overlap |= start < until
            until = max(until, end)
        if not durations:
            continue
        best = max(durations, key=durations.__getitem__)
        mixed = len(durations) != 1 or durations[best] < 0.60 * (row.end_ms - row.start_ms)
        result[row.id] = {
            "turns": active,
            "mixed_turns": mixed,
            "overlap": overlap,
            "label": None if mixed or overlap else best,
        }
    return result
