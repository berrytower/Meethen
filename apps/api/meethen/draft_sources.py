"""Read-only, local passage suggestions. Nothing here assembles or sends a prompt."""

import re
from collections import Counter
from datetime import date
from itertools import groupby
from typing import NamedTuple

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from .models import (
    CaptionRecord,
    CaseFolder,
    Meeting,
    Speaker,
    TranscriptSegment,
    WrittenRecord,
)
from .schemas import TranscriptSearchHit as TranscriptMatch
from .source_scope import SourceScope, checked_sources
from .workspace_terms import workspace_key


def resolve(
    session: Session, segment_ids: list[str], case_id: str | None, meeting_ids: list[str] | None
) -> list[TranscriptMatch]:
    """The draft API uses [] for an unrestricted meeting selection."""
    return checked_sources(session, segment_ids, case_id, meeting_ids)


# Meaningful cues can appear in one language and the question in the other.
# Names and quoted terms are kept separate so a generic cue cannot match a
# different subject. In particular, a URL in a link does not identify its topic.
_TRANSFER = re.compile(r"移轉|轉移|遷移|移交|移植|\b(?:transfer\w*|migrat\w*)\b")
_DISPUTE = re.compile(
    r"爭議|爭執|爭論|分歧|反對|質疑|不合理|衝突|矛盾|疑慮|不同意|不贊成|取捨|不當|"
    r"\b(?:disagree\w*|controvers\w*|debate\w*|conflict\w*|objection\w*|concern\w*|"
    r"dispute\w*|trade-?offs?|oppose\w*|interfere\w*)\b"
)
_OBJECTION = re.compile(
    r"禁止|限制|阻礙|擔心|風險|但.{0,20}(?:無法|不能|不應)|"
    r"\b(?:expensive|budget limitation|different from|stability issues|"
    r"should we also|should we .{1,45} or|disadvantage\w*|worried|problem is|"
    r"cost.{0,24}(?:limit|exceed|over budget))\b"
)
_CHANGE = re.compile(
    r"撤回|更正|修正|改為|改成|改由|改口|取消|作廢|澄清|收回|待確認|不再|"
    r"\b(?:withdraw\w*|withdrew|retract\w*|correction\w*|corrected|revised|"
    r"supersed\w*|cancel\w*|instead|no longer|changed to)\b"
)
_NEGATIVE = re.compile(
    r"尚未|還沒|未完成|未通過|不代表|不可以|不能|不會|並非|不是|不同意|沒有|不予|不准|"
    r"\b(?:not|never|missing|pending|blocked|cannot|no|without)\b|n['’]t\b"
)
_STATUS = re.compile(
    r"決議|決定|完成|進度|狀態|確認|尚待|預計|下一步|交接|負責|同意|通過|待辦|"
    r"\b(?:progress|status|decision\w*|decided|agreed|approved|completed|"
    r"next steps?|follow.up|responsib\w*|remaining|pending|missing|blocked)\b"
)
_SUMMARY = re.compile(
    r"摘要|總結|重點|概述|大意|結論|懶人包|\b(?:summari[sz]e|summary|recap|takeaways?|key points?)\b"
)
_OUTCOME = re.compile(
    r"決議|決定|敲定|採用|通過|同意|負責|交由|分工|請.{1,12}(?:前|提供|回覆|完成)|"
    r"\b(?:decided|agreed|approved|rejected|assigned|action items?|will (?:send|check|review)|"
    r"to (?:open|review|redo|prepare|publish)|has been \w+ed)\b"
)
_QUESTION = re.compile(r"[?？]|是否|怎麼|如何|哪[些個位]|有沒有|能不能|請.{0,8}說明")
_URL = re.compile(r"https?://\S+")
_BOUNDARY = re.compile(r"^#{1,6}\s|\[#\d+\]\(")
_ANSWER = re.compile(
    r"^(?:[\s*-]*)(?:是|否|還|不|有|已|沒|對|待|尚|由|預計|目前|我們|"
    r"yes\b|no\b|not\b|we\b|it\b|still\b|however\b)"
)
_CJK_FILL = re.compile(
    r"下一班|哪一步|哪個階段|到哪裡|什麼|甚麼|誰來|如何|哪些|怎麼|為什麼|"
    r"請問|請幫我|幫我|找出|整理|說明|關於|比較|重要|主要|目前|現在|最近|"
    r"議題|會議|紀錄|這批|這些|大家|時段|也驗過|這件事|這個案子|這個|有關|"
    r"這一場|這場|本場|本次|這次|逐字稿|內容|簡短|簡要|簡單|請|"
    r"上次|最新|先前|之前|這次|後來|最後|到底|已經|還有|還要|需要|應該|"
    r"是不是|有沒有|可不可以|能不能|是否|可以|為何|多少|何時|哪裡|"
    r"的|了|嗎|呢|該|要|有|是|到|還|沒|已|未"
)
_TOKEN = re.compile(r"[\u3400-\u9fff]{2,}|\d+[秒處]|[a-z0-9]+(?:[-_.][a-z0-9]+)*")
_STOP = re.compile(
    "a|an|are|as|at|about|be|been|by|can|could|did|do|does|for|from|has|have|how|i|in|into|is|"
    "it|of|on|or|our|should|the|their|this|to|was|we|what|when|where|which|who|why|will|with|would|"
    "were|that|there|any|now|most|recent|latest|important|main|current|currently|major|key|still|"
    "next|shift|need|check|confirm|meetings?|topics?|issues?|please|briefly|me|give|s"
)


