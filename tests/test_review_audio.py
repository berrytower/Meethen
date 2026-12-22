"""Synthetic source with real decoding and simulated provider responses."""

import asyncio
import base64
import io
import json
import wave
from unittest.mock import AsyncMock, patch

import httpx
import pytest
from fastapi import HTTPException
from meethen import learned_terms
from meethen.ai import generation, responses
from meethen.ai.agents import audio_review
from meethen.config import get_settings
from meethen.db import SessionLocal, create_schema
from meethen.evidence import sha256_file
from meethen.models import Meeting, TranscriptSegment
from meethen.review_audio import Progress, review_passages

MODEL = "gpt-6.3-astra"
API = generation.Target("openai", responses.RESOURCE, "mock", "", None)


def test_api_sdk_preserves_inline_audio() -> None:
    answer = json.dumps({"verdict": "match", "quote": "", "replacement": ""})
    body = audio_review.request(MODEL, audio_review.Passage("hidden", 1, 0, 1000, "同意"), PCM)

    def serve(request: httpx.Request) -> httpx.Response:
        assert str(request.url) == responses.DESTINATION
        assert json.loads(request.content) == {**body, "stream": True}
        packet = {
            "type": "response.completed",
            "response": {
                "status": "completed",
                "output": [
                    {
                        "type": "message",
                        "role": "assistant",
                        "content": [{"type": "output_text", "text": answer}],
                    }
                ],
            },
        }
        return httpx.Response(
            200,
            headers={"content-type": "text/event-stream"},
            text="data: " + json.dumps(packet) + "\n\n",
        )

    with patch.object(
        responses,
        "DefaultAsyncHttpxClient",
        side_effect=lambda **kw: httpx.AsyncClient(transport=httpx.MockTransport(serve), **kw),
    ):
        assert asyncio.run(responses.audio(API, body)) == answer


PCM = b"\x10\x00" * 16000
TEXT = {
    "content": json.dumps(
        {
            "findings": [
                {"number": 2, "quote": "米聽", "replacement": "Meethen", "reason": "產品名稱"}
            ]
        }
    )
}


def sample(second: str = "米聽紀錄") -> tuple[str, list[tuple[str, str]]]:
    create_schema()
    with SessionLocal.begin() as session:
        meeting = Meeting(title="Audio", status="ready", speaker_mode="whisper")
        rows = [
            TranscriptSegment(
                meeting=meeting, sequence=i, start_ms=i * 1000, end_ms=(i + 1) * 1000, text=value
            )
            for i, value in enumerate(["大家好", second, "不同意", "再見"])
        ]
        session.add(meeting)
        session.flush()
        meeting.media_path = f"media/{meeting.id}/recording.wav"
        path = get_settings().data_dir / meeting.media_path
        path.parent.mkdir(parents=True, exist_ok=True)
        with wave.open(str(path), "wb") as recording:
            recording.setparams((1, 2, 16000, 64000, "NONE", "not compressed"))
            recording.writeframes(bytes(32000) + PCM + PCM + bytes(32000))
        meeting.media_sha256 = sha256_file(path)
        return meeting.id, [(r.id, r.text) for r in rows]


@pytest.mark.parametrize("digest", [None, "0" * 64])
def test_unverifiable_media_is_never_decoded(digest: str | None) -> None:
    mid, rows = sample()
    with SessionLocal.begin() as writer:
        meeting = writer.get(Meeting, mid)
        assert meeting
        meeting.media_sha256 = digest
    with (
        SessionLocal() as reader,
        patch.object(responses, "chat", return_value=TEXT),
        patch.object(responses, "audio") as send,
        patch("meethen.review_audio.av.open") as decode,
    ):
        findings, status = asyncio.run(
            review_passages(
                API,
                MODEL,
                rows,
                check=AsyncMock(),
                context=None,
                session=reader,
                meeting_id=mid,
                listen=True,
            )
        )
    assert status == "unverified" and len(findings) == 1
    decode.assert_not_called()
    send.assert_not_awaited()


