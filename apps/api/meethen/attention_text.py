"""Conservative, local evidence matching. These are prompts to review, never verdicts."""

import re
from collections.abc import Iterator
from dataclasses import dataclass
from unicodedata import normalize

# One statement at a time. Keep decimals and filenames intact.
_SENTENCE = re.compile(r"[^。！？!?\r\n]+(?:[。！？!?]+|$)?")
_BOUNDARY = re.compile(r"(?<=\.)\s+(?=[A-Z0-9])")
_UNCERTAIN = re.compile(
    r"[?？]|是否|能否|嗎|假設|可能|若|如果|將會|預計|提議|建議|擬定|尚待確認|"
    r"聽說|不代表|並非|不是|未必|不再|並未|沒有|仍待|原先|原本|此前|曾經|"
    r"暫定|並不|不成立|提案|與否|申請|討論|駁回|傳聞|計畫|建議|更正前|不實|"
    r"\b(if|maybe|might|would|could|propos(?:al|ed)|previously|was once|reportedly|false|never|may)\b"
)
_STATE = re.compile(
    r"(?P<invalid>已?作廢|已?撤銷|已?取消|已?失效|已?退回|已?撤回|已?否決|"
    r"\b(?:cancelled|canceled|invalidated|revoked|withdrawn|rejected|voided)\b)"
    r"|(?P<blocked>(?:仍|尚)?未(?:完成|通過|驗收|核准|交付|交件|達標|上線|批准|確認)|"
    r"不(?:通過|合格|達標)|\bnot (?:yet )?(?:approved|complete[d]?|accepted|delivered|confirmed)\b)"
    r"|(?P<done>已(?:經)?(?:完成|通過|驗收|核准|交付|交件|達標|上線|批准|確認)|"
    r"\b(?:approved|completed|accepted|delivered|confirmed)\b)"
)
_PREFIX = re.compile(
    r"^(?:更正|修正|確認|更新|最新|目前|本次|這次|本週|補充|通知|結果|進度|correction\b|update\b)[：:\s，,]*"
)
_END = re.compile(
    r"(?:的|為|結果|仍|現|均|皆|全部|都|正式|確認|已|(?:\s(?:has been|was|is|were|are|has|have been)))$"
)


def compact(value: str) -> str:
    # Punctuation inside a label may carry meaning (A-17 vs A1-7, 1.5 vs 15).
    return " ".join(normalize("NFKC", value).casefold().split()).rstrip("。.!！")


@dataclass(frozen=True)
class Line:
    text: str
    start: int
    end: int


def lines(body: str) -> Iterator[Line]:
    for part in _SENTENCE.finditer(body):
        offset = part.start()
        for stop in [*_BOUNDARY.finditer(body, part.start(), part.end()), None]:
            fragment = body[offset : stop.start() if stop else part.end()]
            value = fragment.strip()
            if value and len(value) <= 600:
                start = offset + len(fragment) - len(fragment.lstrip())
                yield Line(value, start, start + len(value))
            if stop:
                offset = stop.end()


@dataclass(frozen=True)
class Statement:
    topic: str
    positive: bool
    action: str


def statement(text: str) -> Statement | None:
    """Match an explicit status with a specific subject, not just similar vocabulary."""
    value = normalize("NFKC", text).casefold().strip()
    if _UNCERTAIN.search(value):
        return None
    states = list(_STATE.finditer(value))
    if len(states) != 1:
        return None
    state = states[0]
    if not re.fullmatch(
        r"(?:了|完畢|生效)?(?:[,;:]\s*(?:(?:必須|請|需|須|要|需要|將|應)?(?:重新測試|重測|重新提交|補件|複測|補交|再確認)|(?:please )?(?:retest|resubmit|test again)(?: required)?))?[!。.]*",
        value[state.end() :],
    ):
        return None
    prefix = _PREFIX.sub("", value[: state.start()].strip()).rstrip(" :，,、")
    if re.search(r"[,;。]|但|或者|(?:未|不|無|將|預|待|可|不可|應|要|如|須)$", prefix):
        return None
    subject = _END.sub("", prefix).strip()
    topic = compact(subject)
    if len(topic) < 4 or len(topic) > 100 or not any(ch.isalpha() for ch in topic):
        return None
    if re.fullmatch(r"[a-z0-9 -]+", topic) and len(subject.split()) < 2:
        return None
    action = re.sub(r"^(?:已經|已|仍未|尚未|未|不|not (?:yet )?)", "", state[0])
    return Statement(
        topic, state.lastgroup == "done", "*" if state.lastgroup == "invalid" else action
    )


def contrary(before: Statement, after: Statement) -> bool:
    return (
        before.topic == after.topic
        and before.positive != after.positive
        and (before.action == after.action or "*" in {before.action, after.action})
    )
