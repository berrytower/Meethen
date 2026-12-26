"""Compare selected transcript intervals in memory, never switch destinations."""

import hashlib
import time
from collections.abc import Awaitable, Callable
from contextlib import AsyncExitStack
from copy import deepcopy
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import Any

import av
import httpx
from fastapi import HTTPException
from fastapi.concurrency import run_in_threadpool
from openai import APIError
from sqlalchemy import select
from sqlalchemy.orm import Session

from . import codex_audio, learned_terms
from .ai import profile, responses
from .ai.agents import audio_review as audio
from .ai.agents import text_review
from .ai.agents.transcript_noise import clues
from .ai.assignments import MeetingTask
from .ai.generation import Target
from .ai.prompts.audio_review import VERSION as AUDIO_VERSION
from .ai.prompts.text_review import Assessment
from .models import Meeting, TranscriptSegment
from .review_candidates import signals
from .schemas import CodexAudio

# Stored clip identities must still match unfinished reviews from earlier versions.
CLIP_VERSION = "audio_review_v2"
CONTEXT_ROWS = 5
CONTEXT_CHARS = 1200


@dataclass
class Activity:
    """Volatile counters for the single active review. Never expose streamed text."""

    meeting_id: str
    numbers: dict[str, int]
    job_id: str = ""
    version: str = ""
    case_id: str | None = None
    started: float = field(default_factory=time.monotonic)
    current: dict[str, Any] = field(default_factory=lambda: {"phase": "preparing"})

    def update(
        self,
        phase: str,
        first: str = "",
        last: str = "",
        done: int = 0,
        total: int = 0,
        received: int = 0,
    ) -> None:
        # Replace atomically so a concurrent status read sees one consistent step.
        self.current = dict(
            phase=phase,
            first=self.numbers.get(first),
            last=self.numbers.get(last),
            done=done,
            total=total,
            received=received,
        )

    def snapshot(self) -> dict[str, Any]:
        return {**self.current, "elapsed_ms": int((time.monotonic() - self.started) * 1000)}


@dataclass(frozen=True)
class Clip:
    passage: audio.Passage
    rows: tuple[tuple[str, str], ...]

    def with_context(self, positions: dict[str, int], texts: list[str]) -> "Clip":
        indices = [positions[key] for key, _ in self.rows]
        first, after = min(indices), max(indices) + 1
        previous = "\n".join(texts[max(0, first - CONTEXT_ROWS) : first])[-CONTEXT_CHARS:]
        following = "\n".join(texts[after : after + CONTEXT_ROWS])[:CONTEXT_CHARS]
        return replace(self, passage=replace(self.passage, previous=previous, next=following))


@dataclass(frozen=True)
class Source:
    path: Path
    sha256: str
    stamp: tuple[int, int, int]
    clips: tuple[Clip, ...]