def test_clip_merge_recheck_and_filter() -> None:
    mid, rows = sample()
    check = AsyncMock()
    answer = json.dumps({"verdict": "correction", "quote": "不同意", "replacement": "同意"})
    with (
        SessionLocal() as session,
        patch.object(responses, "chat", return_value=TEXT),
        patch.object(responses, "audio", return_value=answer) as send,
    ):
        result, status = asyncio.run(
            review_passages(
                API,
                MODEL,
                rows,
                check=check,
                context=None,
                session=session,
                meeting_id=mid,
                listen=True,
            )
        )
    assert status == "listened" and check.await_count >= 4
    assert [(f.segment_id, f.replacement) for f in result] == [
        (rows[1][0], "Meethen"),
        (rows[2][0], "同意"),
    ]
    send.assert_awaited_once()
    assert send.await_args
    data, clip = send.await_args.args[1]["input"][0]["content"]
    assert json.loads(data["text"]) == {
        "previous": "大家好",
        "transcript": "米聽紀錄\n不同意",
        "next": "再見",
    }
    with wave.open(io.BytesIO(base64.b64decode(clip["audio_url"].split(",")[1]))) as wav:
        assert wav.readframes(64000) == PCM + PCM


@pytest.mark.parametrize("verdict", ["homophone", "plausible", "suspect", "ambiguous"])
def test_only_current_context_can_leave_workspace(verdict: str) -> None:
    mid, rows = sample()
    term = learned_terms.Term(original="大家好", replacement="私有名稱", count=4)
    check = {"number": 1, "quote": "大家好", "verdict": verdict, "reason": "這是問候語"}
    answer = {"content": json.dumps({"findings": [], "checks": [check]})}
    with (
        SessionLocal() as session,
        patch.object(learned_terms, "terms", return_value=[term]),
        patch.object(responses, "chat", return_value=answer) as chat,
    ):
        findings, status = asyncio.run(
            review_passages(
                "secret",
                MODEL,
                rows,
                check=AsyncMock(),
                context=None,
                session=session,
                meeting_id=mid,
                listen=False,
            )
        )
    assert chat.await_args
    args = chat.await_args.kwargs
    assert "私有名稱" not in json.dumps(
        [args["instructions"], args["messages"]], ensure_ascii=False
    )
    assert json.loads(args["messages"][-1]["content"]) == {"attention": {"1": "大家好"}}
    assert status == "text_only"
    if verdict == "plausible":
        assert findings == []
    else:
        assert findings[0].replacement == "" and "4 句" in findings[0].reason
        if verdict == "homophone":
            assert "同音" in findings[0].reason


def test_resume_audio_reuses_verified_clips_and_rejects_corrupt_cache() -> None:
    mid, rows = sample()
    term = learned_terms.Term(original="大家好", replacement="私有名稱", count=4)
    saved: list[Progress] = []

    async def save(data: Progress) -> None:
        saved.append(data)

    match = json.dumps(dict(verdict="match", quote="", replacement=""))
    with (
        SessionLocal() as session,
        patch.object(learned_terms, "terms", return_value=[term]),
        patch.object(responses, "chat", return_value={"content": '{"findings":[]}'}) as chat,
        patch.object(responses, "audio", side_effect=[match, TimeoutError(), match, match]) as send,
    ):

        def run(resume: Progress | None = None) -> str:
            return asyncio.run(
                review_passages(
                    API,
                    MODEL,
                    rows,
                    check=AsyncMock(),
                    context=None,
                    session=session,
                    meeting_id=mid,
                    listen=True,
                    resume=resume,
                    checkpoint=save,
                )
            )[1]

        assert run() == "unverified"
        assert len(saved) == 2 and len(saved[0]["audio"]) == 0 and len(saved[1]["audio"]) == 1
        assert send.await_count == 2
        assert json.loads(send.await_args_list[0].args[1]["input"][0]["content"][0]["text"]) == {
            "transcript": "大家好",
            "next": "米聽紀錄\n不同意\n再見",
        }
        assert run(saved[-1]) == "listened"
        assert chat.await_count == 1 and send.await_count == 3 and len(saved[-1]["audio"]) == 2
        assert run(saved[-1]) == "listened" and send.await_count == 3
        encoded = json.dumps(saved, ensure_ascii=False)
        assert not any(value in encoded for value in ["secret", "audio_url", "私有名稱", "base64"])
        next(iter(saved[-1]["audio"].values()))["raw"] = "corrupt"
        assert run(saved[-1]) == "listened" and send.await_count == 4


