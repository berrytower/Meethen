"""Local comparison uses only synthetic in-memory records."""

from collections.abc import Iterator
from datetime import date

import pytest
from meethen.ai.agents.minutes import Source
from meethen.attention_text import contrary, lines, statement
from meethen.local_comparison import compare
from meethen.meeting_minutes import selection
from meethen.models import (
    CaptionRecord,
    Meeting,
    MeetingMinutes,
    PendingMeetingCleanup,
    TranscriptSegment,
    WrittenRecord,
)
from meethen.table_registry import Base
from sqlalchemy import create_engine, text
from sqlalchemy.orm import Session

TODAY = "業務提議把試辦擴大到全台門市。主持人請業務先補成本估算，今天沒有表決。"
EARLIER = "這次同意板橋與新店兩家門市試辦。其餘門市要等評估結果出來後另行決定。"
NOTE = "全台門市試辦已核准。"
QUESTION = "下週一全台開始？"


@pytest.fixture
def db() -> Iterator[Session]:
    engine = create_engine("sqlite://")
    try:
        Base.metadata.create_all(engine)
        with Session(engine, expire_on_commit=False) as session:
            yield session
    finally:
        engine.dispose()


def meeting(db: Session, key: str, *rows: str, day: int | None = None) -> Meeting:
    item = Meeting(id=key, title=key, status="ready", speaker_mode="written")
    item.written_record = WrittenRecord(
        kind="transcript", digest=key, meeting_date=date(2026, 11, day) if day else None
    )
    for n, value in enumerate(rows):
        item.segments.append(
            TranscriptSegment(id=f"{key}-{n}", sequence=n * 10, text=value, start_ms=0, end_ms=1)
        )
    db.add(item)
    db.flush()
    return item


def edition(db: Session, item: Meeting, revision: int, value: str) -> None:
    scope = selection(db, item.id, 1, 1)
    db.add(
        MeetingMinutes(
            meeting_id=item.id,
            revision=revision,
            total=scope.total,
            first=1,
            last=1,
            source_digest=scope.digest,
            request_digest=f"{revision}-{item.id}",
            model="offline",
            prompt_digest="mock",
            prompt_version="mock",
            edited=True,
            content={
                "summary": {"text": value, "citations": [scope.sources[0].id]},
                "highlights": [],
                "decisions": [],
                "actions": [],
                "questions": [],
            },
        )
    )
    db.flush()


def sources(*texts: str) -> list[Source]:
    return [Source(id=f"n{i}", text=value, number=i) for i, value in enumerate(texts, 41)]


@pytest.mark.parametrize("note,kind", [(None, None), (QUESTION, "gap"), (NOTE, "conflict")])
def test_expansion_is_a_proposal_and_does_not_overrule_prior_approval(db, note, kind):
    current = meeting(db, "today", "PRIVATE 未選全台門市試辦", TODAY, day=8)
    current.summary = ("午餐改到十二點。" + note) if note else None
    old = meeting(db, "old", EARLIER, day=2)
    old.summary = "PRIVATE 全台門市試辦"
    meeting(db, "outside", "PRIVATE 門市試辦已通過。", day=1)
    edition(db, old, 1, "PRIVATE 第一版門市試辦。")
    edition(db, old, 2, "只同意板橋與新店兩家門市試辦。")
    db.commit()
    db.execute(text("PRAGMA query_only=ON"))
    result = compare(db, current, sources(TODAY), [old.id], "zh-TW")
    assert result == compare(db, current, sources(TODAY), [old.id], "zh-TW")
    assert "PRIVATE" not in str(result)
    if note:
        assert {q.text for q in result.quotes if q.kind == "note"} == {note, "午餐改到十二點。"}
    assert {q.text for q in result.quotes if q.meeting_id == old.id and q.kind == "passage"} == {
        EARLIER
    }
    assert not result.limited
    assert {
        (q.kind, q.meeting_id, q.number, q.revision) for q in result.quotes if q.kind != "note"
    } == {("passage", "today", 41, None), ("passage", "old", 1, None), ("minutes", "old", None, 2)}
    assert {q.text for q in result.quotes if q.kind == "passage" and q.meeting_id == "today"} == {
        TODAY
    }
    assert [issue.kind for issue in result.issues] == ([kind] if kind else [])
    if kind:
        (issue,) = result.issues
        by_key = {q.key: q.text for q in result.quotes}
        assert [by_key[key] for key in issue.refs] == [note, TODAY]
        assert ("日期" if kind == "gap" else "核准") in issue.question


