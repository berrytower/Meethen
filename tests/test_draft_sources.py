from collections.abc import Iterator
from datetime import date

import pytest
from fastapi import HTTPException
from meethen.draft_sources import resolve, suggest
from meethen.models import (
    CaseFolder,
    CaseMeeting,
    Meeting,
    PendingMeetingCleanup,
    Speaker,
    TranscriptSegment,
    WrittenRecord,
)
from meethen.orm_base import Base
from sqlalchemy import create_engine, update
from sqlalchemy.orm import Session


@pytest.fixture
def session() -> Iterator[Session]:
    engine = create_engine("sqlite://")
    Base.metadata.create_all(engine)
    with Session(engine) as db:
        yield db
    engine.dispose()


def record(
    session: Session,
    title: str,
    *passages: str,
    day: date | None = None,
    case_id: str | None = None,
    status: str = "ready",
    speaker: str | None = None,
) -> Meeting:
    row = Meeting(title=title, status=status, speaker_mode="written")
    session.add(row)
    session.flush()
    row.written_record = WrittenRecord(kind="notes", meeting_date=day, digest=row.id)
    person = Speaker(meeting=row, label=speaker) if speaker else None
    for index, text in enumerate(passages, 1):
        session.add(
            TranscriptSegment(
                meeting=row,
                sequence=index * 10,
                text=text,
                start_ms=0,
                end_ms=0,
                speaker=person,
                evidence={"locator": "L" + str(index)},
            )
        )
    if case_id:
        if not session.get(CaseFolder, case_id):
            session.add(CaseFolder(id=case_id, title=case_id))
        session.add(CaseMeeting(case_id=case_id, meeting_id=row.id, position=1))
    session.flush()
    return row


def test_scope_intersects_membership_with_explicit_meetings_and_live_state(
    session: Session,
) -> None:
    active = record(session, "同店", "新店評估甲", "新店評估乙", case_id="a")
    other = record(session, "同店", "新店評估丙", case_id="b")
    record(session, "本案另場", "新店評估丁", case_id="a")
    hidden = [
        record(session, "舊", "新店評估" + status, status=status, case_id="a")
        for status in ["archived", "failed", "queued"]
    ]
    deleted = record(session, "回收", "新店評估戊", case_id="a")
    session.add(PendingMeetingCleanup(meeting_id=deleted.id))
    blank = record(session, "空白", "\n\t", case_id="a")
    session.flush()
    rows = suggest(session, "新店評估", "a", [active.id, other.id])
    assert {row.text for row in rows} == {"新店評估甲", "新店評估乙"}
    assert len(suggest(session, "新店評估", "a", None)) == 3
    assert len(suggest(session, "新店評估", None, None)) == 4
    assert not suggest(session, "新店評估", "missing", None)
    assert not suggest(session, "新店評估", "a", [other.id])
    a, b = active.segments
    ordered = resolve(session, [b.id, a.id], "a", [active.id])
    assert [row.text for row in ordered] == ["新店評估乙", "新店評估甲"]
    assert all(row.start_ms is None and row.meeting_date is None for row in ordered)
    for invalid in [*hidden, deleted, blank, other]:
        with pytest.raises(HTTPException) as err:
            resolve(session, [a.id, invalid.segments[0].id], "a", None)
        assert err.value.status_code == 409
    with pytest.raises(HTTPException):
        resolve(session, [a.id], None, [other.id])
    with pytest.raises(HTTPException):
        resolve(session, [a.id, "missing"], None, None)


def test_exact_reread_replaces_no_missing_text_and_observes_changes(session: Session) -> None:
    row = record(session, "工作", "原始版本", case_id="a")
    cited = suggest(session, "原始版本", "a", None)[0]
    session.execute(
        update(TranscriptSegment).where(TranscriptSegment.id == cited.id).values(text="修正版本")
    )
    assert resolve(session, [cited.id], "a", None)[0].text == "修正版本"
    assert cited.text == "原始版本"
    session.delete(session.get_one(CaseMeeting, ("a", row.id)))
    session.flush()
    with pytest.raises(HTTPException):
        resolve(session, [cited.id], "a", None)
    row.status = "archived"
    with pytest.raises(HTTPException):
        resolve(session, [cited.id], None, None)