def test_same_sound_cannot_settle_ambiguous_spelling() -> None:
    mid, rows = sample()
    terms = [
        learned_terms.Term(original="米聽", replacement=name, count=1) for name in ("米廳", "米汀")
    ]
    answer = {
        "content": json.dumps(
            {
                "findings": [],
                "checks": [
                    dict(number=2, quote="米聽", verdict="homophone", reason="發音無法區分寫法")
                ],
            }
        )
    }
    match = json.dumps(dict(verdict="match", quote="", replacement=""))
    with (
        SessionLocal() as session,
        patch.object(learned_terms, "terms", return_value=terms),
        patch.object(responses, "chat", return_value=answer),
        patch.object(responses, "audio", return_value=match),
    ):
        nearby = learned_terms.candidates(session, [("a", "米汀的產品"), ("b", "米聽紀錄")])
        assert nearby["b"].replacement == "米汀" and nearby["b"].confidence == "context"
        findings, status = asyncio.run(
            review_passages(
                API,
                MODEL,
                rows,
                check=AsyncMock(),
                context=None,
                session=session,
                meeting_id=mid,
                listen=True,
            )
        )
    assert status == "listened"
    assert len(findings) == 1 and findings[0].replacement == "" and "同音" in findings[0].reason


def test_resume_text_revalidates_scope_and_continues_after_last_complete_batch() -> None:
    mid, rows = sample()
    rows = [(key, text * 800) for key, text in rows]
    saved: list[Progress] = []

    async def save(data: Progress) -> None:
        saved.append(data)
        if len(saved) == 1:
            raise HTTPException(409)

    with (
        SessionLocal() as session,
        patch.object(responses, "chat", return_value={"content": '{"findings":[]}'}) as chat,
    ):

        def run() -> None:
            asyncio.run(
                review_passages(
                    "secret",
                    "example",
                    rows,
                    check=AsyncMock(),
                    context=4096,
                    session=session,
                    meeting_id=mid,
                    listen=False,
                    resume=saved[-1] if saved else None,
                    checkpoint=save,
                )
            )

        with pytest.raises(HTTPException):
            run()
        assert chat.await_count == 1
        run()
        count = chat.await_count
        assert count > 1 and count == len(saved[-1]["text"])
        rows[0] = (rows[0][0], "更新" + rows[0][1])
        run()
        assert chat.await_count == count * 2


@pytest.mark.parametrize("mode", ["text", "failed", "removed", "revoked", "unsupported", "match"])
def test_audio_fallback_and_cancellation(mode: str) -> None:
    mid, rows = sample()

    async def respond(token: str, body: object) -> str:
        if mode == "removed":
            with SessionLocal.begin() as writer:
                meeting = writer.get(Meeting, mid)
                assert meeting
                meeting.media_path = None
        if mode == "failed":
            raise responses.IncompleteResponse()
        return json.dumps({"verdict": "match", "quote": "", "replacement": ""})

    check = AsyncMock(side_effect=[None, None, HTTPException(409)] if mode == "revoked" else None)
    with (
        SessionLocal() as session,
        patch.object(responses, "chat", return_value=TEXT),
        patch.object(responses, "audio", side_effect=respond) as send,
    ):
        job = review_passages(
            API,
            "other" if mode == "unsupported" else MODEL,
            rows,
            check=check,
            context=None,
            session=session,
            meeting_id=mid,
            listen=mode != "text",
        )
        if mode == "revoked":
            with pytest.raises(HTTPException):
                asyncio.run(job)
            send.assert_not_awaited()
            return
        result, status = asyncio.run(job)
        assert status == {"match": "listened", "text": "text_only"}.get(mode, "unverified")
        assert len(result) == (0 if mode == "match" else 1)
        assert send.await_count == int(mode not in ("text", "unsupported"))