def _source(
    session: Session,
    mid: str,
    originals: dict[str, str],
    flagged: set[str],
    focus: set[str],
    full: bool = False,
    groups: dict[str, set[str]] | None = None,
) -> Source | None:
    try:
        meeting = session.get(Meeting, mid, populate_existing=True)
        if not meeting or not meeting.media_sha256 or meeting.speaker_mode == "written":
            return None
        path = meeting.recording
        if not path:
            return None
        stat = path.stat()
        clips: list[Clip] = []
        s = TranscriptSegment
        omitted: list[tuple[int, int]] = []
        for key, text, start, end, overlap, probability, evidence in session.execute(
            select(s.id, s.text, s.start_ms, s.end_ms, s.overlap, s.avg_logprob, s.evidence)
            .where(s.meeting_id == mid)
            .order_by(s.start_ms, s.sequence)
        ):
            if key not in originals or originals[key] != text:
                if start is not None and end is not None and start < end:
                    omitted.append((start, end))
                continue
            if (
                evidence.get("estimated")
                or evidence.get("locator")
                or not text.strip()
                or start is None
                or end is None
                or not 0 <= start < end
            ):
                continue
            if len(text) > 2000 or not (
                full or key in focus or key in flagged or signals(text, overlap, probability)
            ):
                continue
            if end - start > audio.MAX_MS:
                # Keep the true transcript. Do not manufacture word timestamps.
                for left in range(start, end, audio.MAX_MS):
                    passage = audio.Passage(
                        key, 0, left, min(left + audio.MAX_MS, end), text, partial=True
                    )
                    clips.append(Clip(passage, ((key, text),)))
                continue
            rows = ((key, text),)
            if (
                clips
                and not full
                and (not groups or groups[key] & groups[clips[-1].passage.segment_id])
            ):
                prev = clips[-1].passage
                if (
                    not prev.partial
                    and start <= prev.end_ms
                    and end - prev.start_ms <= audio.MAX_MS
                    and len(text) + len(prev.text) < 2000
                ):
                    last = clips.pop()
                    rows = last.rows + rows
                    start, end = prev.start_ms, max(end, prev.end_ms)
            passage = audio.Passage(rows[0][0], 0, start, end, "\n".join(t for _, t in rows))
            clips.append(Clip(passage, rows))
        # Avoid sending any omitted (including hidden) overlapping speech.
        selected = []
        index = 0
        rejected: set[str] = set()
        for clip in sorted(clips, key=lambda c: c.passage.start_ms):
            while index < len(omitted) and omitted[index][1] <= clip.passage.start_ms:
                index += 1
            if index == len(omitted) or omitted[index][0] >= clip.passage.end_ms:
                selected.append(clip)
            else:
                rejected.update(k for k, _ in clip.rows)
        return Source(
            path,
            meeting.media_sha256,
            (stat.st_ino, stat.st_size, stat.st_mtime_ns),
            tuple(c for c in selected if not any(k in rejected for k, _ in c.rows)),
        )
    finally:
        session.close()


def _decode(source: Source) -> list[bytes]:
    # Authenticate and decode the very same open file, even if the path is replaced.
    with source.path.open("rb") as stream:
        if hashlib.file_digest(stream, "sha256").hexdigest() != source.sha256:
            raise ValueError("recording_changed")
        stream.seek(0)
        with av.open(stream, mode="r", options={"protocol_whitelist": "file"}) as container:
            return _samples(source, container)


def _samples(source: Source, container: av.container.InputContainer) -> list[bytes]:
    # Match the mono sample clock used by transcription, including resampler delay.
    stride = audio.SAMPLE_RATE * 2 // 1000
    intervals = [(c.passage.start_ms * stride, c.passage.end_ms * stride) for c in source.clips]
    buffers = [bytearray() for _ in intervals]
    offset = 0
    if not container.streams.audio:
        raise ValueError("no_audio")
    converter = av.AudioResampler(format="s16", layout="mono", rate=audio.SAMPLE_RATE)

    def append(frame: av.AudioFrame) -> None:
        nonlocal offset
        chunk = frame.to_ndarray().astype("<i2", copy=False).tobytes()
        for (start, end), buf in zip(intervals, buffers, strict=True):
            if start < offset + len(chunk) and end > offset:
                buf.extend(chunk[max(0, start - offset) : end - offset])
        offset += len(chunk)

    for frame in container.decode(audio=0):
        for part in converter.resample(frame):
            append(part)
        if offset >= max(end for _, end in intervals):
            break
    else:
        for part in converter.resample(None):
            append(part)
    return [bytes(buf) for buf in buffers]


type Progress = dict[str, Any]
type Checkpoint = Callable[[Progress], Awaitable[None]]


def _recognition_hints(
    session: Session, mid: str, passages: list[tuple[str, str]]
) -> dict[str, str]:
    selected = dict(passages)
    seg = TranscriptSegment
    result = {}
    try:
        for key, text, overlap, prob in session.execute(
            select(seg.id, seg.text, seg.overlap, seg.avg_logprob).where(seg.meeting_id == mid)
        ):
            if selected.get(key) != text:
                continue
            warnings = signals(text, overlap, prob)
            if "unclear" in warnings:
                result[key] = "uncertain_recognition"
            elif "repeat" in warnings:
                result[key] = "possible_loop"
    finally:
        session.close()
    return result


