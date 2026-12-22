"""Meeting controls and explicit import choices. No side effects on read."""

import hashlib
import json
from copy import deepcopy
from typing import Any, Literal
from urllib.parse import unquote
from uuid import uuid4

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import select
from sqlalchemy.orm import Session

from .ai.agents.text_review import SPLIT
from .assistant_tables import Knowledge
from .db import begin_write, get_session
from .knowledge import items
from .local_passages import Identifier
from .local_review import check_membership
from .meeting_minutes import append_revision, selection
from .models import Meeting, MeetingMinutes, PendingMeetingCleanup
from .processing_state import (
    PENDING,
    Options,
    finding_rank,
    queue,
    syncing,
    unmark,
    unresolved,
    validated,
    versions,
)
from .processing_tables import Processing
from .review_results import confirm_findings, transcript
from .workspace_access import require_workspace_origin


def local(request: Request) -> None:
    state = getattr(request.app.state, "drafts", None)
    if not state:
        raise HTTPException(404, "drafts_disabled")
    require_workspace_origin(request, state.host)


def import_processing(request: Request) -> Options | None:
    header = request.headers.get("x-meethen-process")
    if not header:
        return None
    local(request)
    try:
        return Options.model_validate(json.loads(unquote(header)))
    except ValueError:
        raise HTTPException(422, "invalid_processing_options") from None


router = APIRouter(prefix="/meetings", dependencies=[Depends(local)])


class Change(BaseModel):
    model_config = ConfigDict(extra="forbid")
    action: Literal["save", "start", "pause", "keep", "apply", "retain", "confirm"]
    options: Options | None = None
    segment_id: Identifier | None = None
    job_id: str = ""
    item_id: str = ""
    keep_ids: list[Identifier] = Field(default_factory=list, max_length=4000)


def meeting(session: Session, mid: str, case_id: str | None) -> Meeting:
    check_membership(session, mid, case_id)
    current = session.get(Meeting, mid)
    if not current or session.get(PendingMeetingCleanup, mid) is not None:
        raise HTTPException(404, "meeting_not_found")
    return current


def _latest(session: Session, mid: str) -> MeetingMinutes | None:
    return session.scalar(
        select(MeetingMinutes)
        .where(MeetingMinutes.meeting_id == mid)
        .order_by(MeetingMinutes.revision.desc())
        .limit(1)
    )


def _cards(session: Session, prior: MeetingMinutes, row: Processing | None) -> list[dict[str, Any]]:
    """Bind each decision to the displayed text and the current evidence for just that point."""
    metadata = row.items if row else {}
    points = {
        loc: point
        for loc, point in items(prior.content)
        if metadata.get(loc, {}).get("suggestion") or PENDING in point["text"]
    }
    if not points:
        return []
    evidence = versions(
        session, prior.meeting_id, {sid for p in points.values() for sid in p["citations"]}
    )
    pending = unresolved(row)
    result = []
    for loc, point in points.items():
        proposal = metadata.get(loc, {}).get("suggestion")
        refs = point["citations"]
        current = {sid: evidence.get(sid) for sid in refs}
        flagged = [sid for sid in refs if sid in pending]
        body = [prior.meeting_id, prior.revision, loc, point, proposal, current, flagged]
        key = hashlib.sha256(json.dumps(body, sort_keys=True).encode()).hexdigest()
        card = dict(id=key, location=loc, citations=refs, unresolved=flagged)
        if proposal:
            stale = (
                proposal.get("previous") != point["text"]
                or proposal.get("citations") != refs
                or proposal.get("sources") != current
                or None in current.values()
            )
            card.update(
                previous=point["text"], text="" if stale else proposal.get("text", ""), stale=stale
            )
        else:
            card.update(text=point["text"])
        result.append(card)
    return result


