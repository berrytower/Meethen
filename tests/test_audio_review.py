"""Synthetic offline replay. No service, account, meeting or speech model required."""

import base64
import io
import json
import wave
from dataclasses import replace
from unittest.mock import Mock

import pytest
from meethen.ai.agents import audio_review as audio

SOURCE = audio.Passage("private-id", 7, 1200, 2200, "如果法務這週確認，下個月應該能上線。")
PCM = b"\x00\x01\x00\xff" * 8000
FIX = dict(verdict="correction", quote="這週", replacement="下週")


def test_inline_audio_scope() -> None:
    body = audio.request("gpt-6.3-astra", SOURCE, PCM)
    assert body["store"] is False
    assert body["model"] == "gpt-6.3-astra"
    assert body["text"]["format"]["strict"] is True
    assert set(body) == {"model", "store", "instructions", "input", "text"}
    assert SOURCE.segment_id not in json.dumps(body)
    (message,) = body["input"]
    transcript, clip = message["content"]
    assert transcript["type"] == "input_text"
    assert json.loads(transcript["text"]) == {"transcript": SOURCE.text}
    assert clip["type"] == "input_audio"
    assert set(clip) == {"type", "audio_url"}
    prefix, encoded = clip["audio_url"].split(",", 1)
    assert prefix == "data:audio/wav;base64"
    raw = base64.b64decode(encoded, validate=True)
    with wave.open(io.BytesIO(raw)) as stream:
        assert stream.getparams()[:4] == (1, 2, 16000, 16000)
        assert stream.readframes(16001) == PCM


@pytest.mark.parametrize("verdict", ["match", "unclear", "correction"])
def test_replay_against_unchanged_transcript(verdict: str) -> None:
    reply = FIX if verdict == "correction" else dict(verdict=verdict, quote="", replacement="")
    complete = Mock(return_value=json.dumps(reply))
    raw = complete(**audio.request("gpt-6.3-astra", SOURCE, PCM))
    result = audio.validate(raw, SOURCE, SOURCE)
    proposed = SOURCE.text
    if result.verdict == "correction":
        proposed = proposed.replace(result.quote, result.replacement)
    expected = "如果法務下週確認，下個月應該能上線。" if verdict == "correction" else SOURCE.text
    assert proposed == expected
    assert SOURCE.text == "如果法務這週確認，下個月應該能上線。"


@pytest.mark.parametrize(
    "current",
    [
        None,
        replace(SOURCE, revision=8),
        replace(SOURCE, segment_id="other"),
        replace(SOURCE, start_ms=1201),
        replace(SOURCE, text="這週先暫停。"),
    ],
)
def test_late_reply(current: audio.Passage | None) -> None:
    with pytest.raises(ValueError, match="stale_audio_passage"):
        audio.validate(json.dumps(FIX), SOURCE, current)


@pytest.mark.parametrize(
    "reply",
    [
        FIX | {"quote": "下個月確定"},
        FIX | {"quote": ""},
        FIX | {"replacement": "這週"},
        FIX | {"verdict": "unclear"},
        FIX | {"revision": 8},
        FIX | {"replacement": None},
    ],
)
def test_reject_unsupported_edits(reply: dict[str, object]) -> None:
    with pytest.raises(ValueError):
        audio.validate(json.dumps(reply), SOURCE, SOURCE)


def test_ambiguous_quote() -> None:
    repeated = replace(SOURCE, text="這週還是這週？")
    with pytest.raises(ValueError, match="invalid_audio_correction"):
        audio.validate(json.dumps(FIX), repeated, repeated)


def test_clip_limits() -> None:
    audio.request("gpt-6.3-astra", replace(SOURCE, end_ms=31200), PCM * 30)
    with pytest.raises(ValueError):
        replace(SOURCE, end_ms=31201)
    with pytest.raises(ValueError):
        audio.request("", SOURCE, PCM)
    for wrong in (b"", PCM[:-1], PCM + b"extra"):
        with pytest.raises(ValueError):
            audio.request("gpt-6.3-astra", SOURCE, wrong)
