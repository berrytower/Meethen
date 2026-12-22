"""Match current minutes and review flags without replacing or duplicating original passages."""

import json
from collections import defaultdict
from collections.abc import Collection

from sqlalchemy import ColumnElement, func, select, tuple_
from sqlalchemy.orm import Session

from .assistant_tables import Knowledge
from .knowledge import items
from .models import EntityRevision, MeetingMinutes, TranscriptSegment
from .processing_tables import Processing
from .schemas import SearchReference, SearchResultHit, TranscriptSearchHit
from .source_scope import case_meetings, meeting_selection
from .workspace_terms import query_variants, workspace_contains, workspace_key


class References:
    def __init__(
        self, session: Session, query: str, case_id: str | None, ids: Collection[str] | None = None
    ) -> None:
        self.details: dict[tuple[str, str], SearchReference] = {}
        matches: set[tuple[str, str]] = set()
        needles = [workspace_key(q) for q in query_variants(query.strip())]
        pending_query = bool(set(needles) & {"待確認", "【待確認】", "needs review"})
        minutes = MeetingMinutes
        latest = select(minutes.meeting_id, func.max(minutes.revision).label("revision"))
        reviews = select(Processing.meeting_id, Processing.review, Processing.job, Processing.items)
        if case_id is not None:
            visible = case_meetings(case_id)
            latest = latest.where(minutes.meeting_id.in_(visible))
            reviews = reviews.where(Processing.meeting_id.in_(visible))
        if ids is not None:
            selected = select(meeting_selection(ids).c.value)
            latest = latest.where(minutes.meeting_id.in_(selected))
            reviews = reviews.where(Processing.meeting_id.in_(selected))

        pending: dict[str, set[str]] = defaultdict(set)
        changed: dict[str, set[str]] = defaultdict(set)
        verified = {}
        hidden: dict[str, set[str]] = {}
        suggestions: dict[str, set[str]] = {}
        for mid, review, job, metadata in session.execute(reviews):
            pending[mid].update(row["segment_id"] for row in review.get("findings", []))
            changed[mid].update(job.get("changed", []))
            verified[mid] = review.get("validated", {}).get("revision")
            hidden[mid] = {key for key, value in metadata.items() if value.get("hidden")}
            suggestions[mid] = {key for key, value in metadata.items() if value.get("suggestion")}
        latest = latest.group_by(minutes.meeting_id)
        current = tuple_(minutes.meeting_id, minutes.revision).in_(latest)
        edits = (
            select(EntityRevision.entity_id, EntityRevision.after, minutes.revision)
            .join(minutes, minutes.meeting_id == EntityRevision.entity_id)
            .where(
                current,
                EntityRevision.entity_type == "transcript",
                EntityRevision.created_at >= minutes.created_at,
            )
        )
        for mid, snapshot, revision in session.execute(edits):
            if verified.get(mid) != revision:
                changed[mid].update(snapshot)
        editions = (
            select(minutes, Knowledge)
            .outerjoin(Knowledge, Knowledge.meeting_id == minutes.meeting_id)
            .where(current)
        )
        for edition, index in session.execute(editions.execution_options(yield_per=100)):
            mid = edition.meeting_id
            for key, point in items(edition.content):
                if key in hidden.get(mid, set()):
                    continue
                text, citations = point["text"], point["citations"]
                stale = (
                    bool(changed[mid].intersection(citations))
                    or key in suggestions.get(mid, set())
                    or bool(index and (index.revision != edition.revision or key in index.stale))
                )
                uncertain = (
                    stale or "【待確認】" in text or bool(pending[mid].intersection(citations))
                )
                terms = index.terms.get(key, []) if index and not stale else []
                keyword = next(
                    (
                        term
                        for term in terms
                        if any(workspace_contains(term, needle) for needle in needles)
                    ),
                    None,
                )
                found = (
                    bool(keyword)
                    or any(workspace_contains(text, needle) for needle in needles)
                    or (uncertain and pending_query)
                )
                if not (found or uncertain):
                    continue
                for sid in citations:
                    ref = self.details.setdefault((mid, sid), SearchReference())
                    ref.pending |= uncertain
                    ref.changed |= stale
                    if found:
                        matches.add((mid, sid))
                        if ref.minutes is None:
                            ref.minutes, ref.keyword = text, keyword
        for mid, segments in pending.items():
            for sid in segments:
                self.details.setdefault((mid, sid), SearchReference()).pending = True
                if pending_query:
                    matches.add((mid, sid))
        # Bind both IDs in a single parameter, even when one item cites a long passage.
        pairs = func.json_each(json.dumps(list(matches))).table_valued("value")
        self.condition: ColumnElement[bool] = tuple_(
            TranscriptSegment.meeting_id, TranscriptSegment.id
        ).in_(
            select(
                func.json_extract(pairs.c.value, "$[0]"), func.json_extract(pairs.c.value, "$[1]")
            )
        ) & (TranscriptSegment.text != "")

    def annotate(self, hit: TranscriptSearchHit) -> SearchResultHit:
        result = SearchResultHit.model_validate(hit)
        result.reference = self.details.get((hit.meeting_id, hit.id))
        return result
