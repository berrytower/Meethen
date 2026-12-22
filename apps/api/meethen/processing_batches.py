"""Resume only batches bound to the same input, connection and prompt."""

import hashlib
from collections.abc import Awaitable, Callable
from difflib import SequenceMatcher
from typing import Any

from . import minutes_batches
from .ai.agents import minutes
from .processing_state import PENDING


def fingerprint(*values: Any) -> str:
    return hashlib.sha256(repr(values).encode()).hexdigest()


def pack(content: minutes.Content) -> dict[str, Any]:
    return {
        "content": content.model_dump(),
        "terms": [p.terms for _, group in content.sections() for p in group],
    }


def unpack(entry: dict[str, Any], valid: set[str]) -> minutes.Content:
    content = minutes.Content.model_validate(entry["content"])
    for item, terms in zip(
        (p for _, group in content.sections() for p in group), entry["terms"], strict=True
    ):
        if not set(item.citations) <= valid:
            raise ValueError("invalid_checkpoint")
        item._terms = terms
    return content


class Batches:
    def __init__(self, data: dict[str, Any], save: Callable[[], Awaitable[None]], valid: set[str]):
        self.data = data
        self.save = save
        self.valid = valid

    def read(self) -> minutes_batches.Checkpoints:
        return {(d, i): unpack(value, self.valid) for d, i, value in self.data.get("parts", [])}

    async def checkpoint(self, cache: minutes_batches.Checkpoints) -> None:
        self.data["parts"] = [[d, i, pack(v)] for (d, i), v in cache.items()]
        await self.save()

    async def complete(self, content: minutes.Content) -> None:
        self.data.clear()
        self.data["result"] = pack(content)
        await self.save()


def match(points: dict[str, dict[str, Any]], fresh: minutes.Content) -> dict[str, minutes.Item]:
    """Match siblings by claim, never assume regenerated lists keep their order."""
    result: dict[str, minutes.Item] = {}
    for section, group in fresh.sections():
        old = {k: v for k, v in points.items() if k.split(":")[0] == section}
        if not old:
            continue
        choices = {
            i: v
            for i, v in enumerate(group)
            if set(v.citations) == set(next(iter(old.values()))["citations"])
        }
        single = len(old) == len(choices) == 1
        scores = {
            (k, i): SequenceMatcher(
                None,
                point["text"].removeprefix(PENDING),
                candidate.text.removeprefix(PENDING),
                autojunk=False,
            ).ratio()
            for k, point in old.items()
            for i, candidate in choices.items()
        }
        for (key, index), score in sorted(scores.items(), key=lambda p: -p[1]):
            if index not in choices or key in result:
                continue
            if not single and (
                score < 0.45
                or any(
                    other >= score - 0.05
                    for (k, i), other in scores.items()
                    if (k == key) != (i == index) and k not in result and i in choices
                )
            ):
                continue
            result[key] = choices.pop(index)
    return result
