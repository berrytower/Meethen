from __future__ import annotations

from email.parser import BytesParser
from email.policy import default
from pathlib import Path

import httpx
from meethen.ai.evidence import validate_agent_evidence
from meethen.config import Settings
from meethen.inference import TranscriptTools, VLLMASRClient
from meethen.schemas import AgentAnalysis
from pytest import MonkeyPatch


def test_asr_upload_encodes_file_and_repeated_timestamp_fields(
    tmp_path: Path, monkeypatch: MonkeyPatch
) -> None:
    audio = tmp_path / "sample.wav"
    audio.write_bytes(b"synthetic-wave")
    client_type = httpx.Client

    def handle(request: httpx.Request) -> httpx.Response:
        mime = BytesParser(policy=default).parsebytes(
            f"Content-Type: {request.headers['content-type']}\r\n\r\n".encode() + request.read()
        )
        fields: dict[str, list[bytes]] = {}
        for part in mime.iter_parts():
            fields.setdefault(part.get_param("name", header="content-disposition"), []).append(
                part.get_payload(decode=True)
            )
        assert request.url.path == "/v1/audio/transcriptions"
        assert fields["timestamp_granularities[]"] == [b"segment", b"word"]
        assert fields["file"] == [b"synthetic-wave"]
        assert fields["language"] == [b"zh"]
        assert fields["hotwords"] == [b"vLLM"]
        return httpx.Response(200, json={"segments": [], "words": []})

    monkeypatch.setattr(
        httpx,
        "Client",
        lambda **kwargs: client_type(transport=httpx.MockTransport(handle), **kwargs),
    )
    assert VLLMASRClient(Settings()).transcribe(audio, "zh", ["vLLM"]) == {
        "segments": [],
        "words": [],
    }


def test_transcript_tools_return_small_evidence_windows() -> None:
    segments = [
        {
            "id": "s1",
            "sequence": 0,
            "speaker": "A",
            "start_ms": 0,
            "end_ms": 5000,
            "text": "use vLLM locally",
        },
        {
            "id": "s2",
            "sequence": 1,
            "speaker": "B",
            "start_ms": 5000,
            "end_ms": 9000,
            "text": "ship the benchmark",
        },
    ]
    tools = TranscriptTools(segments, [])

    assert tools.search_transcript("vLLM")["results"][0]["id"] == "s1"
    assert tools.get_transcript_window(4500, 6000)["segments"] == segments
    assert tools.list_speakers() == {"speakers": ["A", "B"]}


def test_unsupported_agent_claims_are_removed() -> None:
    analysis = AgentAnalysis.model_validate(
        {
            "summary": "A local-first launch was discussed.",
            "topics": [{"label": "Local AI", "evidence_segment_ids": ["s1"]}],
            "keywords": [{"label": "vLLM", "evidence_segment_ids": ["missing"]}],
            "decisions": [{"statement": "Ship locally", "evidence_segment_ids": ["s1"]}],
            "action_items": [{"task": "Benchmark", "evidence_segment_ids": ["missing"]}],
            "open_questions": [{"question": "When?", "evidence_segment_ids": ["s2"]}],
        }
    )

    validated = validate_agent_evidence(analysis, {"s1"})

    assert len(validated.topics) == 1
    assert len(validated.decisions) == 1
    assert validated.keywords == []
    assert validated.action_items == []
    assert validated.open_questions == []