@pytest.mark.parametrize(
    ("a", "b", "conflict"),
    [
        ("新店晚間複測樣本已驗收。", "新店晚間複測樣本作廢，必須重測。", True),
        ("新店晚間複測樣本已驗收。", "新店午間複測樣本作廢，必須重測。", False),
        ("新店晚間複測樣本已驗收。", "新店晚間複測樣本作廢只是提案。", False),
        ("機房更新預算上限為 12.5 萬元。", "機房更新預算上限為 12.50 萬元。", False),
        ("機房更新預算上限為 12.5 萬元。", "機房更新預算上限為 15 萬元。", True),
        ("機房更新預算上限為 12.5 萬元。", "機房更新預算估計為 15 萬元。", False),
        ("建議機房更新預算上限為 12 萬元。", "機房更新預算上限為 15 萬元。", False),
        ("New branch inspection was approved.", "New branch inspection was not approved.", True),
        (NOTE, "業務提議把試辦擴大到全台門市。", False),
        (NOTE, "業務提議把試辦擴大到全台門市。停車補貼沒有表決。", False),
        (NOTE, "全台門市試辦已核准，但停車補貼沒有表決。", False),
        (NOTE, "若全台門市試辦尚未表決，就等下次再說。", False),
        ("全台門市試辦已核准？", TODAY, False),
        ("板橋門市試辦已核准。", TODAY, False),
        ("全台門市試辦沒有核准。", TODAY, False),
    ],
)
def test_compare_only_explicitly_conflicting_claims(a, b, conflict):
    item = Meeting(id="m", title="A", speaker_mode="captions", summary=a)
    # No history means no query, including lazy reads of unrelated records.
    result = compare(None, item, sources(b), [], "en")
    assert any(row.kind == "conflict" for row in result.issues) is conflict
    assert all(q.question.isascii() for q in result.issues)


def test_unconnected_subjects_empty_scope_and_automated_summary_do_not_leak(db):
    current = meeting(db, "current", TODAY)
    current.summary = "內部辦公室整修與通風已核准。"
    old = meeting(db, "old", "內部辦公室整修與通風尚未核准。")
    result = compare(db, current, sources(TODAY), [], "zh-TW")
    assert {q.text for q in result.quotes} == {current.summary, TODAY}
    assert result.issues == []
    current.speaker_mode = "anonymous"
    current.analysis_provider = "local"
    assert [q.text for q in compare(db, current, sources(TODAY), [old.id], "zh-TW").quotes] == [
        TODAY
    ]
    current.analysis_provider = "transcript"
    assert compare(db, current, sources(TODAY), [old.id], "zh-TW").issues


def test_unknown_dates_remain_eligible_but_later_dates_and_unavailable_records_are_skipped(db):
    current = meeting(db, "current", TODAY, day=3)
    later = meeting(db, "later", EARLIER)
    later.written_record = None
    later.caption_record = CaptionRecord(
        meeting_date=date(2026, 11, 4), digest="caption", filename="test.srt", original=b"fake"
    )
    hidden = meeting(db, "hidden", EARLIER)
    hidden.status = "archived"
    removing = meeting(db, "removing", EARLIER)
    db.add(PendingMeetingCleanup(meeting_id=removing.id))
    undated = meeting(db, "undated", "   ", EARLIER)
    result = compare(
        db, current, sources(TODAY), ["hidden", "removing", "later", "undated", "current"], "zh-TW"
    )
    assert {(q.meeting_id, q.number) for q in result.quotes} == {("current", 41), ("undated", 2)}
    assert not result.issues
    first_key = next(q.key for q in result.quotes if q.meeting_id == "undated")
    undated.segments[1].id = "replacement"
    db.flush()
    updated = compare(db, current, sources(TODAY), ["undated"], "zh-TW")
    assert first_key not in {q.key for q in updated.quotes}


def test_stale_latest_edition_does_not_fall_back_to_an_older_one(db):
    current = meeting(db, "current", TODAY)
    old = meeting(db, "old", EARLIER)
    edition(db, old, 1, "舊版門市試辦。")
    edition(db, old, 2, "新版門市試辦。")
    old.segments[0].text = "更正後的門市試辦。"
    db.flush()
    result = compare(db, current, sources(TODAY), ["old"], "zh-TW")
    assert {q.kind for q in result.quotes} == {"passage"}
    assert any(q.text == "更正後的門市試辦。" for q in result.quotes)


