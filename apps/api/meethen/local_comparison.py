"""Read-only, local comparison of explicitly scoped meeting evidence."""

import hashlib
import re
from collections import Counter, defaultdict
from collections.abc import Iterator
from dataclasses import dataclass
from datetime import date
from decimal import Decimal
from itertools import groupby
from typing import Literal

from pydantic import BaseModel, Field
from sqlalchemy import Select, and_, func, select
from sqlalchemy.orm import Session

from .ai.agents.minutes import Content, Source
from .ai.prompts.minutes import Language
from .attention_text import Statement, contrary, lines, statement
from .meeting_minutes import Selection
from .models import (
    CaptionRecord,
    Meeting,
    MeetingMinutes,
    MeetingStatus,
    PendingMeetingCleanup,
    TranscriptSegment,
    WrittenRecord,
)
from .processing_state import PENDING, affected_sources, unresolved, validated
from .processing_tables import Processing
from .source_scope import meeting_selection
from .workspace_terms import workspace_key


class Quote(BaseModel):
    key: str
    kind: Literal["note", "passage", "minutes"]
    meeting_id: str
    title: str
    number: int | None = None
    revision: int | None = None
    text: str


class Issue(BaseModel):
    kind: Literal["conflict", "gap"]
    question: str
    refs: list[str]


Status = Literal["record", "approval", "proposal", "pending"]
RelationKind = Literal["change", "continued", "conflict", "gap", "related"]


class Relation(BaseModel):
    kind: RelationKind
    current: str
    prior: str
    current_status: Status
    prior_status: Status
    prior_date: date | None


class Comparison(BaseModel):
    quotes: list[Quote]
    issues: list[Issue]
    relations: list[Relation] = Field(default_factory=list)
    limited: bool = False


