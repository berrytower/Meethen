"""The optional app-server tests never start a real installation or use real credentials."""

import asyncio
import io
import json
from contextlib import AsyncExitStack, asynccontextmanager
from unittest.mock import AsyncMock, Mock

import pytest
from meethen import codex_audio as codex
from meethen import codex_transport as wire
from meethen.ai.agents import audio_review as audio

ACCOUNT = {"type": "chatgpt", "email": "synthetic@example.test"}
MODEL = {"id": "voice", "inputModalities": ["audio", "text"]}
OK = {"number": 1, "verdict": "match", "quote": "", "replacement": ""}
PACKET = [(audio.Passage("private-id", 1, 0, 100, "yes"), bytes(3200))]


@pytest.fixture
def fake(monkeypatch, tmp_path):
    app = tmp_path / "codex"
    app.write_bytes(b"test")
    monkeypatch.setattr(wire, "executables", lambda: [app])
    server = AsyncMock()

    @asynccontextmanager
    async def open_app(path):
        assert path == app
        yield server

    async def rpc(method, **kw):
        if method == "account/read":
            return {"account": ACCOUNT}
        assert method == "model/list"
        return {"data": [{"id": "text"}, MODEL]}

    server.rpc.side_effect = rpc
    server.thread.return_value = "thread"
    server.turn.return_value = json.dumps({"results": [OK]})
    monkeypatch.setattr(wire, "connect", open_app)
    return server


def test_no_installation_or_login(monkeypatch):
    monkeypatch.setattr(wire, "executables", lambda: [])
    assert asyncio.run(codex.discover()).status == "codex_missing"


def test_reuse_process_for_fresh_threads(fake):
    async def run():
        info = await codex.discover()
        assert info.status == "ready" and [m.model for m in info.models] == ["voice"]
        assert "@" not in info.models[0].model_dump_json()
        async with AsyncExitStack() as stack:
            app = codex.Listener(info.models[0], stack)
            check = AsyncMock()
            for _ in range(2):
                answer = await app.compare(PACKET, check)
                assert json.loads(answer[0])["verdict"] == "match"
            assert fake.thread.await_count == fake.turn.await_count == check.await_count == 2
            assert sum(c.args[0] == "model/list" for c in fake.rpc.await_args_list) == 2
            parts = fake.turn.await_args.args[1]
            assert [p["type"] for p in parts] == ["text", "audio"]
            assert json.loads(parts[0]["text"]) == {"number": 1, "transcript": "yes"}
            assert "private-id" not in str(parts)
            assert parts[1]["url"].startswith("data:audio/wav;base64,")

    asyncio.run(run())


@pytest.mark.parametrize(
    "account", [None, {"type": "apiKey"}, {**ACCOUNT, "email": "changed@example.test"}]
)
def test_changed_account_never_receives_audio(fake, account):
    async def run():
        info = await codex.discover()
        fake.rpc.side_effect = None
        fake.rpc.return_value = {"account": account}
        async with AsyncExitStack() as stack:
            with pytest.raises(codex.Unavailable):
                await codex.Listener(info.models[0], stack).compare(PACKET, AsyncMock())
        fake.thread.assert_not_awaited()
        fake.turn.assert_not_awaited()

    asyncio.run(run())


def test_changed_source_after_open_never_sent(fake):
    async def run():
        choice = (await codex.discover()).models[0]
        async with AsyncExitStack() as stack:
            with pytest.raises(codex.Unavailable, match="source_changed"):
                await codex.Listener(choice, stack).compare(
                    PACKET, AsyncMock(side_effect=codex.Unavailable("source_changed"))
                )
        fake.turn.assert_not_awaited()

    asyncio.run(run())


def test_results_must_cover_each_number_exactly_once():
    extra = {**OK, "number": 2, "verdict": "unclear"}
    assert (
        json.loads(audio.batch_output(json.dumps({"results": [extra, OK]}), 2)[0])["verdict"]
        == "match"
    )
    for rows in ([OK, OK], [OK], [OK, extra, extra], [OK, {**extra, "number": 3}]):
        with pytest.raises(ValueError):
            audio.batch_output(json.dumps({"results": rows}), 2)


