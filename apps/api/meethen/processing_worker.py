"""Single-owner background review and cited minutes. The database owns the queue."""

import asyncio
import hashlib
import logging
import time
from copy import deepcopy
from dataclasses import dataclass, replace
from typing import Any
from uuid import uuid4

from fastapi import HTTPException
from fastapi.concurrency import run_in_threadpool
from sqlalchemy import func, select, update
from sqlalchemy.orm import Session

from . import draft_models, minutes_batches, review_audio, review_results, workspace_preferences
from .ai.agents import minutes
from .ai.agents.text_review import Finding
from .ai.generation import Target
from .ai.prompts import minutes as prompt
from .db import SessionLocal, begin_write
from .knowledge import items
from .meeting_minutes import Selection, append_revision, selection
from .models import MeetingMinutes, TranscriptSegment
from .processing_batches import Batches, fingerprint, match, unpack
from .processing_state import PENDING, Options, mark, require_allowed, versions
from .processing_tables import Processing

log = logging.getLogger(__name__)


@dataclass
class Work:
    mid: str
    key: str
    policy: Options
    current: Selection
    first: int
    last: int
    content: dict[str, Any] | None
    metadata: dict[str, Any]
    review: dict[str, Any]
    changed: set[str]
    resume: dict[str, Any]

    @property
    def reviewing(self) -> bool:
        return self.policy.workflow != "minutes" and not (self.changed and self.content)


def _snapshot(db: Session, row: Processing) -> Work:
    mid = row.meeting_id
    prior = db.scalar(
        select(MeetingMinutes)
        .where(MeetingMinutes.meeting_id == mid)
        .order_by(MeetingMinutes.revision.desc())
        .limit(1)
    )
    total = (
        db.scalar(
            select(func.count())
            .select_from(TranscriptSegment)
            .where(TranscriptSegment.meeting_id == mid)
        )
        or 0
    )
    policy = Options.model_validate(row.options)
    review_only = policy.workflow == "review" and not row.job.get("changed")
    first, last = (prior.first, prior.last) if prior and not review_only else (1, total)
    return Work(
        mid,
        row.job["id"],
        policy,
        selection(db, mid, first, last),
        first,
        last,
        deepcopy(prior.content) if prior else None,
        deepcopy(row.items),
        deepcopy(row.review),
        set(row.job.get("changed", [])),
        deepcopy(row.job.get("resume", {})),
    )


def claim() -> Work | None:
    with SessionLocal() as db:
        candidates = (
            select(Processing.meeting_id)
            .where(Processing.status == "queued", Processing.job["after"].as_float() <= time.time())
            .limit(1)
        )
        mid = db.scalar(candidates)
        if not mid:
            return None
        db.rollback()
        begin_write(db)
        row = db.get(Processing, mid)
        if not row or row.status != "queued" or row.job["after"] > time.time():
            return None
        try:
            work = _snapshot(db, row)
        except HTTPException:
            row.status = (
                "failed"
                if db.scalar(
                    select(TranscriptSegment.id)
                    .where(TranscriptSegment.meeting_id == mid, TranscriptSegment.text != "")
                    .limit(1)
                )
                else "changed"
            )
            db.commit()
            return None
        row.status = "running"
        row.job = {
            **row.job,
            "stage": "review" if work.reviewing else "minutes",
        }
        db.commit()
        return work


def _active(db: Session, work: Work) -> Processing:
    row = db.get(Processing, work.mid)
    if not row or row.status != "running" or row.job.get("id") != work.key:
        raise HTTPException(409, "work_changed")
    current = selection(db, work.mid, work.first, work.last)
    if (current.revision, current.digest, current.metadata_digest) != (
        work.current.revision,
        work.current.digest,
        work.current.metadata_digest,
    ):
        raise HTTPException(409, "preview_changed")
    return row


def _check(work: Work) -> None:
    with SessionLocal() as db:
        _active(db, work)


def _save(work: Work, stage: str) -> None:
    with SessionLocal() as db:
        begin_write(db)
        row = _active(db, work)
        row.job = {**row.job, "stage": stage, "resume": work.resume}
        db.commit()