_PROPOSAL = re.compile(
    r"(?:提議|提议)|提案|(?:建議|建议)|(?:擬定|拟定)|(?:考慮|考虑)|(?:暫定|暂定)|\b(?:propos\w*|suggest\w*|considering)\b"
)
_UNDECIDED = re.compile(
    r"(?:不|尚未|(?:還沒|还没)|(?:沒有|没有)|未曾|未|不予)(?:(?:進行|进行))?(?:(?:表決|表决)|核准|(?:通過|通过)|(?:決議|决议)|定案|批准)|"
    r"\b(?:no vote|not (?:yet )?approved|did not vote|not decided)\b"
)
_APPROVED = re.compile(
    r"已(?:(?:經|经)|(?:獲得|获得)|(?:獲|获))?(?:核准|(?:通過|通过)|同意|批准)|\b(?:approved|authorized)\b"
)
_DISPUTED = re.compile(
    r"(?:不實|不实)|(?:有誤|有误)|(?:錯誤|错误)|(?:不正確|不正确)|(?:誤傳|误传)|(?:誤報|误报)|(?:誤植|误植)|(?:不符事實|不符事实)|(?:並無此事|并无此事)|(?:否認|否认)|(?:謠言|谣言)|(?:闢謠|辟谣)|澄清|假消息|(?:假訊息|假讯息)|"
    r"未(?:(?:經|经)|(?:獲|获))?(?:證實|证实)|(?:無法證實|无法证实)|(?:待查證|待查证)|(?:沒有這回事|没有这回事)|(?:並非事實|并非事实)|(?:謠傳|谣传)|(?:失實|失实)|"
    r"(?:是|(?:為|为)|(?:屬|属)|(?:係|系))假(?:的|消息|(?:訊息|讯息)|(?:傳聞|传闻)|(?:新聞|新闻)|[。!,]|$)|"
    r"\b(?:false|incorrect|untrue|denied|misreported|unverified|retracted)\b"
)
_WITHDRAWN = re.compile(
    r"取消|(?:撤銷|撤销)|撤回|(?:作廢|作废)|(?:廢止|废止)|失效|撤案|\b(?:cancelled|canceled|revoked|withdrawn|invalidated)\b"
)
_UNCERTAIN = re.compile(
    r"[?？]|是否|能否|如果|假如|若|可能|(?:預計|预计)|尚待|(?:傳聞|传闻)|(?:聽說|听说)|不代表|(?:並非|并非)|不是|(?:沒有|没有)|"
    r"\b(?:if|unless|might|could|would|perhaps|not|never|reportedly)\b"
)
_MISSING = re.compile(
    r"(?:待補|待补)|尚缺|仍缺|(?:還缺|还缺)|缺少|未提供|(?:待確認|待确认)|(?:待釐清|待厘清)|\b(?:missing|not provided|to be confirmed)\b"
)
_DATE = re.compile(
    r"(?:何時|何时)|哪天|日期|期限|(?:週|周)[一二三四五六日天]|星期|\d+月|\d+日|\b(?:when|date|deadline|start)\b"
)
_DATED = re.compile(
    r"(?:(?:週|周)|星期)[一二三四五六日天]|[一二三四五六七八九十\d]+\s*(?:月|日|(?:號|号))|"
    r"\d{1,4}[-/]\d{1,2}[-/]\d{1,2}|\b(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b"
)
_OWNER = re.compile(r"(?:誰|谁)|(?:負責人|负责人)|(?:承辦人|承办人)|\b(?:who|owner)\b")
_ASSIGNED = re.compile(r"(?:負責|负责)|(?:承辦|承办)|接手|交由|\b(?:responsible|assigned to)\b")
_SCOPE = re.compile(r"全台|(?:全國|全国)|(?:全區|全区)|全球|所有|全部|\b(?:nationwide|worldwide)\b")
_QUALIFIER = re.compile(
    r"^(?:但|(?:不過|不过)|(?:其餘|其余)|其他|例外|除非|仍需|尚需|只是|(?:僅限|仅限)|(?:限於|限于)|更正|尚?(?:待查證|待查证)|尚?未(?:(?:經|经)|(?:獲|获))?(?:證實|证实)|"
    r"(?:補充|补充)(?:(?:說明|说明))?\s*[:,]?\s*(?:(?:僅限|仅限)|(?:限於|限于)|只限|(?:只適用|只适用))|(?:沒有這回事|没有这回事)|(?:這是假|这是假)(?:的|消息|(?:訊息|讯息))|"
    r"(?:此|(?:該|该)|(?:這項|这项))(?:決議|决议)(?:(?:已經|已经)|已)?(?:撤回|取消|(?:撤銷|撤销)|(?:作廢|作废)|失效)|"
    r"(?:此|(?:這|这)|(?:該|该)|上述)(?:(?:項|项)|(?:則|则)|(?:個|个))?(?:(?:說法|说法)|消息|(?:傳言|传言)|(?:資訊|资讯))(?:(?:並|并))?(?:(?:不實|不实)|(?:有誤|有误)|(?:不正確|不正确)|(?:未經證實|未经证实))|"
    r"(?:however|except|but|only|unless|correction)\b)"
)
_VOTE_PREFIX = re.compile(
    r"(?:^|[,;])\s*(?:今天|今日|本次|(?:會中|会中)|(?:這次|这次)|(?:當天|当天)|(?:這項提議|这项提议)|本案|此案|(?:對此|对此)|但|(?:暫時|暂时)|目前|仍|we|there was)?\s*$"
)
_CUE = re.compile(
    r"本次|(?:這次|这次)|之前|(?:現在|现在)|今天|(?:會議|会议)|(?:紀錄|纪录)|(?:討論|讨论)|目前|(?:補充|补充)|更新|(?:確認|确认)|(?:報告|报告)|(?:進度|进度)|完成|"
    r"(?:已經|已经)|尚未|(?:已獲|已获)|同意|(?:決議|决议)|(?:決定|决定)|核准|(?:通過|通过)|批准|(?:表決|表决)|(?:開始|开始)|(?:負責|负责)|(?:承辦|承办)|"
    r"\b(?:the|an|our|are|is|have|has|was|were|been|and|for|with|from|that|this|"
    r"meeting|update|report|status|confirmed|completed|delivered|please|will)\b"
)
_TOKEN = re.compile(r"[\u3400-\u9fff]{2,}|[a-z][a-z0-9.-]*[a-z0-9]")
_MEASURE = re.compile(
    r"(?<![a-z\d.,-])[-+]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?"
    r"(?=\s*(?:(?:萬元|万元)|元|件|份|人|(?:處|处)|天|秒|%))"
)
_CALENDAR = re.compile(
    r"(?<![a-z\d./-])(?:\d{4}[-/]\d{1,2}[-/]\d{1,2}|\d{1,2}/\d{1,2}|"
    r"(?:\d{4}\s*年\s*)?\d{1,2}\s*月\s*\d{1,2}\s*[(?:日號|日号)])(?![\d/-])|"
    r"(?:(?:週|周)|星期)[一二三四五六日天]"
)
_DATE_FIELD = re.compile(
    r"(?:日|日期|期限|交期|(?:時程|时程)|(?:時間|时间)|截止|排程)(?:(?:為|为)|(?:定於|定于)|(?:訂於|订于)|排在)?\s*$"
)
_RESPONSIBILITY = re.compile(
    r"(.{3,}?)(改由|(?:轉由|转由)|交由|由)([\u3400-\u9fff]{1,8})((?:負責|负责)|(?:承辦|承办)|接手)(.*)"
)
_ADJUST = re.compile(
    r"(?:調整為|调整为)|(?:更改為|更改为)|(?:改為|改为)|(?:修正為|修正为)|改到|延至|提前至|(?:調升至|调升至)|(?:調降至|调降至)"
)
_QUESTIONS = {
    "status": {
        "zh-TW": "同一件事的狀態有兩種說法，哪一個有確認依據？",
        "en": "Which of these conflicting statuses is supported by the record?",
        "zh-CN": "同一件事的状态有两种说法，哪一个有确认依据？",
    },
    "approval": {
        "zh-TW": "筆記寫著已核准，這段原文還沒定案。後來有核准的紀錄嗎？如果有，核准的範圍是什麼？",
        "en": "The notes say this was approved. The passage leaves the decision open. Is there a later record of approval? If so, what does it cover?",
        "zh-CN": "笔记里写的是已批准，这段原文里还没定下来。后来有批准记录吗？如果有，批准的范围是什么？",
    },
    "value": {
        "zh-TW": "兩處記載的數值不同，哪個數值適用？",
        "en": "Which of these different values applies?",
        "zh-CN": "两处记载的数值不同，哪个数值适用？",
    },
    "date": {
        "zh-TW": "筆記提到的日期和適用範圍，有哪段原文可以確認？",
        "en": "Which passage confirms the date and scope in the notes?",
        "zh-CN": "笔记提到的日期和适用范围，有哪段原文可以确认？",
    },
    "owner": {
        "zh-TW": "這項工作由誰負責，有哪段原文可以確認？",
        "en": "Which passage confirms who is responsible for this work?",
        "zh-CN": "这项工作由谁负责，有哪段原文可以确认？",
    },
    "missing": {
        "zh-TW": "這裡提到待補的資料，已有可以核對的紀錄嗎？",
        "en": "Is there a record of the missing information mentioned here?",
        "zh-CN": "这里提到待补的数据，已有可以核对的纪录吗？",
    },
    "pending": {
        "zh-TW": "筆記中的疑問，有哪段原文可以確認？",
        "en": "Which passage resolves the question in the notes?",
        "zh-CN": "笔记中的疑问，有哪段原文可以确认？",
    },
}