def test_audio_correction_preserves_disjoint_finding_in_same_passage() -> None:
    from meethen.ai.agents import text_review

    mid, rows = sample()
    findings = [
        text_review.Finding(segment_id=rows[1][0], quote=q, reason="核對", replacement=r)
        for q, r in [("米聽", "Meethen"), ("紀錄", "記錄")]
    ]
    answer = json.dumps(dict(verdict="correction", quote="米聽", replacement="會議"))
    with (
        SessionLocal() as session,
        patch.object(text_review, "review", return_value=findings),
        patch.object(responses, "audio", return_value=answer),
    ):
        result, status = asyncio.run(
            review_passages(
                API,
                MODEL,
                rows,
                check=AsyncMock(),
                context=None,
                session=session,
                meeting_id=mid,
                listen=True,
            )
        )
    assert status == "listened"
    assert {f.quote: f.replacement for f in result} == {"米聽": "會議", "紀錄": "記錄"}


@pytest.mark.parametrize("verdict", ["match", "unclear", "correction", "text_only"])
def test_hide_survives_matching_audio_and_spelling_history(verdict: str) -> None:
    mid, rows = sample("按讚訂閱，分享頻道。")
    term = learned_terms.Term(original="訂閱", replacement="訂約", count=4)
    finding = dict(number=2, quote="按讚訂閱", reason="無關口播", replacement="", hide=True)
    check = dict(number=2, quote="訂閱", verdict="plausible", reason="與口播相符")
    answer = {"content": json.dumps({"findings": [finding], "checks": [check]})}
    correction = verdict == "correction"
    audio = dict(
        verdict=verdict,
        quote="頻道" if correction else "",
        replacement="提案" if correction else "",
    )
    with (
        SessionLocal() as session,
        patch.object(learned_terms, "terms", return_value=[term]),
        patch.object(responses, "chat", return_value=answer),
        patch.object(responses, "audio", return_value=json.dumps(audio)),
    ):
        result, status = asyncio.run(
            review_passages(
                API,
                MODEL,
                rows,
                check=AsyncMock(),
                context=None,
                session=session,
                meeting_id=mid,
                listen=verdict != "text_only",
            )
        )
    assert status == ("text_only" if verdict == "text_only" else "listened")
    same = [f for f in result if f.segment_id == rows[1][0]]
    if correction:
        assert not any(f.hide for f in same)
        assert any(f.replacement == "提案" for f in same)
    else:
        assert [(f.hide, f.reason, f.replacement) for f in same] == [(True, "無關口播", "")]


def test_subscription_refuses_clips_even_for_a_model_with_api_audio_support():
    mid, rows = sample()
    with (
        SessionLocal() as reader,
        patch.object(responses, "chat", return_value=TEXT),
        patch.object(responses, "audio") as send,
    ):
        for token in [
            "subscription",
            generation.Target("subscription", responses.RESOURCE, "mock", "", None),
        ]:
            _, status = asyncio.run(
                review_passages(
                    token,
                    MODEL,
                    rows,
                    check=AsyncMock(),
                    context=None,
                    session=reader,
                    meeting_id=mid,
                    listen=True,
                )
            )
            assert status == "unverified"
        send.assert_not_awaited()


def test_compatible_audio_uses_only_selected_model_and_inline_wav():
    from meethen.ai import profile

    token = generation.Target("compatible", "http://localhost:8000/v1", "mock", "", None)
    config = profile.resolve("compatible", "synthetic").model_copy(update={"audio": True})
    body = audio_review.request(
        "synthetic", audio_review.Passage("id", 1, 0, 1000, "合成測試"), PCM
    )
    with (
        patch.object(profile, "resolve", return_value=config),
        patch.object(generation, "stream", return_value={"content": "answer"}) as send,
    ):
        assert asyncio.run(responses.audio(token, body)) == "answer"
        assert send.await_args.args[:2] == (token, "synthetic")
        parts = send.await_args.args[3][0]["content"]
        assert json.loads(parts[0]["text"]) == {"transcript": "合成測試"}
        assert parts[1]["input_audio"]["format"] == "wav"
        assert base64.b64decode(parts[1]["input_audio"]["data"]).startswith(b"RIFF")


