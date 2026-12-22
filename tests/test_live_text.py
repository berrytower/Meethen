"""Offline provider streams. No account, workspace or external requests."""

import asyncio
import json
from collections.abc import AsyncIterator, Iterable, Iterator
from typing import Any
from unittest.mock import AsyncMock, call

import httpx
import pytest
from meethen.ai import live_text, responses
from meethen.ai.agents import minutes
from meethen.ai.agents.draft import InvalidDraft


def install_stream(monkeypatch: pytest.MonkeyPatch, events: Iterable[dict[str, Any]]) -> None:
    class Stream(httpx.AsyncByteStream):
        async def __aiter__(self) -> AsyncIterator[bytes]:
            for event in events:
                yield f"data: {json.dumps(event)}\n\n".encode()

    requests = []

    def replay(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        assert len(requests) == 1 and str(request.url) == responses.DESTINATION
        assert json.loads(request.content)["model"] == "test-model"
        return httpx.Response(200, headers={"content-type": "text/event-stream"}, stream=Stream())

    monkeypatch.setattr(
        responses,
        "DefaultAsyncHttpxClient",
        lambda **kw: httpx.AsyncClient(
            **kw, transport=httpx.MockTransport(replay), trust_env=False
        ),
    )


def delta(value: str) -> dict[str, str]:
    return {"type": "response.output_text.delta", "delta": value}


def test_partial_minutes_visible_before_provider_continues_but_citations_still_checked(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    receive = AsyncMock()

    def events() -> Iterator[dict[str, Any]]:
        yield {"type": "response.reasoning_text.delta", "delta": '{"summary":{"text":"隱藏"}}'}
        yield delta('{"summary":{"text":"僅限')
        receive.assert_awaited_once_with("summary", 0, "僅限")
        yield delta('兩店。","citations":[999]},"highlights":[],"decisions":[],')
        yield delta('"actions":[],"questions":[]}')
        assert receive.await_args_list == [
            call("summary", 0, "僅限"),
            call("summary", 0, "僅限兩店。"),
        ]
        yield {"type": "response.completed", "response": {"output": []}}

    install_stream(monkeypatch, events())
    token = live_text.sink.set(receive)
    try:
        row = minutes.Source(id="local-only", number=41, text="只同意兩店試辦。")
        with pytest.raises(InvalidDraft):
            asyncio.run(minutes.generate("synthetic", "test-model", "zh-TW", [row]))
    finally:
        live_text.sink.reset(token)


def test_permission_error_interrupts_current_fragment(monkeypatch: pytest.MonkeyPatch) -> None:
    receive = AsyncMock(side_effect=ValueError("revoked"))
    install_stream(
        monkeypatch,
        [delta('{"summary":{"text":"首句"},"decisions":[{"text":"不可再傳"}]}')],
    )
    token = live_text.sink.set(receive)
    try:
        with pytest.raises(ValueError, match="revoked"):
            asyncio.run(minutes.generate("synthetic", "test-model", "zh-TW", []))
    finally:
        live_text.sink.reset(token)
    receive.assert_awaited_once_with("summary", 0, "首句")


@pytest.mark.parametrize(
    "kind", ["response.function_call_arguments.delta", "response.refusal.delta"]
)
def test_tool_and_refusal_text_never_reach_preview(
    kind: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    receive = AsyncMock()
    install_stream(monkeypatch, [{"type": kind, "delta": '{"summary":{"text":"隱藏"}}'}])
    token = live_text.sink.set(receive)
    try:
        with pytest.raises(responses.IncompleteResponse):
            asyncio.run(minutes.generate("synthetic", "test-model", "zh-TW", []))
    finally:
        live_text.sink.reset(token)
    receive.assert_not_awaited()


async def collect(name: str, chunks: Iterable[str]) -> list[tuple[str, int, str]]:
    lines = []

    async def receive(field: str, index: int, text: str) -> None:
        lines.append((field, index, text))
        await asyncio.sleep(0)

    token = live_text.sink.set(receive)
    try:
        feed = live_text.for_response(name)
        assert feed is not None
        for chunk in chunks:
            await feed(chunk)
    finally:
        live_text.sink.reset(token)
    return lines


def test_split_escapes_send_only_complete_characters_from_answer() -> None:
    answer = '兩店"甲"與\\乙📍'
    raw = json.dumps(
        {
            "suggestion": '{"answer":"不可顯示"}',
            "citations": [1],
            "question": "不可顯示",
            "summary": {"text": "不可顯示"},
            "answer": answer,
        }
    )
    lines = asyncio.run(collect("meeting_comparison", " \n" + raw))
    assert lines == [("answer", 0, answer[:i]) for i in range(1, len(answer) + 1)]


def test_only_exact_minutes_paths_and_bounded_rows() -> None:
    raw = json.dumps(
        {
            "answer": "忽略",
            "summary": {"text": "摘要", "citations": [{"text": "忽略"}]},
            "highlights": [None, {"text": {"text": "忽略"}}, {"text": "重點"}],
            "decisions": [{"text": "決議"}, {"text": "超" * 1201}],
            "actions": [{"text": str(i)} for i in range(13)],
            "questions": [{"text": "待確認"}],
        }
    )
    assert asyncio.run(collect("meeting_minutes", [raw])) == [
        ("summary", 0, "摘要"),
        ("highlights", 2, "重點"),
        ("decisions", 0, "決議"),
        *(("actions", i, str(i)) for i in range(12)),
        ("questions", 0, "待確認"),
    ]


def test_opt_in_and_isolated_requests() -> None:
    assert live_text.sink.get() is None
    assert live_text.for_response("meeting_minutes") is None
    token = live_text.sink.set(AsyncMock())
    try:
        assert asyncio.run(
            collect("evidence_draft", ['{"draft":"核對', '原話","follow_up":"隱藏"}'])
        ) == [("answer", 0, "核對"), ("answer", 0, "核對原話")]
        assert live_text.for_response("meeting_analysis") is None
    finally:
        live_text.sink.reset(token)

    async def run() -> None:
        a, b = await asyncio.gather(
            collect("meeting_comparison", ['{"answer":"甲', '店"}']),
            collect("meeting_comparison", ['{"answer":"乙', '店"}']),
        )
        assert a == [("answer", 0, "甲"), ("answer", 0, "甲店")]
        assert b == [("answer", 0, "乙"), ("answer", 0, "乙店")]

    asyncio.run(run())


@pytest.mark.parametrize(
    "chunks",
    [
        ['{"answer":{"text":"隱藏"}}'],
        [r'{"answer":"\x', '隱藏"}'],
        ["非 JSON", '{"answer":"隱藏"}'],
        ['{"suggestion":"' + "大" * 100_000, '","answer":"隱藏"}'],
    ],
)
def test_no_raw_fallback_or_restart_after_malformed_or_large_output(chunks: list[str]) -> None:
    assert asyncio.run(collect("meeting_comparison", chunks)) == []
