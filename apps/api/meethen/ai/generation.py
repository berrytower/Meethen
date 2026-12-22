"""Single-request streaming adapters for explicitly selected workspace connections."""

import json
from collections.abc import AsyncIterator
from dataclasses import dataclass, field
from typing import Any
from urllib.parse import quote

import httpx

from . import chat, live_text, profile


@dataclass(frozen=True)
class Target:
    source: str
    url: str = field(repr=False)
    key: str = field(repr=False)
    instructions: str = field(repr=False)
    effort: str | None
    levels: tuple[str, ...] | None = None


def reasoning_capable(source: str, model: str) -> bool:
    return bool(profile.resolve(source, model).thinking)


def effort_for(source: str, model: str, requested: str, capabilities: list[str]) -> str | None:
    if "reasoning" not in capabilities:
        return None
    return profile.resolve(source, model).effort(requested)


def _request(
    target: Target,
    model: str,
    instructions: str,
    messages: list[chat.Message],
    tools: list[chat.Message],
    name: str | None,
    schema: dict[str, Any] | None,
) -> tuple[str, dict[str, str], dict[str, Any]]:
    source, key = target.source, target.key
    params = profile.inference(source, model, target.effort)
    history = chat.history(source, messages)
    parallel = profile.resolve(source, model).parallel
    functions = [tool["function"] for tool in tools]
    body: dict[str, Any] = {"model": model, "stream": True, **params}
    if source == "anthropic":
        body.update(system=instructions, messages=history)
        body.setdefault("max_tokens", 16384)
        if schema is not None:
            body.setdefault("output_config", {})["format"] = {
                "type": "json_schema",
                "schema": schema,
            }
        if functions:
            body["tools"] = [
                {
                    "name": fn["name"],
                    "description": fn["description"],
                    "input_schema": fn["parameters"],
                }
                for fn in functions
            ]
            if not parallel:
                body["tool_choice"] = {"type": "auto", "disable_parallel_tool_use": True}
        return "/messages", {"x-api-key": key, "anthropic-version": "2023-06-01"}, body
    if source == "gemini":
        model = model.removeprefix("models/")
        if schema is not None:
            params.update(responseMimeType="application/json", responseJsonSchema=schema)
        body = {
            "systemInstruction": {"parts": [{"text": instructions}]},
            "contents": history,
            "generationConfig": params,
        }
        if functions:
            body["tools"] = [
                {
                    "functionDeclarations": [
                        {
                            "name": fn["name"],
                            "description": fn["description"],
                            "parametersJsonSchema": fn["parameters"],
                        }
                        for fn in functions
                    ]
                }
            ]
        path = f"/models/{quote(model, safe='')}:streamGenerateContent?alt=sse"
        return path, {"x-goog-api-key": key}, body
    if source not in {"compatible", "vllm", "managed"}:
        raise ValueError("Unknown provider")
    body["messages"] = [{"role": "system", "content": instructions}, *history]
    if schema is not None:
        body["response_format"] = {
            "type": "json_schema",
            "json_schema": {"name": name, "schema": schema, "strict": True},
        }
    if tools:
        body["tools"] = tools
        if not parallel:
            body["parallel_tool_calls"] = False
    return "/chat/completions", {"Authorization": f"Bearer {key}"} if key else {}, body


async def _events(response: httpx.Response) -> AsyncIterator[dict[str, Any]]:
    lines: list[str] = []
    size = 0
    async for line in response.aiter_lines():
        # Bound an unfinished SSE event, not the accumulated wire overhead of a long stream.
        size = size + len(line) if line else 0
        if size > 4_000_000:
            raise ValueError("Event too large")
        if line.startswith("data:"):
            lines.append(line[5:].lstrip())
        if line or not lines:
            continue
        raw = "\n".join(lines)
        lines.clear()
        if raw == "[DONE]":
            return
        event = json.loads(raw)
        if not isinstance(event, dict):
            raise ValueError("Invalid event")
        if "error" in event:
            error = event["error"]
            if isinstance(error, dict) and error.get("code") == "context_length_exceeded":
                raise chat.CapacityExceeded("Context length exceeded")
            raise ValueError("Invalid event")
        yield event


async def stream(
    target: Target,
    model: str,
    instructions: str,
    messages: list[chat.Message],
    tools: list[chat.Message],
    emit: chat.Emit,
    timeout: float | httpx.Timeout,
    name: str | None = None,
    schema: dict[str, Any] | None = None,
) -> chat.Message:
    path, headers, body = _request(target, model, instructions, messages, tools, name, schema)
    parse = {"anthropic": chat.anthropic_event, "gemini": chat.gemini_event}.get(
        target.source, chat.compatible_event
    )
    reply = chat.Reply(tools, emit)
    async with (
        httpx.AsyncClient(timeout=timeout, follow_redirects=False, trust_env=False) as client,
        client.stream(
            "POST", target.url.rstrip("/") + path, headers=headers, json=body
        ) as response,
    ):
        if response.status_code == 400:
            # Only a structured context error warrants resubmitting smaller inputs.
            error_body = bytearray()
            async for chunk in response.aiter_bytes():
                if len(error_body) + len(chunk) > 65536:
                    break
                error_body.extend(chunk)
            else:
                try:
                    code = json.loads(error_body)["error"]["code"]
                except (KeyError, TypeError, ValueError):
                    code = None
                if code == "context_length_exceeded":
                    raise chat.CapacityExceeded("Context length exceeded")
        response.raise_for_status()
        finished = False
        async for event in _events(response):
            if finished:
                if event.get("type") == "message_stop":
                    return await reply.finish()
                if event.get("type") == "ping":
                    continue
                raise ValueError("Unexpected trailing event")
            try:
                finished = await parse(reply, event)
            except (TypeError, KeyError, AttributeError):
                raise ValueError("Malformed stream") from None
            if finished and target.source != "anthropic":
                return await reply.finish()
    raise ValueError("Response ended before completion")


async def complete(
    target: Target,
    model: str,
    instructions: str,
    data: str,
    name: str,
    schema: dict[str, Any],
    timeout: float | httpx.Timeout,
) -> str:
    preview = live_text.for_response(name)

    async def emit(text: str) -> None:
        if preview:
            await preview(text)

    message = await stream(
        target,
        model,
        instructions,
        [{"role": "user", "content": data}],
        [],
        emit,
        timeout,
        name,
        schema,
    )
    return str(message["content"])