def _terms(value: str) -> set[str]:
    """Ignore status vocabulary. Two sources merely saying approved are unrelated."""
    value = re.sub(r"https?://\S+", " ", value)
    for cue in (_PROPOSAL, _UNDECIDED, _APPROVED, _DISPUTED, _UNCERTAIN, _MISSING, _CUE):
        value = cue.sub(" ", value)
    terms: set[str] = set()
    for word in _TOKEN.findall(value):
        if word.isascii():
            terms.add(word)
        else:
            terms.update(word[i : i + 2] for i in range(len(word) - 1))
    return terms


@dataclass
class _Line:
    quote: Quote
    value: str
    terms: set[str]
    state: Statement | None
    day: date | None


def _extract(
    result: Comparison,
    meeting_id: str,
    title: str,
    kind: Literal["note", "passage", "minutes"],
    body: str,
    number: int | None = None,
    revision: int | None = None,
    slot: int = 0,
    source_id: str = "",
    day: date | None = None,
    pending: bool = False,
) -> Iterator[_Line]:
    sentences = list(lines(body))
    source_digest = hashlib.sha256(body.encode()).hexdigest()
    end = 0
    for i, sentence in enumerate(sentences):
        if sentence.start < end:
            continue
        if body[end : sentence.start].strip():
            result.limited = True
        end = sentence.end
        # An intervening sentence can give the reason for deferring a vote.
        # Keep the qualifier with the proposed change, even in a long paragraph.
        proposal = kind != "note" and _PROPOSAL.search(workspace_key(sentence.text))
        for following in sentences[i + 1 : i + 3]:
            clause = workspace_key(following.text)
            vote = _UNDECIDED.search(clause)
            if (proposal and vote and _VOTE_PREFIX.search(clause[: vote.start()])) or (
                not body[end : following.start].strip()
                and _QUALIFIER.search(clause)
                and (kind != "note" or _DISPUTED.search(clause) or _WITHDRAWN.search(clause))
            ):
                end = following.end
        text = body[sentence.start : end]
        if len(text) > 600:
            result.limited = True
            continue
        if pending:
            text = PENDING + text.removeprefix(PENDING)
        value = workspace_key(text)
        signature = (
            kind,
            meeting_id,
            source_id,
            source_digest,
            number,
            revision,
            slot,
            sentence.start,
            text,
        )
        quote = Quote(
            key=hashlib.sha256(repr(signature).encode()).hexdigest(),
            kind=kind,
            meeting_id=meeting_id,
            title=title,
            number=number,
            revision=revision,
            text=text,
        )
        state = None if pending or _disputed(value) else statement(value)
        yield _Line(quote, value, _terms(value), state, day)
    if body[end:].strip():
        result.limited = True


