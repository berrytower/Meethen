"""Review independent batches without exposing local IDs or partial model output."""

import hashlib
import json
from collections.abc import Awaitable, Callable, Iterator

from pydantic import BaseModel

from .. import generation, profile, responses
from ..assignments import MeetingTask
from ..budget import estimate
from ..chat import CapacityExceeded
from ..prompts.text_review import FOCUS, INSTRUCTIONS, PARTIAL, Assessment, Output
from .transcript_noise import clues, protected


class Finding(BaseModel):
    segment_id: str
    reason: str
    quote: str
    replacement: str
    hide: bool = False


type Batch = dict[int, tuple[str, str]]
type Span = tuple[int, int, str, bool]
type Notify = Callable[[str, str, str, int, int, int], None]
SPLIT = "split"


def _batches(
    passages: list[tuple[str, str]], capacity: int, focus: dict[str, str] | None = None
) -> Iterator[Batch]:
    if capacity < 128:
        raise ValueError("context_exhausted")
    batch: Batch = {}
    used = number = 0
    for key, text in passages:
        pending = [text]
        while pending:
            piece = pending.pop()
            cost = estimate({number + 1: piece}) + 2
            if focus and key in focus and focus[key] in piece:
                cost += estimate({number + 1: focus[key]}) + 2
            if cost > capacity:
                # Preserve every character even for a single oversized imported paragraph.
                mid = len(piece) // 2
                if not mid:
                    raise ValueError("context_exhausted")
                pending.extend((piece[mid:], piece[:mid]))
                continue
            if batch and used + cost > capacity:
                yield batch
                batch = {}
                used = 0
            number += 1
            batch[number] = key, piece
            used += cost
    if batch:
        yield batch


def _split(batch: Batch) -> tuple[Batch, Batch]:
    entries = list(batch.items())
    if len(entries) > 1:
        half = len(entries) // 2
        return dict(entries[:half]), dict(entries[half:])
    ((number, (key, piece)),) = entries
    middle = len(piece) // 2
    if not middle:
        raise ValueError("context_exhausted")
    return {number: (key, piece[:middle])}, {number: (key, piece[middle:])}


def fingerprint(data: object) -> str:
    return hashlib.sha256(
        json.dumps(data, ensure_ascii=False, separators=(",", ":")).encode()
    ).hexdigest()


def _verify(
    raw: str,
    batch: Batch,
    originals: dict[str, str],
    marked: dict[int, str],
    spans: dict[str, list[Span]],
    findings: list[Finding],
) -> Output:
    try:
        output = Output.model_validate_json(raw)
    except ValueError:
        raise ValueError("invalid_text_review") from None
    if len({item.number for item in output.checks}) != len(output.checks):
        raise ValueError("invalid_text_review")
    for assessment in output.checks:
        if marked.get(assessment.number) != assessment.quote or not assessment.reason.strip():
            raise ValueError("invalid_text_review")
    if any(not h.hide for h in output.hides):
        raise ValueError("invalid_text_review")
    for item in [*output.findings, *output.hides]:
        if item.number not in batch:
            raise ValueError("invalid_text_review")
        key, piece = batch[item.number]
        quote = item.quote
        reason = item.reason.strip()
        replacement = item.replacement.strip()
        start = originals[key].find(quote)
        end = start + len(quote)
        if (
            not reason
            or not quote.strip()
            or (not item.hide and not any(c.isalnum() for c in quote))
            or (item.hide and (item.replacement != "" or piece != originals[key]))
            or quote not in piece
            or start != originals[key].rfind(quote)
            or replacement == quote.strip()
        ):
            raise ValueError("invalid_text_review")
        if item.hide and protected(originals[key]):
            continue
        prior = spans.setdefault(key, [])
        span = (start, end, replacement, item.hide)
        if span in prior:
            continue
        if any(
            item.hide or hidden or (start < right and left < end)
            for left, right, _, hidden in prior
        ):
            raise ValueError("invalid_text_review")
        prior.append(span)
        findings.append(
            Finding(
                segment_id=key, reason=reason, quote=quote, replacement=replacement, hide=item.hide
            )
        )
    return output