class _Query(NamedTuple):
    terms: tuple[str, ...]
    cues: tuple[re.Pattern[str], ...]


def _query(question: str) -> _Query:
    value = workspace_key(question)
    cues = tuple(p for p in (_TRANSFER, _DISPUTE, _CHANGE, _NEGATIVE, _STATUS) if p.search(value))
    # A question like "which issues are still disputed?" needs the dispute,
    # not every passage that happens to mention progress or negation.
    focus = tuple(pattern for pattern in cues if pattern in (_TRANSFER, _DISPUTE)) or cues
    for cue in cues:
        value = cue.sub(" ", value)
    words = _TOKEN.findall(_CJK_FILL.sub(" ", value))
    return _Query(tuple(dict.fromkeys(w for w in words if not _STOP.fullmatch(w)))[:32], focus)


def _relevance(text: str, terms: tuple[str, ...]) -> int:
    score = 0
    for word in terms:
        if word[0].isascii():
            if re.search(r"(?<![a-z0-9.])" + re.escape(word) + r"(?![a-z0-9])", text):
                score += 10
        elif word in text:
            score += 10
        elif len(word) > 2:
            # Adjacent CJK words have no spaces. Reward shared runs, with an
            # exact short name outweighing a single incidental shared bigram.
            common = sum(word[i : i + 2] in text for i in range(len(word) - 1))
            score += min(8, 3 * common)
    return score


class _Line(NamedTuple):
    id: str
    text: str
    speaker: str


class _Pick(NamedTuple):
    score: int
    day: date
    meeting: str
    position: int
    id: str
    text: str


def _rank(
    query: _Query,
    meeting: str,
    title: str,
    day: date,
    lines: list[_Line],
    case_terms: tuple[str, ...],
) -> list[_Pick]:
    scores: dict[int, int] = {}
    title_match = _relevance(title, query.terms)
    for index, line in enumerate(lines):
        text = line.text
        topic = _relevance(text + " " + line.speaker, query.terms)
        cues = sum(1 for pattern in query.cues if pattern.search(text))
        weak = not cues and _DISPUTE in query.cues and len(text) >= 36 and _OBJECTION.search(text)
        if query.terms and not topic and not (title_match and (cues or weak)):
            continue
        if not topic and not cues and not weak:
            continue
        if _TRANSFER in query.cues and not cues:
            continue
        score = (topic or min(title_match, 5)) + cues * 7 + (5 if weak else 0)
        if case_terms:
            # A meeting can contain multiple unrelated agenda items. For a
            # broad question, prefer discussion tied to the folder's subject.
            match = _relevance(text, case_terms)
            if match >= 6:  # A single shared bigram can occur in a different agenda item.
                score += 10
        if _CHANGE.search(text) and (topic or _CHANGE in query.cues):
            score += 6
        if _NEGATIVE.search(text) and (topic or _DISPUTE not in query.cues):
            score += 2
        if len(text) > 35:
            score += 1
        scores[index] = max(scores.get(index, 0), score)
        if not topic or _DISPUTE in query.cues:
            continue

        # A question's reply or a correction may not repeat the subject. A
        # named agenda item can also have several bullets before an open issue.
        asked = _QUESTION.search(text) and (len(text) < 110 or text.endswith("?"))
        transfer = _TRANSFER in query.cues and _TRANSFER.search(text)
        for offset, following in enumerate(lines[index + 1 : index + (13 if transfer else 3)], 1):
            reply = following.text
            if _BOUNDARY.search(reply):
                break
            if transfer and _TRANSFER.search(reply):
                weight = score + (4 if _NEGATIVE.search(reply) else 2)
            elif transfer and offset <= 4 and _relevance(reply, query.terms):
                weight = score - 2
            elif offset <= 2 and _CHANGE.search(reply):
                weight = score + 4
            elif (
                offset <= 2
                and asked
                and not _QUESTION.search(reply)
                and (offset == 1 or _ANSWER.search(reply) or _NEGATIVE.search(reply))
            ):
                weight = score + (2 if offset == 1 else -1)
            elif offset == 1 and _ANSWER.search(reply) and _NEGATIVE.search(reply):
                weight = score - 2
            else:
                continue
            scores[index + offset] = max(scores.get(index + offset, 0), weight)
    return [
        _Pick(score, day, meeting, i, lines[i].id, lines[i].text) for i, score in scores.items()
    ]


