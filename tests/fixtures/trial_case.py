"""Types used to author cited excerpts for synthetic meeting trials."""

from dataclasses import dataclass


@dataclass(frozen=True)
class DecisionNote:
    key: str
    statement: str
    turns: tuple[int, ...]
    review: str = "confirmed"
    supersedes: str | None = None


@dataclass(frozen=True)
class ActionNote:
    key: str
    task: str
    turns: tuple[int, ...]
    assignee: str | None = None
    due: str | None = None
    review: str = "confirmed"


@dataclass(frozen=True)
class ActionUpdate:
    key: str
    turns: tuple[int, ...]
    status: str | None = None
    assignee: str | None = None
    due: str | None = None


@dataclass(frozen=True)
class Excerpt:
    day: str
    title: str
    summary: str
    # Start and end in seconds on the fictional meeting clock.
    turns: tuple[tuple[int, int, str, str], ...]
    # References below use one-based turn numbers within this meeting.
    topics: tuple[tuple[str, tuple[int, ...]], ...]
    decisions: tuple[DecisionNote, ...] = ()
    actions: tuple[ActionNote, ...] = ()
    updates: tuple[ActionUpdate, ...] = ()
    questions: tuple[tuple[str, tuple[int, ...]], ...] = ()
