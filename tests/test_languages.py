"""Capabilities are independent. New locales must not change the supported speech codes."""

import json
from pathlib import Path
from typing import get_args

from meethen.ai.prompts import comparison, draft, minutes
from meethen.ai.prompts.preferences import TASK_LANGUAGES, writing_instructions
from meethen.evidence import finalize_transcript
from meethen.schemas import InterfaceLanguage, OutputLanguage
from meethen.workspace_preferences import Preferences


def test_supported_languages_are_consistent() -> None:
    root = Path(__file__).resolve().parents[1]
    api = root / "apps/api/meethen"
    catalog = json.loads((api / "languages.json").read_text(encoding="utf-8"))
    ui = {key for key, item in catalog.items() if item["ui"]}
    assert ui == set(get_args(InterfaceLanguage.__value__)) == set(TASK_LANGUAGES)
    assert {key for key, item in catalog.items() if item["output"]} == set(
        get_args(OutputLanguage.__value__)
    ) - {"auto", "ui"}
    assert {item["speech"] for item in catalog.values()} == set(
        get_args(Preferences.model_fields["spoken"].annotation)
    ) - {"auto"}
    for key, item in catalog.items():
        if item["sample"]:
            name = "store-pilot.json" if key == "zh-TW" else f"store-pilot.{key}.json"
            assert (api / "samples" / name).is_file()
        if item["docs"]:
            assert (root / ("README.md" if key == "en" else f"docs/{key}/README.md")).is_file()


def test_chinese_scripts_preserve_source_and_ambiguous_text() -> None:
    rows = [{"text": "試點進度"}, {"text": "會議の記録"}, {"text": "API 會議"}]
    assert finalize_transcript(rows, "auto", "zh-CN") == [{"text": "试点进度"}, *rows[1:]]
    assert finalize_transcript(rows, "zh", "original") == rows
    assert finalize_transcript(rows, "en", "zh-CN") == rows
    assert finalize_transcript(rows, "ja", "zh-CN") == rows
    assert rows[0]["text"] == "試點進度"
    assert finalize_transcript([{"text": "试点进度"}], "zh")[0]["text"] == "試點進度"


def test_simplified_task_and_independent_output_language() -> None:
    assert "Simplified Chinese" in minutes.instructions("zh-CN")
    assert "Simplified Chinese" in comparison.instructions("zh-CN")
    assert "Simplified Chinese" in str(draft.spec("reply", "zh-CN"))
    settings = Preferences().model_dump()
    settings["ai"]["language"] = "zh-CN"
    assert "Simplified Chinese" in writing_instructions(settings)


def test_simplified_proposals_and_withdrawals_are_not_approvals() -> None:
    from meethen.local_comparison import _status

    assert _status("试点已批准，随后撤销") == "pending"
    assert _status("没有证据表明已批准") == "pending"
    assert _status("我提议扩大到全台门店") == "proposal"
    assert _status("这次批准两家门店试点") == "approval"


def test_explicit_languages_refuse_known_limits_without_changing_destination(monkeypatch) -> None:
    import pytest
    from fastapi import HTTPException
    from meethen import draft_models, speech_options
    from meethen import workspace_catalog as catalog

    model = "example"
    assert catalog._language_limits("openai", model, "speech") == {}
    monkeypatch.setitem(catalog.LANGUAGE_LIMITS, ("openai", model), ("en",))
    settings = Preferences().model_dump()
    option = {
        "source": "openai",
        "model": model,
        **catalog._language_limits("openai", model, "llm"),
    }
    with pytest.raises(HTTPException, match="unsupported_output_language"):
        draft_models._bind(settings, model, "v1", None, option, None, "zh-CN")
    calls = []

    def resolve(key, kind, secret):
        calls.append((key, kind, secret))
        return dict(
            id=key,
            name=model,
            provider="test",
            source="openai",
            generation="v1",
            remote=True,
            host="test.invalid",
            capabilities=[],
            **catalog._language_limits("openai", model, kind),
        )

    monkeypatch.setattr(catalog, "resolve_model", resolve)
    with pytest.raises(HTTPException, match="unsupported_speech_language"):
        speech_options.select_options("test:example", "v1", [], False, True, "zh")
    assert calls == [("test:example", "speech", False)]
    options = speech_options.select_options("test:example", "v1", [], False, True, "en")
    with pytest.raises(HTTPException, match="unsupported_speech_language"):
        options.revalidate("ja")