def _review_input(work: Work) -> tuple[list[tuple[str, str]], dict[str, list[Finding]]]:
    with SessionLocal() as db:
        _active(db, work)
        source = review_results.transcript(db, work.mid)
        passages = source.pending(
            {s.id for s in work.current.sources},
            work.review,
            work.policy.audio_enabled,
            full=work.policy.full_audio,
        )
        return passages, source.reuse_text(passages, work.review)


def _checkpoint(
    work: Work,
    binding: draft_models.Binding,
    passages: list[tuple[str, str]],
    findings: list[Finding],
    audio: str,
    report: review_audio.Progress | None = None,
) -> None:
    with SessionLocal() as db:
        begin_write(db)
        row = _active(db, work)
        if passages:
            work.review = review_results.store(
                db,
                row,
                review_results.transcript(db, work.mid),
                passages,
                findings,
                audio,
                binding,
                work.policy.audio_enabled,
                work.policy.effort,
                report,
            )
        if work.policy.workflow == "review":
            row.status = "complete"
            row.job = {"id": work.key, "stage": "complete", "model": binding.model}
            if audio == "unverified" and work.resume:
                row.job = {**row.job, "resume": work.resume}
        else:
            row.job = {**row.job, "stage": "minutes", "resume": work.resume}
        db.commit()


def _finish(
    work: Work, content: dict[str, Any], binding: draft_models.Binding, terms: dict[str, list[str]]
) -> None:
    valid = {s.id for s in work.current.sources}
    parsed = minutes.Content.model_validate(content)
    if any(
        not set(point.citations) <= valid for _, section in parsed.sections() for point in section
    ):
        raise ValueError("unverified_citation")
    with SessionLocal() as db:
        begin_write(db)
        row = _active(db, work)
        row.status = "complete"
        row.job = {"id": work.key, "stage": "complete", "model": binding.model}
        if work.review.get("audio") == "unverified" and work.resume.get("review"):
            row.job = {**row.job, "resume": {k: work.resume[k] for k in ("review", "review_key")}}
        evidence = versions(
            db, work.mid, {sid for meta in work.metadata.values() for sid in meta["citations"]}
        )
        for loc, meta in work.metadata.items():
            proposal = meta.get("suggestion")
            previous = row.items.get(loc, {}).get("suggestion")
            if proposal and proposal != previous and "sources" not in proposal:
                proposal["sources"] = {sid: evidence[sid] for sid in proposal["citations"]}
        row.items = work.metadata
        row.review = work.review
        prior = db.get(MeetingMinutes, (work.mid, work.current.revision))
        if prior and content == prior.content:
            for meta in work.metadata.values():
                if meta.get("revision") == prior.revision + 1:
                    meta["revision"] = prior.revision
                    meta["sources"] = {sid: evidence[sid] for sid in meta["citations"]}
            row.review = {
                **row.review,
                "validated": {"digest": work.current.digest, "revision": prior.revision},
            }
            db.commit()
            return
        edition = MeetingMinutes(
            meeting_id=work.mid,
            revision=work.current.revision + 1,
            first=work.first,
            last=work.last,
            total=work.current.total,
            source_digest=work.current.digest,
            request_digest=hashlib.sha256(work.key.encode()).hexdigest(),
            prompt_digest=prompt.digest(
                work.policy.ui_language, *minutes_batches.deployment(binding)
            ),
            prompt_version=prompt.VERSION,
            model=binding.model,
            content=content,
            edited=any(v["manual"] for v in work.metadata.values()),
        )
        append_revision(
            db,
            work.current,
            edition,
            terms,
            automatic=True,
            languages=(work.policy.ui_language, getattr(binding, "output_language", "ui")),
        )


def _fail(work: Work) -> None:
    with SessionLocal() as db:
        begin_write(db)
        row = db.get(Processing, work.mid)
        if row and row.status == "running" and row.job.get("id") == work.key:
            row.status = "failed"
            db.commit()


def _marked(point: dict[str, Any], pending: set[str]) -> None:
    if pending.intersection(point["citations"]):
        point["text"] = mark(point["text"])


