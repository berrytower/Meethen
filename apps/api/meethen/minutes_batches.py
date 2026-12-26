"""Plan bounded minutes requests and reduce cited notes in transcript order."""

from collections.abc import Awaitable, Callable, Iterable, Iterator, Sequence
from dataclasses import replace

from fastapi import HTTPException
from fastapi.concurrency import run_in_threadpool

from . import draft_models
from .ai import profile, responses
from .ai.agents import minutes
from .ai.assignments import MeetingTask
from .ai.budget import estimate
from .ai.prompts import minutes as prompt

type Checkpoints = dict[tuple[int, int], minutes.Content]
type Progress = Callable[[int, int, int], Awaitable[None]]


def deployment(binding: draft_models.Binding | None) -> tuple[str, str]:
    if isinstance(binding, draft_models.WorkspaceBinding):
        return binding.source, binding.provider_model
    return "subscription", binding.model if binding else ""


def data_budget(
    binding: draft_models.Binding | None,
    destination: draft_models.Destination | None,
    instructions: str,
    schema: object,
) -> int:
    """Reserve space for the reviewed guidance, JSON schema, framing and completion."""
    config = profile.resolve(*deployment(binding))
    context = getattr(destination, "context", config.context)
    output = config.parameters.max_tokens or min(8192, context // 4)
    overhead = (
        estimate(instructions) + getattr(binding, "instructions_tokens", 0) + estimate(schema) + 128
    )
    return int(context - output - overhead)


def input_budget(
    language: prompt.Language,
    binding: draft_models.Binding | None,
    destination: draft_models.Destination | None,
) -> int:
    instructions = prompt.instructions(language, *deployment(binding), "reduce")
    return data_budget(binding, destination, instructions, prompt.schema()) - estimate(
        {"records": []}
    )


def _cost(row: minutes.Source | minutes.Note) -> int:
    return estimate(row.record()) + 1  # comma between records


def _fragments(row: minutes.Source, budget: int) -> Iterator[minutes.Source]:
    """Only split an oversized single passage. Keep every character and its source ID."""
    cost = _cost(row)
    if cost <= budget:
        yield row
        return
    text_cost = max(1, cost - _cost(row.model_copy(update={"text": ""})))
    start = 0
    while start < len(row.text):

        def fragment(end: int, offset: int = start) -> minutes.Source:
            return minutes.Fragment(
                **row.model_dump(exclude={"text"}), text=row.text[offset:end], offset=offset
            )

        # Start with the passage's observed token density. Mixed text may need
        # a bounded search. Each actual outgoing fragment is checked separately.
        low, high = start, min(start + budget * 4, len(row.text))
        room = budget - _cost(fragment(start))
        middle = min(high, start + max(1, room * len(row.text) // text_cost))
        while low < high:
            size = _cost(fragment(middle))
            if size > budget:
                high = middle - 1
            else:
                low = middle
                if size >= budget * 0.95:
                    break
            middle = (low + high + 1) // 2
        if low == start:
            raise HTTPException(422, "minutes_range_too_large")
        if low < len(row.text):
            boundary = start + (low - start) * 3 // 4
            stop = max(row.text.rfind(mark, boundary, low) for mark in "\n。！？.!? ")
            if stop >= boundary:
                low = stop + 1
        yield fragment(low)
        start = low


def _pack[T: (minutes.Source, minutes.Note)](rows: Iterable[T], budget: int) -> list[list[T]]:
    batches: list[list[T]] = []
    used = 0
    for row in rows:
        cost = _cost(row)
        if cost > budget:
            raise HTTPException(422, "minutes_range_too_large")
        if not batches or used + cost > budget or batches[-1][-1].number == row.number:
            batches.append([])
            used = 0
        batches[-1].append(row)
        used += cost
    return batches


def plan(rows: list[minutes.Source], budget: int) -> list[list[minutes.Source]]:
    return _pack((part for row in rows for part in _fragments(row, budget)), budget)


def _next_level(
    parts: list[minutes.Content], sources: dict[str, minutes.Source], budget: int
) -> list[list[minutes.Note]]:
    notes = minutes.notes(parts, sources)
    # Repeating every timestamp can cost more than the notes themselves. When
    # necessary keep that mapping local. No prose or underlying citation is dropped.
    if all(_cost(note) <= budget for note in notes):
        batches = _pack(notes, budget)
        if len(batches) < len(parts):
            return batches
    batches = _pack((replace(note, compact=True) for note in notes), budget)
    # Never silently drop final batches or loop when the model fails to condense.
    if len(batches) >= len(parts):
        raise HTTPException(502, "invalid_draft")
    return batches


async def organize(
    bearer: responses.Access | MeetingTask,
    model: str,
    language: prompt.Language,
    rows: list[minutes.Source],
    budget: int,
    expected: int,
    cache: Checkpoints,
    progress: Progress,
    checkpoint: Callable[[Checkpoints], Awaitable[None]] | None = None,
) -> minutes.Content:
    # The reviewed source, budget and prompt are rechecked before dispatch.
    if isinstance(bearer, MeetingTask):
        if expected != 1:
            raise HTTPException(422, "minutes_range_too_large")
        raw = await bearer.organize(language, [row.record() for row in rows])
        return minutes.decode(raw, rows)
    if expected == 1:
        return await minutes.generate(bearer, model, language, rows)
    groups: Sequence[list[minutes.Source] | list[minutes.Note]] = await run_in_threadpool(
        plan, rows, budget
    )
    if len(groups) != expected:
        raise HTTPException(409, "preview_changed")
    sources = {row.id: row for row in rows}
    depth = 0
    while True:
        parts: list[minutes.Content] = []
        total = len(groups)
        for current, group in enumerate(groups, 1):
            key = (depth, current)
            if key in cache:
                parts.append(cache[key])
                continue
            await progress(depth, current, total)
            stage: prompt.Stage = "chunk" if depth == 0 else "merge" if total == 1 else "reduce"
            content = await minutes.generate(bearer, model, language, group, stage=stage)
            if total == 1:
                return content
            cache[key] = content
            if checkpoint:
                await checkpoint(cache)
            parts.append(content)
        try:
            groups = await run_in_threadpool(_next_level, parts, sources, budget)
        except HTTPException:
            # The most recent level cannot be reduced. A new consent can retry
            # that level instead of replaying the same impossible input forever.
            for current in range(1, total + 1):
                cache.pop((depth, current), None)
            if checkpoint:
                await checkpoint(cache)
            raise
        depth += 1