def history_candidates(meeting: Meeting) -> Select[tuple[str, str]]:
    """Use the same date and availability rules for listings and evidence."""
    record = meeting.written_record or meeting.caption_record
    day = func.coalesce(WrittenRecord.meeting_date, CaptionRecord.meeting_date)
    query = (
        select(Meeting.id, Meeting.title)
        .outerjoin(Meeting.written_record)
        .outerjoin(Meeting.caption_record)
        .where(
            Meeting.id != meeting.id,
            Meeting.status == MeetingStatus.READY,
            ~Meeting.id.in_(select(PendingMeetingCleanup.meeting_id)),
        )
    )
    if record and record.meeting_date:
        query = query.where(day.is_(None) | (day <= record.meeting_date))
    return query


def _history(
    session: Session, meeting: Meeting, ids: list[str], result: Comparison
) -> Iterator[_Line]:
    if not ids:
        return
    day = func.coalesce(WrittenRecord.meeting_date, CaptionRecord.meeting_date)
    last = (
        select(func.max(MeetingMinutes.revision))
        .where(MeetingMinutes.meeting_id == Meeting.id)
        .correlate(Meeting)
        .scalar_subquery()
    )
    info = (
        history_candidates(meeting)
        .add_columns(MeetingMinutes, day)
        .outerjoin(
            MeetingMinutes,
            and_(MeetingMinutes.meeting_id == Meeting.id, MeetingMinutes.revision == last),
        )
        .where(Meeting.id.in_(select(meeting_selection(ids).c.value)))
    )
    eligible = {mid: (title, edition, when) for mid, title, edition, when in session.execute(info)}
    if not eligible:
        return
    seg = TranscriptSegment
    query = (
        select(seg.meeting_id, seg.id, seg.text)
        .outerjoin(WrittenRecord, WrittenRecord.meeting_id == seg.meeting_id)
        .outerjoin(CaptionRecord, CaptionRecord.meeting_id == seg.meeting_id)
        # Blank passages still occupy a position in the transcript and its digest.
        .where(seg.meeting_id.in_(select(meeting_selection(eligible).c.value)))
        .order_by(day.is_(None), day.desc(), seg.meeting_id, seg.sequence, seg.id)
    )
    budget = 500_000
    for mid, rows in groupby(session.execute(query).yield_per(200), key=lambda r: r.meeting_id):
        title, edition, when = eligible[mid]
        policy = session.get(Processing, mid)
        pending_ids = unresolved(policy)
        selected: list[Source] = []
        total = 0
        for total, row in enumerate(rows, 1):
            budget -= len(row.text)
            if budget < 0:
                result.limited = True
                return
            yield from _extract(
                result,
                mid,
                title,
                "passage",
                row.text,
                total,
                source_id=row.id,
                day=when,
                pending=row.id in pending_ids,
            )
            if edition and edition.first <= total <= edition.last:
                selected.append(Source(id=row.id, number=total, text=row.text))
        if not edition:
            continue
        changed = affected_sources(session, edition, policy)
        if Selection(total, edition.revision, selected).digest != validated(edition, policy):
            by_id = {s.id: s for s in selected}
            if not policy or not policy.items:
                continue
            for meta in policy.items.values():
                for sid, version in meta.get("sources", {}).items():
                    if (
                        sid not in by_id
                        or hashlib.sha256(by_id[sid].text.encode()).hexdigest() != version["digest"]
                    ):
                        changed.add(sid)
        content = Content.model_validate(edition.content)
        valid = {row.id for row in selected if row.text}
        points = [
            (f"{name}:{n}", item)
            for name, section in content.sections()
            for n, item in enumerate(section)
        ]
        for index, (loc, item) in enumerate(points):
            if changed.intersection(item.citations):
                continue
            if policy and policy.items.get(loc, {}).get("suggestion"):
                continue
            if valid.issuperset(item.citations):
                yield from _extract(
                    result,
                    mid,
                    title,
                    "minutes",
                    item.text,
                    revision=edition.revision,
                    slot=index,
                    source_id=edition.source_digest,
                    pending=bool(pending_ids.intersection(item.citations)) or PENDING in item.text,
                    day=when,
                )