def test_clip_failure_does_not_discard_success_or_stop_later_clips():
    mid, rows = sample()
    with SessionLocal.begin() as db:
        for i, (key, _) in enumerate(rows):
            db.get(TranscriptSegment, key).end_ms = i * 1000 + 900
    report = {}
    match = json.dumps(dict(verdict="match", quote="", replacement=""))
    fix = json.dumps(dict(verdict="correction", quote="不同意", replacement="同意"))
    unclear = json.dumps(dict(verdict="unclear", quote="", replacement=""))
    with (
        SessionLocal() as db,
        patch.object(responses, "chat", return_value=TEXT) as text,
        patch.object(
            responses, "audio", side_effect=[match, TimeoutError(), fix, unclear, match]
        ) as send,
    ):
        result, status = asyncio.run(
            review_passages(
                API,
                MODEL,
                rows,
                check=AsyncMock(),
                context=None,
                session=db,
                meeting_id=mid,
                listen=True,
                full=True,
                report=report,
            )
        )
        assert status == "unverified"
        assert [report[k]["audio"] for k, _ in rows] == [
            "listened",
            "unverified",
            "listened",
            "unclear",
        ]
        assert report[rows[1][0]]["error"] == "timeout"
        assert {f.replacement for f in result} == {"Meethen", "同意", ""}
        from meethen.review_results import transcript

        source = transcript(db, mid)
        saved = {
            "checked": {k: dict(r, stamp=source.stamps[k], listen=True) for k, r in report.items()},
            "findings": [f.model_dump() for f in result],
        }
        assert source.audio_summary(saved) == dict(
            total=4, done=3, failed=1, unclear=1, skipped=0, deferred=0, reasons=["timeout"]
        )
        retry = source.pending(set(source.texts), saved, True, action="retry")
        assert retry == [rows[1]]
        _, status = asyncio.run(
            review_passages(
                API,
                MODEL,
                retry,
                check=AsyncMock(),
                context=None,
                session=db,
                meeting_id=mid,
                listen=True,
                full=True,
                reused=source.reuse_text(retry, saved),
            )
        )
        assert status == "listened" and send.await_count == 5 and text.await_count == 1


def test_smart_review_finishes_all_and_hidden_overlap_is_not_sent():
    mid, rows = sample()
    with SessionLocal.begin() as db:
        db.get(TranscriptSegment, rows[1][0]).end_ms = 1900
    report = {}
    match = json.dumps(dict(verdict="match", quote="", replacement=""))
    with (
        SessionLocal() as db,
        patch.object(responses, "chat", return_value=TEXT),
        patch.object(responses, "audio", return_value=match) as send,
    ):
        asyncio.run(
            review_passages(
                API,
                MODEL,
                rows,
                check=AsyncMock(),
                context=None,
                session=db,
                meeting_id=mid,
                listen=True,
                report=report,
            )
        )
        assert send.await_count == 2
        assert report[rows[2][0]]["audio"] == "listened"
        assert report[rows[1][0]]["audio"] == "listened"
        with SessionLocal.begin() as writer:
            hidden = writer.get(TranscriptSegment, rows[1][0])
            hidden.text = ""
            hidden.end_ms = 2100
        subset = [rows[2]]
        more = {}
        asyncio.run(
            review_passages(
                API,
                MODEL,
                subset,
                check=AsyncMock(),
                context=None,
                session=db,
                meeting_id=mid,
                listen=True,
                report=more,
                reused={rows[2][0]: []},
                full=True,
            )
        )
        assert send.await_count == 2
        assert more[rows[2][0]]["audio"] == "skipped"


