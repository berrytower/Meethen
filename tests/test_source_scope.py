from collections.abc import Iterator

import pytest
from fastapi import HTTPException
from meethen.action_scope import get_action
from meethen.models import (
    ActionItem,
    CaseFolder,
    CaseMeeting,
    Meeting,
    PendingMeetingCleanup,
    TranscriptSegment,
)
from meethen.source_scope import SourceScope, checked_sources
from meethen.table_registry import Base
from meethen.workspace_search import WorkspaceQuery
from sqlalchemy import create_engine, delete
from sqlalchemy.orm import Session


@pytest.fixture
def session() -> Iterator[Session]:
    engine = create_engine("sqlite://")
    Base.metadata.create_all(engine)
    try:
        with Session(engine) as db:
            shared = Meeting(id="shared", title="例會", status="ready")
            private = Meeting(id="private", title="例會", status="ready")
            db.add_all(
                [
                    CaseFolder(id="a", title="甲案"),
                    CaseFolder(id="b", title="乙案"),
                    shared,
                    private,
                ]
            )
            db.flush()
            db.add_all(
                [
                    CaseMeeting(case_id="a", meeting_id="shared", position=0),
                    CaseMeeting(case_id="b", meeting_id="shared", position=0),
                    CaseMeeting(case_id="a", meeting_id="private", position=1),
                    ActionItem(id="task", task="甲案專用", meeting_id="shared", case_id="a"),
                ]
            )
            for name, meeting in (("one", shared), ("two", private)):
                db.add(
                    TranscriptSegment(
                        id=name,
                        meeting=meeting,
                        sequence=1,
                        text="相同原話",
                        start_ms=0,
                        end_ms=0,
                        evidence={"locator": "表一"},
                    )
                )
            db.flush()
            yield db
    finally:
        engine.dispose()


def test_shared_meeting_does_not_expand_case_or_retarget_removed_sources(session: Session) -> None:
    ids = {"one", "two"}
    query = WorkspaceQuery(case_id="a", meeting_ids=["shared", "private"], q="原話")
    selected = checked_sources(session, ["two", "one"], "a", query.checked_ids(session))
    assert [row.id for row in selected] == ["two", "one"]
    with pytest.raises(HTTPException) as outside:
        checked_sources(session, ["two", "one"], "a", ["shared"])
    assert outside.value.detail == "source_changed"
    item = get_action(session, "task", "a")
    assert SourceScope("a").hits(session, ids).keys() == ids
    assert SourceScope(None, [item.meeting_id]).hits(session, ids).keys() == {"one"}
    with pytest.raises(HTTPException) as hidden:
        get_action(session, "task", "b")
    assert hidden.value.status_code == 404
    assert SourceScope("b").hits(session, ids).keys() == {"one"}
    assert SourceScope("a", []).hits(session, ids) == {}
    assert SourceScope("unknown").hits(session, ids) == {}

    session.execute(delete(CaseMeeting).where(CaseMeeting.meeting_id == "private"))
    with pytest.raises(HTTPException) as stale:
        query.checked_ids(session)
    assert stale.value.detail == "case_scope_changed"
    with pytest.raises(HTTPException) as changed:
        checked_sources(session, ["two", "one"], "a")
    assert changed.value.detail == "source_changed"
    assert SourceScope("a").hits(session, ids).keys() == {"one"}
    assert SourceScope("a").lock_segment(session, "two") is None
    assert SourceScope(None).hits(session, ids).keys() == ids


def test_archival_lookup_and_ready_only_selection_have_distinct_boundaries(
    session: Session,
) -> None:
    session.add(PendingMeetingCleanup(meeting_id="private"))
    session.flush()
    ids = ["one", *(f"unknown-{index}" for index in range(501)), "two"]
    assert SourceScope("a").hits(session, ids).keys() == {"one", "two"}
    assert SourceScope("a", ready_only=True).hits(session, ids).keys() == {"one"}
    with pytest.raises(HTTPException) as stale:
        checked_sources(session, ["one", "two"], "a")
    assert stale.value.status_code == 409
    assert [s.id for s in checked_sources(session, ["one", "one"], "a")] == ["one", "one"]