def _disputed(value: str) -> bool:
    # A revoked approval cannot stand as a positive claim. A separate explicit
    # cancellation still conflicts with a matching, previously completed item.
    return bool(
        _DISPUTED.search(value)
        or (_WITHDRAWN.search(value) and (_APPROVED.search(value) or "同意" in value))
    )


def _conflict(left: _Line, right: _Line) -> str | None:
    a, b = left.value, right.value
    if _disputed(a) or _disputed(b):
        return None
    if left.state and right.state and contrary(left.state, right.state):
        return "status"
    if _UNCERTAIN.search(a) or _PROPOSAL.search(a):
        return None
    if (
        left.quote.kind == "note"
        and left.quote.meeting_id == right.quote.meeting_id
        and _APPROVED.search(a)
        and _UNDECIDED.search(b)
        and not _UNDECIDED.search(a)
        and not _UNCERTAIN.search(_UNDECIDED.sub("", b))
        and not _APPROVED.search(_UNDECIDED.sub("", b))
    ):
        # Swapping two phrases loses the bigram across the word boundary.
        # Every individual character still has to occur in a matched pair.
        common = left.terms & right.terms
        missing = left.terms - common
        if len(common) >= 2 and (
            not missing
            or (
                len(missing) == 1
                and not next(iter(missing)).isascii()
                and set("".join(missing)) <= set("".join(common))
            )
        ):
            return "approval"
    if _UNCERTAIN.search(b) or _PROPOSAL.search(b):
        return None
    # An exact shared template prevents comparisons between a budget and an
    # estimate, different units, different sites, or identically numbered IDs.
    x, y = _MEASURE.findall(a), _MEASURE.findall(b)
    if (
        len(x) == len(y) == 1
        and Decimal(x[0].replace(",", "")) != Decimal(y[0].replace(",", ""))
        and _MEASURE.sub("#", a) == _MEASURE.sub("#", b)
    ):
        return "value"
    return None


def _status(value: str) -> Status:
    if "待確認" in value or "待确认" in value:
        return "pending"
    # A proposed expansion or conditional statement cannot promote an earlier approval.
    if _disputed(value):
        return "pending"
    if _PROPOSAL.search(value):
        return "proposal"
    if any(cue.search(value) for cue in (_MISSING, _UNDECIDED, _UNCERTAIN)) or re.search(
        r"未同意|不同意|未必|(?:待決|待决)|待定|待核准|需核准|(?:擬請|拟请)|(?:請求|请求)|(?:申請|申请)|不核准|(?:拒絕|拒绝)|(?:否決|否决)|(?:嗎|吗)|(?:尚無|尚无)|"
        r"(?:未|不|(?:暫緩|暂缓))(?:(?:調整|调整)|更改|改由|(?:改為|改为)|修正|延至|改到)",
        value,
    ):
        return "pending"
    if (
        _APPROVED.search(value)
        or re.search(r"^(?:这次|本次|只)?批准", value)
        or re.search(r"^(?:(?:這次|这次)|本次|(?:會中|会中)|(?:決議|决议)|一致|只)?同意", value)
    ):
        return "approval"
    return "record"