def view(session: Session, mid: str, row: Processing | None) -> dict[str, Any]:
    source = transcript(session, mid)
    saved = row.review if row else {}
    review_data = {k: v for k, v in saved.items() if k != "checked"}
    if saved:
        summary = source.audio_summary(saved)
        review_data["recording"] = summary
        if not summary["total"] and saved.get("audio") == "listened":
            review_data["audio"] = "text_only"

    def evidence(finding: dict[str, Any]) -> str:
        key = finding["segment_id"]
        prior = saved.get("checked", {}).get(key, {})
        if prior.get("stamp") != source.stamps.get(key):
            if prior and source.matches(finding):
                return "updated"
            return "changed"
        if prior.get("text_pending") and "clips" not in prior:
            return "updated"
        return prior.get("audio", "text_only") if "clips" in prior else "text_only"

    if "findings" in saved:
        review_data["findings"] = sorted(
            [
                {
                    **{k: v for k, v in f.items() if k != "later"},
                    "audio": evidence(f),
                }
                for f in saved["findings"]
            ],
            key=finding_rank,
        )
    prior = _latest(session, mid)
    cards = _cards(session, prior, row) if prior else []
    resume = row.job.get("resume", {}) if row else {}
    review = resume.get("review", {})
    completed = sum(
        len(batch.get("parts", [])) + int("result" in batch)
        for batch in resume.get("minutes", {}).values()
    )
    return dict(
        progress={
            "text": sum(
                1
                for item in review.get("text", {}).values()
                if not isinstance(item, dict) or item.get("raw") != SPLIT
            ),
            "audio": len(review.get("audio", {})),
            "minutes": completed,
        },
        options=Options.model_validate(row.options if row else {}),
        status=row.status if row else "idle",
        version=source.version,
        coverage=source.coverage(saved),
        review=review_data,
        syncing=syncing(row),
        job_id=row.job.get("id", "") if row else "",
        stage=row.job.get("stage", "") if row else "",
        suggestions=[card for card in cards if "previous" in card],
        pending=[card for card in cards if "previous" not in card],
    )


@router.get("/{meeting_id}/processing")
def read(
    meeting_id: str,
    request: Request,
    response: Response,
    case_id: Identifier | None = None,
    session: Session = Depends(get_session),
) -> dict[str, Any]:
    response.headers["Cache-Control"] = "no-store"
    meeting(session, meeting_id, case_id)
    data = view(session, meeting_id, session.get(Processing, meeting_id))
    drafts = getattr(request.app.state, "drafts", None)
    active = getattr(drafts, "review_activity", None)
    if active and active.meeting_id == meeting_id:
        if active.job_id:
            matches = data["status"] == "running" and active.job_id == data["job_id"]
        else:
            matches = active.version == data["version"] and active.case_id == case_id
        if matches:
            data["activity"] = active.snapshot()
    return data


def _invalidate(row: Processing) -> None:
    if syncing(row):
        # Supersede the worker's snapshot and retain every pending source edit.
        queue(row, row.job["changed"])
    elif row.status in ("running", "queued"):
        raise HTTPException(409, "draft_in_progress")
    else:
        row.job = {**row.job, "id": uuid4().hex}


def _save_decision(
    session: Session,
    row: Processing,
    prior: MeetingMinutes,
    content: dict[str, Any],
    *,
    edited: bool = False,
) -> None:
    current = selection(session, prior.meeting_id, prior.first, prior.last, allow_hidden=True)
    index = session.get(Knowledge, prior.meeting_id)
    original = dict(items(prior.content))
    terms = {
        loc: index.terms[loc]
        for loc, point in items(content)
        if index
        and index.revision == prior.revision
        and loc in index.terms
        and loc not in index.stale
        and point["text"] == unmark(original[loc]["text"])
    }
    edition = MeetingMinutes(
        meeting_id=prior.meeting_id,
        revision=prior.revision + 1,
        first=prior.first,
        last=prior.last,
        total=prior.total,
        source_digest=validated(prior, row),
        request_digest=hashlib.sha256(uuid4().bytes).hexdigest(),
        prompt_digest=prior.prompt_digest,
        prompt_version=prior.prompt_version,
        model=prior.model,
        edited=edited or prior.edited,
        content=content,
    )
    append_revision(session, current, edition, terms, automatic=True, preserve_scope=prior)


def confirm(session: Session, row: Processing, decisions: dict[str, str]) -> None:
    """Keep one original quote. Other unresolved citations continue to flag the point."""
    _invalidate(row)
    for key, finding_id in decisions.items():
        row.review = confirm_findings(row.review, key, finding_id)
    prior = _latest(session, row.meeting_id)
    if not prior:
        return
    content = deepcopy(prior.content)
    metadata = deepcopy(row.items)
    pending = unresolved(row)
    changed = set(row.job.get("changed", []))
    for loc, point in items(content):
        refs = point["citations"]
        meta = metadata.get(loc)
        if not meta or not decisions.keys() & set(refs) or pending.intersection(refs):
            continue
        suggestion = meta.get("suggestion")
        if suggestion:
            suggestion["text"] = unmark(suggestion.get("text", ""))
        if meta["manual"] or meta.get("hidden") or changed.intersection(refs):
            continue
        clean = unmark(point["text"])
        if clean and clean != point["text"]:
            if suggestion and suggestion.get("previous") == point["text"]:
                suggestion["previous"] = clean
            point["text"] = clean
            meta["revision"] = prior.revision + 1
    row.items = metadata
    if content != prior.content:
        _save_decision(session, row, prior, content)


