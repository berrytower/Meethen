"""Review decisions, action items and keywords with an auditable revision history."""

from __future__ import annotations

from typing import Any

from fastapi import (
    APIRouter,
    Depends,
    HTTPException,
    Query,
)
from fastapi.encoders import jsonable_encoder
from sqlalchemy import func, select, true
from sqlalchemy.orm import Session

from .action_commands import DIGEST_KEY, SOURCE_KEY
from .action_scope import action_in_case, get_action, resolve_action_scope
from .db import begin_write, get_session
from .models import (
    ActionItem,
    CaptionRecord,
    CaseFolder,
    CaseMeeting,
    Decision,
    EntityRevision,
    Keyword,
    Meeting,
    Speaker,
    TranscriptSegment,
    WrittenRecord,
)
from .processing_state import unresolved
from .processing_tables import Processing
from .schemas import (
    ActionItemOut,
    ActionItemPatch,
    ActionItemRevisionOut,
    DecisionOut,
    DecisionPatch,
    KeywordOut,
    KeywordPatch,
    RevisionSource,
)

router = APIRouter()


def record_revision(
    session: Session,
    entity_type: str,
    entity_id: str,
    before: dict[str, Any],
    after: dict[str, Any],
) -> EntityRevision:
    revision = EntityRevision(
        entity_type=entity_type,
        entity_id=entity_id,
        before=jsonable_encoder(before),
        after=jsonable_encoder(after),
        action="update",
    )
    session.add(revision)
    return revision


def _check_review(entity: ActionItem | Decision, status: str | None) -> None:
    # A stale meeting tab cannot send retained work back to a review queue
    # that disappeared when the user deleted the meeting.
    if entity.meeting_id is None and status not in {None, "confirmed"}:
        raise HTTPException(409, "review_source_removed")


@router.get("/decisions", response_model=list[DecisionOut])
def list_decisions(
    review_status: str | None = None,
    lifecycle_status: str | None = None,
    query: str | None = None,
    limit: int = Query(default=300, ge=1, le=300),
    offset: int = Query(default=0, ge=0),
    session: Session = Depends(get_session),
) -> list[Decision]:
    statement = select(Decision)
    if review_status:
        statement = statement.where(Decision.review_status == review_status)
    if lifecycle_status:
        statement = statement.where(Decision.lifecycle_status == lifecycle_status)
    if query:
        statement = statement.where(Decision.statement.ilike(f"%{query.strip()}%"))
    return list(
        session.scalars(
            statement.order_by(Decision.created_at.desc(), Decision.id).limit(limit).offset(offset)
        )
    )


@router.patch("/decisions/{entity_id}", response_model=DecisionOut)
def patch_decision(
    entity_id: str, payload: DecisionPatch, session: Session = Depends(get_session)
) -> Decision:
    begin_write(session)
    entity = session.get(Decision, entity_id, with_for_update=True)
    if entity is None:
        raise HTTPException(status_code=404, detail="Decision not found")
    _check_review(entity, payload.review_status)
    changes = payload.model_dump(exclude_unset=True)
    changes = {
        key: value
        for key, value in changes.items()
        if value is not None or key in {"rationale", "supersedes_decision_id"}
    }
    before = {key: getattr(entity, key) for key in changes}
    for key, value in changes.items():
        setattr(entity, key, value)
    record_revision(session, "decision", entity.id, before, changes)
    session.commit()
    session.refresh(entity)
    return entity


@router.get("/action-items", response_model=list[ActionItemOut])
def list_action_items(
    review_status: str | None = None,
    workflow_status: str | None = None,
    query: str | None = None,
    case_id: str | None = None,
    limit: int = Query(default=300, ge=1, le=300),
    offset: int = Query(default=0, ge=0),
    session: Session = Depends(get_session),
) -> list[ActionItemOut]:
    statement = select(ActionItem)
    if case_id is not None:
        if session.get(CaseFolder, case_id) is None:
            raise HTTPException(404, "Case folder not found")
        statement = statement.where(action_in_case(case_id))
    if review_status:
        statement = statement.where(ActionItem.review_status == review_status)
    if workflow_status:
        statement = statement.where(ActionItem.workflow_status == workflow_status)
    if query:
        statement = statement.where(ActionItem.task.ilike(f"%{query.strip()}%"))
    statement = (
        statement.order_by(ActionItem.created_at.desc(), ActionItem.id).limit(limit).offset(offset)
    )
    rows = [ActionItemOut.model_validate(item) for item in session.scalars(statement)]
    mids = {r.meeting_id for r in rows if r.meeting_id and r.evidence_segment_ids}
    if mids:
        pending = {
            r.meeting_id: unresolved(r)
            for r in session.scalars(select(Processing).where(Processing.meeting_id.in_(mids)))
        }
        changed = {
            sid: stamp
            for sid, stamp in session.execute(
                select(TranscriptSegment.id, EntityRevision.created_at)
                .join(
                    EntityRevision,
                    EntityRevision.id == TranscriptSegment.evidence["correction"].as_string(),
                )
                .where(TranscriptSegment.meeting_id.in_(mids))
            )
        }
        for r in rows:
            if r.meeting_id:
                r.source_pending = bool(
                    pending.get(r.meeting_id, set()).intersection(r.evidence_segment_ids)
                ) or any(
                    sid in changed
                    and changed[sid].replace(tzinfo=None) > r.created_at.replace(tzinfo=None)
                    for sid in r.evidence_segment_ids
                )
    return rows


