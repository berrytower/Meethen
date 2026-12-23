"""Preview and commit speaker identity separately from transcript text."""

import hashlib
import json
from typing import Any, Literal

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import delete, select
from sqlalchemy.orm import Session, joinedload

from . import people_audio as audio
from .db import begin_write
from .local_review import check_membership
from .models import Meeting, PendingMeetingCleanup, Speaker, TranscriptSegment, new_id, utc_now
from .people import Database, local, person_row
from .people_hints import hints
from .people_tables import Person, PersonSpeaker, SpeakerChange, VoiceSample
from .processing_state import corrected
from .speech_jobs import SPEECH

router = APIRouter(prefix="/meetings/{meeting_id}/speakers", dependencies=[Depends(local)])
Segment = TranscriptSegment


class Assignment(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    version: str
    anchor: str
    ids: list[str] = Field(min_length=1, max_length=4000)
    person_id: str | None
    revision: int | None
    timing_confirmed: bool = False
    hint_token: str | None = None


class Undo(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    change_id: str
    timing_confirmed: bool = False


def _meeting(session: Session, key: str, case: str | None) -> Meeting:
    check_membership(session, key, case)
    meeting = session.get(Meeting, key)
    if not meeting or meeting.speaker_mode not in (SPEECH, "captions", "written"):
        raise HTTPException(404, "meeting_not_found")
    if (
        meeting.status not in {"ready", "failed"}
        or session.get(PendingMeetingCleanup, key) is not None
    ):
        raise HTTPException(409, "meeting_changed")
    return meeting


def _last(session: Session, mid: str) -> SpeakerChange | None:
    return session.scalar(
        select(SpeakerChange)
        .where(SpeakerChange.meeting_id == mid)
        .order_by(SpeakerChange.created_at.desc())
        .limit(1)
    )


def _group(session: Session, mid: str, anchor: str) -> list[Segment]:
    row = session.get(Segment, anchor)
    if not row or row.meeting_id != mid or not row.text:
        raise HTTPException(404, "passage_not_found")
    part = row.evidence.get("part_id")
    if (
        not part
        or not row.speaker
        or row.speaker.source in {"person", "manual"}
        or row.speaker.label in {"未辨識講者", "未知講者", "unknown"}
    ):
        return [row]
    return list(
        session.scalars(
            select(Segment)
            .where(
                Segment.meeting_id == mid,
                Segment.text != "",
                Segment.speaker_id == row.speaker_id,
                Segment.evidence["part_id"].as_string() == part,
            )
            .order_by(Segment.sequence)
        )
    )


def _digest(data: Any) -> str:
    return hashlib.sha256(json.dumps(data, sort_keys=True).encode()).hexdigest()


def _version(rows: list[Segment]) -> str:
    return _digest(
        [(r.id, r.text, r.speaker_id, r.start_ms, r.end_ms, r.overlap, r.evidence) for r in rows]
    )


@router.get("/hints")
def voice_hints(
    request: Request, meeting_id: str, session: Database, case_id: str | None = None
) -> dict[str, Any]:
    meeting = _meeting(session, meeting_id, case_id)
    worker = getattr(request.app.state, "voice_hints", None)
    if worker is None:
        return {"active": False, "pending": False, "items": {}}
    items = hints(session, meeting)
    if items is None:
        worker.request(meeting_id)
    return {"active": True, "pending": items is None, "items": items or {}}


@router.get("")
def preview(
    meeting_id: str, session: Database, anchor: str | None = None, case_id: str | None = None
) -> dict[str, Any]:
    meeting = _meeting(session, meeting_id, case_id)
    rows = _group(session, meeting_id, anchor) if anchor else []
    link = session.get(PersonSpeaker, rows[0].speaker_id) if rows and rows[0].speaker_id else None
    last = _last(session, meeting_id)
    return {
        "version": _version(rows),
        "hint": (hints(session, meeting) or {}).get(anchor) if anchor and not link else None,
        "person_id": link.person_id if link else None,
        "rows": [
            {
                "id": r.id,
                "text": r.text,
                "start_ms": None if r.locator else r.start_ms,
                "end_ms": r.end_ms,
                "overlap": r.overlap,
                "mixed": r.evidence.get("mixed_turns", False),
            }
            for r in rows
        ],
        "undo": {
            "id": last.id,
            "count": len(last.before),
            "speaker": session.get_one(Speaker, last.speaker_id).attributed_name,
        }
        if last
        else None,
        "media": meeting.media_available,
        "captions": meeting.speaker_mode == "captions",
        "diarization": bool(audio.model_file(True)),
        "voice": bool(audio.model_file(False)),
    }


def _speaker(session: Session, mid: str, person: Person | None) -> Speaker:
    if person:
        current = session.scalar(
            select(Speaker)
            .join(PersonSpeaker)
            .where(Speaker.meeting_id == mid, PersonSpeaker.person_id == person.id)
        )
    else:
        current = session.scalar(
            select(Speaker).where(Speaker.meeting_id == mid, Speaker.source == "manual")
        )
    if current:
        return current
    created = Speaker(
        meeting_id=mid,
        label=person.name if person else "未辨識講者",
        display_name=person.name if person else None,
        source="person" if person else "manual",
    )
    session.add(created)
    session.flush()
    if person:
        session.add(PersonSpeaker(speaker_id=created.id, person_id=person.id))
    return created


def _save(
    session: Session,
    meeting: Meeting,
    rows: list[Segment],
    targets: dict[str, str | None],
    timing_confirmed: bool,
    case_id: str | None,
) -> dict[str, Any]:
    ids = [r.id for r in rows]
    session.execute(delete(VoiceSample).where(VoiceSample.segment_id.in_(ids)))
    batch = new_id()
    for row in rows:
        row.evidence = {
            **row.evidence,
            **(
                {"voice_timing": meeting.media_sha256}
                if meeting.speaker_mode == "captions"
                and timing_confirmed
                and meeting.media_available
                else {}
            ),
            "original_speaker": row.evidence.get("original_speaker", row.speaker_id),
            "assignment": batch,
        }
        row.speaker_id = targets[row.id]
    meeting.updated_at = utc_now()
    corrected(session, meeting.id, ids, preserve_findings=True)
    # Commit the human decision first. Model latency must not hold the database writer.
    session.flush()
    profiles = dict(
        session.execute(
            select(PersonSpeaker.speaker_id, Person)
            .join(Person, Person.id == PersonSpeaker.person_id)
            .where(
                Person.remember.is_(True),
                PersonSpeaker.speaker_id.in_([value for value in targets.values() if value]),
            )
        )
        .tuples()
        .all()
    )
    owners = {
        r.id: (profiles[r.speaker_id].id, profiles[r.speaker_id].revision)
        for r in rows
        if r.speaker_id and r.speaker_id in profiles
    }
    source = meeting.media_sha256
    mid = meeting.id
    session.commit()
    result: dict[str, Any] = {"changed": len(ids), "samples": 0}
    if (
        not owners
        or not meeting.media_available
        or (meeting.speaker_mode == "captions" and not timing_confirmed)
    ):
        return result
    candidates = [r for r in rows if r.id in owners]
    before = _version(candidates)
    try:
        model, features = audio.analyze(meeting, candidates)
    except HTTPException as error:
        return {**result, "warning": error.detail}
    if not features:
        return result
    session.expire_all()
    begin_write(session)
    try:
        current = _meeting(session, mid, case_id)
    except HTTPException as error:
        return {**result, "warning": error.detail}
    if (
        not current.media_available
        or current.media_sha256 != source
        or any(session.get(Segment, key) is None for key in owners)
        or _version(candidates) != before
    ):
        return {**result, "warning": "speaker_changed"}
    for row in candidates:
        if row.id not in features:
            continue
        pid, revision = owners[row.id]
        person = session.get(Person, pid)
        if not person or person.revision != revision or not person.remember:
            continue
        vector = features[row.id]
        session.add(
            VoiceSample(
                person_id=pid,
                meeting_id=mid,
                segment_id=row.id,
                start_ms=row.start_ms,
                end_ms=row.end_ms,
                model=model,
                preprocessing=audio.PREPROCESS,
                dimension=len(vector) // 4,
                features=vector,
            )
        )
        result["samples"] += 1
    session.commit()
    return result


@router.post("")
def assign(
    meeting_id: str, payload: Assignment, session: Database, case_id: str | None = None
) -> dict[str, Any]:
    begin_write(session)
    meeting = _meeting(session, meeting_id, case_id)
    rows = _group(session, meeting_id, payload.anchor)
    if payload.version != _version(rows) or not set(payload.ids) <= {r.id for r in rows}:
        raise HTTPException(409, "speaker_changed")
    if payload.hint_token is not None:
        hint = (hints(session, meeting) or {}).get(payload.anchor)
        if (
            not hint
            or hint["token"] != payload.hint_token
            or hint["person_id"] != payload.person_id
            or payload.ids != [payload.anchor]
        ):
            raise HTTPException(409, "voice_hint_expired")
    if payload.person_id and payload.revision is None:
        raise HTTPException(422, "person_revision_required")
    person = person_row(session, payload.person_id, payload.revision) if payload.person_id else None
    speaker = _speaker(session, meeting_id, person)
    chosen = set(payload.ids)
    changes = [r for r in rows if r.id in chosen and r.speaker_id != speaker.id]
    if not changes:
        return {"changed": 0, "samples": 0}
    session.add(
        SpeakerChange(
            meeting_id=meeting_id,
            before={r.id: r.speaker_id for r in changes},
            speaker_id=speaker.id,
            created_at=utc_now().isoformat(),
        )
    )
    return _save(
        session,
        meeting,
        changes,
        {r.id: speaker.id for r in changes},
        payload.timing_confirmed,
        case_id,
    )


@router.post("/undo")
def undo(
    meeting_id: str, payload: Undo, session: Database, case_id: str | None = None
) -> dict[str, Any]:
    begin_write(session)
    meeting = _meeting(session, meeting_id, case_id)
    last = _last(session, meeting_id)
    if not last or last.id != payload.change_id:
        raise HTTPException(409, "speaker_changed")
    rows = list(
        session.scalars(
            select(Segment).where(
                Segment.meeting_id == meeting_id,
                Segment.speaker_id == last.speaker_id,
                Segment.id.in_(list(last.before)),
            )
        )
    )
    if len(rows) != len(last.before):
        raise HTTPException(409, "speaker_changed")
    session.delete(last)
    return _save(session, meeting, rows, last.before, payload.timing_confirmed, case_id)


@router.post("/{operation}")
def recognize(
    meeting_id: str,
    operation: Literal["suggest", "diarize"],
    session: Database,
    anchor: str | None = None,
    case_id: str | None = None,
    timing_confirmed: bool = False,
) -> dict[str, Any]:
    meeting = _meeting(session, meeting_id, case_id)
    if meeting.speaker_mode == "captions" and not timing_confirmed:
        raise HTTPException(409, "confirm_caption_timing")
    if operation == "suggest" and not anchor:
        raise HTTPException(422, "passage_required")
    query = (
        select(Segment)
        .options(joinedload(Segment.speaker))
        .where(Segment.meeting_id == meeting_id)
        .order_by(Segment.sequence)
    )
    if operation == "suggest":
        query = query.where(Segment.id == anchor)
    rows = list(session.scalars(query))
    if not rows:
        raise HTTPException(404, "passage_not_found")
    source = meeting.media_sha256
    before = _version(rows)
    session.expunge_all()
    session.close()
    model, data = audio.analyze(meeting, rows, diarize=operation == "diarize")
    begin_write(session)
    current = _meeting(session, meeting_id, case_id)
    rows = list(session.scalars(query))
    if not current.media_available or source != current.media_sha256 or before != _version(rows):
        raise HTTPException(409, "speaker_changed")
    if operation == "suggest":
        clip = data.get(rows[0].id)
        return {"person_id": audio.match(session, model, clip) if clip else None}
    labels = audio.align(rows, data["turns"])
    speakers: dict[str, Speaker] = {}
    changed = []
    for row in rows:
        if row.id not in labels:
            continue
        turn = labels[row.id]
        row.evidence = {**row.evidence, "turns": turn["turns"], "mixed_turns": turn["mixed_turns"]}
        if current.speaker_mode == "captions":
            row.evidence = {**row.evidence, "voice_timing": source}
        row.overlap = row.overlap or turn["overlap"]
        if row.overlap or turn["mixed_turns"]:
            session.execute(delete(VoiceSample).where(VoiceSample.segment_id == row.id))
            continue
        if row.speaker and (
            row.speaker.source in {"person", "manual"} or row.speaker.label != "未辨識講者"
        ):
            continue
        label = turn["label"]
        if label not in speakers:
            speakers[label] = Speaker(meeting_id=meeting_id, label=label[:120], source="pyannote")
            session.add(speakers[label])
        row.evidence = {
            **row.evidence,
            "original_speaker": row.evidence.get("original_speaker", row.speaker_id),
        }
        row.speaker = speakers[label]
        changed.append(row.id)
    corrected(session, meeting_id, changed, preserve_findings=True)
    session.commit()
    return {"changed": len(changed), "overlap": sum(r.overlap for r in rows)}