async def process(state: Any, work: Work) -> None:
    prefs = await run_in_threadpool(workspace_preferences.preferences) if state.configured else {}
    model = work.policy.model or prefs.get("llm") or None
    account_id = None
    needs_default = work.reviewing or not prefs.get("organize_llm")
    if (
        state.configured
        and needs_default
        and not model
        and state.account
        and not work.policy.local_only
    ):
        auth = await run_in_threadpool(state.account.authorization)
        if auth:
            account_id = auth.account_id
            model = await run_in_threadpool(workspace_preferences.subscription_model, account_id)
    organize = work.policy.model or prefs.get("organize_llm") or model

    async def resolve(
        name: str | None, *, organizing: bool = False
    ) -> tuple[draft_models.Binding, draft_models.Destination]:
        effort = work.policy.effort
        if effort is None and organizing:
            effort = prefs.get("ai", {}).get("organize_reasoning")
        binding, target = await run_in_threadpool(
            draft_models.destination,
            state,
            name,
            effort,
            output_language=work.policy.output_language if organizing else None,
            local_only=work.policy.local_only,
        )
        if not binding or not target:
            raise HTTPException(409, "model_unavailable")
        if account_id and name == model and target.account_id != account_id:
            raise HTTPException(409, "subscription_changed")
        require_allowed(work.policy, target)
        return binding, target

    sources = [s for s in work.current.sources if s.text]
    hidden = {s.id for s in work.current.sources if not s.text}

    async def check(bound: draft_models.Binding) -> None:
        await run_in_threadpool(_check, work)
        await run_in_threadpool(draft_models.revalidate, state.account, bound)

    # Keep the checkpoint identity unchanged for earlier jobs.
    base = fingerprint(work.mid, work.current.digest, work.current.metadata_digest, work.policy)
    if work.policy.codex_audio:
        base = fingerprint(base, work.policy.codex_audio)
    if work.policy.audio_enabled:
        base = fingerprint(base, "audio_context")

    async def proofread() -> None:
        if work.policy.listen and work.policy.codex_audio and work.policy.local_only:
            raise HTTPException(403, "local_model_required")
        chosen, target = await resolve(model)
        passages, reused = await run_in_threadpool(_review_input, work)
        report: review_audio.Progress = {}
        if (
            work.policy.listen
            and work.policy.audio_model
            and (
                target.model != work.policy.audio_model
                or target.account_id != work.policy.audio_generation
            )
        ):
            raise HTTPException(409, "subscription_changed")
        if not passages:
            await check(chosen)
            await run_in_threadpool(
                _checkpoint, work, chosen, [], [], work.review.get("audio", "text_only")
            )
            return
        review_key = fingerprint(base, chosen, passages)

        async def checkpoint(snapshot: dict[str, Any]) -> None:
            work.resume.update(review_key=review_key, review=snapshot)
            await run_in_threadpool(_save, work, "review")

        await check(chosen)
        async with draft_models.prepare(state.account, chosen) as (token, name):
            if isinstance(token, Target):
                token = replace(token, instructions="")
            with SessionLocal() as reader:
                findings, audio = await review_audio.review_passages(
                    token,
                    name,
                    passages,
                    check=lambda: check(chosen),
                    context=getattr(target, "context", None),
                    session=reader,
                    meeting_id=work.mid,
                    listen=work.policy.audio_enabled,
                    transcript={s.id: s.text for s in sources}
                    if work.policy.audio_enabled
                    else None,
                    codex=work.policy.codex_audio,
                    full=work.policy.full_audio,
                    report=report,
                    activity=activity,
                    reused=reused,
                    previous={k: work.review["checked"][k] for k in reused},
                    checkpoint=checkpoint,
                    resume=work.resume.get("review")
                    if work.resume.get("review_key") == review_key
                    else None,
                )
        await check(chosen)
        if audio != "unverified":
            work.resume.clear()
        await run_in_threadpool(_checkpoint, work, chosen, passages, findings, audio, report)

    if work.reviewing:
        activity = review_audio.Activity(
            work.mid, {s.id: s.number for s in sources}, job_id=work.key
        )
        state.review_activity = activity
        try:
            await proofread()
        finally:
            state.review_activity = None
        if work.policy.workflow == "review":
            return
    plan, destination = await resolve(organize, organizing=True)
    pending = {f["segment_id"] for f in work.review.get("findings", [])}
    language = work.policy.ui_language
    budget = minutes_batches.input_budget(language, plan, destination)

    scope_key = fingerprint(
        base,
        work.current.revision,
        sorted(work.changed),
        sorted(pending),
        plan,
        budget,
        prompt.digest(language, *minutes_batches.deployment(plan)),
    )
    if work.resume.get("scope") != scope_key:
        work.resume.update(scope=scope_key, minutes={})

    async def save() -> None:
        await run_in_threadpool(_save, work, "minutes")

    async def progress(depth: int, current: int, total: int) -> None:
        await check(plan)

    await check(plan)
    async with draft_models.prepare(state.account, plan) as (bearer, provider_model):

        async def generate(rows: list[minutes.Source]) -> minutes.Content:
            await check(plan)
            marked = [
                s.model_copy(update={"text": PENDING + s.text}) if s.id in pending else s
                for s in rows
            ]
            count = len(minutes_batches.plan(marked, budget))
            valid = {s.id for s in rows}
            data = work.resume["minutes"].setdefault(fingerprint(sorted(valid)), {})
            if "result" in data:
                return unpack(data["result"], valid)
            batches = Batches(data, save, valid)
            result = await minutes_batches.organize(
                bearer,
                provider_model,
                language,
                marked,
                budget,
                count,
                batches.read(),
                progress,
                batches.checkpoint,
            )
            await batches.complete(result)
            return result

        terms: dict[str, list[str]] = {}
        if not work.content:
            fresh = await generate(sources)
            terms = {
                f"{name}:{i}": point.terms
                for name, section in fresh.sections()
                for i, point in enumerate(section)
            }
            content = fresh.model_dump()
            for loc, point in items(content):
                _marked(point, pending)
                work.metadata[loc] = {
                    "id": uuid4().hex,
                    "manual": False,
                    "citations": point["citations"],
                    "revision": 1,
                }
        else:
            content = deepcopy(work.content)
            cache: dict[frozenset[str], dict[str, minutes.Item]] = {}
            for loc, point in items(content):
                refs = set(point["citations"])
                if work.changed and not work.changed.intersection(refs):
                    continue
                meta = work.metadata.setdefault(
                    loc,
                    {
                        "id": uuid4().hex,
                        "manual": True,
                        "citations": point["citations"],
                        "revision": work.current.revision,
                    },
                )
                if not refs:
                    continue
                if hidden.intersection(refs):
                    meta.pop("suggestion", None)
                    meta["hidden"] = True
                    continue
                meta.pop("hidden", None)
                scope = frozenset(refs)
                if scope not in cache:
                    fresh = await generate([s for s in sources if s.id in refs])
                    siblings = {k: v for k, v in items(content) if set(v["citations"]) == refs}
                    cache[scope] = match(siblings, fresh)
                replacement = cache[scope].get(loc)
                if replacement:
                    candidate = replacement.model_dump()
                else:
                    candidate = {"text": mark(point["text"]), "citations": point["citations"]}
                _marked(candidate, pending)
                if meta["manual"] or not replacement:
                    meta["suggestion"] = {
                        "id": uuid4().hex,
                        "previous": point["text"],
                        "text": candidate["text"] if replacement else "",
                        "citations": point["citations"],
                    }
                else:
                    meta.pop("suggestion", None)
                    terms[loc] = replacement.terms if replacement else []
                    point.update(candidate)
                    meta.update(citations=point["citations"], revision=work.current.revision + 1)
    await check(plan)
    await run_in_threadpool(_finish, work, content, plan, terms)


def recover(*, unsent: bool = False) -> None:
    with SessionLocal.begin() as db:
        db.execute(
            update(Processing)
            .where(Processing.status == "running")
            .values(status="queued" if unsent else "paused")
        )


async def serve(state: Any, speech: Any) -> None:
    await run_in_threadpool(recover)
    while True:
        await asyncio.sleep(1)
        if state.busy or getattr(speech, "current", None):
            continue
        try:
            work = await run_in_threadpool(claim)
            if work:
                if state.busy or getattr(speech, "current", None):
                    await run_in_threadpool(recover, unsent=True)
                    continue
                state.busy = True
                try:
                    async with asyncio.timeout(1800):
                        await process(state, work)
                except Exception as exc:
                    log.warning("Meeting processing paused (%s)", type(exc).__name__)
                    await run_in_threadpool(_fail, work)
                finally:
                    state.busy = False
        except Exception as exc:
            log.warning("Unable to check meeting queue (%s)", type(exc).__name__)
