"""Synthetic model selection, inference, per-turn settings and approval binding."""

import asyncio
from types import SimpleNamespace

import pytest
from fastapi import HTTPException
from meethen import chatgpt_account, draft_models, workspace_catalog
from meethen.ai import profile
from meethen.ai.prompts import files
from meethen.assistant_context import Task
from meethen.minutes_workflow import Range
from meethen.subscription import AnalysisModel
from meethen.workspace_preferences import Preferences
from pydantic import ValidationError


@pytest.mark.parametrize("level", ["none", "minimal", "xhigh", "max", "invalid"])
def test_chat_minutes_and_preferences_validate_the_same_levels(level):
    for schema, payload in [
        (Task, {"meeting_id": "demo", "reasoning": level}),
        (
            Range,
            {"meeting_id": "demo", "first": 1, "last": 2, "language": "en", "reasoning": level},
        ),
        (Preferences, {"ai": {"reasoning": level, "organize_reasoning": level}}),
    ]:
        if level == "invalid":
            with pytest.raises(ValidationError):
                schema.model_validate(payload)
        else:
            fields = schema.model_validate(payload).model_dump()
            assert fields.get("ai", fields)["reasoning"] == level


def test_plan_models_and_compatible_alias_use_their_own_profile():
    account = SimpleNamespace(
        catalog=lambda: (
            "test",
            [
                AnalysisModel(id="gpt-5", name="Alias", is_default=True),
                AnalysisModel(id="unknown", name="gpt-5", is_default=False),
            ],
        )
    )
    first, second = chatgpt_account.account_models(account)
    assert first.thinking == ["minimal", "low", "medium", "high"]
    assert first.tools and first.parallel
    assert second.thinking == [] and not second.tools
    (compatible,) = workspace_catalog.models_for(
        "demo",
        {
            "source": "compatible",
            "url": "http://localhost/v1",
            "models": {"gpt-5": "llm"},
            "name": "Alias",
            "enabled": True,
            "generation": "test",
        },
    )
    assert not compatible["tools"] and compatible["thinking"] == []
    assert profile.inference("subscription", "gpt-5", "medium") == {
        "reasoning": {"effort": "medium"}
    }
    assert profile.inference("compatible", "gpt-5", "medium") == {}
    assert profile.inference("openai", "gpt-5-chat-latest", "high") == {}
    assert profile.inference("gemini", "models/gemini-3-pro-preview", "medium") == {}


def test_model_specific_levels_preserve_auto_and_explicit_none():
    assert profile.inference("openai", "gpt-5.4", "none") == {"reasoning": {"effort": "none"}}
    assert profile.inference("openai", "gpt-5.4", "auto") == {}
    assert profile.inference("openai", "gpt-5.4", "max") == {}
    assert profile.inference("openai", "gpt-5.4-pro", "low") == {}
    assert profile.inference("subscription", "gpt-6.3-astra", "none") == {}
    assert profile.inference("subscription", "gpt-6.3-astra", "max") == {
        "reasoning": {"effort": "max"}
    }
    assert profile.resolve("subscription", "gpt-6-new").thinking == []
    assert profile.resolve("subscription", "gpt-5.4", ()).thinking == []
    assert profile.inference("anthropic", "claude-sonnet-4-6", "xhigh") == {}
    assert profile.inference("anthropic", "claude-sonnet-4-6", "max") == {
        "output_config": {"effort": "max"}
    }
    assert profile.inference("gemini", "gemini-3-flash-preview", "minimal") == {
        "thinkingConfig": {"thinkingLevel": "MINIMAL"}
    }
    assert profile.inference("gemini", "gemini-2.5-flash", "minimal") == {}


@pytest.mark.parametrize("source", ["managed", "vllm"])
def test_qwen_template_switch_only_for_recognized_deployments(source):
    model = "Qwen/Qwen3.5-9B"
    for mode in ("off", "on"):
        assert profile.inference(source, model, mode) == {
            "chat_template_kwargs": {"enable_thinking": mode == "on"}
        }
    for mode in ("auto", "medium", None):
        assert profile.inference(source, model, mode) == {}
    assert profile.inference(source, "unknown", "on") == {}