def _overview(lines: list[_Line], limit: int) -> list[str]:
    """One selected meeting only. Prefer commitments, corrections and next steps."""
    ranked: list[tuple[int, int]] = []
    fallback: dict[int, tuple[int, int]] = {}
    seen: set[str] = set()
    for index, line in enumerate(lines):
        text = line.text
        if text in seen or text.startswith("#") or len(text) < 5:
            continue
        seen.add(text)
        if _OUTCOME.search(text) or _CHANGE.search(text):
            ranked.append((3, index))
        elif _STATUS.search(text) or _TRANSFER.search(text):
            ranked.append((2, index))
        elif _DISPUTE.search(text):
            ranked.append((1, index))
        elif len(text) >= 14 and not re.search(
            r"謝謝|歡迎|散會|會議開始|thanks|welcome|calendar|^[-*]\s*[^ ]+ @", text
        ):
            # If no explicit outcome is recorded, take at most one substantive
            # passage from each third, in the order it originally appeared.
            part = 3 * index // len(lines)
            fallback[part] = max(fallback.get(part, (0, 0)), (len(text), index))
    best = sorted(ranked or list(fallback.values()), reverse=True)[:limit]
    return [lines[i].id for i in sorted(i for _, i in best)]


def suggest(
    session: Session,
    question: str,
    case_id: str | None,
    meeting_ids: list[str] | None,
    limit: int = 8,
) -> list[TranscriptMatch]:
    """Suggest a small local reading list. Never fill unused slots with arbitrary passages."""
    cleaned, has_summary = _SUMMARY.subn(" ", workspace_key(question))
    query = _query(cleaned)
    overview = not (query.terms or query.cues)
    if limit <= 0 or (overview and (not has_summary or not meeting_ids or len(meeting_ids) != 1)):
        return []
    case_terms: tuple[str, ...] = ()
    if case_id is not None and not query.terms and not overview:
        name = session.scalar(select(CaseFolder.title).where(CaseFolder.id == case_id))
        case_terms = tuple(word for word in _query(name or "").terms if len(word) >= 3)
    stream = session.execute(
        select(
            TranscriptSegment.id,
            TranscriptSegment.meeting_id,
            TranscriptSegment.text,
            Meeting.title,
            func.coalesce(Speaker.display_name, Speaker.label, "").label("speaker"),
            func.coalesce(WrittenRecord.meeting_date, CaptionRecord.meeting_date).label("day"),
        )
        .join(TranscriptSegment.meeting)
        .outerjoin(TranscriptSegment.speaker)
        .outerjoin(Meeting.written_record)
        .outerjoin(Meeting.caption_record)
        .where(*SourceScope(case_id, meeting_ids, ready_only=True).filters())
        .order_by(TranscriptSegment.meeting_id, TranscriptSegment.sequence, TranscriptSegment.id)
    ).yield_per(256)
    picks: list[_Pick] = []
    for (meeting, title, day), rows in groupby(
        stream, key=lambda r: (r.meeting_id, r.title, r.day)
    ):
        lines: list[_Line] = []
        for row in rows:
            text = _URL.sub("", workspace_key(row.text)).strip()
            if text:
                lines.append(_Line(row.id, text, workspace_key(row.speaker)))
        if overview:
            return resolve(session, _overview(lines, limit), case_id, meeting_ids)
        if lines:
            picks.extend(
                _rank(query, meeting, workspace_key(title), day or date.min, lines, case_terms)
            )
    if not picks:
        return []
    picks.sort(reverse=True)
    seen: set[str] = set()
    per_meeting: Counter[str] = Counter()
    chosen: list[str] = []
    # For an open-ended overview, show different discussions before more
    # quotes from a single meeting. Specific subjects may need several replies.
    for cap in [limit] if query.terms else [1, 3]:
        for pick in picks:
            if pick.score * 2 <= picks[0].score or pick.text in seen:
                continue
            if not query.terms and cap == 1 and pick.score < 7:
                continue
            if per_meeting[pick.meeting] >= cap:
                continue
            chosen.append(pick.id)
            seen.add(pick.text)
            per_meeting[pick.meeting] += 1
            if len(chosen) == limit:
                return resolve(session, chosen, case_id, meeting_ids)
    return resolve(session, chosen, case_id, meeting_ids)