def test_explicit_missing_information_and_complete_sentences_only(db):
    item = meeting(db, "current")
    statement = "夜間用電測量結果仍缺。"
    values = [f"區域{i}的{statement}" for i in range(12)]
    result = compare(db, item, sources(*values, "資料" * 400 + "待補。"), [], "zh-TW")
    assert result.limited and len(result.quotes) == 8 and len(result.issues) == 3
    keys = {q.key for q in result.quotes}
    assert len(keys) == 8 and all(q.text in values for q in result.quotes)
    assert all(issue.kind == "gap" and set(issue.refs) <= keys for issue in result.issues)


def test_unmatched_history_only_offered_when_manually_selected_and_marked_if_partial(db):
    item = meeting(db, "m", TODAY)
    old = meeting(db, "unrelated", "展演館正在整修。圖書室近期仍開放。")
    old.summary = "PRIVATE"
    case = compare(db, item, sources(TODAY), [old.id], "zh-TW")
    assert [q.text for q in case.quotes] == [TODAY] and not case.issues
    manual = compare(db, item, sources(TODAY), [old.id], "zh-TW", manual=True)
    assert [q.text for q in manual.quotes] == [TODAY, "展演館正在整修。"]
    assert manual.limited and not manual.issues
    one = meeting(db, "single", "驗票口已搬遷。")
    complete = compare(db, item, sources(TODAY), [one.id], "zh-TW", manual=True)
    assert not complete.limited
    assert [(q.meeting_id, q.number) for q in complete.quotes] == [("m", 41), ("single", 1)]


def test_manual_selection_under_limit_reserves_current_note_and_original(db):
    item = meeting(db, "m")
    item.summary = "我自己的想法。"
    ids = [meeting(db, str(i), EARLIER).id for i in range(11)]
    result = compare(db, item, sources(TODAY), ids, "zh-TW", manual=True)
    assert {q.kind for q in result.quotes if q.meeting_id == "m"} == {"note", "passage"}
    assert result.limited and not result.issues and len(result.quotes) == 8
    assert result == compare(db, item, sources(TODAY), ids[::-1], "zh-TW", manual=True)


def test_proposal_retains_deferred_vote_even_with_intervening_cost_sentence(db):
    item = meeting(db, "m")
    item.summary = "展覽館照明更換已核准。"
    proposal = "提議展覽館照明更換。總務要先算電費。今天未表決。"
    result = compare(db, item, sources(proposal + "大家辛苦了。"), [], "zh-TW")
    (issue,) = result.issues
    assert issue.kind == "conflict"
    assert [q.text for q in result.quotes if q.key in issue.refs] == [item.summary, proposal]
    assert not result.limited


@pytest.mark.parametrize(
    ("question", "answer"),
    [
        ("展覽館照明更換的日期？", "展覽館照明更換排在 3 月 8 日。"),
        ("展覽館照明更換由誰承辦？", "展覽館照明更換由小林負責。"),
    ],
)
def test_ask_only_for_an_unanswered_note(db, question, answer):
    item = meeting(db, "m")
    item.summary = question
    first = "展覽館照明更換範圍包含走道。"
    pending = compare(db, item, sources(first), [], "zh-TW")
    assert [issue.kind for issue in pending.issues] == ["gap"]
    for order in ((first, answer), (answer, first)):
        result = compare(db, item, sources(*order), [], "zh-TW")
        assert not result.issues
        assert {q.text for q in result.quotes} == {first, answer, question}


def test_scope_word_alone_cannot_select_unrelated_case_history(db):
    item = meeting(db, "m")
    item.summary = QUESTION
    old = meeting(db, "unrelated", "全台展覽館將舉行親子競賽。")
    result = compare(db, item, sources(TODAY), [old.id], "zh-TW")
    assert {q.meeting_id for q in result.quotes} == {item.id}
    assert [i.kind for i in result.issues] == ["gap"]


