"""Narrow tools. All writes are staged, then validated as a single successful turn."""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
from itertools import islice
from typing import Literal
from uuid import uuid4

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy.orm import Session

from .ai.agents.minutes import Content
from .assistant_context import Library, keywords, limited
from .assistant_data import ChangeReminder, CreateReminder, Object, reminders
from .knowledge import items
from .meeting_minutes import validate_edit


class Browse(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    meeting: str | None = Field(None, max_length=16)
    source: Literal["all", "transcript", "minutes", "notes", "reminders"] = "all"
    query: str = Field(default="", max_length=256)
    start: int = Field(default=1, ge=1, le=10000000)
    offset: int = Field(default=0, ge=0, le=2**31)
    end: int | None = Field(default=None, ge=1, le=10000000)
    start_ms: int | None = Field(default=None, ge=0, le=2**53)
    end_ms: int | None = Field(default=None, ge=0, le=2**53)
    limit: int = Field(default=8, ge=1, le=30)


class Write(BaseModel):
    model_config = ConfigDict(extra="forbid")
    document: Literal["minutes", "notes", "reminders"]
    text: str = Field(default="", max_length=60000)
    patches: list[dict[str, dict[str, str | list[str]]]] = Field(default_factory=list, max_length=5)
    due_at: str | None = None
    state: Literal["pending", "cancelled", "done"] = "pending"
    reminder_number: int | None = Field(default=None, ge=1)


WRITE_GUIDANCE = """For minutes, give patches as a list, each object replaces one section.
Example [{"highlights":{"highlights:1":"kept or revised","highlights:0+highlights:2":"merged"}}].
Each key identifies one or more existing items in the same section. Preserve the other items of a changed section by including them in order. Omission deletes the item. Only omit on explicit request. Never invent IDs or move facts across sections. The summary must remain. For notes give text to append (create) or replace (edit). For reminders use text, due_at (ISO 8601 with offset), state and for edit the reminder_number. Do not claim a draft was saved."""


def schemas(lib: Library) -> list[Object]:
    if lib.q.mode.startswith("index"):
        return []
    tools = []
    entries: list[tuple[str, str, type[BaseModel]]] = [
        (
            "list",
            "List meetings in the approved scope, or reminders. start and limit paginate.",
            Browse,
        ),
        (
            "search",
            "Find relevant saved minutes, index terms and passages by keyword query.",
            Browse,
        ),
        (
            "read",
            "Read a document by meeting reference, source and 1-based range or milliseconds. For truncated text, read again with start=number and offset=next_offset (characters). Use minutes for draft.",
            Browse,
        ),
    ]
    if lib.q.mode == "chat" and lib.q.intent != "ask":
        if lib.q.intent in {"note", "reminder"}:
            entries.append(
                ("create", "Stage a new note or explicitly requested private reminder.", Write)
            )
        if lib.q.draft or lib.q.notes or lib.q.reminders:
            entries.append(
                (
                    "edit",
                    "Stage an edit only for the user's express request. " + WRITE_GUIDANCE,
                    Write,
                )
            )
    for name, desc, kind in entries:
        tools.append(
            {
                "type": "function",
                "function": {
                    "name": name,
                    "description": desc,
                    "parameters": kind.model_json_schema(),
                },
            }
        )
    return tools


def permitted_reminders(session: Session, lib: Library) -> list[Object]:
    return [
        r
        for r in reminders(session)
        if r["meeting_id"] is None or r["meeting_id"] in lib.authorized_ids
    ]


def browse(session: Session, lib: Library, name: str, args: Browse, budget: int) -> list[Object]:
    if args.meeting and args.meeting not in lib.docs:
        raise ValueError("unknown meeting")
    if args.source == "notes" and not lib.q.notes:
        raise ValueError("notes not in scope")
    start = args.start
    if args.source == "reminders":
        if not lib.q.reminders:
            raise ValueError("reminders not in scope")
        words = keywords(args.query)
        found = []
        for n, row in enumerate(permitted_reminders(session, lib), 1):
            if n >= start and (not words or any(w in row["text"].casefold() for w in words)):
                found.append(
                    dict(
                        reminder_number=n,
                        text=row["text"],
                        due_at=row["due_at"],
                        state=row["state"],
                    )
                )
        return limited(found[: args.limit], budget)
    if name == "list":
        return limited(
            [lib.meta(key) for key in islice(lib.docs, start - 1, start - 1 + args.limit)], budget
        )
    if name == "search" and args.query.strip():
        return limited(
            lib.search(session, args.query, args.source, args.limit, args.meeting), budget
        )
    if name != "read" or (args.end is not None and args.end < start):
        raise ValueError("invalid range or query")
    end = min(args.end or (start + args.limit - 1), start + 29) if args.start_ms is None else None
    rows = lib.documents(
        session,
        args.meeting or "m0",
        args.source if args.source != "all" else "transcript",
        start,
        end,
        args.start_ms,
        args.end_ms,
    )
    results = list(islice(rows, 30))
    if args.offset and results:
        first = results[0]
        if args.offset >= len(first["text"]):
            raise ValueError("invalid offset")
        first.update(text=first["text"][args.offset :], offset=args.offset)
    return lib.take(session, limited(results, budget))


def revise(draft: Content, patches: Sequence[dict[str, dict[str, str | list[str]]]]) -> Content:
    data = draft.model_dump()
    locations = dict(items(data))
    if not patches:
        raise ValueError("missing patches")
    for change in patches:
        for section, replacements in change.items():
            if section not in data:
                raise ValueError("invalid section")
            next_items = []
            for target, text in replacements.items():
                refs = []
                for loc in target.split("+"):
                    if loc not in locations or not loc.startswith(section + ":"):
                        raise ValueError("invalid item")
                    refs.extend(locations[loc]["citations"])
                next_items.append({"text": text, "citations": list(dict.fromkeys(refs))})
            if section == "summary":
                if len(next_items) != 1:
                    raise ValueError("summary required")
                data[section] = next_items[0]
            else:
                data[section] = next_items
    result = Content.model_validate(data)
    validate_edit(draft.references(), result)
    return result


@dataclass
class Staged:
    draft: Content | None = None
    note: str | None = None
    reminder: CreateReminder | None = None
    change: tuple[str, ChangeReminder] | None = None

    def apply(self, session: Session, lib: Library, op: str, write: Write) -> None:
        q = lib.q
        if q.mode != "chat" or op not in ("create", "edit"):
            raise ValueError("read-only")
        if {"minutes": "edit", "notes": "note", "reminders": "reminder"}[
            write.document
        ] != q.intent:
            raise HTTPException(403, "outside_scope")
        if write.document == "minutes" and q.draft and op == "edit":
            self.draft = revise(self.draft or q.draft, write.patches)
            return
        if write.document == "notes" and q.notes and write.text.strip():
            from .assistant_data import existing

            previous = self.note or existing(session, q.meeting_id).summary or ""
            self.note = (
                (previous.rstrip() + "\n\n" + write.text).strip() if op == "create" else write.text
            )
            return
        if write.document == "reminders" and q.reminders and not (self.reminder or self.change):
            if op == "edit" and write.reminder_number:
                rows = permitted_reminders(session, lib)
                if write.reminder_number > len(rows):
                    raise ValueError("unknown reminder")
                row = rows[write.reminder_number - 1]
                self.change = (
                    row["id"],
                    ChangeReminder.model_validate(
                        dict(
                            text=write.text or row["text"],
                            due_at=write.due_at or row["due_at"],
                            state=write.state,
                            revision=row["revision"],
                        )
                    ),
                )
            elif op == "create" and write.due_at:
                self.reminder = CreateReminder.model_validate(
                    dict(
                        meeting_id=q.meeting_id,
                        text=write.text,
                        due_at=write.due_at,
                        request_id=str(uuid4()),
                    )
                )
            else:
                raise ValueError("missing time")
            return
        raise HTTPException(403, "outside_scope")
