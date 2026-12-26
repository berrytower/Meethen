"""Resolve one reviewed destination. Never retain credentials in a consent ticket."""

import hashlib
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from dataclasses import dataclass, replace
from functools import partial
from typing import Any, Protocol, TypedDict

from fastapi import HTTPException
from fastapi.concurrency import contextmanager_in_threadpool, run_in_threadpool

from . import draft_subscription as subscription
from . import meeting_clients
from . import workspace_catalog as catalog
from .ai import profile, responses
from .ai.assignments import MeetingTask
from .ai.budget import estimate
from .ai.generation import Target
from .ai.prompts.preferences import writing_instructions
from .client_process import Check, ClientError
from .schemas import OutputLanguage
from .subscription import RESOURCE, ChatGPTAccount, SubscriptionError


class Assistant(Protocol):
    account: ChatGPTAccount | None
    configured: bool


class WorkspaceDestination(subscription.Destination):
    revision: int
    provider: str
    host: str
    generation: str
    remote: bool
    effort: str | None
    context: int
    thinking: list[str]
    tools: bool
    parallel: bool


@dataclass(frozen=True)
class WorkspaceBinding:
    model: str
    conversation_digest: str
    generation: str
    login: subscription.Binding | None
    source: str
    provider_model: str
    instructions_tokens: int
    reasoning: str | None
    effort: str | None
    output_language: OutputLanguage
    fixed_language: bool

    @property
    def instructions_digest(self) -> str:
        """Resume an interrupted request only at the same effective effort."""
        value = self.conversation_digest + "\0" + (self.effort or "")
        return hashlib.sha256(value.encode()).hexdigest()


type Binding = WorkspaceBinding | subscription.Binding
type Destination = WorkspaceDestination | subscription.Destination


def same_conversation(previous: Binding | None, current: Binding | None) -> bool:
    """Only a new turn may change effort. Each dispatch still requires its exact binding."""
    if isinstance(previous, WorkspaceBinding) and isinstance(current, WorkspaceBinding):
        previous = replace(previous, reasoning=current.reasoning, effort=current.effort)
    return previous == current


class OutputOption(TypedDict, total=False):
    output_language: OutputLanguage
    manual: bool


def output_option(value: OutputLanguage | None, *, manual_model: str | None = None) -> OutputOption:
    """Unspecified tasks keep the live workspace preference and its revision checks."""
    result: OutputOption = {"output_language": value} if value is not None else {}
    if manual_model and manual_model.partition(":")[0] in meeting_clients.PROVIDERS:
        result["manual"] = True
    return result


def destination(
    state: Assistant,
    requested: str | None,
    reasoning: str | None = None,
    *,
    output_language: OutputLanguage | None = None,
    local_only: bool = False,
    manual: bool = False,
) -> tuple[Binding | None, Destination | None]:
    if not state.configured:
        if output_language not in (None, "ui"):
            raise HTTPException(422, "writing_preferences_unavailable")
        if local_only:
            raise HTTPException(403, "local_model_required")
        return subscription.destination(state.account, requested) if state.account else (None, None)
    settings = catalog.preferences()
    model = requested or settings["llm"]
    login = None
    if model and ":" in model:
        try:
            if manual and requested and model.partition(":")[0] in meeting_clients.PROVIDERS:
                _, option = catalog.minutes_client(model)
            else:
                option = catalog.resolve_model(model, "llm", secret=False)
        except HTTPException:
            raise SubscriptionError("Model unavailable.") from None
        generation = option["generation"]
        fields = {
            "account_id": generation,
            "email": option.get("email"),
            "model": model,
            "model_name": option["name"],
            "provider": option["provider"],
            "generation": generation,
            "remote": option["remote"],
            "host": option["host"],
        }
    else:
        # Subscription resolution itself can fetch the account's remote model list.
        if local_only:
            raise HTTPException(403, "local_model_required")
        if not state.account:
            return None, None
        login, info = subscription.destination(state.account, model or None)
        if not login or not info:
            return None, None
        model, generation = login.model, login.generation
        option = {"source": "subscription", "model": model}
        fields = {
            **info.model_dump(),
            "provider": "ChatGPT",
            "host": "api.openai.com",
            "remote": True,
            "generation": "",
        }
    try:
        binding, effort, capabilities = _bind(
            settings, model, generation, login, option, reasoning, output_language
        )
    except ValueError:
        raise SubscriptionError("Invalid model profile.") from None
    return binding, WorkspaceDestination(
        **fields, **capabilities, revision=settings["revision"], effort=effort
    )


def _writing(settings: dict[str, Any], language: OutputLanguage) -> str:
    # Keep the edition's language while still revalidating all other writing preferences.
    return writing_instructions({**settings, "ai": {**settings["ai"], "language": language}})


