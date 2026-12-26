"""Synthetic provider streams only. No service, secrets or local model required."""

import asyncio
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest
from fastapi import HTTPException
from meethen import draft_subscription
from meethen.ai import generation, live_text, responses
from meethen.ai.agents import minutes


def replay(monkeypatch, callback):
    client = httpx.AsyncClient
    transport = httpx.MockTransport(callback)

    def mock(**kwargs):
        assert not kwargs["follow_redirects"]
        return client(**kwargs, transport=transport)

    monkeypatch.setattr(responses, "DefaultAsyncHttpxClient", mock)
    monkeypatch.setattr(generation, "httpx", SimpleNamespace(AsyncClient=mock))


def stream(*events):
    return httpx.Response(
        200,
        headers={"content-type": "text/event-stream"},
        text="".join("data: " + json.dumps(event) + "\n\n" for event in events),
    )


def generate(source, model="demo", effort=None):
    url = "https://api.openai.com/v1" if source == "openai" else "https://demo.invalid/v1"
    access = generation.Target(source, url, "demo-key", "STYLE", effort)
    row = minutes.Source(id="local-only", number=42, text="只同意兩店試辦。")
    return draft_subscription.guarded(minutes.generate(access, model, "zh-TW", [row]))


@pytest.mark.parametrize(
    ("source", "model", "reasoning"),
    [
        ("openai", "gpt-5", True),
        ("anthropic", "claude-sonnet-4-6", True),
        ("gemini", "gemini-2.5-flash", True),
        ("gemini", "gemini-3-flash-preview", True),
        ("vllm", "demo", False),
        ("managed", "Qwen/demo", False),
        ("compatible", "demo", False),
    ],
)
def test_native_format_stream_and_citations(monkeypatch, source, model, reasoning):
    assert generation.reasoning_capable(source, model) == reasoning
    effort = generation.effort_for(source, model, "low", ["reasoning"] if reasoning else [])
    assert effort == ("low" if reasoning else None)
    calls = []
    output = json.dumps(
        {
            "summary": {"text": "只同意兩店試辦。", "citations": [42]},
            "highlights": [],
            "decisions": [],
            "actions": [],
            "questions": [],
        }
    )

    def reply(request):
        calls.append(request)
        assert request.extensions["timeout"]["read"] is None
        assert request.extensions["timeout"]["connect"] is not None
        assert "demo-key" not in str(request.url)
        body = json.loads(request.content)
        assert b"local-only" not in request.content and b"demo-key" not in request.content
        assert "只同意兩店試辦。" in request.content.decode()
        if source == "gemini":
            assert request.url.path == "/v1/models/" + model + ":streamGenerateContent"
            assert request.headers["x-goog-api-key"] == "demo-key"
            assert body["systemInstruction"]["parts"][0]["text"].endswith("STYLE")
            config = body["generationConfig"]
            assert config["responseJsonSchema"]["properties"]["summary"]
            assert config["thinkingConfig"] == (
                {"thinkingBudget": 1024} if "2.5" in model else {"thinkingLevel": "LOW"}
            )
            return stream(
                {
                    "candidates": [
                        {
                            "content": {
                                "parts": [{"thought": True, "text": "private"}, {"text": output}]
                            },
                            "finishReason": "STOP",
                        }
                    ]
                }
            )
        assert body["model"] == model and body["stream"] is True
        if source == "anthropic":
            assert request.url.path == "/v1/messages" and request.headers["x-api-key"] == "demo-key"
            assert body["system"].endswith("STYLE")
            assert body["output_config"]["format"]["schema"]["properties"]["summary"]
            assert body["output_config"]["effort"] == "low"
            return stream(
                {
                    "type": "content_block_delta",
                    "delta": {"type": "thinking_delta", "thinking": "private"},
                },
                {"type": "content_block_delta", "delta": {"type": "text_delta", "text": output}},
                {"type": "message_delta", "delta": {"stop_reason": "end_turn"}},
                {"type": "message_stop"},
            )
        assert request.headers["Authorization"] == "Bearer demo-key"
        if source == "openai":
            assert request.url.path == "/v1/responses"
            assert body["instructions"].endswith("STYLE")
            assert body["reasoning"] == {"effort": "low"} and body["store"] is False
            assert body["text"]["format"]["strict"] is True
            return stream(
                {"type": "response.output_text.delta", "delta": output},
                {"type": "response.completed", "response": {"output": []}},
            )
        assert request.url.path == "/v1/chat/completions"
        assert body["messages"][0]["content"].endswith("STYLE")
        assert body["response_format"]["json_schema"]["strict"] is True
        assert "reasoning_effort" not in body
        return stream(
            {"choices": [{"delta": {"reasoning_content": "private", "content": output}}]},
            {"choices": [{"delta": {}, "finish_reason": "stop"}]},
        )

    replay(monkeypatch, reply)
    receive = AsyncMock()
    token = live_text.sink.set(receive)
    try:
        result = asyncio.run(generate(source, model, effort))
    finally:
        live_text.sink.reset(token)
    assert result.summary.citations == ["local-only"] and len(calls) == 1
    receive.assert_awaited_once_with("summary", 0, "只同意兩店試辦。")


