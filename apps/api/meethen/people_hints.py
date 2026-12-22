"""Disposable, local-only suggestions. No audio, names or candidate vectors on disk."""

import hashlib
import json
from contextlib import suppress
from dataclasses import dataclass
from pathlib import Path
from threading import Event, Lock, Thread
from time import monotonic
from typing import Any

from fastapi import HTTPException
from sqlalchemy import select
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session, joinedload

from . import people_audio as audio
from .config import get_settings
from .db import SessionLocal, begin_write
from .evidence import write_json_atomic
from .local_storage import StorageError, check_meeting_id, regular_file
from .models import Meeting, PendingMeetingCleanup, TranscriptSegment
from .people_tables import Person, VoiceSample
from .speech_jobs import SPEECH

_ERRORS = (HTTPException, SQLAlchemyError, OSError, StorageError, ValueError)
_FILE = "voice-hints.json"


def _digest(value: Any) -> str:
    return hashlib.sha256(json.dumps(value, sort_keys=True).encode()).hexdigest()


def _file(mid: str) -> Path:
    check_meeting_id(mid)
    return regular_file(get_settings().runs_dir / mid / _FILE, missing_ok=True)


@dataclass
class Snapshot:
    model: str
    key: str
    rows: list[TranscriptSegment]
    names: dict[str, str]

    def token(self, sid: str, pid: str) -> str:
        return _digest((self.key, sid, pid))

    def cached(self, mid: str) -> dict[str, dict[str, str]] | None:
        path = _file(mid)
        if not path.exists():
            return None
        try:
            data = json.loads(path.read_bytes())
            if data["key"] != self.key or not isinstance(data["matches"], dict):
                return None
            people = {_digest((self.key, pid)): pid for pid in self.names}
            return {
                row.id: {
                    "person_id": pid,
                    "name": self.names[pid],
                    "token": self.token(row.id, pid),
                }
                for row in self.rows
                if (pid := people.get(data["matches"].get(row.id, "")))
            }
        except (ValueError, KeyError, TypeError):
            return None


def snapshot(session: Session, meeting: Meeting) -> Snapshot | None:
    path = audio.model_file(False)
    if (
        not path
        or meeting.status not in ("ready", "failed")
        or meeting.speaker_mode not in (SPEECH, "captions")
        or not meeting.media_sha256
        or session.get(PendingMeetingCleanup, meeting.id) is not None
    ):
        return None
    recording = meeting.recording
    if not recording:
        return None
    model = audio.version(path)
    bank = session.execute(
        select(VoiceSample.id, Person.id, Person.name, VoiceSample.dimension)
        .join(Person)
        .where(
            Person.remember.is_(True),
            VoiceSample.model == model,
            VoiceSample.preprocessing == audio.PREPROCESS,
        )
        .order_by(VoiceSample.id)
    ).all()
    if not bank:
        return None
    rows = session.scalars(
        select(TranscriptSegment)
        .options(joinedload(TranscriptSegment.speaker))
        .where(TranscriptSegment.meeting_id == meeting.id)
        .order_by(TranscriptSegment.sequence)
    ).all()
    if meeting.speaker_mode == "captions" and not any(
        r.evidence.get("voice_timing") == meeting.media_sha256 for r in rows
    ):
        return None
    unknown = [
        r
        for r in rows
        if audio.eligible(r)
        and (
            not r.speaker
            or r.speaker.source in (SPEECH, "pyannote")
            or (r.speaker.source not in ("manual", "person") and r.speaker.label == "未辨識講者")
        )
    ]
    if not unknown:
        return None
    info = recording.stat()
    key = _digest(
        (
            "voice-hints-v1",
            meeting.id,
            meeting.media_sha256,
            info.st_ino,
            info.st_size,
            info.st_mtime_ns,
            model,
            audio.PREPROCESS,
            [(sid, pid, size) for sid, pid, _, size in bank],
            [
                (r.id, r.start_ms, r.end_ms, r.speaker_id, r.evidence.get("assignment"))
                for r in unknown
            ],
        )
    )
    return Snapshot(model, key, unknown, {pid: name for _, pid, name, _ in bank})