def _canonical_day(match: re.Match[str]) -> str:
    """Fold date spelling for comparison only. Never supply a missing year."""
    parts = [int(n) for n in re.findall(r"\d+", match[0])]
    if not parts:
        return match[0].replace("星期", "週").replace("天", "日")
    month, day = parts[-2:]
    try:
        # Use a leap year to check a yearless February 29.
        parsed = date(parts[0] if len(parts) == 3 else 2000, month, day)
    except ValueError:
        return match[0]
    return parsed.isoformat() if len(parts) == 3 else f"{month:02}/{day:02}"


def _measurement(value: str) -> tuple[str, list[Decimal], str | None]:
    values = [Decimal(n.replace(",", "")) for n in _MEASURE.findall(value)]
    template = _MEASURE.sub("#", _ADJUST.sub("為", value))
    # Dates qualify a price or a budget. Only mask a date when it is the
    # schedule being compared, preserving every other condition verbatim.
    day = _CALENDAR.search(template)
    target = None
    if (
        not values
        and day
        and _DATE_FIELD.search(template[: day.start()])
        and not template[day.end() :].strip(" 。.!")
    ):
        target = day[0]
        template = template[: day.start()] + "@" + template[day.end() :]
    return re.sub(r"\s+", "", template), values, target


def _kind(now: _Line, old: _Line, current: Status, prior: Status) -> RelationKind:
    if now.state and old.state and contrary(now.state, old.state):
        return "conflict"
    if current in {"proposal", "pending"}:
        return "gap"
    a, b = (
        _CALENDAR.sub(_canonical_day, re.sub(r"仍(?=(?:為|为)|由)", "", line.value))
        for line in (now, old)
    )
    if a == b:
        return "continued"
    if prior in {"proposal", "pending"}:
        return "related"
    new_owner, old_owner = _RESPONSIBILITY.fullmatch(a), _RESPONSIBILITY.fullmatch(b)
    if new_owner and old_owner and new_owner.group(1, 4, 5) == old_owner.group(1, 4, 5):
        if new_owner[3] == old_owner[3]:
            return "continued"
        return "change" if new_owner[2] in {"改由", "轉由"} else "conflict"
    # Only compare figures for the same subject, units and conditions. A different
    # number alone does not establish that an earlier decision was superseded.
    left, x, day = _measurement(a)
    right, y, other_day = _measurement(b)
    if (x or day) and left == right:
        if x == y and day == other_day:
            return "continued"
        # A weekday, yearless day and full date require more context to compare.
        if len(x) > 1 or (day and other_day and len(day) != len(other_day)):
            return "related"
        return "change" if _ADJUST.search(now.value) else "conflict"
    return "related"