def _terms(session: Session, passages: list[tuple[str, str]]) -> dict[str, learned_terms.Evidence]:
    try:
        return learned_terms.candidates(session, passages)
    finally:
        session.close()


def _combine(
    findings: list[text_review.Finding],
    terms: dict[str, learned_terms.Evidence],
    checks: dict[str, Assessment],
    audio_results: dict[str, str],
) -> list[text_review.Finding]:
    """Use local spelling history only after independent current-meeting checks."""
    result = list(findings)
    hidden = {f.segment_id for f in findings if f.hide}
    for key, term in terms.items():
        if key in hidden:
            continue
        verdict = checks.get(key)
        sound = audio_results.get(key)
        matching = [
            f
            for f in result
            if f.segment_id == key and (term.quote in f.quote or f.quote in term.quote)
        ]
        unresolved = term.confidence == "ambiguous" or bool(
            verdict and verdict.verdict in ("homophone", "ambiguous")
        )
        if (sound == "match" and not unresolved) or (
            verdict and verdict.verdict == "plausible" and sound != "correction"
        ):
            result = [f for f in result if f not in matching]
            continue
        if verdict and verdict.verdict == "homophone":
            evidence = "同音，原音不足以確定字形"
        elif sound == "correction" and matching:
            evidence = "已複聽"
        elif sound == "unclear":
            evidence = "原音不清"
        elif verdict and verdict.verdict == "suspect":
            evidence = "本場語意可疑"
        else:
            evidence = "需核對語意"
        if term.confidence == "context":
            evidence += "，鄰近原句也出現此寫法"
        elif term.confidence == "ambiguous":
            evidence += "，有多種可能"
        proof = f"{evidence}。本機校正過 {term.count} 句。"
        if verdict:
            proof += verdict.reason
        if matching:
            for match in matching:
                conflict = (
                    term.replacement and match.replacement and match.replacement != term.replacement
                )
                uncertain = unresolved or conflict or sound == "unclear"
                reason = ("寫法與過往不同，請自行核對。" if conflict else "") + proof
                if not verdict or match.reason != verdict.reason:
                    reason += match.reason
                result[result.index(match)] = match.model_copy(
                    update={
                        "reason": reason,
                        "replacement": "" if uncertain else match.replacement,
                    }
                )
        else:
            # History alone, including a frequent spelling, cannot justify a replacement.
            supported = (
                term.confidence == "context"
                and verdict
                and verdict.verdict == "suspect"
                and sound != "unclear"
            )
            result.append(
                text_review.Finding(
                    segment_id=key,
                    quote=term.quote,
                    reason=proof,
                    replacement=term.replacement if supported else "",
                )
            )
    return result


def _restore(resume: Progress | None, scope: str, part: str) -> dict[str, str]:
    if not isinstance(resume, dict) or resume.get("scope") != scope:
        return {}
    saved = resume.get(part)
    if not isinstance(saved, dict):
        return {}
    return {
        k: v["raw"]
        for k, v in saved.items()
        if isinstance(k, str)
        and isinstance(v, dict)
        and isinstance(v.get("raw"), str)
        and (part == "text" or len(v["raw"]) <= 40_000)
        and v.get("digest") == text_review.fingerprint([scope, k, v["raw"]])
    }


def _complete(passage: audio.Passage, pcm: bytes) -> bool:
    return len(pcm) == (passage.end_ms - passage.start_ms) * audio.SAMPLE_RATE // 1000 * 2


