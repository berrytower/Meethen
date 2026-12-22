"""Normalize streaming text and function calls without exposing provider-only state."""

from __future__ import annotations

import json
from collections.abc import Awaitable, Callable
from typing import Any
from uuid import uuid4

type Message = dict[str, Any]
type Emit = Callable[[str], Awaitable[None]]


class CapacityExceeded(ValueError):
    """The provider explicitly reported an input or generation limit."""


class AssistantMessage(dict[str, Any]):
    """Keep signed continuation items in memory only, outside the JSON transcript."""

    def __init__(self, text: str, calls: list[Message], native: list[Message]) -> None:
        super().__init__(role="assistant", content=text)
        if calls:
            self["tool_calls"] = calls
        self.native = native if calls else []


def call(id: str, name: str, arguments: str) -> Message:
    return {"type": "function", "id": id, "function": {"name": name, "arguments": arguments}}


class Reply:
    def __init__(self, tools: list[Message], emit: Emit):
        self.names = {tool["function"]["name"] for tool in tools}
        self.emit = emit
        self.chunks: list[str] = []
        self.calls: dict[int, Message] = {}
        self.native: list[Message] = []
        self.size = 0

    def count(self, text: str) -> None:
        if not isinstance(text, str):
            raise ValueError("Malformed stream")
        self.size += len(text)
        if self.size > 4_000_000:
            raise ValueError("Response too large")

    async def add(self, text: str) -> None:
        self.count(text)
        if text:
            self.chunks.append(text)
            # A tool-enabled response can start with text before requesting data.
            # Only expose its text after confirming this is the answering turn.
            if not self.names:
                await self.emit(text)

    def function(self, index: int, id: str, name: str, args: str) -> None:
        if not self.names or not isinstance(index, int) or index < 0:
            raise ValueError("Unexpected tool call")
        self.count(id)
        self.count(name)
        self.count(args)
        item = self.calls.setdefault(index, call("", "", ""))
        item["id"] += id
        item["function"]["name"] += name
        item["function"]["arguments"] += args

    async def finish(self) -> Message:
        text = "".join(self.chunks)
        calls = [self.calls[k] for k in sorted(self.calls)]
        if calls:
            ids: set[str] = set()
            for item in calls:
                fn = item["function"]
                if not item["id"] or item["id"] in ids or fn["name"] not in self.names:
                    raise ValueError("Invalid function call")
                ids.add(item["id"])
                if not isinstance(json.loads(fn["arguments"]), dict):
                    raise ValueError("Invalid function arguments")
        elif not text.strip():
            raise ValueError("Empty answer")
        elif self.names:
            for chunk in self.chunks:
                await self.emit(chunk)
        return AssistantMessage(text, calls, self.native)


def history(source: str, messages: list[Message]) -> list[Message]:
    """Reconstitute native assistant/tool pairs. Keep parallel results in one turn."""
    if source not in {"anthropic", "gemini", "openai", "subscription"}:
        return messages
    result: list[Message] = []
    names: dict[str, str] = {}
    for message in messages:
        role, text = message["role"], message.get("content") or ""
        calls = message.get("tool_calls") or []
        for item in calls:
            names[item["id"]] = item["function"]["name"]
        if isinstance(message, AssistantMessage) and message.native:
            result.extend(message.native)
            continue
        if source in {"openai", "subscription"}:
            if role == "tool":
                result.append(
                    {
                        "type": "function_call_output",
                        "call_id": message["tool_call_id"],
                        "output": text,
                    }
                )
            elif text:
                result.append({"role": role, "content": text})
            for item in calls:
                result.append({"type": "function_call", "call_id": item["id"], **item["function"]})
            continue
        gemini = source == "gemini"
        field = "parts" if gemini else "content"
        if role == "tool":
            id = message["tool_call_id"]
            part = (
                {"functionResponse": {"name": names[id], "response": {"result": text}}}
                if gemini
                else {"type": "tool_result", "tool_use_id": id, "content": text}
            )
            if gemini and not id.startswith("local-"):
                part["functionResponse"]["id"] = id
            if result[-1]["role"] != "user":
                result.append({"role": "user", field: []})
            result[-1][field].append(part)
            continue
        parts: list[Message] = []
        if text:
            parts.append({"text": text} if gemini else {"type": "text", "text": text})
        for item in calls:
            fn = item["function"]
            args = json.loads(fn["arguments"])
            if gemini:
                parts.append({"functionCall": {"name": fn["name"], "args": args}})
            else:
                parts.append(
                    {"type": "tool_use", "name": fn["name"], "id": item["id"], "input": args}
                )
        result.append({"role": "model" if gemini and role == "assistant" else role, field: parts})
    return result