@pytest.mark.parametrize(
    ("source", "event"),
    [
        ("anthropic", {"type": "message_delta", "delta": {"stop_reason": "max_tokens"}}),
        ("anthropic", {"type": "message_delta", "delta": {"stop_reason": "end_turn"}}),
        ("gemini", {"candidates": [{"finishReason": "SAFETY"}]}),
        ("compatible", {"choices": [{"delta": {"tool_calls": ["private"]}}]}),
        ("vllm", {"choices": [{"delta": {"content": "private"}}]}),
    ],
)
def test_incomplete_replies_rejected(monkeypatch, source, event):
    replay(monkeypatch, lambda request: stream(event))
    with pytest.raises(HTTPException) as exc:
        asyncio.run(generate(source))
    assert exc.value.detail == "draft_unavailable"


@pytest.mark.parametrize("status", [302, 401, 429, 500])
def test_no_redirect_retry_or_diagnostics(monkeypatch, status):
    calls = []

    def reply(request):
        calls.append(request)
        return httpx.Response(
            status, headers={"location": "https://other.invalid/"}, text="private"
        )

    replay(monkeypatch, reply)
    with pytest.raises(HTTPException) as exc:
        asyncio.run(generate("compatible"))
    assert len(calls) == 1 and "private" not in str(exc.value)
    assert exc.value.status_code == (status if status in {401, 429} else 502)


def test_expired_approval_is_rejected_before_creating_a_provider_call():
    build = AsyncMock()
    expired = SimpleNamespace(expires=0)
    active = SimpleNamespace(expires=1e12)
    with pytest.raises(HTTPException) as exc:
        asyncio.run(draft_subscription.connected(None, build, active, expired))
    assert exc.value.status_code == 410 and active.expires == 1e12
    build.assert_not_called()


def test_stream_overhead_does_not_consume_the_generated_text_limit(monkeypatch):
    def reply(request):
        # Small deltas may each carry sizeable metadata.
        event = {"choices": [{"delta": {"content": " "}}], "metadata": "x" * 100_000}
        done = {"choices": [{"delta": {"content": "{}"}, "finish_reason": "stop"}]}
        return stream(*([event] * 41), done)

    replay(monkeypatch, reply)
    with pytest.raises(HTTPException) as exc:
        asyncio.run(generate("managed"))
    # The final {} reached the schema validator rather than failing in transport.
    assert exc.value.detail == "invalid_draft"


def test_long_generation_has_no_wall_clock_deadline(monkeypatch):
    async def finish():
        loop = asyncio.get_running_loop()
        original = loop.time
        released = asyncio.Event()

        async def slow_model():
            # Advance only this event loop, then let any scheduled deadline run.
            monkeypatch.setattr(loop, "time", lambda: original() + 3600)
            loop.call_soon(released.set)
            await released.wait()
            await asyncio.sleep(0)
            return "complete"

        assert await draft_subscription.guarded(slow_model()) == "complete"

    asyncio.run(finish())


def test_stopping_a_generation_closes_the_open_provider_stream(monkeypatch):
    started, closed = asyncio.Event(), asyncio.Event()

    class Waiting(httpx.AsyncByteStream):
        async def __aiter__(self):
            started.set()
            await asyncio.Event().wait()
            yield b"unexpected"

        async def aclose(self):
            closed.set()

    replay(monkeypatch, lambda request: httpx.Response(200, stream=Waiting()))

    async def stop():
        task = asyncio.create_task(generate("managed"))
        await asyncio.wait_for(started.wait(), 2)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert closed.is_set()

    asyncio.run(stop())


