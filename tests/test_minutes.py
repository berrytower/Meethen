"""Contract for cited minutes. These tests never call a model."""

import json

import pytest
from meethen.ai import responses
from meethen.ai.agents import minutes
from meethen.ai.agents.draft import InvalidDraft

ROWS = [
    minutes.Source(id=f"local-{i}", number=i, text=text)
    for i, text in [(41, "全店都可以嗎？"), (42, "只同意兩店試辦，晚間結果待補。")]
]
OUTPUT = {
    "summary": {"text": "兩店試辦，尚缺晚間結果。", "citations": [42]},
    "highlights": [{"text": "提問範圍包含全店", "citations": [41]}],
    "decisions": [{"text": "限兩店試辦", "citations": [42]}],
    "actions": [],
    "questions": [{"text": "晚間結果待補", "citations": [42]}],
}


@pytest.mark.parametrize("bad", [[], [1], [43], [41, 41], [True], ["42"]])
def test_minutes_reject_foreign_duplicate_or_empty_references(bad):
    data = {**OUTPUT, "actions": [{"text": "所有分店上線", "citations": bad}]}
    with pytest.raises(InvalidDraft):
        minutes.decode(json.dumps(data), ROWS)


def test_long_citation_lists_preserve_all_and_only_selected_sources():
    rows = [minutes.Source(id=f"local-{i}", number=i, text=str(i)) for i in range(41, 62)]
    data = {**OUTPUT, "summary": {"text": "彙整跨段發言", "citations": list(range(41, 62))}}
    result = minutes.decode(json.dumps(data), rows)
    assert result.summary.citations == [row.id for row in rows]
    for bad in [41, 62]:
        data["summary"]["citations"][-1] = bad
        with pytest.raises(InvalidDraft):
            minutes.decode(json.dumps(data), rows)


@pytest.mark.parametrize("language", ["zh-TW", "en"])
def test_minutes_transport_only_receives_reviewed_data(monkeypatch, language):
    import asyncio

    async def complete(token, model, **request):
        assert token == "token" and model == "test"
        assert json.loads(request["data"]) == {
            "records": [{"number": row.number, "text": row.text} for row in ROWS]
        }
        assert "local-" not in str(request)
        assert ("Traditional Chinese" if language == "zh-TW" else "English") in request[
            "instructions"
        ]
        return json.dumps(OUTPUT)

    monkeypatch.setattr(responses, "complete", complete)
    content = asyncio.run(minutes.generate("token", "test", language, ROWS))
    assert content.summary.citations == ["local-42"]
    assert content.highlights[0].citations == ["local-41"]
    assert not content.actions


def test_single_giant_record_is_split_on_code_points_without_omission():
    from meethen.ai.budget import estimate
    from meethen.minutes_batches import plan

    message = "原話。\t🤝 專案字詞：" * 120 + "最後確認"
    original = minutes.Source(
        id="private", number=42, text=message, start_ms=500, end_ms=1500, speaker="王先生"
    )
    batches = plan([original], 220)
    assert len(batches) > 1
    offset = 0
    for (row,) in batches:
        assert row.number == 42 and row.id == "private" and row.offset == offset
        assert row.start_ms == 500 and row.end_ms == 1500 and row.speaker == "王先生"
        assert row.text == message[offset : offset + len(row.text)]
        assert estimate(row.record()) <= 220
        offset += len(row.text)
    assert offset == len(message)


def test_unions_of_whole_points_are_assignable_even_with_overlapping_references():
    from meethen.meeting_minutes import valid_section

    assert valid_section([["a"], ["b"], ["a", "b"]], [["a", "b"], ["b"]])
    assert valid_section([["a", "b"], ["b", "c"]], [["c", "b", "a"]])
    assert not valid_section([["a", "b"], ["b", "c"]], [["a", "c"]])
    assert not valid_section([["a", "b"], ["b", "c"]], [["a", "b", "c"], ["b", "c"]])
    assert not valid_section([["a", "b"]], [["a"]])


def test_edition_digest_matches_records_from_before_metadata_was_previewed():
    import hashlib

    from meethen.meeting_minutes import Selection

    rows = [
        row.model_copy(update={"speaker": "小林", "meeting_date": "2025-06-07"}) for row in ROWS
    ]
    expected = hashlib.sha256(b"42")
    for row in ROWS:
        old = {"id": row.id, "number": row.number, "text": row.text}
        expected.update(json.dumps(old, ensure_ascii=False, separators=(",", ":")).encode())
    current = Selection(42, 1, rows)
    assert current.digest == expected.hexdigest()
    assert current.metadata_digest != Selection(42, 1, ROWS).metadata_digest


def test_repeated_metadata_can_stay_local_without_losing_a_single_reference():
    from meethen.minutes_batches import _next_level

    rows = [
        minutes.Source(id=f"r-{n}", number=n, text="原話", speaker="同一位講者", start_ms=n * 1000)
        for n in range(1, 151)
    ]
    parts = [
        minutes.Content(
            summary=minutes.Item(text="保留所有佐證", citations=[row.id for row in group]),
            highlights=[],
            decisions=[],
            actions=[],
            questions=[],
        )
        for group in (rows[:100], rows[100:])
    ]
    (packed,) = _next_level(parts, {row.id: row for row in rows}, 300)
    assert len(packed) == 2
    assert all("evidence" not in note.record() for note in packed)
    wire = {
        "summary": {"text": "彙整", "citations": [2, 1]},
        "highlights": [],
        "decisions": [],
        "actions": [],
        "questions": [],
    }
    restored = minutes.decode(json.dumps(wire), packed)
    assert restored.summary.citations == [row.id for row in rows]
    wire["summary"]["citations"] = [150]
    with pytest.raises(InvalidDraft):
        minutes.decode(json.dumps(wire), packed)
