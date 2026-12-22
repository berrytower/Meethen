"""Create a dedicated SQLite database with an explicitly selected fictional project."""

from __future__ import annotations

import argparse
from dataclasses import dataclass
from datetime import UTC, date, datetime, time, timedelta
from itertools import groupby
from pathlib import Path
from uuid import NAMESPACE_URL, uuid5

from meethen.models import (
    ActionItem,
    Decision,
    EntityRevision,
    Keyword,
    Meeting,
    MeetingSection,
    Speaker,
    TranscriptSegment,
)
from meethen.table_registry import Base
from sqlalchemy import URL, create_engine
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session

from .trial_case import ActionUpdate, Excerpt


@dataclass(frozen=True)
class Trial:
    slug: str
    project: str
    application_id: int

    def id(self, key: str) -> str:
        return str(uuid5(NAMESPACE_URL, f"meethen:demo:{self.slug}:v1:{key}"))


# Each scenario has a distinct marker so it can only reopen its own database.
RIVERBANK = Trial("riverbank", "河岸書箱", 0x4D4C5242)
PRODUCT_RND = Trial("product-rnd", "產品研發", 0x4D4C5244)


def _source_ids(segments: list[TranscriptSegment], turns: tuple[int, ...]) -> list[str]:
    if not turns or any(turn < 1 or turn > len(segments) for turn in turns):
        raise ValueError(f"Invalid excerpt source: {turns}")
    return [segments[turn - 1].id for turn in turns]


def _transcript(
    trial: Trial, session: Session, meeting: Meeting, case: Excerpt
) -> list[TranscriptSegment]:
    speakers: dict[str, Speaker] = {}
    segments: list[TranscriptSegment] = []
    previous_end = 0
    for sequence, (start, end, name, words) in enumerate(case.turns):
        if name not in speakers:
            speaker = Speaker(
                id=trial.id(f"{case.day}/speaker/{name}"),
                meeting=meeting,
                display_name=name,
                label=f"SPEAKER_{len(speakers):02}",
                source="manual",
            )
            speakers[name] = speaker
            session.add(speaker)
        segment = TranscriptSegment(
            id=trial.id(f"{case.day}/turn/{sequence + 1}"),
            meeting=meeting,
            speaker=speakers[name],
            sequence=sequence,
            start_ms=start * 1000,
            end_ms=end * 1000,
            text=words,
            overlap=start < previous_end,
            evidence={"source": "synthetic-excerpt", "timestamp_granularity": "segment"},
        )
        if segment.overlap:
            segments[-1].overlap = True
        session.add(segment)
        segments.append(segment)
        previous_end = end
    return segments


def _index_topics(
    trial: Trial,
    session: Session,
    meeting: Meeting,
    case: Excerpt,
    segments: list[TranscriptSegment],
) -> None:
    topic_by_turn: dict[int, str] = {}
    for topic, turns in case.topics:
        session.add(
            Keyword(
                id=trial.id(f"{case.day}/keyword/{topic}"),
                meeting=meeting,
                label=topic,
                normalized_label=topic.casefold(),
                source="manual",
                review_status="confirmed",
                evidence_segment_ids=_source_ids(segments, turns),
            )
        )
        topic_by_turn.update(dict.fromkeys(turns, topic))
    for title, run in groupby(range(1, len(segments) + 1), key=topic_by_turn.get):
        if title:
            section_turns = list(run)
            session.add(
                MeetingSection(
                    id=trial.id(f"{case.day}/section/{section_turns[0]}"),
                    meeting=meeting,
                    title=title,
                    start_ms=segments[section_turns[0] - 1].start_ms,
                    end_ms=segments[section_turns[-1] - 1].end_ms,
                )
            )


def _source_time(
    meeting: Meeting, segments: list[TranscriptSegment], turns: tuple[int, ...]
) -> datetime:
    return meeting.created_at + timedelta(milliseconds=segments[max(turns) - 1].end_ms)


def _record_change(
    trial: Trial,
    session: Session,
    meeting: Meeting,
    segments: list[TranscriptSegment],
    turns: tuple[int, ...],
    entity_type: str,
    entity_id: str,
    before: dict[str, str | None],
    after: dict[str, str | None],
) -> None:
    revision_id = trial.id(f"{meeting.id}/update/{entity_id}/{turns[0]}")
    session.add(
        EntityRevision(
            id=revision_id,
            entity_type=entity_type,
            entity_id=entity_id,
            action="update",
            before=before,
            after=after,
            created_at=_source_time(meeting, segments, turns),
        )
    )
    # A later meeting can update an older record. Keep the citation on the actual
    # speaker turn, without adding a foreign meeting's segment to the original record.
    for turn in turns:
        segment = segments[turn - 1]
        ids = [*segment.evidence.get("revision_ids", []), revision_id]
        segment.evidence = {**segment.evidence, "revision_ids": ids}


