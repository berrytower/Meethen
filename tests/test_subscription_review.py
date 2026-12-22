"""Independent checks using only synthetic grants and in-memory response streams."""

import asyncio
import json
import sqlite3
from contextlib import closing
from pathlib import Path
from typing import Any

import httpx
import pytest
from meethen.ai import responses
from meethen.config import Settings
from meethen.subscription import (
    DIRECT,
    ChatGPTAccount,
    Installation,
    Profile,
    SubscriptionError,
)


def test_existing_login_gets_one_persistent_generation_until_sign_in(tmp_path: Path) -> None:
    settings = Settings(chatgpt_home=tmp_path)
    profile = Profile(
        subject="person",
        email="person@example.test",
        access="synthetic-access",
        expires=4102444800,
        scopes=[DIRECT],
    )
    old = Installation(active="plan", profiles={"plan": profile})
    with closing(sqlite3.connect(tmp_path / "subscription.sqlite3")) as database, database:
        database.execute("CREATE TABLE installation (id INTEGER PRIMARY KEY, data TEXT NOT NULL)")
        database.execute(
            "INSERT INTO installation VALUES(1,?)", (old.model_dump_json(exclude={"generation"}),)
        )

    first, second = ChatGPTAccount(settings), ChatGPTAccount(settings)
    original = first.authorization()
    assert original and original == second.authorization()
    assert original.account_id == "plan" and original.email == profile.email
    assert profile.access not in repr(original)
    second.login("plan")
    assert first.authorization() is None
    second.cancel()
    current = first.authorization()
    assert current and current.account_id == original.account_id
    assert current.generation != original.generation
    assert current == second.authorization()


def test_invalid_profile_is_not_replaced_or_echoed(tmp_path: Path) -> None:
    path = tmp_path / "subscription.sqlite3"
    raw = '{"profiles":"synthetic-private-value"}'
    with closing(sqlite3.connect(path)) as database, database:
        database.execute("CREATE TABLE installation (id INTEGER PRIMARY KEY, data TEXT NOT NULL)")
        database.execute("INSERT INTO installation VALUES(1,?)", (raw,))
    with pytest.raises(SubscriptionError) as failure:
        ChatGPTAccount(Settings(chatgpt_home=tmp_path)).authorization()
    assert failure.value.status == 503
    assert "synthetic-private-value" not in str(failure.value)
    with closing(sqlite3.connect(path)) as database:
        assert database.execute("SELECT data FROM installation").fetchall() == [(raw,)]


@pytest.mark.parametrize(
    "fault",
    ["tool_item", "refusal", "incomplete_status", "null_output"],
)
def test_completion_cannot_rescue_a_rejected_stream(
    fault: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    events: list[dict[str, Any]] = [
        {"type": "response.output_text.delta", "delta": '{"summary":"do not apply"}'}
    ]
    final: dict[str, Any] = {"output": []}
    if fault == "tool_item":
        events.append({"type": "response.output_item.added", "item": {"type": "function_call"}})
    elif fault == "refusal":
        final["output"] = [{"type": "message", "content": [{"type": "refusal", "refusal": "no"}]}]
    elif fault == "incomplete_status":
        final["status"] = "incomplete"
    else:
        final["output"] = None
    events.append({"type": "response.completed", "response": final})
    requests = 0

    def stream(request: httpx.Request) -> httpx.Response:
        nonlocal requests
        requests += 1
        assert str(request.url) == responses.DESTINATION
        return httpx.Response(
            200,
            headers={"content-type": "text/event-stream"},
            text="".join(f"data: {json.dumps(event)}\n\n" for event in events),
        )

    monkeypatch.setattr(
        responses,
        "DefaultAsyncHttpxClient",
        lambda **kw: httpx.AsyncClient(
            **kw, transport=httpx.MockTransport(stream), trust_env=False
        ),
    )
    with pytest.raises(responses.IncompleteResponse):
        asyncio.run(
            responses.complete(
                "synthetic",
                "plan-model",
                instructions="sample",
                data="only this excerpt",
                name="example",
                schema={"type": "object"},
                timeout=1,
            )
        )
    assert requests == 1