@pytest.mark.parametrize(
    ("now", "before", "kind"),
    [
        ("倉庫冷氣單價調整為 1,200 元。", "倉庫冷氣單價為 950 元。", "change"),
        ("倉庫冷氣單價調整為1,200元。", "倉庫冷氣單價為950元。", "change"),
        ("倉庫冷氣交期改為2026-12-20。", "倉庫冷氣交期為2026-12-18。", "change"),
        ("倉庫冷氣施工日改為12/19。", "倉庫冷氣施工日為12/18。", "change"),
        ("倉庫冷氣施工日改為週四。", "倉庫冷氣施工日為週二。", "change"),
        ("倉庫冷氣維修改由小林負責。", "倉庫冷氣維修由小陳負責。", "change"),
        ("倉庫冷氣維修建議改由小林負責。", "倉庫冷氣維修由小陳負責。", "gap"),
        ("倉庫冷氣維修仍由小陳負責。", "倉庫冷氣維修由小陳負責。", "continued"),
        ("倉庫冷氣單價仍為1,200元。", "倉庫冷氣單價為1200元。", "continued"),
        ("倉庫冷氣單價未調整為1,200元。", "倉庫冷氣單價為950元。", "gap"),
        ("倉庫冷氣報價含稅為1,200元。", "倉庫冷氣報價未稅為1,200元。", "related"),
        ("倉庫冷氣交付日期改為 12 月 21 日。", "倉庫冷氣交付日期為 12 月 20 日。", "change"),
        ("新店夜間採樣交由小張負責。", "新店夜間採樣交由小張負責。", "continued"),
        ("機房更新預算上限為 12.50 萬元。", "機房更新預算上限為 12.5 萬元。", "continued"),
        ("新店晚間複測樣本已作廢。", "新店晚間複測樣本已驗收。", "conflict"),
        ("新店晚間複測樣本仍缺。", "新店晚間複測樣本已交付。", "gap"),
        (TODAY, EARLIER, "gap"),
        ("若倉庫冷氣報價已核准，應先確認預算。", "倉庫冷氣報價已核准。", "gap"),
        ("倉庫冷氣單價為 120 元。", "倉庫冷氣預算為 120 萬元。", "related"),
    ],
)
def test_cross_meeting_relations_cite_visible_current_and_prior_statements(db, now, before, kind):
    current = meeting(db, "current", now, day=10)
    old = meeting(db, "old", before, day=3)
    edition(db, old, 1, "PRIVATE 舊版新店晚間複測樣本。")
    edition(db, old, 2, before)
    result = compare(db, current, sources(now), ["old"], "zh-TW")
    by_key = {q.key: q for q in result.quotes}
    assert len(result.relations) == 2
    assert {(by_key[r.prior].kind, by_key[r.prior].revision) for r in result.relations} == {
        ("passage", None),
        ("minutes", 2),
    }
    for row in result.relations:
        assert row.kind == kind
        assert by_key[row.current].meeting_id == "current" and by_key[row.current].text == now
        assert by_key[row.prior].meeting_id == "old" and by_key[row.prior].text == before
        if kind == "gap":
            assert row.current_status != "approval"
    if now == TODAY:
        assert result.relations[0].current_status == "proposal"
        assert result.relations[0].prior_status == "approval"
    assert "PRIVATE" not in str(result)


def test_recent_matching_meeting_precedes_older_and_undated_records(db):
    current = meeting(db, "current", TODAY, day=15)
    older = meeting(db, "a", EARLIER, day=3)
    recent = meeting(db, "z", EARLIER, day=12)
    unknown = meeting(db, "b", EARLIER)
    result = compare(db, current, sources(TODAY), [older.id, unknown.id, recent.id], "zh-TW")
    by_key = {q.key: q for q in result.quotes}
    assert [by_key[r.prior].meeting_id for r in result.relations] == ["z", "a", "b"]


@pytest.mark.parametrize(
    ("now", "before", "kind"),
    [
        ("施工日為 12/09。", "施工日為 12/9。", "continued"),
        ("施工日為 2026-12-09。", "施工日為 2026/12/09。", "continued"),
        ("施工日為 2026/12/9。", "施工日為 2026 年 12 月 09 日。", "continued"),
        ("施工日為 2026-12-09。", "施工日為 12/9。", "related"),
        ("施工日為 週三。", "施工日為 2026/12/09。", "related"),
        ("施工日為 12/09。", "施工日為 12/10。", "conflict"),
        ("施工日改為 12 月 9 日。", "施工日為 12 月 10 日。", "change"),
        ("2026 年預算為 100 萬元。", "2025 年預算為 100 萬元。", "related"),
        ("12 月單價為 100 元。", "10 月單價為 100 元。", "related"),
        ("12 月單價為 100 元。", "10 月單價為 130 元。", "related"),
        ("12/09 單價為 100 元。", "12/10 單價為 100 元。", "related"),
        ("12/09 單價為 100 元。", "12/9 單價為 130 元。", "conflict"),
        ("單價為 100 元，適用至 12 月 9 日。", "單價為 100 元，適用至 12 月 8 日。", "related"),
    ],
)
def test_date_format_and_effective_period_are_not_value_conflicts(db, now, before, kind):
    now, before = "倉庫冷氣 " + now, "倉庫冷氣 " + before
    current = meeting(db, "current", now)
    meeting(db, "old", before)
    result = compare(db, current, sources(now), ["old"], "zh-TW")
    assert [r.kind for r in result.relations] == [kind]
    assert {q.text for q in result.quotes} == {now, before}
    if kind != "conflict":
        assert not result.issues


