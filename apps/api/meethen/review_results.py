"""One versioned set of suggestions for manual and queued transcript review."""

import hashlib
from dataclasses import dataclass
from typing import Any
from uuid import uuid4

from fastapi import HTTPException
from sqlalchemy import select
from sqlalchemy.orm import Session

from .ai.agents.text_review import Finding
from .draft_models import Binding
from .models import TranscriptSegment
from .processing_state import finding_rank
from .processing_tables import Processing
from .review_candidates import priority, review_stamp, scan, signals

type Review = dict[str, Any]


@dataclass
class Transcript:
    version: str
    numbers: dict[str, int]
    texts: dict[str, str]
    revisions: dict[str, str]
    stamps: dict[str, str]

    def matches(self, finding: Review) -> bool:
        key = finding["segment_id"]
        text = self.texts.get(key)
        return bool(
            text
            and finding.get("before") == text
            and finding.get("revision") == self.revisions.get(key)
            and finding.get("quote")
            and finding["quote"] in text
        )

    def coverage(self, review: Review) -> dict[str, Any]:
        checked = review.get("checked", {})
        reviewed, changed = [], []
        for key, stamp in self.stamps.items():
            prior = checked.get(key, {})
            if prior.get("stamp") == stamp and not prior.get("text_pending"):
                reviewed.append(self.numbers[key])
            elif key in checked or key in self.revisions:
                changed.append(self.numbers[key])
        return {
            "total": len(self.numbers),
            "available": [self.numbers[k] for k in self.texts],
            "reviewed": reviewed,
            "changed": changed,
        }

    def select(self, first: int, last: int, changed_only: bool, review: Review) -> set[str]:
        if not 1 <= first <= last <= len(self.numbers):
            raise HTTPException(422, "review_range_invalid")
        changed = set(self.coverage(review)["changed"]) if changed_only else None
        return {
            k
            for k in self.texts
            if first <= self.numbers[k] <= last and (changed is None or self.numbers[k] in changed)
        }

    def pending(
        self,
        selected: set[str],
        review: Review,
        listen: bool,
        *,
        reuse: bool = True,
        full: bool = False,
        action: str = "",
    ) -> list[tuple[str, str]]:
        result = []
        for key, text in self.texts.items():
            if key not in selected:
                continue
            prior = review.get("checked", {}).get(key, {})
            current = prior.get("stamp") == self.stamps[key]
            if not action and prior.get("text_pending"):
                result.append((key, text))
                continue
            if action == "single" and not current and prior:
                # Earlier edits refreshed individual findings without renewing the
                # passage review. Only an explicit single-clip request can use them.
                entries = [f for f in review.get("findings", []) if f["segment_id"] == key]
                if entries and all(self.matches(f) for f in entries):
                    result.append((key, text))
                continue
            if action and (
                not current
                or prior.get("confirmed")
                or (
                    action == "retry"
                    and (prior.get("audio") != "unverified" or not prior.get("clips"))
                )
                or (action == "more" and "deferred" not in prior.get("clips", {}).values())
            ):
                continue
            needs_audio = listen and (
                bool(action)
                or not prior.get("listen")
                or "clips" not in prior
                or prior.get("audio") in ("unverified", "deferred")
                or (full and prior.get("audio") not in ("listened", "unclear"))
            )
            if prior.get("stamp") == self.stamps[key] and (
                prior.get("confirmed") or (reuse and not needs_audio)
            ):
                continue
            result.append((key, text))
        return result

    def reuse_text(
        self, passages: list[tuple[str, str]], review: Review, *, audio_only: bool = False
    ) -> dict[str, list[Finding]]:
        reused: dict[str, list[Finding]] = {}
        for key, _ in passages:
            prior = review.get("checked", {}).get(key, {})
            if audio_only or (
                prior.get("stamp") == self.stamps[key] and not prior.get("text_pending")
            ):
                reused[key] = []
        for f in review.get("findings", []):
            if f["segment_id"] in reused:
                reused[f["segment_id"]].append(Finding.model_validate(f))
        return reused

    def audio_summary(self, review: Review) -> Review:
        clips: dict[str, str] = {}
        failed = deferred = skipped = 0
        reasons: set[str] = set()
        for k, item in review.get("checked", {}).items():
            if self.stamps.get(k) != item.get("stamp") or not item.get("listen"):
                continue
            clips.update(item.get("clips", {}))
            if item.get("error"):
                reasons.add(item["error"])
            if not item.get("confirmed"):
                failed += item.get("audio") == "unverified" and bool(item.get("clips"))
                deferred += "deferred" in item.get("clips", {}).values()
                skipped += item.get("audio") == "skipped"
        models = sorted(
            {
                v["codex_model"]
                for k, v in review.get("checked", {}).items()
                if self.stamps.get(k) == v.get("stamp") and v.get("codex_model")
            }
        )
        return dict(
            **({"codex_models": models} if models else {}),
            total=len(clips),
            done=sum(v in ("listened", "unclear") for v in clips.values()),
            unclear=sum(v == "unclear" for v in clips.values()),
            failed=failed,
            deferred=deferred,
            skipped=skipped,
            reasons=sorted(reasons),
        )


def transcript(session: Session, mid: str) -> Transcript:
    digest = hashlib.sha256()
    numbers: dict[str, int] = {}
    revisions: dict[str, str] = {}
    texts = {
        k: text
        for k, text, _, _ in scan(session, mid, digest, revisions=revisions, numbers=numbers)
    }
    stamps = {k: review_stamp(text, revisions.get(k)) for k, text in texts.items()}
    return Transcript(digest.hexdigest(), numbers, texts, revisions, stamps)