@pytest.mark.parametrize("action", ["", "more"])
def test_smart_codex_runs_all_windows_in_one_request(action):
    from meethen import codex_audio
    from meethen.ai.agents.text_review import fingerprint
    from meethen.schemas import CodexAudio

    mid, rows = sample()
    previous = {}
    with SessionLocal.begin() as db:
        sha = db.get(Meeting, mid).media_sha256
        for i in range(37):
            start = i * 100
            if i < len(rows):
                row = db.get(TranscriptSegment, rows[i][0])
            else:
                row = TranscriptSegment(meeting_id=mid, sequence=i)
                db.add(row)
            row.start_ms, row.end_ms, row.text = start, start + 90, f"決議第{i}項"
            db.flush()
            rows[i : i + 1] = [(row.id, row.text)]
            if action:
                key = fingerprint(["audio_review_v2", sha, start, start + 90, [rows[i]]])
                previous[row.id] = {"clips": {key: "deferred"}, "audio": "deferred"}

    calls = []

    async def compare(clips, check):
        await check()
        parts = audio_review.batch_input("voice", clips)
        calls.extend(json.loads(p["text"]) for p in parts if p["type"] == "text")
        assert all(len(pcm) == 90 * 32 for _, pcm in clips)
        return [json.dumps(dict(verdict="match", quote="", replacement=""))] * len(clips)

    report = {}
    with (
        SessionLocal() as db,
        patch.object(codex_audio.Listener, "compare", side_effect=compare) as send,
        patch.object(responses, "chat") as chat,
    ):
        _, status = asyncio.run(
            review_passages(
                "test",
                MODEL,
                rows,
                check=AsyncMock(),
                context=None,
                session=db,
                meeting_id=mid,
                listen=True,
                action=action,
                previous=previous,
                report=report,
                reused={k: [] for k, _ in rows},
                codex=CodexAudio(model="voice", generation="a" * 64),
            )
        )
    chat.assert_not_called()
    assert send.await_count > 1 and status == "listened"
    assert [c["transcript"] for c in calls] == [text for _, text in rows]
    assert calls[32]["previous"].splitlines() == [text for _, text in rows[27:32]]
    assert calls[32]["next"].splitlines() == [text for _, text in rows[33:]]
    assert len(report) == len(rows) and all(r["audio"] == "listened" for r in report.values())


@pytest.mark.parametrize("action,prior", [("more", "deferred"), ("retry", "timeout")])
def test_partial_merged_clip_cannot_block_or_expand_other_groups(action, prior):
    from meethen.ai.agents.text_review import fingerprint

    mid, rows = sample()
    with SessionLocal() as db:
        sha = db.get(Meeting, mid).media_sha256
        first = fingerprint(["audio_review_v2", sha, 0, 2000, rows[:2]])
        last = fingerprint(["audio_review_v2", sha, 2000, 4000, rows[2:]])
        # The user has already dealt with the first passage independently.
        selected = rows[1:]
        previous = {k: {"clips": {first if k == rows[1][0] else last: prior}} for k, _ in selected}
        report = {}
        match = json.dumps(dict(verdict="match", quote="", replacement=""))
        with patch.object(responses, "audio", return_value=match) as send:
            asyncio.run(
                review_passages(
                    API,
                    MODEL,
                    selected,
                    check=AsyncMock(),
                    context=None,
                    session=db,
                    meeting_id=mid,
                    listen=True,
                    action=action,
                    previous=previous,
                    report=report,
                    reused={k: [] for k, _ in selected},
                    transcript=dict(rows),
                )
            )
    send.assert_awaited_once()
    data, clip = send.await_args.args[1]["input"][0]["content"]
    assert json.loads(data["text"])["transcript"] == "不同意\n再見"
    with wave.open(io.BytesIO(base64.b64decode(clip["audio_url"].split(",")[1]))) as wav:
        assert wav.readframes(64000) == PCM + bytes(32000)
    assert report[rows[1][0]] == {"audio": "skipped", "clips": {}, "error": "source_changed"}
    assert all(report[k]["audio"] == "listened" for k, _ in rows[2:])


def test_single_audio_context_is_text_only_bounded_and_cannot_be_corrected():
    from meethen.review_results import transcript

    mid, rows = sample()
    key = rows[2][0]
    with SessionLocal.begin() as db:
        db.get(TranscriptSegment, rows[0][0]).text = "不可傳送" + "前" * 1200
        db.get(TranscriptSegment, rows[1][0]).text = ""
        db.get(TranscriptSegment, rows[3][0]).text = "後" * 1200 + "不可傳送"
    invalid = json.dumps(dict(verdict="correction", quote="前", replacement="改"))
    report = {}
    with (
        SessionLocal() as db,
        patch.object(responses, "audio", return_value=invalid) as send,
        patch.object(responses, "chat") as chat,
    ):
        visible = transcript(db, mid).texts
        findings, status = asyncio.run(
            review_passages(
                API,
                MODEL,
                [rows[2]],
                check=AsyncMock(),
                context=None,
                session=db,
                meeting_id=mid,
                listen=True,
                full=True,
                action="single",
                transcript=visible,
                reused={key: []},
                report=report,
            )
        )
    chat.assert_not_called()
    send.assert_awaited_once()
    data, clip = send.await_args.args[1]["input"][0]["content"]
    assert json.loads(data["text"]) == {
        "previous": "前" * 1200,
        "transcript": "不同意",
        "next": "後" * 1200,
    }
    with wave.open(io.BytesIO(base64.b64decode(clip["audio_url"].split(",")[1]))) as wav:
        assert wav.readframes(64000) == PCM
    assert not findings and status == "unverified"
    assert list(report) == [key] and report[key]["error"] == "invalid_reply"