def _update_action(
    trial: Trial,
    session: Session,
    meeting: Meeting,
    segments: list[TranscriptSegment],
    update: ActionUpdate,
) -> None:
    entity = session.get(ActionItem, trial.id(f"action/{update.key}"))
    if entity is None:
        raise ValueError(f"Unknown action: {update.key}")
    before: dict[str, str | None] = {}
    after: dict[str, str | None] = {}
    if update.status:
        before["workflow_status"], after["workflow_status"] = entity.workflow_status, update.status
        entity.workflow_status = update.status
    if update.assignee:
        before["assignee"], after["assignee"] = entity.assignee, update.assignee
        entity.assignee = update.assignee
    if update.due:
        before["due_date"] = entity.due_date.isoformat() if entity.due_date else None
        after["due_date"] = update.due
        entity.due_date = date.fromisoformat(update.due)
    entity.updated_at = _source_time(meeting, segments, update.turns)
    _record_change(
        trial, session, meeting, segments, update.turns, "action_item", entity.id, before, after
    )


def _insert_meeting(trial: Trial, session: Session, case: Excerpt) -> None:
    start = datetime.combine(date.fromisoformat(case.day), time(6), tzinfo=UTC)
    duration = (case.turns[-1][1] + 45) * 1000
    meeting = Meeting(
        id=trial.id(f"meeting/{case.day}"),
        title=f"{trial.project}｜{case.title}",
        status="ready",
        language="zh",
        speaker_mode="none",
        duration_ms=duration,
        summary=f"{case.summary}（合成逐字節選，時間碼為模擬值，無音訊。）",
        created_at=start,
        updated_at=start + timedelta(milliseconds=duration),
    )
    session.add(meeting)
    segments = _transcript(trial, session, meeting, case)
    _index_topics(trial, session, meeting, case, segments)
    meeting.open_questions = [
        {"question": question, "evidence_segment_ids": _source_ids(segments, turns)}
        for question, turns in case.questions
    ]
    for decision in case.decisions:
        sources = _source_ids(segments, decision.turns)
        when = _source_time(meeting, segments, decision.turns)
        previous_id = None
        if decision.supersedes:
            previous_id = trial.id(f"decision/{decision.supersedes}")
            previous = session.get(Decision, previous_id)
            if previous is None:
                raise ValueError(f"Unknown predecessor: {decision.supersedes}")
            _record_change(
                trial,
                session,
                meeting,
                segments,
                decision.turns,
                "decision",
                previous.id,
                {"lifecycle_status": previous.lifecycle_status},
                {"lifecycle_status": "superseded"},
            )
            previous.lifecycle_status, previous.updated_at = "superseded", when
        session.add(
            Decision(
                id=trial.id(f"decision/{decision.key}"),
                meeting=meeting,
                statement=decision.statement,
                review_status=decision.review,
                evidence_segment_ids=sources,
                supersedes_decision_id=previous_id,
                created_at=when,
                updated_at=when,
            )
        )
    for action in case.actions:
        sources = _source_ids(segments, action.turns)
        when = _source_time(meeting, segments, action.turns)
        session.add(
            ActionItem(
                id=trial.id(f"action/{action.key}"),
                meeting=meeting,
                task=action.task,
                assignee=action.assignee,
                due_date=date.fromisoformat(action.due) if action.due else None,
                review_status=action.review,
                workflow_status="open",
                evidence_segment_ids=sources,
                created_at=when,
                updated_at=when,
            )
        )
    for update in case.updates:
        _source_ids(segments, update.turns)
        _update_action(trial, session, meeting, segments, update)
    session.flush()


def seed_trial(
    database: Path,
    trial: Trial,
    meetings: tuple[Excerpt, ...],
) -> bool:
    """Populate a new database atomically. Preserve trial edits on subsequent runs."""
    database = database.resolve()
    database.parent.mkdir(parents=True, exist_ok=True)
    engine = create_engine(
        URL.create("sqlite", database=str(database)), connect_args={"timeout": 15}
    )
    try:
        with engine.begin() as connection:
            connection.exec_driver_sql("PRAGMA foreign_keys=ON")
            connection.exec_driver_sql("BEGIN IMMEDIATE")
            marker = connection.exec_driver_sql("PRAGMA application_id").scalar_one()
            if marker == trial.application_id:
                return False
            if marker or connection.exec_driver_sql("SELECT 1 FROM sqlite_schema LIMIT 1").first():
                raise ValueError("此檔案已屬於其他資料庫，請指定新的示範 SQLite 路徑。")
            Base.metadata.create_all(connection)
            with Session(connection) as session:
                for case in meetings:
                    _insert_meeting(trial, session, case)
                session.commit()
            connection.exec_driver_sql(f"PRAGMA application_id={trial.application_id}")
        return True
    finally:
        engine.dispose()


def main() -> None:
    from . import product_rnd_case, riverbank_case

    cases = {
        RIVERBANK.slug: (RIVERBANK, riverbank_case.MEETINGS),
        PRODUCT_RND.slug: (PRODUCT_RND, product_rnd_case.MEETINGS),
    }
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("scenario", choices=cases)
    parser.add_argument("--database", type=Path, required=True, help="New, dedicated SQLite file")
    args = parser.parse_args()
    trial, meetings = cases[args.scenario]
    try:
        inserted = seed_trial(args.database, trial, meetings)
    except (ValueError, OSError, SQLAlchemyError) as exc:
        parser.exit(1, f"{exc}\n")
    result = f"Created {len(meetings)} synthetic meetings" if inserted else "Already initialized"
    print(f"{result}: {args.database.resolve()}")


if __name__ == "__main__":
    main()
