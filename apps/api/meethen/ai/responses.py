"""One cancelable request per call. Only explicit chat tools, no retries or redirects."""

from __future__ import annotations

from typing import Any

import httpx
from openai import APIError, AsyncOpenAI, DefaultAsyncHttpxClient

from ..subscription import RESOURCE
from . import chat as dialogue
from . import generation, live_text, profile

type Access = str | generation.Target

DESTINATION = RESOURCE + "/responses"
_NAMESPACE = "meethen"


class IncompleteResponse(RuntimeError):
    """Do not treat a partial stream, tool result or refusal as a completed task."""


def _check_item(item: Any, *, final: bool) -> None:
    kind = getattr(item, "type", None)
    if kind == "reasoning":
        return
    if kind != "message" or getattr(item, "role", "assistant") != "assistant":
        raise IncompleteResponse("Unexpected non-text output.")
    if final and getattr(item, "status", None) not in (None, "completed"):
        raise IncompleteResponse("Unfinished message.")
    parts = getattr(item, "content", None)
    if not isinstance(parts, list) or (final and not parts):
        raise IncompleteResponse("Missing message content.")
    for part in parts:
        if getattr(part, "type", None) != "output_text" or not isinstance(
            getattr(part, "text", None), str
        ):
            raise IncompleteResponse("Unexpected message content.")


async def _completed(response: Any, reply: dialogue.Reply, expects_call: bool) -> dialogue.Message:
    output = getattr(response, "output", None)
    if (
        not isinstance(output, list)
        or getattr(response, "status", None) not in (None, "completed")
        or getattr(response, "error", None)
        or getattr(response, "incomplete_details", None)
    ):
        raise IncompleteResponse("Invalid completion.")
    for index, item in enumerate(output):
        if getattr(item, "type", None) == "function_call" and reply.names:
            if getattr(item, "status", None) not in (None, "completed"):
                raise IncompleteResponse("Unfinished call.")
            reply.function(index, item.call_id, item.name, item.arguments)
        else:
            _check_item(item, final=True)
    if expects_call and not reply.calls:
        raise IncompleteResponse("Missing call.")
    if reply.calls:
        # Stateless reasoning models need the signed reasoning items in the
        # next request. Keep them off the user-visible transcript.
        reply.native = [item.model_dump(mode="json", exclude_none=True) for item in output]
    # Some streams only expose deltas. Nonempty final output must agree with them.
    text = response.output_text if output else "".join(reply.chunks)
    if (not text and not reply.calls) or (reply.chunks and text != "".join(reply.chunks)):
        raise IncompleteResponse("Missing or inconsistent completion.")
    if text and not reply.chunks:
        await reply.add(text)
    return await reply.finish()


async def chat(
    token: Access,
    model: str,
    *,
    instructions: str,
    messages: list[dialogue.Message],
    tools: list[dialogue.Message],
    emit: dialogue.Emit,
) -> dialogue.Message:
    source = token.source if isinstance(token, generation.Target) else "subscription"
    levels = token.levels if isinstance(token, generation.Target) else None
    config = profile.resolve(source, model, levels)
    if tools and not config.tools:
        raise IncompleteResponse("Tools unavailable for this model.")
    limits = httpx.Timeout(120, read=None)
    if isinstance(token, generation.Target):
        instructions += token.instructions
        if source not in {"openai", "subscription"}:
            return await generation.stream(
                token, model, instructions, messages, tools, emit, limits
            )
    options: dict[str, Any] = {"input": dialogue.history(source, messages)}
    if tools:
        functions = [{"type": "function", "strict": False, **tool["function"]} for tool in tools]
        # Sign in with ChatGPT only accepts grouped function definitions here.
        options["tools"] = (
            [
                {
                    "type": "namespace",
                    "name": _NAMESPACE,
                    "description": "Work with the meeting evidence approved for this task.",
                    "tools": functions,
                }
            ]
            if source == "subscription"
            else functions
        )
        options["parallel_tool_calls"] = config.parallel
        if config.thinking:
            options["include"] = ["reasoning.encrypted_content"]
    try:
        return await _responses(
            token, model, instructions, dialogue.Reply(tools, emit), options, limits
        )
    except APIError as exc:
        if exc.code == "context_length_exceeded":
            raise dialogue.CapacityExceeded("Context length exceeded") from exc
        raise


async def complete(
    token: Access,
    model: str,
    *,
    instructions: str,
    data: str,
    name: str,
    schema: dict[str, Any],
    timeout: float | None = None,
) -> str:
    # Interactive drafts wait for the model, including a silent prefill. Connection
    # setup and sending still have bounds. Background jobs supply their own limits.
    limits = httpx.Timeout(120, read=None) if timeout is None else timeout
    if isinstance(token, generation.Target):
        instructions += token.instructions
        if token.source not in {"openai", "subscription"}:
            return await generation.complete(token, model, instructions, data, name, schema, limits)
    preview = live_text.for_response(name)

    async def emit(text: str) -> None:
        if preview is not None:
            await preview(text)

    options = {
        "input": [{"role": "user", "content": data}],
        "text": {"format": {"type": "json_schema", "name": name, "schema": schema, "strict": True}},
    }
    result = await _responses(token, model, instructions, dialogue.Reply([], emit), options, limits)
    return str(result["content"])