def test_long_passage_split_and_retry_only_unfinished_parts():
    mid, rows = sample()
    with SessionLocal.begin() as db:
        db.get(TranscriptSegment, rows[-1][0]).end_ms = 38000
        path = db.get(Meeting, mid).recording
        with wave.open(str(path), "wb") as wav:
            wav.setparams((1, 2, 16000, 0, "NONE", "not compressed"))
            wav.writeframes(PCM * 38)
        db.get(Meeting, mid).media_sha256 = sha256_file(path)
    key = rows[-1][0]
    report = {}
    match = json.dumps(dict(verdict="match", quote="", replacement=""))
    with (
        SessionLocal() as db,
        patch.object(responses, "audio", side_effect=[match, TimeoutError(), match]) as send,
    ):
        for i in range(2):
            result = {}
            asyncio.run(
                review_passages(
                    API,
                    MODEL,
                    rows[-1:],
                    check=AsyncMock(),
                    context=None,
                    session=db,
                    meeting_id=mid,
                    listen=True,
                    full=True,
                    report=result,
                    reused={key: []},
                    previous=report,
                )
            )
            assert result[key]["audio"] == ("unverified" if i == 0 else "listened")
            report = result
        assert send.await_count == 3 and len(report[key]["clips"]) == 2


def test_overlapping_hidden_audio_is_excluded_even_after_splitting_a_long_row():
    from meethen.review_audio import _source

    mid, rows = sample()
    with SessionLocal.begin() as db:
        for (k, _), (start, end) in zip(
            rows, [(0, 65000), (7000, 12000), (9500, 11000), (65000, 68000)], strict=True
        ):
            row = db.get(TranscriptSegment, k)
            row.start_ms, row.end_ms = start, end
        db.get(TranscriptSegment, rows[2][0]).text = ""
    with SessionLocal() as db:
        source = _source(db, mid, dict(rows[:2] + rows[3:]), set(), set(), True)
    assert source and [clip.rows for clip in source.clips] == [(rows[-1],)]


def test_retry_long_passage_leaves_legacy_deferred_audio_for_continue():
    mid, rows = sample()
    key = rows[-1][0]
    with SessionLocal.begin() as db:
        row = db.get(TranscriptSegment, key)
        row.text = "我們不同意"
        row.end_ms = 70000
        path = db.get(Meeting, mid).recording
        with wave.open(str(path), "wb") as wav:
            wav.setparams((1, 2, 16000, 0, "NONE", "not compressed"))
            wav.writeframes(PCM * 70)
        db.get(Meeting, mid).media_sha256 = sha256_file(path)
    match = json.dumps(dict(verdict="match", quote="", replacement=""))
    with (
        SessionLocal() as db,
        patch.object(responses, "audio", return_value=match) as send,
    ):
        from meethen.ai.agents.text_review import fingerprint

        # Earlier versions saved a mix of failed, completed and unattempted clips.
        sha = db.get(Meeting, mid).media_sha256
        previous = {
            key: {
                "clips": {
                    fingerprint(["audio_review_v2", sha, left, right, [(key, "我們不同意")]]): state
                    for left, right, state in [
                        (3000, 33000, "timeout"),
                        (33000, 63000, "listened"),
                        (63000, 70000, "deferred"),
                    ]
                }
            }
        }
        for action, n, states in [
            ("retry", 1, {"listened", "deferred"}),
            ("more", 2, {"listened"}),
        ]:
            report = {}
            asyncio.run(
                review_passages(
                    API,
                    MODEL,
                    [(key, "我們不同意")],
                    check=AsyncMock(),
                    context=None,
                    session=db,
                    meeting_id=mid,
                    listen=True,
                    action=action,
                    full=action == "retry",
                    report=report,
                    previous=previous,
                    reused={key: []},
                )
            )
            assert send.await_count == n
            assert set(report[key]["clips"].values()) == states
            previous = report