@pytest.fixture
def custom(tmp_path, monkeypatch):
    folder = tmp_path / "prompts"
    folder.mkdir()
    for name in ("core", "assistant", "minutes", "extra", "replace"):
        (folder / f"{name}.md").write_text(name, encoding="utf-8")
    config = tmp_path / "profiles.yaml"
    config.write_text(
        """
- sources: [compatible]
  models: ['demo*']
  context: 4096
  tools: true
  thinking: [low, high]
  parameters: {max_tokens: 512, temperature: 0.5, top_p: 0.9}
  prompts:
    assistant: {append: extra.md}
    minutes: {override: replace.md}
""",
        encoding="utf-8",
    )
    monkeypatch.setattr(files, "PROFILES", config)
    monkeypatch.setattr(files, "DIRECTORY", folder)
    return config, folder


def test_external_guidance_and_inference_allowlist(custom):
    config, _ = custom
    assert profile.instructions("assistant", "compatible", "demo") == "core\n\nassistant\n\nextra"
    assert profile.instructions("minutes", "compatible", "demo") == "core\n\nreplace"
    assert profile.instructions("minutes", "vllm", "demo") == "core\n\nminutes"
    assert profile.inference("compatible", "demo", "high") == {
        "reasoning_effort": "high",
        "max_tokens": 512,
        "temperature": 0.5,
        "top_p": 0.9,
    }
    data = config.read_text(encoding="utf-8")
    config.write_text(data.replace("extra.md", "../private.md"), encoding="utf-8")
    with pytest.raises(ValueError):
        profile.instructions("assistant", "compatible", "demo")
    config.write_text(data.replace("max_tokens", "api_key"), encoding="utf-8")
    with pytest.raises(ValueError, match="Invalid model profiles"):
        profile.resolve("compatible", "demo")


@pytest.mark.parametrize("change", ["core", "extra", "config", "none"])
def test_recheck_prompt_and_profile_before_leasing_credentials(custom, monkeypatch, change):
    config, folder = custom
    settings = Preferences(llm="test:demo").model_dump()
    options = {
        "test": {
            "name": "Test",
            "models": {"demo": "llm"},
            "source": "compatible",
            "url": "http://localhost/v1",
            "generation": "one",
            "enabled": True,
            "credential": "fake",
        }
    }
    monkeypatch.setattr(workspace_catalog, "read", lambda name: options)
    monkeypatch.setattr(workspace_catalog, "preferences", lambda: settings)
    monkeypatch.setattr(workspace_catalog, "record_use", lambda model: None)
    leases = []
    monkeypatch.setattr(
        workspace_catalog.credentials, "get", lambda ref: leases.append(ref) or "test"
    )
    state = SimpleNamespace(configured=True, account=None)
    binding, destination = draft_models.destination(state, None, "low")
    assert destination.context == 4096 and destination.tools and not destination.parallel
    assert destination.effort == "low" and binding.instructions_tokens > 0
    other, _ = draft_models.destination(state, None, "high")
    assert draft_models.same_conversation(binding, other)
    assert binding != other and binding.instructions_digest != other.instructions_digest
    assert settings["ai"]["reasoning"] == "auto"
    if change == "config":
        config.write_text(
            config.read_text(encoding="utf-8").replace("0.5", "0.6"), encoding="utf-8"
        )
    elif change != "none":
        (folder / f"{change}.md").write_text("different", encoding="utf-8")

    async def send():
        async with draft_models.prepare(None, binding) as (target, model):
            assert target.effort == "low" and model == "demo"

    if change == "none":
        asyncio.run(send())
        assert leases == ["fake"]
    else:
        with pytest.raises(HTTPException) as error:
            asyncio.run(send())
        assert error.value.status_code == 409 and not leases
