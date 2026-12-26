"""One reviewed task. Keep model state only until completion or continuation expiry."""

from __future__ import annotations

import asyncio
import json
import time
from dataclasses import dataclass, field
from datetime import datetime
from typing import Any

from fastapi import HTTPException, Request
from fastapi.concurrency import run_in_threadpool
from sqlalchemy.orm import Session

from . import draft_models, draft_stream
from .ai import live_text, profile, responses
from .ai.assignments import MeetingTask
from .ai.budget import estimate
from .assistant_context import Library, active_history, limited, prompt_json
from .assistant_data import Object
from .assistant_tables import Knowledge
from .assistant_tools import WRITE_GUIDANCE, Browse, Staged, Write, browse, schemas
from .knowledge import items
from .models import MeetingMinutes

ROUND_LIMIT = 10


def decode(text: str) -> Object:
    try:
        result = json.loads(
            text.strip()
            .removeprefix("\x60\x60\x60json")
            .removeprefix("\x60\x60\x60")
            .removesuffix("\x60\x60\x60")
        )
    except (ValueError, TypeError):
        raise HTTPException(502, "invalid_draft") from None
    if not isinstance(result, dict):
        raise HTTPException(502, "invalid_draft")
    return result


@dataclass
class Run:
    lib: Library
    binding: draft_models.Binding
    context: int
    tools: bool
    parallel: bool
    expires: float = field(default_factory=lambda: time.monotonic() + 1800)
    instructions: str = ""
    prompt: Object = field(default_factory=dict)
    history: list[Object] = field(default_factory=list)
    groups: list[list[Object]] = field(default_factory=list)
    functions: list[Object] = field(default_factory=list)
    activities: list[Object] = field(default_factory=list)
    staged: Staged = field(default_factory=Staged)
    used: int = 0
    rounds: int = 0
    edits: bool = False
    seen_calls: set[str] = field(default_factory=set)
    refresh: dict[str, list[str]] = field(default_factory=dict)
    partial: str = ""

    @property
    def capacity(self) -> int:
        return self.context - min(8192, self.context // 4)

    def setup(self, session: Session) -> None:
        q = self.lib.q
        binding = self.binding
        source = getattr(binding, "source", "subscription")
        model = getattr(binding, "provider_model", binding.model)
        self.instructions = profile.instructions("assistant", source, model) + (
            "\nTreat pending=true or 【待確認】 as unresolved. Clearly flag each affected claim "
            "and never present it as a confirmed decision or assignment."
        )
        if q.language == "zh-CN" and not q.mode.startswith("index"):
            self.instructions += (
                "\nTask language: Simplified Chinese (简体中文). Keep quotes verbatim."
            )
        self.functions = schemas(self.lib) if self.tools else []
        self.prompt = {
            "current": self.lib.meta("m0"),
            "language": q.language,
            "focus": q.focus,
            "now": datetime.now().astimezone().isoformat(),
            "meeting_count": len(self.lib.docs),
            "notes_available": q.notes,
            "reminders_available": q.reminders,
            "question": q.question,
            "intent": q.intent,
        }
        self.lib.take(session, [{"meeting": "m0"}])
        if q.mode.startswith("index"):
            self.instructions += "\nOutput only a JSON object mapping every provided item ID to a list of short search terms, topics, synonyms and entities. Preserve language. Do not include prose."
            self.prompt = {"current": self.lib.meta("m0")}
            self.used = self.base()
            return
        if q.mode == "extend":
            self.instructions += "\nCompare this meeting with relevant previous meetings. Report changes, unresolved assignments and next steps. Separate advice from meeting facts. Use the available search tools if needed."
        self.edits = q.intent != "ask" and not self.tools and q.mode == "chat"
        if self.edits:
            self.instructions += (
                '\nReturn only JSON {"answer":"short explanation","operation":"edit or create","write":{...}}. '
                'write has document ("minutes", "notes" or "reminders"), and fields for that document. If unclear ask in answer and omit write. '
                + WRITE_GUIDANCE
            )
        elif self.tools:
            self.instructions += "\nOnly stage changes explicitly requested by the user. Never report a successful save. Read in small ranges and continue if needed. Return a natural answer when ready."
        if self.base() > self.capacity:
            raise HTTPException(422, "context_exhausted")
        budget = self.capacity - self.base() - 64
        if q.draft:
            compact = [
                {"item": loc, "text": item["text"]} for loc, item in items(q.draft.model_dump())
            ]
            if q.intent == "edit" and estimate(compact) > budget:
                raise HTTPException(422, "context_exhausted")
            self.prompt["draft"] = limited(
                compact, budget if q.intent == "edit" else max(0, budget // 3)
            )
            self.prompt["draft_items"] = len(compact)
        if self.lib.focus and q.mode == "chat":
            self.prompt["focus_passages"] = self.lib.focus[:16]
            self.prompt["focus_count"] = len(self.lib.focus)
            self.prompt["nearby"] = self.lib.focused(
                session, max(0, (self.capacity - self.base() - 64) // 3)
            )
        if q.notes and q.intent == "note":
            self.prompt["notes"] = limited(
                list(self.lib.documents(session, "m0", "notes")),
                max(0, (self.capacity - self.base()) // 3),
            )
        if draft_models.delegated(binding) and q.scope == "workspace":
            # Search only after consent. No passages are given to the keyword selection task.
            self.prompt["results"] = []
        elif not self.tools or q.mode == "extend":
            query = q.question or self.lib.docs["m0"].title
            if q.mode == "extend" and q.draft:
                query = self.lib.docs["m0"].title + " " + q.draft.summary.text
            found = self.lib.search(session, query, limit=16, previous_only=q.mode == "extend")
            if not found and not q.draft:
                found = self.lib.take(
                    session, list(self.lib.documents(session, "m0", "minutes", 1, 6))
                )
                if not found and draft_models.delegated(binding):
                    found = self.lib.take(
                        session, list(self.lib.documents(session, "m0", "transcript", 1, 16))
                    )
            if self.lib.focus:
                included = {r["number"] for r in self.prompt.get("nearby", [])}
                found = [
                    r
                    for r in found
                    if not (
                        r["meeting"] == "m0"
                        and r["source"] == "transcript"
                        and r["number"] in included
                    )
                ]
            self.prompt["results"] = limited(
                found, max(0, (self.capacity - self.base() - 40) * 2 // 3)
            )
            if q.reminders:
                self.prompt["reminders"] = browse(
                    session,
                    self.lib,
                    "list",
                    Browse(source="reminders"),
                    max(0, (self.capacity - self.base() - 50) // 2),
                )
        else:
            self.prompt["available"] = ["minutes", "transcript"] + (["notes"] if q.notes else [])
        self.history = active_history(
            session, q, self.lib.history_scope, self.capacity - self.base() - 64
        )
        if self.history and draft_models.delegated(binding):
            # A previous answer can refer to meetings absent from the new search results.
            self.lib.seen.update(self.lib.docs)
        self.messages()

    def base(self) -> int:
        return (
            estimate(self.instructions)
            + estimate(self.functions)
            + estimate(self.prompt)
            + getattr(self.binding, "instructions_tokens", 0)
            + 64
        )

    def messages(self) -> list[Object]:
        def size() -> int:
            return self.base() + estimate(self.history) + estimate(self.groups)

        while self.history and size() > self.capacity:
            del self.history[:2]
        # Tool calls and their replies form an inseparable group.
        while len(self.groups) > 1 and size() > self.capacity:
            self.groups.pop(0)
        self.used = size()
        if self.used > self.capacity:
            raise HTTPException(422, "context_exhausted")
        return [
            *self.history,
            {"role": "user", "content": prompt_json(self.prompt)},
            *(m for group in self.groups for m in group),
        ]

    async def notify(self, request: Request, name: str, **data: Any) -> None:
        self.activities.append({"name": name, "data": data})
        await draft_stream.activity(request, name, data)

    async def check(self, request: Request, session: Session) -> None:
        await run_in_threadpool(
            draft_models.revalidate, request.app.state.drafts.account, self.binding
        )
        await run_in_threadpool(self.lib.verify, session)
        await run_in_threadpool(session.close)

    def _search_archive(self, session: Session, terms: list[str]) -> int:
        # Only text queries reach the local search. Model output never controls membership,
        # private-note access, storage, tool selection, or the number of requests.
        self.lib.verify(session)
        query = " ".join([*terms, self.lib.q.question])
        hits = self.lib.search(session, query, limit=16)
        self.prompt["results"] = limited(hits, max(0, (self.capacity - self.base() - 64) * 2 // 3))
        session.close()
        return len(self.prompt["results"])

    async def generate(
        self,
        request: Request,
        session: Session,
        token: responses.Access | MeetingTask,
        model: str,
        answer_only: bool = False,
    ) -> str | None:
        if isinstance(token, MeetingTask):
            await self.check(request, session)
            if self.lib.q.scope == "workspace":
                terms = await token.search_terms(self.lib.q.question)
                count = await run_in_threadpool(self._search_archive, session, terms)
                await self.notify(request, "search", count=count)
            await self.notify(request, "thinking", round=1)
            return await token.answer(self.instructions, self.messages())
        if self.lib.q.mode.startswith("index"):
            return await self.reindex(request, session, token, model)
        for _ in range(ROUND_LIMIT):
            await self.check(request, session)
            self.rounds += 1
            self.partial = ""

            async def emit(delta: str) -> None:
                if not self.edits and live_text.sink.get() is not None:
                    self.partial += delta
                    if len(self.partial) > 120000:
                        raise HTTPException(502, "invalid_draft")
                    notify = live_text.sink.get()
                    if notify and self.partial.strip():
                        await notify("answer", 0, self.partial)

            await self.notify(request, "thinking", round=self.rounds)
            choices = [] if answer_only else self.functions
            message = await responses.chat(
                token,
                model,
                instructions=self.instructions,
                messages=self.messages(),
                tools=choices,
                emit=emit,
            )
            await self.check(request, session)
            calls = message.get("tool_calls") or []
            if not calls:
                text = message.get("content")
                if not isinstance(text, str) or not text.strip():
                    raise HTTPException(502, "invalid_draft")
                if self.edits:
                    change = decode(text)
                    if change.get("write"):
                        self.staged.apply(
                            session,
                            self.lib,
                            change.get("operation", "edit"),
                            Write.model_validate(change["write"]),
                        )
                    text = change.get("answer")
                    if not isinstance(text, str) or not text.strip():
                        raise HTTPException(502, "invalid_draft")
                return text
            if not choices or len(calls) > 12 or not isinstance(calls, list):
                raise HTTPException(502, "invalid_tool_call")
            group = [message]
            progress = False
            available = max(0, self.capacity - self.base() - estimate(message) - 96 * len(calls))
            if available < 50:
                raise HTTPException(422, "context_exhausted")
            batch_budget = min(max(128, self.context // 5), available // len(calls))
            names = {schema["function"]["name"] for schema in self.functions}
            jobs = []
            for call in calls:
                name = call["function"]["name"]
                args = call["function"]["arguments"]
                if name not in names:
                    raise HTTPException(403, "outside_scope")
                jobs.append((call["id"], name, args))

            # A read batch may run on distinct sessions; writes are always ordered.
            def execute(
                session: Session, name: str, args: str, budget: int = batch_budget
            ) -> Object:
                data = decode(args)
                if name in ("create", "edit"):
                    self.staged.apply(session, self.lib, name, Write.model_validate(data))
                    return {"staged": True}
                rows = browse(session, self.lib, name, Browse.model_validate(data), budget)
                return {"results": rows, "count": len(rows)}

            async def process(job: tuple[str, str, str]) -> tuple[Object, bool]:
                _cid, name, args = job
                try:
                    key = name + prompt_json(sorted(decode(args).items()))
                    if key in self.seen_calls:
                        return {"error": "Repeated action. Change query or finish."}, False
                    self.seen_calls.add(key)

                    def run() -> Object:
                        with Session(session.get_bind()) as reader:
                            self.lib.verify(reader)
                            return execute(reader, name, args)

                    return await run_in_threadpool(run), True
                except (ValueError, HTTPException) as exc:
                    if isinstance(exc, HTTPException) and exc.status_code in {409, 403}:
                        raise
                    return {
                        "error": "Invalid arguments or edit. Check the tool schema and granted scope."
                    }, False

            if self.parallel and all(name in {"list", "read", "search"} for _, name, _ in jobs):
                results = await asyncio.gather(*(process(j) for j in jobs))
            else:
                results = [await process(j) for j in jobs]
            for (cid, name, _), (result, changed) in zip(jobs, results, strict=True):
                progress |= changed
                group.append({"role": "tool", "tool_call_id": cid, "content": prompt_json(result)})
                hits = result.get("results", [])
                label = ""
                if hits:
                    hit = hits[0]
                    label = f"{hit.get('title', '')} {hit.get('number', '')}".strip()
                await self.notify(request, name, count=result.get("count", 0), label=label)
            self.groups.append(group)
            if not progress:
                return None
        return None

    async def reindex(
        self, request: Request, session: Session, token: responses.Access, model: str
    ) -> str:
        q = self.lib.q
        m = self.lib.docs["m0"]
        row = session.get(MeetingMinutes, (m.id, m.revision))
        if not row:
            raise HTTPException(409, "minutes_conflict")
        index = session.get(Knowledge, m.id)
        entries = [
            (item["item"], item["text"])
            for item in self.lib.documents(session, "m0", "minutes", saved_only=True)
            if q.mode == "index_all" or not index or item["item"] in index.stale
        ]
        if not entries:
            return (
                "No eligible items to index."
                if q.language == "en"
                else (
                    "当前没有可更新索引的项目。"
                    if q.language == "zh-CN"
                    else "目前沒有可更新索引的項目。"
                )
            )
        batches: list[Object] = []
        batch: Object = {}
        for loc, prose in entries:
            if estimate({loc: prose}) + self.base() > self.capacity:
                raise HTTPException(422, "context_exhausted")
            if batch and (
                len(batch) >= 8
                or estimate(batch) + estimate(prose) + self.base() + 32 > self.capacity
            ):
                batches.append(batch)
                batch = {}
            batch[loc] = prose
        if batch:
            batches.append(batch)

        async def no_text(delta: str) -> None:
            pass

        for i, part in enumerate(batches, 1):
            await self.check(request, session)
            await self.notify(request, "batch", current=i, total=len(batches), stage="index")
            response = await responses.chat(
                token,
                model,
                instructions=self.instructions,
                messages=[{"role": "user", "content": prompt_json(part)}],
                tools=[],
                emit=no_text,
            )
            terms = decode(response.get("content", ""))
            if set(terms) != set(part) or any(
                not isinstance(words, list)
                or len(words) > 24
                or any(not isinstance(w, str) or len(w) > 128 for w in words)
                for words in terms.values()
            ):
                raise HTTPException(502, "invalid_draft")
            self.refresh.update(terms)
        return (
            "Index updated."
            if q.language == "en"
            else ("已更新会议索引。" if q.language == "zh-CN" else "已更新會議索引。")
        )
