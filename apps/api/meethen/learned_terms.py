"""Derive local spelling suggestions from surviving, user-approved transcript revisions."""

import re
from collections import defaultdict
from os.path import commonprefix
from typing import Literal

from pydantic import BaseModel, ConfigDict
from sqlalchemy import select
from sqlalchemy.orm import Session, selectinload

from .models import EntityRevision, TranscriptSegment
from .review_candidates import signals
from .schemas import TranscriptSegmentOut

_RISK = re.compile(
    r"[\d零〇一二兩三四五六七八九十百千萬億不未沒无無否非別勿]|明年|去年|今天|昨天|明天|下週|本週|改由|負責|交給|承辦|指派|經手|安排|\b(?:no|never|without|yes|today|yesterday|next|will|must|can|should)\b",
    re.I,
)
_WORD = re.compile(r"[a-zA-Z\u3400-\u9fff]{2,20}")


class Term(BaseModel):
    original: str
    replacement: str
    count: int


class Update(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    original: str
    replacement: str
    value: str | None


class Evidence(BaseModel):
    quote: str
    replacement: str
    count: int
    confidence: Literal["history", "context", "ambiguous"]
    alternatives: int


class Hint(Evidence):
    passage: TranscriptSegmentOut
    revision: str | None


def _safe(value: str) -> bool:
    return bool(
        _WORD.fullmatch(value) and not _RISK.search(value) and not signals(value, False, None)
    )


def _difference(old: str, new: str) -> tuple[str, str] | None:
    if any(_RISK.search(x) or signals(x, False, None) for x in (old, new)):
        return None
    start = len(commonprefix([old, new]))
    tail = len(commonprefix([old[start:][::-1], new[start:][::-1]]))
    a, b = old[start : len(old) - tail], new[start : len(new) - tail]
    if (
        not old[:start].strip()
        and not old[len(old) - tail :].strip("。！？.!? ")
        and any(len(word) > 4 and not word.isascii() for word in (a, b))
    ):
        return None
    if (
        not _safe(a)
        or not _safe(b)
        or (max(len(a), len(b)) > 10 and not (a.isascii() or b.isascii()))
    ):
        return None
    return a, b


type Sources = dict[tuple[str, str], list[tuple[EntityRevision, str]]]


def _sources(session: Session) -> Sources:
    # A restoration rolls back contributions to the restored text. Repeated saves
    # of a pair in the same passage count once, even if wording around it changed.
    history: dict[str, list[EntityRevision]] = defaultdict(list)
    for row in session.scalars(
        select(EntityRevision)
        .where(EntityRevision.entity_type == "transcript", EntityRevision.action == "correct")
        .order_by(EntityRevision.created_at, EntityRevision.id)
    ):
        for key, snapshot in row.after.items():
            chain = history[key]
            for i, past in enumerate(chain):
                if past.before[key]["text"] == snapshot["text"]:
                    del chain[i:]
                    break
            else:
                chain.append(row)
    sources: Sources = defaultdict(list)
    for key, chain in history.items():
        if not chain:
            continue
        current = chain[-1].after[key]["text"]
        for row in chain:
            snapshot = row.after[key]
            diff = _difference(row.before[key]["text"], snapshot["text"])
            if diff and diff[1] in current and (term := snapshot.get("learned", diff[1])):
                sources[diff[0], term].append((row, key))
    return sources


def terms(session: Session) -> list[Term]:
    return sorted(
        [
            Term(original=a, replacement=b, count=len({k for _, k in refs}))
            for (a, b), refs in _sources(session).items()
        ],
        key=lambda t: (-t.count, t.original, t.replacement),
    )


def update(session: Session, change: Update) -> bool:
    if change.value is not None and (not _safe(change.value) or change.value == change.original):
        return False
    refs = _sources(session).get((change.original, change.replacement), [])
    for row, key in refs:
        row.after = {**row.after, key: {**row.after[key], "learned": change.value}}
    return bool(refs)


def candidates(session: Session, passages: list[tuple[str, str]]) -> dict[str, Evidence]:
    known: dict[str, dict[str, int]] = defaultdict(dict)
    for term in terms(session):
        known[term.original][term.replacement] = term.count
    result: dict[str, Evidence] = {}
    if not known:
        return result
    seg = TranscriptSegment
    checked = set(
        session.scalars(
            select(seg.id).where(
                seg.id.in_([key for key, _ in passages]),
                seg.evidence["correction"].as_string().is_not(None),
                seg.evidence["reviewed"].as_boolean().is_not(False),
            )
        )
    )
    # Prefer longer terms; don't match a name embedded in another Latin word.
    words = sorted(known, key=len, reverse=True)
    for i, (key, text) in enumerate(passages):
        if key in checked:
            continue
        for word in words:
            if word not in text or (
                word.isascii()
                and not re.search(r"(?<![A-Za-z])" + re.escape(word) + r"(?![A-Za-z])", text)
            ):
                continue
            nearby = passages[max(0, i - 1) : i + 2]
            choices = {new: n for new, n in known[word].items() if word in text.replace(new, "")}
            if not choices:
                continue
            contextual = {
                name
                for name in choices
                if any(name in local.replace(word, "") for _, local in nearby)
            }
            selected = contextual or choices.keys()
            unique = text.find(word) == text.rfind(word)
            replacement = next(iter(selected)) if len(selected) == 1 and unique else ""
            result[key] = Evidence(
                quote=word,
                replacement=replacement,
                count=choices.get(replacement, sum(choices.values())),
                confidence="ambiguous"
                if not replacement
                else "context"
                if contextual
                else "history",
                alternatives=len(choices),
            )
            break
    return result


def hints(session: Session, mid: str) -> list[Hint]:
    segment = TranscriptSegment
    passages = [
        (key, text)
        for key, text in session.execute(
            select(segment.id, segment.text)
            .where(segment.meeting_id == mid)
            .order_by(segment.sequence)
        )
    ]
    found = candidates(session, passages)
    if not found:
        return []
    rows = list(
        session.scalars(
            select(TranscriptSegment)
            .where(TranscriptSegment.meeting_id == mid, segment.id.in_(list(found)[:100]))
            .options(selectinload(TranscriptSegment.speaker))
            .order_by(TranscriptSegment.sequence)
        )
    )
    originals = dict(passages)
    return [
        Hint(
            passage=TranscriptSegmentOut.model_validate(row),
            revision=row.evidence.get("correction"),
            **found[row.id].model_dump(),
        )
        for row in rows
        if originals[row.id] == row.text
    ]
