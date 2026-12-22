"""Durable meeting policy, revision tracking and post-transcription work."""

import hashlib
import time
from typing import Any, Literal
from uuid import uuid4

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import select
from sqlalchemy.orm import Session

from .ai.prompts.minutes import Language
from .knowledge import items
from .models import EntityRevision, MeetingMinutes, TranscriptSegment
from .processing_tables import Processing
from .schemas import CodexAudio, OutputLanguage, Reasoning


class Options(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    automatic: bool = False
    workflow: Literal["both", "review", "minutes"] = "both"
    sync: bool | None = None
    effort: Reasoning | None = None
    listen: bool = False
    audio_context: bool = Field(default=False, repr=False)
    codex_audio: CodexAudio | None = Field(default=None, repr=False)
    full_audio: bool = False
    audio_model: str = Field(default="", max_length=256)
    audio_generation: str = Field(default="", max_length=512)
    local_only: bool = False
    model: str = Field(default="", max_length=256)
    ui_language: Language = "zh-TW"
    output_language: OutputLanguage | None = None

    @property
    def audio_enabled(self) -> bool:
        # Existing queues did not authorize the expanded recording and text scope.
        return self.listen and self.audio_context and bool(self.audio_model)

    @property
    def sync_enabled(self) -> bool:
        return self.automatic if self.sync is None else self.sync


PENDING = "【待確認】"


def finding_rank(finding: dict[str, Any]) -> tuple[int, int]:
    return (-finding.get("priority", 0), finding.get("number", 0))


def unresolved(row: Processing | None) -> set[str]:
    return {f["segment_id"] for f in row.review.get("findings", [])} if row else set()


def flagged(session: Session, mid: str) -> set[str]:
    return review_state(session, mid)[0]


def review_state(session: Session, mid: str) -> tuple[set[str], str]:
    row = session.get(Processing, mid)
    return unresolved(row), row.review.get("id", "") if row else ""


def mark(text: str) -> str:
    return PENDING + unmark(text)[: 1200 - len(PENDING)]


def unmark(text: str) -> str:
    return text.replace(PENDING, "").strip()


def syncing(row: Processing | None) -> bool:
    return bool(row and row.status in ("queued", "running") and row.job.get("changed"))


def options(session: Session, meeting_id: str) -> Options:
    row = session.get(Processing, meeting_id)
    return Options.model_validate(row.options if row else {})


def require_allowed(policy: Options, target: Any) -> None:
    if target and policy.local_only and getattr(target, "remote", True):
        raise HTTPException(403, "local_model_required")


def restricted(session: Session, ids: set[str]) -> set[str]:
    return set(
        session.scalars(
            select(Processing.meeting_id).where(
                Processing.meeting_id.in_(ids),
                Processing.options["local_only"].as_boolean().is_(True),
            )
        )
    )


def check_scope(session: Session, ids: set[str], remote: bool) -> None:
    if remote and restricted(session, ids):
        raise HTTPException(403, "local_model_required")


def queue(row: Processing, changed: list[str] | None = None, *, resume: bool = False) -> None:
    row.status = "queued"
    row.job = {
        "id": uuid4().hex,
        **({"resume": row.job["resume"]} if resume and row.job.get("resume") else {}),
        "changed": changed or [],
        "after": time.time() + (2 if changed else 0),
    }


def register(
    session: Session, mid: str, policy: Options | None, *, awaiting_audio: bool = False
) -> None:
    if policy is None:
        return
    row = Processing(meeting_id=mid, options=policy.model_dump(), job={}, review={}, items={})
    if policy.automatic:
        if awaiting_audio:
            row.status = "transcribing"
        else:
            queue(row)
    session.add(row)


def ready(session: Session, mid: str) -> None:
    row = session.get(Processing, mid)
    if row and row.status == "transcribing" and row.options.get("automatic"):
        queue(row)


def transcription_only(session: Session, mid: str) -> None:
    """A fresh transcription does not renew consent for the earlier AI workflow."""
    row = session.get(Processing, mid)
    if row is None:
        return
    if row.status in ("queued", "running"):
        raise HTTPException(409, "draft_in_progress")
    row.options = dict(
        row.options,
        automatic=False,
        listen=False,
        audio_context=False,
        codex_audio=None,
        sync=False,
    )
    row.job = {**row.job, "id": uuid4().hex}
    if row.status == "transcribing":
        row.status = "idle"


def corrected(
    session: Session,
    meeting_id: str,
    changed: list[str],
    *,
    preserve_findings: bool = False,
    edited: dict[str, TranscriptSegment] | None = None,
) -> None:
    row = session.get(Processing, meeting_id)
    if not row or not changed:
        return
    affected = set(changed)
    if edited and row.items:
        keys = {loc for loc, meta in row.items.items() if affected.intersection(meta["citations"])}
        if keys:
            session.flush()
            hidden = set(
                session.scalars(
                    select(TranscriptSegment.id).where(
                        TranscriptSegment.meeting_id == meeting_id, TranscriptSegment.text == ""
                    )
                )
            )
            metadata = dict(row.items)
            for loc in keys:
                meta = dict(metadata[loc])
                meta.pop("hidden", None)
                if hidden.intersection(meta["citations"]):
                    meta.pop("suggestion", None)
                    meta["hidden"] = True
                metadata[loc] = meta
            row.items = metadata
    remaining = []
    for finding in row.review.get("findings", []):
        sid = finding["segment_id"]
        if preserve_findings or sid not in affected:
            remaining.append(finding)
        elif edited and sid in edited and not finding.get("hide"):
            segment = edited[sid]
            quote = finding["quote"]
            prior = finding.get("before", "")
            replacement = finding.get("replacement", "")
            applied = bool(
                replacement
                and prior.count(quote) == 1
                and (
                    prior.replace(quote, replacement) == segment.text
                    or (
                        segment.text.count(replacement) > prior.count(replacement)
                        and quote in replacement
                    )
                )
            )
            if quote and quote in segment.text and not applied:
                remaining.append(
                    {
                        **finding,
                        "before": segment.text,
                        "revision": segment.evidence.get("correction"),
                    }
                )
    row.review = {**row.review, "findings": remaining}
    affected.update(row.job.get("changed", []))
    policy = Options.model_validate(row.options)
    # Finish an already requested import on fresh input. Edits alone never start a first draft.
    if row.status in ("queued", "running") and not row.job.get("changed"):
        queue(row)
    elif (
        policy.sync_enabled
        and row.status != "paused"
        and any(affected.intersection(meta["citations"]) for meta in row.items.values())
        and session.scalar(
            select(MeetingMinutes.revision).where(MeetingMinutes.meeting_id == meeting_id).limit(1)
        )
    ):
        queue(row, sorted(affected))
    else:
        if row.status != "paused":
            row.status = "changed"
        row.job = {"id": uuid4().hex, "changed": sorted(affected)}


def versions(session: Session, mid: str, refs: set[str]) -> dict[str, Any]:
    return {
        s.id: {
            "digest": hashlib.sha256(s.text.encode()).hexdigest(),
            "revision": s.evidence.get("correction"),
            "speaker": s.speaker_id,
            "assignment": s.evidence.get("assignment"),
            "start_ms": s.start_ms,
            "end_ms": s.end_ms,
        }
        for s in session.scalars(
            select(TranscriptSegment).where(
                TranscriptSegment.meeting_id == mid, TranscriptSegment.id.in_(refs)
            )
        )
    }


def validated(edition: MeetingMinutes, policy: Processing | None) -> str:
    checked = policy.review.get("validated", {}) if policy else {}
    return (
        checked["digest"] if checked.get("revision") == edition.revision else edition.source_digest
    )


def affected_sources(
    session: Session, edition: MeetingMinutes, policy: Processing | None
) -> set[str]:
    changed = set(policy.job.get("changed", [])) if policy else set()
    # Once rechecked, the durable edit queue tracks newer changes independently of the edition date.
    if policy and policy.review.get("validated", {}).get("revision") == edition.revision:
        return changed
    for snapshot in session.scalars(
        select(EntityRevision.after).where(
            EntityRevision.entity_type == "transcript",
            EntityRevision.entity_id == edition.meeting_id,
            EntityRevision.created_at >= edition.created_at,
        )
    ):
        changed.update(snapshot)
    return changed


def record_items(
    session: Session,
    edition: MeetingMinutes,
    languages: tuple[Language, OutputLanguage] | None = None,
) -> None:
    """Freeze evidence for this edition independently of later moves or corrections."""
    row = session.get(Processing, edition.meeting_id)
    if row is None:
        raise ValueError("missing_item_history")
    refs = {sid for meta in row.items.values() for sid in meta["citations"]}
    evidence = versions(session, edition.meeting_id, refs)
    snapshot = {}
    for loc, meta in row.items.items():
        current = {sid: evidence[sid] for sid in meta["citations"]}
        if "sources" not in meta or meta["revision"] == edition.revision:
            meta = {**meta, "sources": current}
        # Never supply current evidence for an older, unverifiable proposal.
        snapshot[loc] = meta
    row.items = snapshot
    # The reserved entry is revision metadata only, never an editable item or a source.
    metadata = {}
    if languages:
        metadata = {"ui_language": languages[0], "output_language": languages[1]}
    elif edition.revision > 1:
        previous = session.scalar(
            select(EntityRevision.after).where(
                EntityRevision.entity_type == "minutes_items",
                EntityRevision.entity_id == edition.meeting_id,
                EntityRevision.action == str(edition.revision - 1),
            )
        )
        metadata = (previous or {}).get("$language", {})
    session.add(
        EntityRevision(
            entity_type="minutes_items",
            entity_id=edition.meeting_id,
            action=str(edition.revision),
            after={
                k: {field: v for field, v in m.items() if field != "suggestion"}
                for k, m in snapshot.items()
            }
            | ({"$language": metadata} if metadata else {}),
        )
    )


def track(
    session: Session,
    edition: MeetingMinutes,
    previous: MeetingMinutes | None,
    generated: set[str] | None = None,
    languages: tuple[Language, OutputLanguage] | None = None,
) -> None:
    """Keep identity across moves. A new, merged or changed manual item is protected."""
    row = session.get(Processing, edition.meeting_id)
    if not row:
        row = Processing(
            meeting_id=edition.meeting_id, options={}, status="idle", job={}, review={}, items={}
        )
        session.add(row)
        session.flush()
    if languages:
        row.options = {**row.options, "ui_language": languages[0], "output_language": languages[1]}
    old = list(items(previous.content)) if previous else []
    result: dict[str, Any] = {}
    incoming = list(items(edition.content))
    # Allocate exact matches before matching edited siblings with the same citations.
    incoming.sort(
        key=lambda pair: (
            not any(
                key.split(":")[0] == pair[0].split(":")[0] and value == pair[1]
                for key, value in old
            )
        )
    )
    for loc, item in incoming:
        section = loc.split(":")[0]
        candidates = [(key, value) for key, value in old if key.split(":")[0] == section]
        prior = next(((k, v) for k, v in candidates if v == item), None)
        if not prior:
            prior = next(
                ((k, v) for k, v in candidates if v["citations"] == item["citations"]), None
            )
        meta: dict[str, Any] = {}
        if prior:
            old.remove(prior)
            meta = row.items.get(prior[0], {})
        unchanged = bool(prior and prior[1] == item and generated is None)
        manual = (
            loc not in generated
            if generated is not None
            else (not unchanged or meta.get("manual", True))
        )
        result[loc] = {
            "id": meta.get("id", uuid4().hex),
            "manual": manual,
            "citations": item["citations"],
            "revision": meta.get("revision", edition.revision) if unchanged else edition.revision,
            **({"hidden": True} if unchanged and meta.get("hidden") else {}),
            **({"sources": meta["sources"]} if unchanged and "sources" in meta else {}),
            **({"suggestion": meta["suggestion"]} if meta.get("suggestion") and unchanged else {}),
        }
    row.items = result
    if generated is not None and row.job.get("changed"):
        # A newly adopted draft already reflects the current selection.
        row.job = {"id": uuid4().hex}
        if row.status != "paused":
            row.status = "complete"
    elif row.status == "running":
        queue(row, row.job.get("changed"))
