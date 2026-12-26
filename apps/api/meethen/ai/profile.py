"""Public model profile API and provider-specific inference settings."""

from typing import Any, get_args

from ..schemas import Reasoning, ResponseMode
from .prompts.files import ModelProfile, instructions, source_digest
from .prompts.files import resolve as deployment

__all__ = ["ModelProfile", "Reasoning", "inference", "instructions", "resolve", "source_digest"]

_BUDGETS = {"low": 1024, "medium": 4096, "high": 8192}


def resolve(source: str, model: str, levels: tuple[str, ...] | None = None) -> ModelProfile:
    config = deployment(source, model)
    if source == "subscription" and levels is not None:
        # An explicitly empty catalog list disables the static fallback.
        allowed = get_args(ResponseMode)
        thinking = list(dict.fromkeys(level for level in levels if level in allowed))
        return config.model_copy(update={"thinking": thinking})
    if (
        source == "gemini"
        and model.removeprefix("models/").startswith("gemini-2.5-")
        and set(config.thinking) - _BUDGETS.keys()
    ):
        raise ValueError("Gemini 2.5 requires a known thinking budget")
    return config


def inference(
    source: str, model: str, requested: str | None, levels: tuple[str, ...] | None = None
) -> dict[str, Any]:
    """Only translate explicitly supported settings. Never forward arbitrary YAML keys."""
    profile = resolve(source, model, levels)
    effort = profile.effort(requested)
    # The ChatGPT plan route rejects output-token caps and sampling controls.
    if source == "subscription":
        return {"reasoning": {"effort": effort}} if effort else {}
    params = profile.parameters
    options: dict[str, Any] = {}
    if params.max_tokens:
        key = {
            "openai": "max_output_tokens",
            "gemini": "maxOutputTokens",
        }.get(source, "max_tokens")
        options[key] = params.max_tokens
    # Some reasoning models reject sampling controls even with automatic effort.
    if not (profile.thinking and source in {"openai", "anthropic"}):
        if params.temperature is not None:
            options["temperature"] = params.temperature
        if params.top_p is not None and not (
            source == "anthropic" and params.temperature is not None
        ):
            options["topP" if source == "gemini" else "top_p"] = params.top_p
    if not effort:
        return options
    if source == "openai":
        options["reasoning"] = {"effort": effort}
    elif source == "anthropic":
        options["output_config"] = {"effort": effort}
    elif source == "gemini":
        options["thinkingConfig"] = (
            {"thinkingBudget": _BUDGETS[effort]}
            if model.removeprefix("models/").startswith("gemini-2.5-")
            else {"thinkingLevel": effort.upper()}
        )
    elif effort in {"on", "off"}:
        options["chat_template_kwargs"] = {"enable_thinking": effort == "on"}
    else:
        options["reasoning_effort"] = effort
    return options