def hints(session: Session, meeting: Meeting) -> dict[str, dict[str, str]] | None:
    """None means comparison is pending. Invalidated results must never be displayed."""
    try:
        state = snapshot(session, meeting)
        return state.cached(meeting.id) if state else {}
    except _ERRORS:
        return {}


class VoiceHints:
    """Watch new recordings and meetings requested by an active reader, never replay a restore."""

    def __init__(self) -> None:
        self.stop = Event()
        self.wake = Event()
        self.guard = Lock()
        self.pending: set[str] = set()
        self.retry_at: dict[str, float] = {}
        self.thread = Thread(target=self.run, name="meethen-voice-hints", daemon=True)
        self.known = self._ready()
        self.observed: set[str] = set()
        self.bank = self._samples()
        for mid in self.known:
            try:
                if _file(mid).is_file():
                    self.observed.add(mid)
            except _ERRORS:
                continue

    def request(self, mid: str) -> None:
        with self.guard:
            self.pending.add(mid)
        self.wake.set()

    def close(self) -> None:
        self.stop.set()
        self.wake.set()
        audio.interrupt_background()
        if self.thread.is_alive():
            self.thread.join(timeout=5)

    @staticmethod
    def _ready() -> set[str]:
        with SessionLocal() as session:
            return set(
                session.scalars(
                    select(Meeting.id).where(
                        Meeting.status.in_(["ready", "failed"]),
                        Meeting.speaker_mode.in_([SPEECH, "captions"]),
                        Meeting.media_deleted_at.is_(None),
                        Meeting.media_path.is_not(None),
                    )
                )
            )

    @staticmethod
    def _samples() -> set[str]:
        with SessionLocal() as session:
            return set(session.scalars(select(VoiceSample.id)))

    def run(self) -> None:
        while not self.stop.is_set():
            with suppress(*_ERRORS):
                self.tick()
            self.wake.wait(5)
            self.wake.clear()

    def tick(self) -> None:
        ready = self._ready()
        bank = self._samples()
        with self.guard:
            requested, self.pending = self.pending, set()
        # Only new enrollments trigger discovery across existing meetings.
        requested.update(ready if bank - self.bank else ready - self.known)
        if self.bank != bank:
            requested.update(self.observed)
            self.retry_at.clear()
        dropped = self.observed - ready
        for mid in dropped:
            try:
                _file(mid).unlink(missing_ok=True)
            except _ERRORS:
                continue
        self.known, self.bank = ready, bank
        self.observed = (self.observed | requested) & ready
        requested.update(mid for mid, at in self.retry_at.items() if at <= monotonic())
        for mid in sorted(requested & ready):
            if self.stop.is_set():
                return
            if self.retry_at.get(mid, 0) > monotonic():
                continue
            self.retry_at.pop(mid, None)
            try:
                self.compare(mid)
            except _ERRORS as error:
                busy = isinstance(error, HTTPException) and error.detail in (
                    "speaker_model_busy",
                    "speaker_model_interrupted",
                )
                self.retry_at[mid] = monotonic() + (3 if busy else 120)

    def compare(self, mid: str) -> None:
        with SessionLocal() as session:
            meeting = session.get(Meeting, mid)
            if not meeting:
                return
            state = snapshot(session, meeting)
            if state and state.cached(mid) is not None:
                return
            _file(mid).unlink(missing_ok=True)
            if not state:
                return
            session.expunge_all()
        if self.stop.is_set():
            return
        model, clips = audio.analyze(meeting, state.rows, background=True)
        if self.stop.is_set() or state.model != model:
            return
        with SessionLocal() as session:
            matches = audio.matches(session, model, clips)
        # Serialize publication with removal and re-read the reference set and source.
        with SessionLocal.begin() as session:
            begin_write(session)
            current = session.get(Meeting, mid)
            latest = snapshot(session, current) if current else None
            if not latest or latest.key != state.key or self.stop.is_set():
                return
            write_json_atomic(
                _file(mid),
                {
                    "key": state.key,
                    "matches": {sid: _digest((state.key, pid)) for sid, pid in matches.items()},
                },
            )
