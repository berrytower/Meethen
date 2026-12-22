"""Boundaries with a fake provider only. No model client starts here."""

from unittest.mock import Mock

import pytest
from meethen.ai.transcript_tools import ToolRejected, TranscriptTools
from meethen.inference import VLLMMeetingAgent
from meethen.worker import public_failure


@pytest.mark.parametrize(
    "name,raw",
    [
        ("search_transcript", '{"query":"A","max_results":13}'),
        ("search_transcript", '{"query":"A","max_results":true}'),
        ("search_transcript", '{"query":"A","max_results":1,"query":"B"}'),
        ("search_transcript", '{"query":"   ","max_results":1}'),
        ("list_speakers", '{"url":"not allowed"}'),
        ("list_sections", "[" * 3000),
        ("list_sections", " " * 4097),
        ("get_transcript_window", '{"start_ms":2,"end_ms":1}'),
        ("get_transcript_window", '{"start_ms":0,"end_ms":86400001}'),
        ("unknown_tool", "{}"),
    ],
)
def test_tool_boundaries(name, raw):
    tools = TranscriptTools([], [])
    with pytest.raises(ToolRejected) as raised:
        tools.dispatch(name, raw)
    assert public_failure(raised.value)[0] == "invalid_tool"
    assert raw not in str(raised.value)


@pytest.mark.parametrize("failure", [TimeoutError, ToolRejected])
def test_no_retry_on_timeout_or_over_budget(failure):
    agent = object.__new__(VLLMMeetingAgent)
    agent.settings = Mock(agent_max_rounds=5, agent_model="stub")
    agent.client = Mock()
    create = agent.client.chat.completions.create
    if failure is TimeoutError:
        create.side_effect = TimeoutError("fixture")
    else:
        create.return_value.choices = [Mock(message=Mock(tool_calls=[Mock()] * 9))]
    with pytest.raises(failure) as raised:
        agent.analyze([], [])
    assert create.call_count == 1
    assert public_failure(raised.value)[0] == (
        "provider_timeout" if failure is TimeoutError else "invalid_tool"
    )