async def audio(token: Access, body: dict[str, Any]) -> str:
    """One inline comparison on the selected audio-capable connection only."""

    async def discard(delta: str) -> None:
        pass

    if (
        not isinstance(token, generation.Target)
        or not profile.resolve(token.source, body["model"]).audio
    ):
        raise IncompleteResponse("Audio input unavailable.")
    if token.source in {"compatible", "vllm"}:
        text, clip = body["input"][0]["content"]
        encoded = clip["audio_url"].split(",", 1)[1]
        parts = [
            {"type": "text", "text": text["text"]},
            {"type": "input_audio", "input_audio": {"data": encoded, "format": "wav"}},
        ]
        spec = body["text"]["format"]
        reply = await generation.stream(
            token,
            body["model"],
            body["instructions"],
            [{"role": "user", "content": parts}],
            [],
            discard,
            120,
            spec["name"],
            spec["schema"],
        )
        return str(reply["content"])
    message = await _responses(
        token,
        body["model"],
        body["instructions"],
        dialogue.Reply([], discard),
        {"input": body["input"], "text": body["text"]},
        120,
    )
    return str(message["content"])


async def _responses(
    token: Access,
    model: str,
    instructions: str,
    reply: dialogue.Reply,
    options: dict[str, Any],
    limits: float | httpx.Timeout,
) -> dialogue.Message:
    subscription = isinstance(token, str) or token.source == "subscription"
    if isinstance(token, generation.Target):
        if token.url.rstrip("/") != RESOURCE or token.source not in {"openai", "subscription"}:
            raise IncompleteResponse("Unexpected Responses destination.")
        options.update(profile.inference(token.source, model, token.effort, token.levels))
        token = token.key

    # The SDK also supports unrelated Platform project/custom headers from the
    # environment. Keep the grant and the reviewed destination authoritative.
    async def subscription_headers(request: httpx.Request) -> None:
        if str(request.url) != DESTINATION or request.method != "POST":
            raise IncompleteResponse("Unexpected ChatGPT destination.")
        for key in list(request.headers):
            if key not in {
                "accept",
                "content-type",
                "content-length",
                "accept-encoding",
                "user-agent",
            }:
                del request.headers[key]
        request.headers["Host"] = request.url.host
        request.headers["Authorization"] = f"Bearer {token}"

    async with (
        AsyncOpenAI(
            api_key=token,
            base_url=RESOURCE,
            max_retries=0,
            timeout=limits,
            http_client=DefaultAsyncHttpxClient(
                follow_redirects=False, event_hooks={"request": [subscription_headers]}
            ),
        ) as client,
        await client.responses.create(
            model=model,
            instructions=instructions,
            store=False,
            stream=True,
            **options,
        ) as events,
    ):
        expects_call = False
        unfinished = False
        async for event in events:
            if event.type in {"response.output_item.added", "response.output_item.done"}:
                item = getattr(event, "item", None)
                if getattr(item, "type", None) == "function_call" and reply.names:
                    expects_call = True
                elif (
                    event.type == "response.output_item.done"
                    and getattr(item, "status", None) == "incomplete"
                ):
                    # Wait for the terminal event to distinguish a token limit from a refusal.
                    _check_item(item, final=False)
                    unfinished = True
                else:
                    _check_item(item, final=event.type == "response.output_item.done")
            elif event.type in {
                "response.function_call_arguments.delta",
                "response.function_call_arguments.done",
            }:
                if not reply.names:
                    raise IncompleteResponse("Unexpected function call.")
                expects_call = True
            elif event.type == "response.output_text.delta":
                if not isinstance(event.delta, str):
                    raise IncompleteResponse("Invalid text fragment.")
                await reply.add(event.delta)
            elif event.type == "response.completed":
                if unfinished:
                    raise IncompleteResponse("Unfinished message.")
                if subscription and any(
                    getattr(item, "type", None) == "function_call"
                    and getattr(item, "namespace", None) != _NAMESPACE
                    for item in event.response.output or []
                ):
                    raise IncompleteResponse("Unexpected tool namespace.")
                return await _completed(event.response, reply, expects_call)
            elif event.type == "response.failed":
                code = str(event.response.error.code) if event.response.error else "unknown"
                if code == "context_length_exceeded":
                    raise dialogue.CapacityExceeded("Context length exceeded")
                if code == "subscription_sharing_usage_limit_exceeded":
                    raise IncompleteResponse("ChatGPT plan usage_limit_exceeded.")
                raise IncompleteResponse("ChatGPT analysis failed. Check your ChatGPT plan.")
            elif event.type in {
                "error",
                "response.incomplete",
                "response.refusal.done",
                "response.refusal.delta",
            }:
                details = getattr(getattr(event, "response", None), "incomplete_details", None)
                if (
                    event.type == "response.incomplete"
                    and getattr(details, "reason", None) == "max_output_tokens"
                ) or (
                    event.type == "error"
                    and getattr(event, "code", None) == "context_length_exceeded"
                ):
                    raise dialogue.CapacityExceeded("Generation capacity exceeded")
                raise IncompleteResponse("ChatGPT returned an incomplete or failed response.")
    raise IncompleteResponse("ChatGPT response stream ended before completion.")