@router.get("/action-items/{entity_id}", response_model=ActionItemOut)
def get_action_item(
    entity_id: str, session: Session = Depends(get_session), case_id: str | None = None
) -> ActionItem:
    return get_action(session, entity_id, case_id)


@router.get("/action-items/{entity_id}/history", response_model=list[ActionItemRevisionOut])
def action_item_history(
    entity_id: str, session: Session = Depends(get_session), case_id: str | None = None
) -> list[ActionItemRevisionOut]:
    visible = select(CaseMeeting.meeting_id).where(CaseMeeting.case_id == case_id)
    task = select(ActionItem.id).where(ActionItem.id == entity_id)
    if case_id is not None:
        task = task.where(action_in_case(case_id))
    if session.scalar(task) is None:
        raise HTTPException(status_code=404, detail="Action item not found")

    revisions = (
        select(EntityRevision)
        .where(EntityRevision.entity_type == "action_item", EntityRevision.entity_id == entity_id)
        .cte("item_revisions")
    )
    # Later meetings cite revisions on their own transcript segments. Expand those
    # SQLite JSON arrays once across the transcript, including only this item's links.
    links = func.json_each(TranscriptSegment.evidence, "$.revision_ids").table_valued("value")
    sources = (
        select(
            links.c.value.label("revision_id"),
            TranscriptSegment.id.label("segment_id"),
            TranscriptSegment.meeting_id,
            Meeting.title.label("meeting_title"),
            Meeting.created_at.label("meeting_created_at"),
            func.coalesce(WrittenRecord.meeting_date, CaptionRecord.meeting_date).label(
                "meeting_date"
            ),
            TranscriptSegment.evidence["locator"].as_string().label("locator"),
            func.coalesce(func.nullif(Speaker.display_name, ""), Speaker.label).label("speaker"),
            TranscriptSegment.start_ms,
            TranscriptSegment.end_ms,
            TranscriptSegment.text,
        )
        .select_from(TranscriptSegment)
        .join(links, true())
        .join(TranscriptSegment.meeting)
        .outerjoin(TranscriptSegment.speaker)
        .outerjoin(WrittenRecord, WrittenRecord.meeting_id == TranscriptSegment.meeting_id)
        .outerjoin(CaptionRecord, CaptionRecord.meeting_id == TranscriptSegment.meeting_id)
        .where(links.c.value.in_(select(revisions.c.id)))
        .where(TranscriptSegment.meeting_id.in_(visible) if case_id is not None else true())
        .subquery()
    )
    statement = (
        select(revisions, sources)
        .outerjoin(sources, sources.c.revision_id == revisions.c.id)
        .order_by(
            revisions.c.created_at,
            revisions.c.id,
            sources.c.meeting_created_at,
            sources.c.meeting_id,
            sources.c.start_ms,
            sources.c.segment_id,
        )
    )
    history: dict[str, ActionItemRevisionOut] = {}
    for row in session.execute(statement):
        if row.id not in history:
            entry = ActionItemRevisionOut.model_validate(row)
            entry.before.pop(DIGEST_KEY, None)
            entry.before.pop(SOURCE_KEY, None)
            if row.action == "report":
                entry.report_id = row.id
                entry.report_body = entry.after.pop("body")
            history[row.id] = entry
        if row.action in {"report", "manual"}:
            continue
        if row.action in {"amend", "create"} and row.segment_id != row.before.get(SOURCE_KEY):
            continue
        if row.segment_id is not None:
            history[row.id].sources.append(RevisionSource.model_validate(row))
    return list(history.values())


@router.patch("/action-items/{entity_id}", response_model=ActionItemOut)
def patch_action_item(
    entity_id: str,
    payload: ActionItemPatch,
    session: Session = Depends(get_session),
    case_id: str | None = None,
) -> ActionItem:
    scope = resolve_action_scope(case_id, payload.case_id)
    begin_write(session)
    entity = get_action(session, entity_id, scope, write=True)
    _check_review(entity, payload.review_status)
    changes = payload.model_dump(exclude_unset=True, exclude={"case_id"})
    changes = {
        key: value
        for key, value in changes.items()
        if value is not None or key in {"assignee", "due_date"}
    }
    before = {key: getattr(entity, key) for key in changes}
    for key, value in changes.items():
        setattr(entity, key, value)
    record_revision(session, "action_item", entity.id, before, changes)
    session.commit()
    session.refresh(entity)
    return entity


@router.get("/keywords", response_model=list[KeywordOut])
def list_keywords(
    review_status: str | None = None,
    query: str | None = None,
    session: Session = Depends(get_session),
) -> list[Keyword]:
    statement = select(Keyword)
    if review_status:
        statement = statement.where(Keyword.review_status == review_status)
    if query:
        statement = statement.where(Keyword.label.ilike(f"%{query.strip()}%"))
    return list(session.scalars(statement.order_by(Keyword.label).limit(500)))


@router.patch("/keywords/{entity_id}", response_model=KeywordOut)
def patch_keyword(
    entity_id: str, payload: KeywordPatch, session: Session = Depends(get_session)
) -> Keyword:
    begin_write(session)
    entity = session.get(Keyword, entity_id, with_for_update=True)
    if entity is None:
        raise HTTPException(status_code=404, detail="Keyword not found")
    changes = payload.model_dump(exclude_unset=True)
    changes = {key: value for key, value in changes.items() if value is not None}
    before = {key: getattr(entity, key) for key in changes}
    for key, value in changes.items():
        setattr(entity, key, value)
    if payload.label:
        entity.normalized_label = payload.label.casefold().strip()
    record_revision(session, "keyword", entity.id, before, changes)
    session.commit()
    session.refresh(entity)
    return entity