def confirm_findings(review: Review, key: str, finding_id: str) -> Review:
    kept = [
        f
        for f in review["findings"]
        if f["segment_id"] == key and (not finding_id or f.get("id") == finding_id)
    ]
    remaining = [f for f in review["findings"] if f not in kept]
    checked = dict(review.get("checked", {}))
    prior = checked.get(key, {})
    if kept:
        stamp = review_stamp(kept[0]["before"], kept[0].get("revision"))
        dismissed = set(prior.get("dismissed", [])) if prior.get("stamp") == stamp else set()
        dismissed.update(f["quote"] for f in kept)
        checked[key] = {
            **(prior if prior.get("stamp") == stamp else {}),
            "stamp": stamp,
            "dismissed": sorted(dismissed),
            "confirmed": not any(f["segment_id"] == key for f in remaining),
        }
        if checked[key]["confirmed"]:
            checked[key].pop("text_pending", None)
        elif prior.get("stamp") != stamp:
            checked[key]["text_pending"] = True
    return {**review, "checked": checked, "findings": remaining, "id": uuid4().hex}


def apply_findings(
    review: Review, row: TranscriptSegment, ids: list[str], text: str, revision: str
) -> Review:
    """Carry text review forward only for the exact corrections the user accepted."""
    wanted = set(ids)
    before = row.text
    old_revision = row.evidence.get("correction")
    findings = review.get("findings", [])
    chosen = [f for f in findings if f.get("id") in wanted]
    if len(chosen) != len(ids):
        raise HTTPException(409, "transcript_conflict")
    expected = before
    limit = len(before)
    for item in sorted(chosen, key=lambda f: before.find(f["quote"]), reverse=True):
        quote = item["quote"]
        start = before.find(quote)
        end = start + len(quote)
        if (
            item["segment_id"] != row.id
            or item.get("before") != before
            or item.get("revision") != old_revision
            or item.get("hide")
            or not item.get("replacement")
            or not quote
            or start < 0
            or start != before.rfind(quote)
            or end > limit
        ):
            raise HTTPException(409, "transcript_conflict")
        expected = expected[:start] + item["replacement"] + expected[end:]
        limit = start
    if expected != text:
        raise HTTPException(409, "transcript_conflict")

    checked = dict(review.get("checked", {}))
    prior = checked.get(row.id, {})
    # Recording verdicts and clip identities belong to the previous wording.
    if prior.get("stamp") == review_stamp(before, old_revision):
        updated = {"stamp": review_stamp(text, revision), "dismissed": prior.get("dismissed", [])}
        if prior.get("text_pending"):
            updated["text_pending"] = True
        if prior.get("uncertain") and prior["uncertain"] in text:
            updated["uncertain"] = prior["uncertain"]
        checked[row.id] = updated
    remaining = [f for f in findings if f.get("id") not in wanted]
    return {**review, "checked": checked, "findings": remaining, "id": uuid4().hex}


def store(
    session: Session,
    row: Processing,
    source: Transcript,
    passages: list[tuple[str, str]],
    findings: list[Finding],
    audio: str,
    binding: Binding,
    listen: bool,
    effort: str | None,
    report: Review | None = None,
    *,
    audio_only: bool = False,
) -> Review:
    review = row.review
    checked = dict(review.get("checked", {}))
    selected = dict(passages)
    merged = [f for f in review.get("findings", []) if f["segment_id"] not in selected]
    for key, text in passages:
        if source.texts.get(key) != text:
            raise HTTPException(409, "preview_changed")
        prior = checked.get(key, {})
        stamp = source.stamps[key]
        checked[key] = {
            "stamp": stamp,
            "listen": listen,
            **(report or {}).get(key, {"audio": audio}),
            "dismissed": prior.get("dismissed", []) if stamp == prior.get("stamp") else [],
        }
        # A single clip can be checked after an edit. Never count that as a new
        # text review, even if an audio retry later succeeds.
        if audio_only and (stamp != prior.get("stamp") or prior.get("text_pending")):
            checked[key]["text_pending"] = True
    originals = {
        s.id: s
        for s in session.scalars(
            select(TranscriptSegment).where(
                TranscriptSegment.meeting_id == row.meeting_id,
                TranscriptSegment.id.in_({f.segment_id for f in findings}),
            )
        )
    }
    for item in findings:
        key = item.segment_id
        if key not in selected or key not in originals:
            raise HTTPException(409, "preview_changed")
        if item.quote in checked[key]["dismissed"]:
            continue
        origin = originals[key]
        merged.append(
            {
                **item.model_dump(),
                "id": uuid4().hex,
                "before": origin.text,
                "revision": source.revisions.get(key),
                "number": source.numbers[key],
                "start_ms": origin.start_ms,
                "end_ms": origin.end_ms,
                "priority": priority(signals(origin.text, origin.overlap, origin.avg_logprob)),
            }
        )
    row.review = {
        "id": uuid4().hex,
        "version": source.version,
        "checked": checked,
        "findings": sorted(merged, key=finding_rank),
        "audio": audio,
        "model": binding.model,
        "listen": listen,
        "effort": effort,
        "validated": review.get("validated", {}),
    }
    return row.review