def compare(
    session: Session,
    meeting: Meeting,
    sources: list[Source],
    history_ids: list[str],
    language: Language,
    *,
    manual: bool = False,
    include_notes: bool = True,
    pending: set[str] | None = None,
) -> Comparison:
    result = Comparison(quotes=[], issues=[])
    index: dict[str, list[int]] = defaultdict(list)
    current: list[_Line] = []
    scores: dict[str, tuple[int, Quote]] = {}
    issues: list[tuple[str, list[str]]] = []
    pairs: dict[str, tuple[_Line, _Line]] = {}
    answered: set[tuple[str, str]] = set()

    def include(line: _Line, score: int) -> None:
        key = line.quote.key
        if key not in scores or score > scores[key][0]:
            scores[key] = (score, line.quote)

    def add(line: _Line) -> None:
        # The reader can always select the current notes and original passages,
        # even when there is no reason to ask a question about either.
        include(line, 0)
        for word in line.terms:
            index[word].append(len(current))
        current.append(line)

    def match(line: _Line) -> None:
        hits = Counter(pos for term in line.terms for pos in index.get(term, ()))
        local = line.quote.meeting_id == meeting.id
        for pos in sorted(hits, key=lambda n: (-hits[n], n))[:3]:
            other = current[pos]
            if hits[pos] < 2 and not (
                local
                and other.quote.kind == "note"
                and _DATE.search(other.value)
                and _PROPOSAL.search(line.value)
                and any(_SCOPE.fullmatch(word) for word in line.terms & other.terms)
            ):
                continue
            reason = _conflict(other, line)
            if not local and other.quote.kind == "passage":
                # Preserve the strongest actual pair. Never infer continuity from
                # a manually selected fallback or a personal note.
                pairs.setdefault(line.quote.key, (other, line))
            if (
                not reason
                and local
                and other.quote.kind == "note"
                and re.search(r"[?？]|(?:待確認|待确认)", other.value)
            ):
                if _DATE.search(other.value):
                    reason = "date"
                elif _OWNER.search(other.value):
                    reason = "owner"
                elif _UNDECIDED.search(line.value):
                    reason = "pending"
                if not _disputed(line.value) and not any(
                    cue.search(line.value) for cue in (_PROPOSAL, _UNCERTAIN, _UNDECIDED, _MISSING)
                ):
                    # Another sentence may have answered the note. Do not ask again.
                    for category, pattern in (
                        ("date", _DATED),
                        ("owner", _ASSIGNED),
                        ("pending", _APPROVED),
                    ):
                        if pattern.search(line.value):
                            answered.add((category, other.quote.key))
            if reason:
                issues.append((reason, [other.quote.key, line.quote.key]))
            score = hits[pos] + (4 if local else 0)
            include(other, score)
            include(line, score)

    if include_notes and (
        meeting.speaker_mode in {"written", "captions"} or meeting.analysis_provider == "transcript"
    ):
        for note in _extract(result, meeting.id, meeting.title, "note", meeting.summary or ""):
            add(note)
    passages = [
        line
        for source in sources
        for line in _extract(
            result,
            meeting.id,
            meeting.title,
            "passage",
            source.text,
            source.number,
            source_id=source.id,
            pending=bool(pending and source.id in pending),
        )
    ]
    for line in passages:
        match(line)
        if (
            _MISSING.search(line.value)
            and len(line.terms) >= 2
            and not _UNCERTAIN.search(line.value)
        ):
            include(line, 3)
            issues.append(("missing", [line.quote.key]))
    for line in passages:
        add(line)
    counts: Counter[str] = Counter()
    fallback: dict[str, _Line] = {}
    matched: set[str] = set()
    for line in _history(session, meeting, history_ids, result):
        quote = line.quote
        counts[quote.meeting_id] += 1
        if manual and quote.kind == "passage":
            fallback.setdefault(quote.meeting_id, line)
        match(line)
        if quote.key in scores and quote.kind == "passage":
            matched.add(quote.meeting_id)
    for mid, line in fallback.items():
        if mid not in matched:
            include(line, 0)

    chosen: dict[str, Quote] = {}
    seen = answered
    for reason, refs in sorted(
        issues, key=lambda row: row[0] not in {"approval", "value", "status"}
    ):
        if (reason, refs[0]) in seen:
            continue
        if len(result.issues) == 3:
            result.limited = True
            break
        kind: Literal["conflict", "gap"] = (
            "conflict" if reason in {"approval", "value", "status"} else "gap"
        )
        result.issues.append(Issue(kind=kind, question=_QUESTIONS[reason][language], refs=refs))
        seen.add((reason, refs[0]))
        chosen.update((ref, scores[ref][1]) for ref in refs)
    ranked = [row for _, row in sorted(scores.values(), key=lambda item: -item[0])]
    # Leave room for each kind of source before filling remaining slots with
    # additional matches. A long note must not crowd out the passage it refers to.
    first: dict[tuple[str, str], Quote] = {}
    for quote in ranked:
        first.setdefault((quote.meeting_id, quote.kind), quote)
    representatives = sorted(first.values(), key=lambda q: q.meeting_id != meeting.id)
    for quote in [*representatives, *ranked]:
        if len(chosen) == 8:
            break
        chosen[quote.key] = quote
    result.limited |= len(scores) > len(chosen)
    result.quotes = list(chosen.values())
    for now, old in pairs.values():
        if now.quote.key not in chosen or old.quote.key not in chosen:
            continue
        here, there = _status(now.value), _status(old.value)
        result.relations.append(
            Relation(
                kind=_kind(now, old, here, there),
                current=now.quote.key,
                prior=old.quote.key,
                current_status=here,
                prior_status=there,
                prior_date=old.day,
            )
        )
    shown = Counter(q.meeting_id for q in result.quotes)
    if manual and set(history_ids) - shown.keys():
        result.limited = True
    if any(shown[mid] < counts[mid] for mid in shown):
        result.limited = True
    return result