async def review(
    token: responses.Access | MeetingTask,
    model: str,
    passages: list[tuple[str, str]],
    *,
    check: Callable[[], Awaitable[None]] | None = None,
    context: int | None = None,
    focus: dict[str, str] | None = None,
    assessments: dict[str, Assessment] | None = None,
    noise: dict[str, str] | None = None,
    resume: dict[str, str] | None = None,
    checkpoint: Callable[[str, str], Awaitable[None]] | None = None,
    notify: Notify | None = None,
) -> list[Finding]:
    originals = dict(passages)
    if len(originals) != len(passages):
        raise ValueError("duplicate_segment")
    target = token if isinstance(token, generation.Target) else None
    config = profile.resolve(token.source if not isinstance(token, str) else "subscription", model)
    limit = min(config.context, context if context is not None else config.context)
    reserve = config.parameters.max_tokens or min(8192, limit // 4)
    overhead = estimate(INSTRUCTIONS + (target.instructions if target else "")) + 128
    if focus:
        overhead += estimate(FOCUS) + 32
    capacity = limit - reserve - overhead
    findings: list[Finding] = []
    spans: dict[str, list[Span]] = {}
    margin = min(96, max(0, (capacity - 128) // 16))
    hints = {**(noise or {}), **clues(passages)}
    planned = list(_batches(passages, capacity, focus))
    if len(planned) > 1 and margin:
        planned = list(_batches(passages, capacity - margin * 6, focus))
    # A provider can report a smaller limit than advertised. Keep fallback
    # requests lean so optional hints cannot outweigh the text we just removed.
    groups = [(group, False) for group in reversed(planned)]
    previous = ""
    done = 0
    received = 0

    def update(phase: str) -> None:
        if notify:
            notify(
                phase,
                batch[next(iter(batch))][0],
                batch[next(reversed(batch))][0],
                done,
                len(passages),
                received,
            )

    async def emit(delta: str) -> None:
        nonlocal received
        received += len(delta)
        update("receiving")

    while groups:
        batch, reduced = groups.pop()
        upcoming = groups[-1][0] if groups else None
        if check:
            await check()
        data = {n: text for n, (_, text) in batch.items()}
        messages = [
            {"role": "user", "content": json.dumps(data, ensure_ascii=False, separators=(",", ":"))}
        ]
        marked = {
            n: focus[key]
            for n, (key, piece) in batch.items()
            if focus and key in focus and focus[key] in piece
        }
        suspects = {
            n: hints[k] for n, (k, piece) in batch.items() if k in hints and piece == originals[k]
        }
        if suspects and not reduced:
            note = {"role": "user", "content": json.dumps({"noise_candidates": suspects})}
            if estimate([*messages, note, marked]) <= capacity:
                messages.append(note)
        instructions = INSTRUCTIONS
        partial = [n for n, (key, piece) in batch.items() if piece != originals[key]]
        if partial:
            instructions += PARTIAL.format(numbers=partial)
        if marked:
            messages.append(
                {"role": "user", "content": json.dumps({"attention": marked}, ensure_ascii=False)}
            )
            instructions += FOCUS
        if not reduced and margin and (previous or upcoming):
            adjacent = {
                "previous": previous[-margin:],
                "next": next(iter(upcoming.values()))[1][:margin] if upcoming else "",
            }
            extra = {"role": "user", "content": json.dumps(adjacent, ensure_ascii=False)}
            if estimate([*messages, extra]) <= capacity:
                messages.append(extra)
        digest = fingerprint([instructions, model, messages])
        saved = resume.get(digest) if resume else None
        received = 0
        if isinstance(saved, str):
            raw = saved
        elif isinstance(token, MeetingTask):
            update("text")
            raw = await token.proofread(instructions, messages)
        else:
            update("text")
            try:
                reply = await responses.chat(
                    token,
                    model,
                    instructions=instructions,
                    tools=[],
                    emit=emit,
                    messages=messages,
                )
            except CapacityExceeded:
                # Discard any truncated output. Remember the split so resume never
                # resends a known oversized parent or its completed children.
                raw = SPLIT
            else:
                content = reply.get("content")
                if not isinstance(content, str) or content == SPLIT or reply.get("tool_calls"):
                    raise ValueError("invalid_text_review")
                raw = content
        if raw == SPLIT:
            left, right = _split(batch)
            if checkpoint:
                await checkpoint(digest, SPLIT)
            groups.extend(((right, True), (left, True)))
            continue
        update("verify")
        output = _verify(raw, batch, originals, marked, spans, findings)
        previous = batch[next(reversed(batch))][1]
        if assessments is not None:
            for assessment in output.checks:
                assessments[batch[assessment.number][0]] = assessment
        if checkpoint:
            await checkpoint(digest, output.model_dump_json())
        keys = {key for key, _ in batch.values()}
        if upcoming:
            keys.discard(next(iter(upcoming.values()))[0])
        done += len(keys)
    return findings