@pytest.mark.parametrize("verdict", ["match", "correction"])
def test_retry_preserves_uncertain_homophones(verdict):
    mid, rows = sample()
    key = rows[1][0]
    terms = [
        learned_terms.Term(original="米聽", replacement=name, count=1) for name in ("米廳", "米汀")
    ]
    check = dict(number=2, quote="米聽", verdict="homophone", reason="無法區分")
    result = json.dumps(
        dict(
            verdict=verdict,
            quote="米聽" if verdict == "correction" else "",
            replacement="米廳" if verdict == "correction" else "",
        )
    )
    with (
        SessionLocal() as db,
        patch.object(learned_terms, "terms", return_value=terms),
        patch.object(
            responses,
            "chat",
            return_value={"content": json.dumps(dict(findings=[], checks=[check]))},
        ) as chat,
        patch.object(responses, "audio", side_effect=[TimeoutError(), result]),
    ):
        report = {}
        params = dict(check=AsyncMock(), context=None, session=db, meeting_id=mid, listen=True)
        initial, _ = asyncio.run(review_passages(API, MODEL, rows, report=report, **params))
        retry, _ = asyncio.run(
            review_passages(
                API,
                MODEL,
                rows[1:3],
                reused={key: initial, rows[2][0]: []},
                previous=report,
                action="retry",
                full=True,
                **params,
            )
        )
        assert (
            chat.await_count == 1
            and len(retry) == 1
            and not retry[0].replacement
            and "同音" in retry[0].reason
        )


@pytest.mark.parametrize("fail", [True, False])
def test_optional_codex_batches_and_keeps_text_on_failure(fail):
    from meethen import codex_audio
    from meethen.schemas import CodexAudio

    mid, rows = sample()
    report = {}

    async def compare(clips, check):
        await check()
        assert [passage.text for passage, pcm in clips] == [v for _, v in rows]
        if fail:
            raise codex_audio.Unavailable("codex_login")
        return [json.dumps({"verdict": "match", "quote": "", "replacement": ""}) for _ in clips]

    with (
        SessionLocal() as reader,
        patch.object(responses, "chat", return_value=TEXT),
        patch.object(responses, "audio") as regular,
        patch.object(codex_audio.Listener, "compare", side_effect=compare) as send,
    ):
        findings, status = asyncio.run(
            review_passages(
                "test",
                MODEL,
                rows,
                check=AsyncMock(),
                context=None,
                session=reader,
                meeting_id=mid,
                listen=True,
                full=True,
                report=report,
                codex=CodexAudio(model="voice", generation="a" * 64),
            )
        )
    send.assert_awaited_once()
    regular.assert_not_called()
    if fail:
        assert status == "unverified" and len(findings) == 1
        assert {item["error"] for item in report.values()} == {"codex_login"}
    else:
        assert status == "listened" and not findings
        assert all(item["codex_model"] == "voice" for item in report.values())


def test_codex_short_tail_does_not_block_the_rest_of_the_batch():
    from meethen import codex_audio
    from meethen.schemas import CodexAudio

    mid, rows = sample()
    with SessionLocal.begin() as db:
        last = db.get(TranscriptSegment, rows[-1][0])
        last.end_ms += 200
    report = {}
    replies = [json.dumps({"verdict": "match", "quote": "", "replacement": ""})] * 3
    with (
        SessionLocal() as reader,
        patch.object(codex_audio.Listener, "compare", return_value=replies) as send,
    ):
        _, status = asyncio.run(
            review_passages(
                "test",
                MODEL,
                rows,
                check=AsyncMock(),
                context=None,
                session=reader,
                meeting_id=mid,
                listen=True,
                full=True,
                report=report,
                reused={k: [] for k, _ in rows},
                codex=CodexAudio(model="voice", generation="a" * 64),
            )
        )
    send.assert_awaited_once()
    assert len(send.await_args.args[0]) == 3
    assert status == "unverified" and report[rows[-1][0]]["error"] == "decode"
    assert all(report[k]["audio"] == "listened" for k, _ in rows[:-1])
