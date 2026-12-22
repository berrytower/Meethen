"""Task-local references over the local, single-owner meeting library."""

from __future__ import annotations

import hashlib
import json
import re
from collections.abc import Iterator
from dataclasses import dataclass
from datetime import UTC
from typing import Any, Literal

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from .ai.agents.minutes import Content
from .ai.budget import estimate
from .ai.profile import Reasoning
from .assistant_data import Object, last_id, visible_turns
from .assistant_tables import Knowledge, Reminder
from .knowledge import items
from .local_passages import Identifier
from .meeting_minutes import meeting_list
from .models import (
    CaptionRecord,
    EntityRevision,
    Meeting,
    MeetingMinutes,
    MeetingStatus,
    PendingMeetingCleanup,
    TranscriptSegment,
    WrittenRecord,
)
from .processing_state import affected_sources, restricted
from .processing_tables import Processing
from .schemas import InterfaceLanguage, OutputLanguage
from .source_scope import case_meetings, meeting_selection
from .transcript_query import transcript_hits
from .workspace_terms import workspace_key


class Task(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    meeting_id: Identifier
    case_id: Identifier | None = None
    model: str | None = Field(default=None, max_length=128)
    reasoning: Reasoning | None = None
    output_language: OutputLanguage | None = None
    language: InterfaceLanguage = "zh-TW"
    question: str = Field(default="", max_length=12000)
    scope: Literal["meeting", "workspace"] = "meeting"
    meeting_ids: list[Identifier] | None = None
    history: bool = False
    notes: bool = False
    remind: bool = False
    direct_reminder: bool = False
    draft: Content | None = None
    draft_revision: int = Field(default=0, ge=0)
    focus: str = Field(default="", max_length=12000)
    focus_refs: list[Identifier] = Field(default_factory=list)
    mode: Literal["chat", "extend", "index", "index_all"] = "chat"
    intent: Literal["ask", "edit", "note", "reminder"] = "ask"

    @property
    def reminders(self) -> bool:
        return self.remind or self.intent == "reminder"


def fingerprint(value: Any) -> str:
    return hashlib.sha256(
        json.dumps(value, ensure_ascii=False, sort_keys=True, default=str).encode()
    ).hexdigest()


@dataclass(frozen=True)
class Header:
    id: str
    title: str
    revision: int
    date: str | None
    total: int
    stamp: str

    def public(self) -> Object:
        return dict(id=self.id, title=self.title, revision=self.revision)


def candidates(session: Session, q: Task) -> set[str]:
    """Resolve membership before fetching any title, note, index or passage."""
    query = select(Meeting.id).where(
        (Meeting.status == MeetingStatus.READY.value)
        | (
            (Meeting.id == q.meeting_id)
            & (Meeting.status == MeetingStatus.FAILED.value)
            & Meeting.segments.any()
        ),
        ~Meeting.id.in_(select(PendingMeetingCleanup.meeting_id)),
    )
    if q.case_id:
        query = query.where(Meeting.id.in_(case_meetings(q.case_id)))
    if q.meeting_ids is not None:
        query = query.where(Meeting.id.in_(select(meeting_selection(q.meeting_ids).c.value)))
    if q.scope == "meeting" or q.mode.startswith("index"):
        query = query.where(Meeting.id == q.meeting_id)
    return set(session.scalars(query))


def headers(session: Session, q: Task, ids: set[str]) -> list[Header]:
    query = meeting_list().where(Meeting.id.in_(select(meeting_selection(ids).c.value)))
    query = query.order_by((Meeting.id != q.meeting_id), Meeting.created_at.desc(), Meeting.id)
    dates = func.coalesce(WrittenRecord.meeting_date, CaptionRecord.meeting_date)
    result = []
    for m, day in session.execute(
        query.add_columns(dates)
        .outerjoin(WrittenRecord, WrittenRecord.meeting_id == Meeting.id)
        .outerjoin(CaptionRecord, CaptionRecord.meeting_id == Meeting.id)
    ):
        result.append(
            Header(
                m.id,
                m.title,
                m.minutes_revision,
                str(day) if day else None,
                m.transcript_count,
                fingerprint([m.updated_at, m.summary if q.notes else None]),
            )
        )
    if not result or result[0].id != q.meeting_id:
        raise HTTPException(409, "preview_changed")
    return result


def active_history(session: Session, q: Task, ids: set[str], budget: int) -> list[Object]:
    if not q.history or q.mode != "chat":
        return []
    result: list[Object] = []
    edits = {
        mid: stamp.replace(tzinfo=UTC).isoformat()
        for mid, stamp in session.execute(
            select(EntityRevision.entity_id, func.max(EntityRevision.created_at))
            .where(EntityRevision.entity_type == "transcript", EntityRevision.entity_id.in_(ids))
            .group_by(EntityRevision.entity_id)
        )
    }
    uncertain = {
        p.meeting_id
        for p in session.scalars(select(Processing).where(Processing.meeting_id.in_(ids)))
        if p.review.get("findings") or any(m.get("suggestion") for m in p.items.values())
    }
    for row in visible_turns(session, q.meeting_id, q.case_id, context=ids):
        if row.reset:
            break
        if uncertain.intersection([row.meeting_id, *row.sources]):
            continue
        if any(edits.get(mid, "") > row.created_at for mid in [row.meeting_id, *row.sources]):
            continue
        pair = [dict(role="user", content=row.question), dict(role="assistant", content=row.answer)]
        budget -= estimate(pair)
        if budget < 0:
            break
        result = pair + result
    return result


def keywords(query: str) -> set[str]:
    terms = set()
    for word in re.findall(r"[\u3400-\u9fff]+|[\w-]+", workspace_key(query))[:40]:
        if len(word) <= 48:
            terms.add(word)
        if word[0] >= "\u3400":
            terms.update(word[i : i + 2] for i in range(min(len(word) - 1, 48)))
    return terms


def prompt_json(data: Any) -> str:
    return json.dumps(data, ensure_ascii=False, separators=(",", ":"))


def limited(rows: list[Object], budget: int) -> list[Object]:
    result: list[Object] = []
    for row in rows:
        size = estimate(row)
        if size > budget:
            if not result and isinstance(row.get("text"), str):
                snippet = row["text"]
                while len(snippet) > 32 and size > budget:
                    snippet = snippet[: len(snippet) // 2]
                    row = {**row, "text": snippet, "truncated": True}
                    if "number" in row:
                        row["next_offset"] = row.get("offset", 0) + len(snippet)
                    size = estimate(row)
            if size > budget:
                break
        result.append(row)
        budget -= size
    return result


def passage_numbers(session: Session, mid: str) -> dict[str, int]:
    ids = session.execute(
        select(TranscriptSegment.id, TranscriptSegment.text != "")
        .where(TranscriptSegment.meeting_id == mid)
        .order_by(TranscriptSegment.sequence, TranscriptSegment.id)
    )
    return {sid: n for n, (sid, visible) in enumerate(ids, 1) if visible}


class Library:
    def __init__(self, session: Session, q: Task, remote: bool = False):
        self.q = q
        available = candidates(session, q)
        if q.meeting_id not in available:
            raise HTTPException(409, "no_sources" if q.meeting_ids == [] else "preview_changed")
        self.remote = remote
        blocked = restricted(session, available) if remote else set()
        if q.meeting_id in blocked:
            raise HTTPException(403, "local_model_required")
        allowed = available - blocked
        self.excluded = len(set(q.meeting_ids or available) - allowed)
        self.docs = {f"m{i}": m for i, m in enumerate(headers(session, q, allowed))}
        if q.draft and self.docs["m0"].revision != q.draft_revision:
            raise HTTPException(409, "minutes_conflict")
        self.focus: list[int] = []
        if q.draft or q.focus_refs:
            passages = passage_numbers(session, q.meeting_id)
            refs = set(q.focus_refs)
            if q.draft:
                refs.update(
                    ref for section in q.draft.references() for group in section for ref in group
                )
            if not refs.issubset(passages):
                raise HTTPException(409, "preview_changed")
            self.focus = sorted({passages[ref] for ref in q.focus_refs})
        self.turn = last_id(session, q.meeting_id)
        self.seen = {"m0"}
        self.stale: set[str] = set()
        # Fingerprint every eligible document at approval. A later lookup must
        # never promote the new contents of a changed meeting to approved data.
        self.versions = {k: self.version(session, m) for k, m in self.docs.items()}
        self.authorized_ids = {m.id for m in self.docs.values()}
        self.reminder_versions = self.reminders_digest(session) if q.reminders else ""
        self.history_scope = (
            self.authorized_ids
            | ({"notes"} if q.notes else set())
            | ({"reminders"} if q.reminders else set())
            | ({"draft"} if q.draft else set())
        )

    def reminders_digest(self, session: Session) -> str:
        return fingerprint(
            session.execute(
                select(Reminder.id, Reminder.meeting_id, Reminder.revision)
                .where(Reminder.meeting_id.is_(None) | Reminder.meeting_id.in_(self.authorized_ids))
                .order_by(Reminder.id)
            ).all()
        )

    def version(self, session: Session, m: Header) -> str:
        digest = hashlib.sha256()
        for row in session.execute(
            transcript_hits()
            .where(TranscriptSegment.meeting_id == m.id)
            .add_columns(TranscriptSegment.sequence, TranscriptSegment.end_ms)
            .order_by(TranscriptSegment.sequence, TranscriptSegment.id)
        ):
            digest.update(fingerprint(tuple(row)).encode())
        index = session.get(Knowledge, m.id)
        if index:
            digest.update(fingerprint([index.terms, index.stale]).encode())
        saved = session.get(MeetingMinutes, (m.id, m.revision)) if m.revision else None
        if saved:
            digest.update(fingerprint(saved.content).encode())
        policy = session.get(Processing, m.id)
        if policy:
            digest.update(fingerprint([policy.review, policy.items]).encode())
        return digest.hexdigest()

    def verify(self, session: Session) -> None:
        session.expire_all()
        if self.remote and restricted(session, self.authorized_ids):
            raise HTTPException(409, "preview_changed")
        if not self.authorized_ids <= candidates(session, self.q):
            raise HTTPException(409, "preview_changed")
        current = {m.id: m for m in headers(session, self.q, self.authorized_ids)}
        if any(current.get(m.id) != m for m in self.docs.values()) or self.turn != last_id(
            session, self.q.meeting_id
        ):
            raise HTTPException(409, "preview_changed")
        if self.q.reminders and self.reminders_digest(session) != self.reminder_versions:
            raise HTTPException(409, "preview_changed")
        if any(
            self.version(session, self.docs[key]) != self.versions[key] for key in tuple(self.seen)
        ):
            raise HTTPException(409, "preview_changed")

    def meta(self, key: str) -> Object:
        m = self.docs[key]
        return dict(meeting=key, title=m.title, date=m.date, revision=m.revision, segments=m.total)

    def documents(
        self,
        session: Session,
        key: str,
        source: str = "all",
        start: int = 1,
        end: int | None = None,
        start_ms: int | None = None,
        end_ms: int | None = None,
        *,
        saved_only: bool = False,
    ) -> Iterator[Object]:
        m = self.docs[key]
        meta = self.meta(key)
        policy = session.get(Processing, m.id)
        pending = {f["segment_id"] for f in policy.review.get("findings", [])} if policy else set()
        if source in {"minutes", "all"}:
            saved = session.get(MeetingMinutes, (m.id, m.revision)) if m.revision else None
            content = saved.content if saved else None
            draft = not saved_only and key == "m0" and self.q.draft is not None
            if draft and self.q.draft:
                content = self.q.draft.model_dump()
            index = session.get(Knowledge, m.id)
            if index and index.revision != m.revision:
                index = None
            if content:
                passages = passage_numbers(session, m.id)
                changed = affected_sources(session, saved, policy) if saved else set()
                original = dict(items(saved.content)) if draft and saved else {}
                for n, (loc, item) in enumerate(items(content), 1):
                    if (
                        changed.intersection(item["citations"])
                        or not set(item["citations"]) <= passages.keys()
                    ):
                        continue
                    if n < start or (end is not None and n > end):
                        continue
                    unchanged = not draft or original.get(loc) == item
                    if unchanged and policy and policy.items.get(loc, {}).get("suggestion"):
                        continue
                    terms = index.terms.get(loc, []) if index and unchanged else []
                    yield dict(
                        **meta,
                        source="draft" if draft else "minutes",
                        number=n,
                        item=loc,
                        text=item["text"],
                        **(
                            {"pending": True}
                            if pending.intersection(item["citations"])
                            or "【待確認】" in item["text"]
                            else {}
                        ),
                        terms=terms,
                        passages=[passages[sid] for sid in item["citations"] if sid in passages],
                    )
        if source in {"notes", "all"} and self.q.notes:
            meeting = session.get(Meeting, m.id)
            if meeting and meeting.summary:
                for i in range(0, len(meeting.summary), 600):
                    n = i // 600 + 1
                    if n >= start and (end is None or n <= end):
                        yield dict(
                            **meta, source="notes", number=n, text=meeting.summary[i : i + 600]
                        )
        if source in {"transcript", "all"}:
            seg = TranscriptSegment
            query = (
                transcript_hits()
                .add_columns(seg.end_ms)
                .where(seg.meeting_id == m.id)
                .order_by(seg.sequence, seg.id)
                .offset(start - 1)
            )
            if end is not None:
                query = query.limit(end - start + 1)
            for n, row in enumerate(session.execute(query), start):
                if not row.text:
                    continue
                if (start_ms is not None and row.end_ms < start_ms) or (
                    end_ms is not None and row.start_ms > end_ms
                ):
                    continue
                yield dict(
                    **meta,
                    source="transcript",
                    number=n,
                    speaker=row.speaker,
                    start_ms=None if row.locator else row.start_ms,
                    end_ms=None if row.locator else row.end_ms,
                    text=row.text,
                    **({"pending": True} if row.id in pending else {}),
                )

    def focused(self, session: Session, budget: int) -> list[Object]:
        """Prioritize the cited text, then adjacent lines. Keep tool scope independent."""
        selected = self.focus[:16]
        wanted = {i + delta for i in selected for delta in (-1, 0, 1)}
        rows = [
            r
            for r in self.documents(session, "m0", "transcript", end=selected[-1] + 1)
            if r["number"] in wanted
        ]
        rows.sort(key=lambda r: r["number"] not in selected)
        return sorted(limited(rows, budget), key=lambda r: r["number"])

    def take(self, session: Session, rows: list[Object]) -> list[Object]:
        for key in {item["meeting"] for item in rows}:
            m = self.docs[key]
            self.seen.add(key)
            if self.version(session, m) != self.versions[key]:
                raise HTTPException(409, "preview_changed")
            index = session.get(Knowledge, m.id)
            if (not index and m.revision) or (index and index.stale and not index.dismissed):
                self.stale.add(m.id)
        return rows

    def search(
        self,
        session: Session,
        query: str,
        source: str = "all",
        limit: int = 8,
        meeting: str | None = None,
        *,
        previous_only: bool = False,
    ) -> list[Object]:
        import heapq

        words = keywords(query)

        def ranked() -> Iterator[tuple[float, int, Object]]:
            pos = 0
            for key in self.docs:
                if (meeting and key != meeting) or (previous_only and key == "m0"):
                    continue
                for row in self.documents(session, key, source):
                    pos += 1
                    body = workspace_key(row["text"] + " " + " ".join(row.get("terms", [])))
                    score = sum(min(8, len(w)) for w in words if w in body)
                    if score:
                        score += (
                            3
                            if row["source"] == "draft"
                            else 2
                            if row["source"] == "minutes"
                            else 0
                        )
                        yield score, -pos, row

        hits = [r for _, _, r in heapq.nlargest(limit, ranked())]
        return self.take(session, [excerpt(r, words) for r in hits])


def excerpt(row: Object, words: set[str]) -> Object:
    """Keep the match visible in small tool budgets without changing cited spelling."""
    text: str = row["text"]
    if len(text) <= 32:
        return row
    normalized = workspace_key(text)
    match = max(
        (w for w in words if w in normalized),
        key=lambda w: (len(w), -normalized.index(w)),
        default="",
    )
    if not match:
        return row  # Hit an index term only.
    position = normalized.index(match)
    if workspace_key(text[position : position + len(match)]) != match:
        # Expanding ligatures, combined characters and counts can shift the
        # normalized position. Find the corresponding original prefix.
        lo, hi = 0, len(text)
        while lo < hi:
            mid = (hi + lo) // 2
            if len(workspace_key(text[:mid])) > position:
                hi = mid
            else:
                lo = mid + 1
        position = max(0, lo - 1)
    offset = max(0, position - 10)
    return {**row, "offset": offset, "text": text[offset:]} if offset else row