TOOLS = [
    {
        "type": "function",
        "function": {
            "name": "read",
            "description": "Read a reviewed passage",
            "parameters": {
                "type": "object",
                "properties": {"n": {"type": "integer"}},
                "required": ["n"],
                "additionalProperties": False,
            },
        },
    }
]


def conversation(source, model, messages, tools, emit):
    url = (
        "https://api.openai.com/v1"
        if source in {"openai", "subscription"}
        else "https://example.invalid/v1"
    )
    token = generation.Target(source, url, "demo", "\nSTYLE", "auto")
    return asyncio.run(
        responses.chat(token, model, instructions="TASK", messages=messages, tools=tools, emit=emit)
    )


def answering(source):
    if source in {"openai", "subscription"}:
        return stream(
            {"type": "response.output_text.delta", "delta": "已"},
            {"type": "response.output_text.delta", "delta": "確認"},
            {"type": "response.completed", "response": {"output": []}},
        )
    if source == "anthropic":
        return stream(
            {
                "type": "content_block_delta",
                "delta": {"type": "thinking_delta", "thinking": "secret"},
            },
            {"type": "content_block_delta", "delta": {"type": "text_delta", "text": "已"}},
            {"type": "content_block_delta", "delta": {"type": "text_delta", "text": "確認"}},
            {"type": "message_delta", "delta": {"stop_reason": "end_turn"}},
            {"type": "message_stop"},
        )
    if source == "gemini":
        return stream(
            {
                "candidates": [
                    {"content": {"parts": [{"thought": True, "text": "secret"}, {"text": "已"}]}}
                ]
            },
            {"candidates": [{"content": {"parts": [{"text": "確認"}]}, "finishReason": "STOP"}]},
        )
    return stream(
        {"choices": [{"delta": {"reasoning_content": "secret", "content": "已"}}]},
        {"choices": [{"delta": {"content": "確認"}, "finish_reason": "stop"}]},
    )


@pytest.mark.parametrize(
    "source", ["compatible", "managed", "vllm", "openai", "subscription", "anthropic", "gemini"]
)
def test_basic_dialogue_never_sends_tools_schema_or_reasoning(monkeypatch, source):
    def callback(request):
        body = json.loads(request.content)
        assert "TASK\nSTYLE" in request.content.decode().replace("\\n", "\n")
        assert "tools" not in body and "response_format" not in body
        assert "reasoning" not in body and "reasoning_effort" not in body
        assert "output_config" not in body and not body.get("generationConfig")
        return answering(source)

    replay(monkeypatch, callback)
    emit = AsyncMock()
    result = conversation(source, "demo", [{"role": "user", "content": "請核對"}], [], emit)
    assert result == {"role": "assistant", "content": "已確認"}
    assert [arg.args[0] for arg in emit.await_args_list] == ["已", "確認"]


def calling(source, namespace="meethen"):
    if source in {"openai", "subscription"}:
        fn = {
            "type": "function_call",
            **({"namespace": namespace} if source == "subscription" else {}),
            "status": "completed",
            "name": "read",
            "arguments": '{"n":1}',
            "call_id": "c1",
            "id": "fc1",
        }
        return stream(
            {"type": "response.function_call_arguments.delta", "delta": '{"n":1}'},
            {"type": "response.output_item.done", "item": fn},
            {
                "type": "response.completed",
                "response": {
                    "output": [
                        {
                            "type": "reasoning",
                            "id": "rs1",
                            "summary": [],
                            "encrypted_content": "signature",
                        },
                        fn,
                    ]
                },
            },
        )
    if source == "anthropic":
        return stream(
            {
                "type": "content_block_start",
                "index": 0,
                "content_block": {"type": "tool_use", "id": "c1", "name": "read", "input": {}},
            },
            {
                "type": "content_block_delta",
                "index": 0,
                "delta": {"type": "input_json_delta", "partial_json": '{"n":'},
            },
            {
                "type": "content_block_delta",
                "index": 0,
                "delta": {"type": "input_json_delta", "partial_json": "1}"},
            },
            {"type": "content_block_stop", "index": 0},
            {"type": "message_delta", "delta": {"stop_reason": "tool_use"}},
            {"type": "message_stop"},
        )
    if source == "gemini":
        return stream(
            {
                "candidates": [
                    {
                        "content": {
                            "parts": [
                                {
                                    "functionCall": {"name": "read", "args": {"n": 1}},
                                    "thoughtSignature": "signature",
                                }
                            ]
                        },
                        "finishReason": "STOP",
                    }
                ]
            }
        )
    return stream(
        {
            "choices": [
                {
                    "delta": {
                        "content": "looking",
                        "tool_calls": [
                            {
                                "index": 0,
                                "id": "c1",
                                "type": "function",
                                "function": {"name": "read", "arguments": '{"n":'},
                            }
                        ],
                    }
                }
            ]
        },
        {
            "choices": [
                {
                    "delta": {"tool_calls": [{"index": 0, "function": {"arguments": "1}"}}]},
                    "finish_reason": "tool_calls",
                }
            ]
        },
    )


