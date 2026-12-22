"""Revision-bound search terms. Prose stays in the user's saved minutes."""

from collections.abc import Iterator
from typing import Any

from sqlalchemy.orm import Session

from .assistant_tables import Knowledge
from .models import MeetingMinutes


def items(content: dict[str, Any]) -> Iterator[tuple[str, dict[str, Any]]]:
    for section in ("summary", "highlights", "decisions", "actions", "questions"):
        values = [content[section]] if section == "summary" else content[section]
        for index, item in enumerate(values):
            yield f"{section}:{index}", item


def index_revision(
    session: Session, row: MeetingMinutes, terms: dict[str, list[str]] | None = None
) -> None:
    index = session.get(Knowledge, row.meeting_id)
    previous = session.get(MeetingMinutes, (row.meeting_id, row.revision - 1))
    old = (
        list(items(previous.content))
        if previous and index and index.revision == previous.revision
        else []
    )
    if index is None:
        index = Knowledge(meeting_id=row.meeting_id, terms={}, stale=[])
        session.add(index)
    updated: dict[str, list[str]] = {}
    stale = []
    for key, item in items(row.content):
        if terms is not None and key in terms:
            updated[key] = terms[key]
            continue
        original = next(
            (k for k, v in old if k.split(":")[0] == key.split(":")[0] and item == v), None
        )
        if original and original not in index.stale and original in index.terms:
            updated[key] = index.terms[original]
        else:
            stale.append(key)
    index.revision = row.revision
    index.dismissed = False
    index.terms = updated
    index.stale = stale