def resolve_proposal(session: Session, row: Processing, data: Change) -> None:
    prior = _latest(session, row.meeting_id)
    if not prior or not data.item_id:
        raise HTTPException(409, "preview_changed")
    card = next((c for c in _cards(session, prior, row) if c["id"] == data.item_id), None)
    if not card or ("previous" in card) != (data.action != "confirm"):
        raise HTTPException(409, "preview_changed")
    if data.action == "apply" and card["stale"]:
        raise HTTPException(409, "preview_changed")
    content = deepcopy(prior.content)
    metadata = deepcopy(row.items)
    loc = card["location"]
    point = dict(items(content))[loc]
    text = unmark(card["text"] if data.action == "apply" else point["text"])
    if not text:
        raise HTTPException(422, "no_suggestion")
    _invalidate(row)
    point["text"] = text
    meta = metadata.setdefault(loc, {"id": uuid4().hex, "citations": point["citations"]})
    meta.pop("suggestion", None)
    meta.update(manual=True, revision=prior.revision + 1)
    row.items = metadata
    _save_decision(session, row, prior, content, edited=True)


@router.post("/{meeting_id}/processing")
def configure(
    meeting_id: str,
    data: Change,
    case_id: Identifier | None = None,
    session: Session = Depends(get_session),
) -> dict[str, Any]:
    begin_write(session)
    current = meeting(session, meeting_id, case_id)
    if current.status not in ("ready", "failed"):
        raise HTTPException(409, "preview_changed")
    row = session.get(Processing, meeting_id)
    if not row:
        row = Processing(
            meeting_id=meeting_id, options={}, status="idle", job={}, review={}, items={}
        )
        session.add(row)
        session.flush()
    if row.job.get("id", "") != data.job_id:
        raise HTTPException(409, "preview_changed")
    if data.action in ("save", "start"):
        if not data.options:
            raise HTTPException(422, "settings_required")
        previous = Options.model_validate(row.options)
        selected = data.options
        if row.job or row.items:
            # A stale settings panel cannot change the queued or adopted edition's language.
            selected = selected.model_copy(
                update={
                    "ui_language": previous.ui_language,
                    "output_language": previous.output_language,
                }
            )
        changed_model = previous != selected
        row.options = selected.model_dump()
        if changed_model:
            row.job = {k: v for k, v in row.job.items() if k != "resume"}
        if data.action == "start":
            queue(
                row,
                row.job.get("changed")
                if row.status in ("failed", "paused")
                and not changed_model
                and data.options.sync_enabled
                and row.items
                else None,
                resume=not changed_model
                and (row.status in ("failed", "paused") or row.review.get("audio") == "unverified"),
            )
        elif row.status in ("running", "queued"):
            row.status = "paused"
    if data.action == "pause":
        row.status = "paused"
    if data.action in ("apply", "retain", "confirm"):
        resolve_proposal(session, row, data)
    if data.action == "keep" and data.keep_ids:
        wanted = set(data.keep_ids)
        choices = {
            f["segment_id"]: f["id"]
            for f in row.review.get("findings", [])
            if f.get("hide") and f.get("id") in wanted
        }
        if data.segment_id or data.item_id or len(choices) != len(data.keep_ids):
            raise HTTPException(409, "preview_changed")
        confirm(session, row, choices)
    elif data.action == "keep":
        key = data.segment_id
        if not key or not any(
            f["segment_id"] == key and (not data.item_id or f.get("id") == data.item_id)
            for f in row.review.get("findings", [])
        ):
            raise HTTPException(409, "preview_changed")
        confirm(session, row, {key: data.item_id})
    if data.action in ("save", "pause"):
        row.job = {**row.job, "id": uuid4().hex}
    result = view(session, meeting_id, row)
    session.commit()
    return result
