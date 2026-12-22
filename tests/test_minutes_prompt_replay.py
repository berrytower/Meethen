"""Replay synthetic editorial examples through both agents without inference."""

import asyncio
import json
from pathlib import Path
from unittest.mock import AsyncMock

import pytest
from meethen.ai import responses
from meethen.ai.agents import minutes
from meethen.ai.prompts import minutes as organize

ROWS = [
    minutes.Source(id=f"local-{number}", number=number, text=text)
    for number, text in (
        (41, "每件材料估計 12.35 元。"),
        (42, "另計人事費。材料費上限是 12.50 元。"),
        (43, "有人提議統一採購，尚未表決。"),
        (44, "小周承諾七月上旬提供報價。"),
        (45, "小林承諾七月十九日補交工時。"),
    )
]
MINUTES = {
    "summary": {"text": "統一採購仍在討論，兩項成本資料待補。", "citations": [43, 44, 45]},
    "highlights": [
        {"text": "每件材料估計 12.35 元，上限 12.50 元，人事費另計。", "citations": [41, 42]}
    ],
    "decisions": [],
    "actions": [
        {"text": "小周七月上旬提供報價。", "citations": [44]},
        {"text": "小林七月十九日補交工時。", "citations": [45]},
    ],
    "questions": [],
}


@pytest.mark.parametrize("language", ["zh-TW", "en"])
def test_minutes_use_released_prompts_and_keep_evidence(monkeypatch, language):
    releases = json.loads(
        (Path(__file__).parent / "fixtures" / "prompt-releases.json").read_text(encoding="utf-8")
    )
    send = AsyncMock(return_value=json.dumps(MINUTES))
    monkeypatch.setattr(responses, "complete", send)
    draft = asyncio.run(minutes.generate("mock", "test", language, ROWS))
    assert releases[f"minutes/{language}/{organize.VERSION}"] == organize.digest(language)
    assert send.await_args.kwargs["instructions"] == organize.instructions(language)
    assert not draft.decisions and not draft.questions
    assert [a.citations for a in draft.actions] == [["local-44"], ["local-45"]]
    (point,) = draft.highlights
    assert point.citations == ["local-41", "local-42"]