@pytest.mark.parametrize(
    "denial",
    [
        "全台門市試辦已核准的說法不實。",
        "全台門市試辦已核准的消息有誤。",
        "全台門市試辦已核准是誤傳。",
        "主持人否認全台門市試辦已核准。",
        "「全台門市試辦已核准」尚未證實。",
        "全台門市試辦已核准。更正，這則消息並不正確。",
        "全台門市試辦已核准。這則消息有誤。",
        "全台門市試辦已核准，但已取消。",
        "全台門市試辦已核准，後來撤銷。",
        "全台門市試辦已核准。但該決議已撤回。",
        "全台門市試辦已核准的決議已經失效。",
        "全台門市試辦已核准是假消息。",
        "全台門市試辦已核准是假的。",
        "全台門市試辦已核准的傳言為假。",
        "全台門市試辦已核准。這是假的。",
        "全台門市試辦已核准。沒有這回事。",
        "全台門市試辦已核准。尚待查證。",
    ],
)
def test_disputed_approval_is_not_treated_as_a_decision_or_an_opposing_fact(db, denial):
    prior = "全台門市試辦未核准。"
    current = meeting(db, "current", denial)
    meeting(db, "old", prior)
    result = compare(db, current, sources(denial), ["old"], "zh-TW")
    assert [(r.current_status, r.kind) for r in result.relations] == [("pending", "gap")]
    assert not result.issues
    current.summary = denial
    assert not compare(db, current, sources(TODAY), [], "zh-TW").issues
    current.summary = None
    meeting(db, "correction", denial)
    reverse = compare(db, current, sources(prior), ["correction"], "zh-TW")
    assert [r.prior_status for r in reverse.relations] == ["pending"]


def test_following_scope_explanation_stays_with_the_approval(db):
    current = meeting(db, "current", TODAY)
    text = "門市試辦已核准。補充說明，僅限板橋與新店兩家門市。"
    meeting(db, "old", text + "下一題討論公司的停車場。")
    view = compare(db, current, sources(TODAY), ["old"], "zh-TW")
    assert [q.text for q in view.quotes if q.meeting_id == "old"] == [text]
    assert [r.prior_status for r in view.relations] == ["approval"]


@pytest.mark.parametrize(
    "candidate",
    [
        "板橋晚間複測樣本作廢，必須重測。",
        "新店午間複測樣本作廢，必須重測。",
        "新店晚間複測樣本是否作廢？",
        "新店晚間複測樣本沒有作廢。",
        "若新店晚間複測樣本作廢，就必須重測。",
        "新店晚間複測樣本作廢申請遭駁回。",
        "新店晚間複測樣本作廢條件不成立。",
        "新店晚間複測樣本作廢只是提案。",
        "新店晚間複測樣本作廢與否尚無定論。",
        "新店晚間複測樣本作廢並不屬實。",
        "新店晚間複測樣本作廢，尚未決定。",
        "新店晚間複測樣本作廢，說法有誤。",
        "新店晚間複測樣本作廢，不正確。",
    ],
)
def test_other_subject_question_or_denial_is_not_a_reversal(candidate):
    before = statement("新店晚間複測樣本已驗收。")
    after = statement(candidate)
    assert before and (after is None or not contrary(before, after))


@pytest.mark.parametrize(
    "a,b",
    [
        ("新店第1.5期", "新店第15期"),
        ("新店樣本 -20℃", "新店樣本20℃"),
        ("新店樣本A-17", "新店樣本A1-7"),
    ],
)
def test_numeric_punctuation_distinguishes_subjects(a, b):
    before = statement(a + "已驗收。")
    after = statement(b + "作廢。")
    assert before and after and not contrary(before, after)


def test_sentence_offsets_preserve_whitespace_between_statements():
    body = "New store.                New store. New store."
    assert [line.start for line in lines(body)] == [0, 26, 37]