@pytest.mark.parametrize(
    ("source", "model"),
    [
        ("openai", "gpt-5"),
        ("subscription", "gpt-5"),
        ("anthropic", "claude-sonnet-4-6"),
        ("gemini", "gemini-3-pro-preview"),
        ("compatible", "local"),
    ],
)
def test_native_calls_keep_provider_continuations_out_of_transcript(
    monkeypatch, tmp_path, source, model
):
    if source == "compatible":
        from meethen.ai.prompts import files

        path = tmp_path / "test.yaml"
        path.write_text("- {sources: [compatible], models: [local], tools: true}", encoding="utf-8")
        monkeypatch.setattr(files, "PROFILES", path)
    requests = []

    def callback(request):
        body = json.loads(request.content)
        requests.append(body)
        if len(requests) == 1:
            assert body["tools"]
            return calling(source)
        if source in {"openai", "subscription"}:
            assert body["store"] is False and body["parallel_tool_calls"] is True
            tool = body["tools"][0]
            if source == "subscription":
                assert tool["type"] == "namespace" and tool["name"] == "meethen"
                assert body["input"][2]["namespace"] == "meethen"
                tool = tool["tools"][0]
            assert tool["name"] == "read"
            assert body["input"][1]["encrypted_content"] == "signature"
            assert body["input"][-1] == {
                "type": "function_call_output",
                "call_id": "c1",
                "output": "reviewed",
            }
        elif source == "anthropic":
            assert body["tools"][0]["input_schema"] == TOOLS[0]["function"]["parameters"]
            assert body["messages"][-2]["content"][0]["input"] == {"n": 1}
            assert body["messages"][-1]["content"] == [
                {"type": "tool_result", "tool_use_id": "c1", "content": "reviewed"}
            ]
        elif source == "gemini":
            assert body["tools"][0]["functionDeclarations"][0]["name"] == "read"
            assert body["contents"][-2]["parts"][0]["thoughtSignature"] == "signature"
            assert body["contents"][-1]["parts"] == [
                {"functionResponse": {"name": "read", "response": {"result": "reviewed"}}}
            ]
        else:
            assert body["tools"] == TOOLS and body["parallel_tool_calls"] is False
            assert body["messages"][-1] == {
                "role": "tool",
                "tool_call_id": "c1",
                "content": "reviewed",
            }
        return answering(source)

    replay(monkeypatch, callback)
    emit = AsyncMock()
    messages = [{"role": "user", "content": "請核對"}]
    msg = conversation(source, model, messages, TOOLS, emit)
    assert "signature" not in json.dumps(msg)
    emit.assert_not_awaited()
    (call,) = msg["tool_calls"]
    assert json.loads(call["function"]["arguments"]) == {"n": 1}
    messages.extend([msg, {"role": "tool", "tool_call_id": call["id"], "content": "reviewed"}])
    result = conversation(source, model, messages, TOOLS, emit)
    assert result == {"role": "assistant", "content": "已確認"}
    assert [arg.args[0] for arg in emit.await_args_list] == ["已", "確認"]
    assert len(requests) == 2


def test_subscription_rejects_calls_outside_the_approved_namespace(monkeypatch):
    replay(monkeypatch, lambda request: calling("subscription", "unrelated"))
    with pytest.raises(responses.IncompleteResponse, match="Unexpected tool namespace"):
        conversation(
            "subscription", "gpt-5", [{"role": "user", "content": "review"}], TOOLS, AsyncMock()
        )


def test_unknown_model_cannot_enable_tools_without_profile(monkeypatch):
    replay(monkeypatch, lambda request: pytest.fail("Unexpected provider call"))
    with pytest.raises(responses.IncompleteResponse):
        conversation("compatible", "unknown", [], TOOLS, AsyncMock())