def test_exact_names_link_following_status_and_open_questions_without_url_noise(
    session: Session,
) -> None:
    record(
        session,
        "Package support",
        "* Transfer of alpha-beta [#4](https://example.invalid/4)",
        "* The package has been transferred.",
        "* Missing repository transfer.",
        "* Maintainers invited.",
        "* Which other modules should we transfer?",
        "### Next topic",
        "* Transfer of unrelated components.",
        day=date(2025, 6, 27),
    )
    record(
        session,
        "Later",
        "* alpha-beta compatibility",
        "* https://example.invalid/alpha-beta",
        "* Transfer of unrelated components.",
        day=date(2026, 1, 1),
    )
    for question in [
        "ALPHA-beta 移轉到哪一步？下一班該確認什麼？",
        "Where is the alpha-beta transfer?",
    ]:
        hits = suggest(session, question, None, None)
        assert {hit.locator for hit in hits} == {"L1", "L2", "L3", "L5"}
        assert all(hit.meeting_date == date(2025, 6, 27) for hit in hits)
        assert len(suggest(session, question, None, None, limit=2)) == 2
        assert hits == suggest(session, question, None, None)


def test_questions_preserve_following_answer_and_retraction_in_original_words(
    session: Session,
) -> None:
    record(
        session,
        "現場",
        "臺東八處已經開放了嗎？",
        "還沒有。",
        "更正，撤回先前公告。",
        "新發票流程正常。",
        speaker="楊亭",
    )
    record(session, "另一場", "更正，此案已經通過。")
    rows = suggest(session, "台東 8 處目前的進度如何？", None, None)
    assert {r.text for r in rows} == {"臺東八處已經開放了嗎？", "還沒有。", "更正，撤回先前公告。"}
    assert rows[0].speaker == "楊亭"
    assert all(r.speaker == "楊亭" for r in suggest(session, "楊亭怎麼說？", None, None))
    assert not suggest(session, "綠洲公寓的消防證明已經到期了嗎？", None, None)
    assert not suggest(session, "？！", None, None)
    assert not suggest(session, "台東", None, None, limit=0)


def test_recency_and_controversies_in_both_languages(session: Session) -> None:
    record(session, "一月", "預算爭議，採購部門質疑報價。", day=date(2025, 1, 1))
    record(session, "二月", "預算爭議，技術部門質疑報價。", day=date(2025, 2, 1))
    record(session, "通話", "We disagree about who should own the costs.", "Lunch is ready.")
    record(
        session, "收件", "勾選表單的部分昨天完成。", "Should we be taking notes at this meeting?"
    )
    hits = suggest(session, "目前比較重要的爭議有哪些？", None, None)
    assert [r.meeting_title for r in hits if r.meeting_date] == ["二月", "一月"]
    assert {r.meeting_title for r in hits} == {"一月", "二月", "通話"}
    assert any(
        "disagree" in r.text for r in suggest(session, "What are the major disputes?", None, None)
    )


def test_folder_subject_prioritizes_one_of_several_meeting_topics(session: Session) -> None:
    record(
        session,
        "例會",
        "河畔館複測方法仍有爭議。",
        "圖書室另有排班爭議。",
        "運動員複測名額的爭議與圖書室無關。",
        case_id="河畔館複測",
    )
    hits = suggest(session, "目前重要的爭議有哪些？", "河畔館複測", None)
    assert [hit.text for hit in hits] == ["河畔館複測方法仍有爭議。"]


def test_summary_requires_one_explicit_meeting_and_prefers_outcomes(session: Session) -> None:
    row = record(
        session,
        "窗口交接",
        "謝謝大家來參加今天的討論會議。",
        "決議沿用白色樣品。",
        "Mina will send the revised checklist by Friday.",
        "撤回早上的電話通知。",
        "好。",
        case_id="x",
    )
    other = record(session, "分支", "決議不再交接。", case_id="y")
    for prompt in ["幫我摘要這場會議", "整理重點", "Please summarize this meeting"]:
        answer = suggest(session, prompt, "x", [row.id])
        assert [item.locator for item in answer] == ["L2", "L3", "L4"]
        assert not suggest(session, prompt, None, None)
        assert not suggest(session, prompt, None, [row.id, other.id])
        assert not suggest(session, prompt, "x", [other.id])
    assert not suggest(session, "幫我摘要火星考察", None, [row.id])
    assert not suggest(session, "？！", None, [row.id])
    detail = record(session, "說明", "樣品右側的按鈕共有三個不同的高度。", "嗯")
    assert [item.locator for item in suggest(session, "整理重點", None, [detail.id])] == ["L1"]


def test_semantic_negation_and_preserving_audio_timestamp(session: Session) -> None:
    audio = Meeting(title="分館任務", status="ready", duration_ms=62000)
    session.add_all(
        [
            TranscriptSegment(
                meeting=audio, sequence=0, start_ms=11000, end_ms=13000, text="河畔館於昨天交件。"
            ),
            TranscriptSegment(
                meeting=audio,
                sequence=1,
                start_ms=51000,
                end_ms=58000,
                text="河畔館尚未通過，請勿當作完成。",
            ),
        ]
    )
    rows = suggest(session, "河畔館通過了嗎？", None, None)
    assert rows[0].text == "河畔館尚未通過，請勿當作完成。"
    assert rows[0].start_ms == 51000 and rows[0].locator is None