@pytest.mark.parametrize("persistent", [True, False])
def test_protocol_binds_ephemeral_thread_and_disallows_tool_calls(persistent):
    server = wire.Server(Mock(), "empty")
    server.rpc = AsyncMock(
        return_value=dict(
            thread={"id": "id", "ephemeral": not persistent, "path": None},
            model="voice",
            modelProvider="openai",
        )
    )
    if persistent:
        with pytest.raises(codex.Unavailable):
            asyncio.run(server.thread("voice", "listen"))
    else:
        assert asyncio.run(server.thread("voice", "listen")) == "id"
    settings = server.rpc.await_args.kwargs
    assert settings["ephemeral"] and settings["sandbox"] == "read-only"
    assert 'history.persistence="none"' in wire._SETTINGS
    server.rpc.return_value = {"turn": {"id": "turn"}}
    server._event = AsyncMock(
        return_value={
            "method": "item/started",
            "params": {"threadId": "id", "item": {"type": "mcpToolCall"}},
        }
    )
    with pytest.raises(codex.Unavailable):
        asyncio.run(server.turn("id", [], {}, None))


def test_cancel_or_closed_pipe_cleans_up_child(monkeypatch):
    child = Mock(stdin=io.BytesIO(), stdout=io.BytesIO(), poll=Mock(return_value=None))
    create = Mock(return_value=child)
    monkeypatch.setattr(wire.subprocess, "Popen", create)
    monkeypatch.setenv("OPENAI_API_KEY", "test-key")

    async def run():
        async with wire.connect(wire.Path("codex")):
            pytest.fail("closed pipe")

    with pytest.raises(codex.Unavailable):
        asyncio.run(run())
    child.kill.assert_called_once()
    child.wait.assert_called_once()
    assert "OPENAI_API_KEY" not in create.call_args.kwargs["env"]
    assert child.stdin.closed and child.stdout.closed
    assert not wire.Path(create.call_args.kwargs["cwd"]).exists()


def test_account_switch_during_source_check_stops_before_turn(fake):
    async def change_login():
        fake.rpc.side_effect = None
        fake.rpc.return_value = {"account": {**ACCOUNT, "email": "other@example.test"}}

    async def run():
        choice = (await codex.discover()).models[0]
        async with AsyncExitStack() as stack:
            with pytest.raises(codex.Unavailable, match="codex_changed"):
                await codex.Listener(choice, stack).compare(PACKET, change_login)
            fake.turn.assert_not_awaited()

    asyncio.run(run())


def test_failed_cleanup_does_not_mask_cancellation_or_valid_results(fake, monkeypatch):
    @asynccontextmanager
    async def broken_close(path):
        yield fake
        raise PermissionError("cleanup denied")

    async def run():
        choice = (await codex.discover()).models[0]
        monkeypatch.setattr(wire, "connect", broken_close)
        async with AsyncExitStack() as stack:
            assert await codex.Listener(choice, stack).compare(PACKET, AsyncMock())
        async with AsyncExitStack() as stack:
            with pytest.raises(asyncio.CancelledError):
                await codex.Listener(choice, stack).compare(
                    PACKET, AsyncMock(side_effect=asyncio.CancelledError())
                )

    asyncio.run(run())


def test_cancel_releases_blocked_writer():
    import threading

    started, released = threading.Event(), threading.Event()
    child = Mock()

    def block(data):
        started.set()
        released.wait(timeout=3)

    child.stdin.write.side_effect = block
    child.kill.side_effect = released.set

    async def run():
        pending = asyncio.create_task(wire.Server(child, "empty")._send({"id": 1}))
        assert await asyncio.to_thread(started.wait, 2)
        pending.cancel()
        with pytest.raises(asyncio.CancelledError):
            await pending
        assert released.is_set()

    asyncio.run(run())