async def review_passages(
    token: responses.Access | MeetingTask,
    model: str,
    passages: list[tuple[str, str]],
    *,
    check: Callable[[], Awaitable[None]],
    context: int | None,
    session: Session,
    meeting_id: str,
    listen: bool,
    transcript: dict[str, str] | None = None,
    codex: CodexAudio | None = None,
    checkpoint: Checkpoint | None = None,
    resume: Progress | None = None,
    full: bool = False,
    report: Progress | None = None,
    reused: dict[str, list[text_review.Finding]] | None = None,
    previous: Progress | None = None,
    action: str = "",
    activity: Activity | None = None,
) -> tuple[list[text_review.Finding], str]:
    reused = reused or {}
    originals = dict(passages)
    # The caller authorizes and revalidates this ordered, visible transcript. Only
    # originals can supply audio, receive findings or be marked as reviewed.
    nearby = transcript if transcript is not None else originals
    if listen and any(nearby.get(key) != text for key, text in passages):
        raise HTTPException(409, "preview_changed")
    fresh = [(k, t) for k, t in passages if k not in reused]
    terms = await run_in_threadpool(_terms, session, fresh) if fresh else {}
    focus = {key: t.quote for key, t in terms.items()}
    hints = await run_in_threadpool(_recognition_hints, session, meeting_id, fresh) if fresh else {}
    scope = text_review.fingerprint(
        [
            meeting_id,
            model,
            context,
            listen,
            *([AUDIO_VERSION, list(nearby.items())] if listen else []),
            *([codex.model_dump()] if codex else []),
            full,
            sorted(reused),
            action,
            passages,
            focus,
            token.source if isinstance(token, (Target, MeetingTask)) else "subscription",
        ]
    )
    cached_text = _restore(resume, scope, "text")
    cached_audio = _restore(resume, scope, "audio")
    progress: Progress = {"scope": scope, "text": {}, "audio": {}}

    async def save(part: str, key: str, raw: str) -> None:
        if checkpoint:
            progress[part][key] = {"raw": raw, "digest": text_review.fingerprint([scope, key, raw])}
            if (cached_text if part == "text" else cached_audio).get(key) != raw:
                await check()
                await checkpoint(deepcopy(progress))

    checks: dict[str, Assessment] = {}
    findings = await text_review.review(
        token,
        model,
        fresh,
        check=check,
        context=context,
        focus=focus,
        assessments=checks,
        noise=hints,
        resume=cached_text,
        checkpoint=lambda key, raw: save("text", key, raw),
        notify=activity.update if activity else None,
    )
    findings.extend(f for entries in reused.values() for f in entries)
    flagged = {f.segment_id for f in findings}
    suspects = set(clues(passages)) | {
        k for k in originals if (previous or {}).get(k, {}).get("audio") == "deferred"
    }
    result = list(findings)
    verdicts: dict[str, str] = {}

    log = report if report is not None else {}
    log.update({k: {"audio": "text_only", "clips": {}} for k in originals})

    uncertain = {
        k: t.quote
        for k, t in terms.items()
        if t.confidence == "ambiguous"
        or (k in checks and checks[k].verdict in ("homophone", "ambiguous"))
    }
    for k in reused:
        quote = (previous or {}).get(k, {}).get("uncertain")
        if quote and quote in originals[k]:
            uncertain[k] = quote
    for k, quote in uncertain.items():
        log[k]["uncertain"] = quote

    async def finish(status: str, error: str = "") -> tuple[list[text_review.Finding], str]:
        if activity:
            activity.update("saving")
        current = await run_in_threadpool(_terms, session, fresh) if terms else {}
        active = {key: term for key, term in terms.items() if current.get(key) == term}
        if error:
            for item in log.values():
                item.update(audio="unverified", error=error, clips={})
            return _combine(findings, active, checks, {}), status
        return _combine(result, active, checks, verdicts), status

    if not listen:
        return await finish("text_only")
    if isinstance(token, MeetingTask):
        raise HTTPException(422, "text_only")
    if not codex and (
        not isinstance(token, Target) or not profile.resolve(token.source, model).audio
    ):
        return await finish(
            "unverified",
            "subscription"
            if isinstance(token, str) or token.source == "subscription"
            else "unsupported",
        )

    prior = previous or {}
    groups = (
        {k: set(prior.get(k, {}).get("clips", {})) for k in originals}
        if action in ("retry", "more")
        else None
    )

    async def source() -> Source | None:
        await check()
        return await run_in_threadpool(
            _source,
            session,
            meeting_id,
            originals,
            flagged | suspects | (set(originals) if groups else set()),
            set(focus),
            full and not groups,
            groups,
        )

    if activity:
        activity.update("audio_prepare")
    initial = await source()
    if not initial:
        return await finish("unverified", "no_recording")
    todo: list[tuple[Clip, str]] = []
    positions = {key: i for i, key in enumerate(nearby)}
    texts = list(nearby.values())
    for clip in initial.clips:
        key = text_review.fingerprint(
            [CLIP_VERSION, initial.sha256, clip.passage.start_ms, clip.passage.end_ms, clip.rows]
        )
        prior_result = prior.get(clip.passage.segment_id, {}).get("clips", {}).get(key)
        if groups and not prior_result:
            # A merged clip may have lost a member to a separate edit or confirmation.
            # Never send a different interval under the old approval.
            for segment, _ in clip.rows:
                log[segment]["error"] = "source_changed"
            continue
        done = action != "single" and prior_result in {"listened", "unclear"}
        wanted = (
            not done
            and (action != "retry" or prior_result != "deferred")
            and (action != "more" or prior_result == "deferred")
        )
        for segment, _ in clip.rows:
            log[segment]["clips"][key] = prior_result or "deferred"
        if wanted:
            todo.append((clip.with_context(positions, texts), key))

    async def before_send() -> None:
        # Starting the separate audio service may take several seconds.
        if await source() != initial:
            raise codex_audio.Unavailable("source_changed")

    stop = ""
    chunks: list[bytes] = []
    async with AsyncExitStack() as stack:
        listener = codex_audio.Listener(codex, stack) if codex else None
        received: dict[str, str] = {}
        for index, (clip, key) in enumerate(todo):
            keys = {k for k, _ in clip.rows}
            if activity:
                activity.update("audio", clip.rows[0][0], clip.rows[-1][0], index, len(todo))
            if not stop and index % 32 == 0:
                try:
                    part = replace(initial, clips=tuple(c for c, _ in todo[index : index + 32]))
                    chunks = await run_in_threadpool(_decode, part)
                except (OSError, ValueError, av.error.FFmpegError):
                    stop = "decode"
            if stop:
                for segment in keys:
                    log[segment]["clips"][key] = stop
                continue
            if await source() != initial:
                return await finish("unverified", "source_changed")
            pcm = chunks[index % 32]
            try:
                raw = cached_audio.get(key)
                if raw is None and listener:
                    if not _complete(clip.passage, pcm):
                        for segment in keys:
                            log[segment]["clips"][key] = "decode"
                        continue
                    if key not in received:
                        batch: list[tuple[audio.Passage, bytes]] = []
                        batch_keys: list[str] = []
                        duration_ms = 0
                        characters = 0
                        last = clip.rows[-1][0]
                        # Limit the size of a single turn, then continue automatically.
                        offset = index % 32
                        for j, (item, ident) in enumerate(
                            todo[index : index + len(chunks) - offset]
                        ):
                            if ident in cached_audio or not _complete(
                                item.passage, chunks[offset + j]
                            ):
                                continue
                            duration_ms += item.passage.end_ms - item.passage.start_ms
                            characters += sum(
                                map(
                                    len,
                                    (item.passage.text, item.passage.previous, item.passage.next),
                                )
                            )
                            if duration_ms > 60_000 or characters > 16_000:
                                break
                            batch.append((item.passage, chunks[offset + j]))
                            batch_keys.append(ident)
                            last = item.rows[-1][0]
                        if activity:
                            activity.update("audio", clip.rows[0][0], last, index, len(todo))
                        answers = await listener.compare(batch, before_send)
                        received.update(zip(batch_keys, answers, strict=True))
                    raw = received.pop(key)
                if raw is None:
                    raw = await responses.audio(token, audio.request(model, clip.passage, pcm))
                review = audio.validate(raw, clip.passage, clip.passage)
            except codex_audio.Unavailable as exc:
                if exc.reason == "source_changed":
                    return await finish("unverified", "source_changed")
                stop = exc.reason
                for segment in keys:
                    log[segment]["clips"][key] = stop
                continue
            except (
                APIError,
                httpx.HTTPError,
                responses.IncompleteResponse,
                OSError,
                ValueError,
                TimeoutError,
            ) as exc:
                code = getattr(exc, "status_code", None)
                if isinstance(exc, httpx.HTTPStatusError):
                    code = exc.response.status_code
                reason = {
                    400: "rejected",
                    401: "auth",
                    403: "auth",
                    404: "unsupported",
                    429: "quota",
                }.get(code or 0)
                if reason:
                    stop = reason
                elif (
                    isinstance(exc, (TimeoutError, httpx.TimeoutException))
                    or type(exc).__name__ == "APITimeoutError"
                ):
                    reason = "timeout"
                elif isinstance(exc, (responses.IncompleteResponse, ValueError)):
                    reason = "invalid_reply"
                else:
                    reason = "connection"
                for segment in keys:
                    log[segment]["clips"][key] = reason
                continue
            if await source() != initial:
                return await finish("unverified", "source_changed")
            for segment in keys:
                if codex:
                    log[segment]["codex_model"] = codex.model
                log[segment]["clips"][key] = (
                    "unclear" if review.verdict == "unclear" else "listened"
                )
            if review.verdict == "unclear":
                for segment, text in clip.rows:
                    verdicts[segment] = "unclear"
                    if (
                        segment not in flagged
                        and segment not in terms
                        and not any(f.segment_id == segment for f in result)
                    ):
                        result.append(
                            text_review.Finding(
                                segment_id=segment,
                                quote=text[:120],
                                reason="原音不清，請回聽核對。",
                                replacement="",
                            )
                        )
            elif review.verdict == "match":
                if clip.passage.partial:
                    await save("audio", key, review.model_dump_json())
                    continue
                verdicts.update(dict.fromkeys(keys, "match"))
                # Accurate recognition does not establish relevance to the meeting.
                result = [
                    f
                    for f in result
                    if f.hide
                    or f.segment_id not in keys
                    or (f.segment_id in uncertain and not f.replacement)
                ]
            else:
                matches = [segment for segment, text in clip.rows if review.quote in text]
                if len(matches) != 1:
                    for segment in keys:
                        log[segment]["clips"][key] = "invalid_reply"
                    continue
                segment = matches[0]
                original = dict(clip.rows)[segment]
                start = original.index(review.quote)
                if start != original.rfind(review.quote):
                    log[segment]["clips"][key] = "invalid_reply"
                    continue
                end = start + len(review.quote)
                if segment in reused and segment in uncertain:
                    unresolved = uncertain[segment]
                    if unresolved in review.quote or review.quote in unresolved:
                        # A new recording cannot settle an ambiguous spelling.
                        await save("audio", key, review.model_dump_json())
                        continue
                verdicts[segment] = "correction"
                result = [
                    f
                    for f in result
                    if f.segment_id != segment
                    or (
                        not f.hide
                        and (
                            original.index(f.quote) >= end
                            or original.index(f.quote) + len(f.quote) <= start
                        )
                    )
                ]
                result.append(
                    text_review.Finding(
                        segment_id=segment,
                        quote=review.quote,
                        reason="複聽發現原音可能與文字不同。",
                        replacement=review.replacement,
                    )
                )
            await save("audio", key, review.model_dump_json())
    for item in log.values():
        outcomes = set(item["clips"].values())
        errors = sorted(outcomes - {"listened", "unclear", "deferred"})
        if errors:
            item.update(audio="unverified", error=errors[0])
        elif "deferred" in outcomes:
            item["audio"] = "deferred"
        elif outcomes:
            item["audio"] = "unclear" if "unclear" in outcomes else "listened"
        elif full or groups:
            item.update(audio="skipped", error=item.get("error", "timing"))
    states = {item["audio"] for item in log.values()}
    return await finish(
        "unverified"
        if "unverified" in states
        else "listened"
        if states & {"listened", "unclear"}
        else "text_only"
    )