async def gemini_event(reply: Reply, event: Message) -> bool:
    if event.get("promptFeedback", {}).get("blockReason"):
        raise ValueError("Blocked prompt")
    (candidate,) = event["candidates"]
    finish = candidate.get("finishReason")
    if finish == "MAX_TOKENS":
        raise CapacityExceeded("Incomplete candidate")
    if finish not in (None, "STOP"):
        raise ValueError("Incomplete candidate")
    if not reply.native:
        reply.native.append({"role": "model", "parts": []})
    for part in candidate.get("content", {}).get("parts", []):
        if part.get("thought"):
            continue
        if "functionCall" in part:
            fn = part["functionCall"]
            reply.function(
                len(reply.calls),
                fn.get("id") or "local-" + uuid4().hex,
                fn["name"],
                json.dumps(fn.get("args", {})),
            )
        else:
            await reply.add(part["text"])
        # Preserve exact part order and thought signatures when returning results.
        reply.native[0]["parts"].append(part)
    return finish is not None


async def anthropic_event(reply: Reply, event: Message) -> bool:
    kind = event["type"]
    if kind == "content_block_start":
        block = event["content_block"]
        if block["type"] == "tool_use":
            args = json.dumps(block["input"]) if block.get("input") else ""
            reply.function(event["index"], block["id"], block["name"], args)
        elif block["type"] == "text":
            await reply.add(block.get("text", ""))
        elif block["type"] not in {"thinking", "redacted_thinking"}:
            raise ValueError("Unexpected content")
    elif kind == "content_block_delta":
        delta = event["delta"]
        if delta["type"] == "input_json_delta":
            reply.function(event["index"], "", "", delta["partial_json"])
        elif delta["type"] == "text_delta":
            await reply.add(delta["text"])
    elif kind == "message_delta":
        if event["delta"].get("stop_reason") in ("max_tokens", "model_context_window_exceeded"):
            raise CapacityExceeded("Incomplete message")
        if event["delta"].get("stop_reason") != ("tool_use" if reply.calls else "end_turn"):
            raise ValueError("Incomplete message")
        for item in reply.calls.values():
            if not item["function"]["arguments"]:
                item["function"]["arguments"] = "{}"
        return True
    return False


async def compatible_event(reply: Reply, event: Message) -> bool:
    (choice,) = event["choices"]
    delta, finish = choice["delta"], choice.get("finish_reason")
    if delta.get("refusal") or delta.get("function_call"):
        raise ValueError("Unexpected response")
    if delta.get("content") is not None:
        await reply.add(delta["content"])
    for item in delta.get("tool_calls") or []:
        if item.get("type") not in (None, "function"):
            raise ValueError("Unexpected tool type")
        fn = item.get("function") or {}
        reply.function(
            item["index"], item.get("id") or "", fn.get("name") or "", fn.get("arguments") or ""
        )
    if not finish:
        return False
    if finish == "length":
        raise CapacityExceeded("Incomplete response")
    if finish != ("tool_calls" if reply.calls else "stop"):
        raise ValueError("Incomplete response")
    return True