def _bind(
    settings: dict[str, Any],
    model: str,
    generation: str,
    login: subscription.Binding | None,
    option: dict[str, Any],
    reasoning: str | None,
    output_language: OutputLanguage | None,
) -> tuple[WorkspaceBinding, str | None, dict[str, Any]]:
    """Only bind settings which can affect this request. Never store prompt text."""
    source, provider_model = option["source"], option["model"]
    config = profile.resolve(source, provider_model, login.levels if login else None)
    fields = config.public()
    if source == "managed":
        fields["context"] = min(config.context, option["context"])
    effort = config.effort(reasoning if reasoning is not None else settings["ai"]["reasoning"])
    language = output_language or settings["ai"]["language"]
    supported = option.get("output_languages")
    if supported is not None and language not in ("ui", "auto") and language not in supported:
        raise HTTPException(422, "unsupported_output_language")
    style = _writing(settings, language)
    parts = (model, style, config.digest(), str(fields["context"]))
    digest = hashlib.sha256("\0".join(parts).encode()).hexdigest()
    binding = WorkspaceBinding(
        model,
        digest,
        generation,
        login,
        source,
        provider_model,
        estimate(style),
        reasoning,
        effort,
        language,
        output_language is not None,
    )
    return binding, effort, fields


def _settings(
    binding: WorkspaceBinding, option: dict[str, Any] | None = None
) -> tuple[str, str | None]:
    settings = catalog.preferences()
    try:
        current, effort, _ = _bind(
            settings,
            binding.model,
            binding.generation,
            binding.login,
            option or {"source": "subscription", "model": binding.model},
            binding.reasoning,
            binding.output_language if binding.fixed_language else None,
        )
    except ValueError:
        raise HTTPException(409, "preview_changed") from None
    if current != binding:
        raise HTTPException(409, "preview_changed")
    return _writing(settings, binding.output_language), effort


def _option(binding: WorkspaceBinding) -> dict[str, Any]:
    try:
        if binding.source in meeting_clients.PROVIDERS:
            _, option = catalog.minutes_client(binding.model)
        else:
            option = catalog.resolve_model(binding.model, "llm", secret=False)
    except HTTPException:
        raise HTTPException(409, "subscription_changed") from None
    if option["generation"] != binding.generation or option["source"] != binding.source:
        raise HTTPException(409, "subscription_changed")
    return option


def verify(account: ChatGPTAccount | None, binding: Binding | None) -> None:
    """Keep verifying access during streaming and local use, independent of new preferences."""
    if isinstance(binding, WorkspaceBinding):
        if not binding.login:
            _option(binding)
            return
        binding = binding.login
    if not account:
        raise HTTPException(409, "subscription_changed")
    subscription.verify(account, binding)


def revalidate(account: ChatGPTAccount | None, binding: Binding | None) -> None:
    """Recheck the destination, prompt and model profile before a follow-up request."""
    if isinstance(binding, WorkspaceBinding) and not binding.login:
        _settings(binding, _option(binding))
        return
    verify(account, binding)
    if isinstance(binding, WorkspaceBinding):
        _settings(binding)


def delegated(binding: Binding | None) -> bool:
    return isinstance(binding, WorkspaceBinding) and binding.source in meeting_clients.PROVIDERS


@asynccontextmanager
async def prepare_manual(
    account: ChatGPTAccount | None, binding: Binding | None, check: Check
) -> AsyncIterator[tuple[responses.Access | MeetingTask, str]]:
    if isinstance(binding, WorkspaceBinding) and delegated(binding):
        client, option = catalog.minutes_client(binding.model)
        if client.generation != binding.generation:
            raise HTTPException(409, "subscription_changed")
        style, _ = await run_in_threadpool(_settings, binding, option)
        deliver = partial(meeting_clients.deliver, client, binding.provider_model, check)
        try:
            yield (
                MeetingTask(client.client, binding.provider_model, style, deliver),
                binding.provider_model,
            )
        except ClientError as error:
            status = {"draft_timeout": 504, "subscription_limit": 429, "client_failed": 502}
            raise HTTPException(status.get(error.code, 409), error.code) from None
    else:
        async with prepare(account, binding) as access:
            yield access


@asynccontextmanager
async def prepare(
    account: ChatGPTAccount | None, binding: Binding | None
) -> AsyncIterator[tuple[responses.Access, str]]:
    if isinstance(binding, WorkspaceBinding):
        if not binding.login:
            await run_in_threadpool(revalidate, account, binding)
            async with contextmanager_in_threadpool(
                catalog.model_lease(binding.model, "llm")
            ) as option:
                if option["generation"] != binding.generation:
                    raise HTTPException(409, "subscription_changed")
                # A cold model load can outlast a preferences edit in another tab.
                style, effort = await run_in_threadpool(_settings, binding, option)
                yield (
                    Target(option["source"], option["url"], option["key"], style, effort),
                    option["model"],
                )
            await run_in_threadpool(catalog.record_use, binding.model)
            return
        if not account:
            raise HTTPException(409, "subscription_changed")
        token, model = await run_in_threadpool(subscription.prepare, account, binding.login)
        style, effort = await run_in_threadpool(_settings, binding)
        yield Target("subscription", RESOURCE, token, style, effort, binding.login.levels), model
        await run_in_threadpool(catalog.record_use, model)
        return
    if not account:
        raise HTTPException(409, "subscription_changed")
    yield await run_in_threadpool(subscription.prepare, account, binding)
