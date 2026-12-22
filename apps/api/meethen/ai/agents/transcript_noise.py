"""Local clues for a second look. Repetition alone never decides visibility."""

import re
import unicodedata
from collections import defaultdict
from collections.abc import Iterable
from difflib import SequenceMatcher

_PROMO = re.compile(
    r"(?:按[讚赞]|[點点][讚赞]|[訂订][閱阅]|[轉转][發发]|打[賞赏]|開啟小鈴鐺|[頻频]道|"
    r"\b(?:like|subscribe|share|channel)\b)",
    re.I,
)
_CREDIT = re.compile(r"字幕(?:由|製作|制作|提供)|subtitles? (?:by|provided)", re.I)
_PROTECTED = re.compile(
    r"投票|表決|表决|[決决][議议]|同意|反對|反对|贊成|赞成|棄權|弃权|提案|"
    r"第.{1,10}[條条項项款]|修正案|[預预]算|[負负][責责]|否決|上線|"
    r"\b(?:agreed?|vote[ds]?|abstain|motion|approved?|opposed?)\b",
    re.I,
)


def normalized(text: str) -> str:
    return re.sub(r"[\W_]", "", unicodedata.normalize("NFKC", text).casefold())


def protected(text: str) -> bool:
    return bool(_PROTECTED.search(text)) or len(normalized(text)) < 5


def clues(passages: Iterable[tuple[str, str]]) -> dict[str, str]:
    result: dict[str, str] = {}
    seen: dict[str, str] = {}
    # Compare only short candidates sharing a prefix or suffix, with bounded work per row.
    buckets: dict[str, list[str]] = defaultdict(list)
    for key, text in passages:
        if not text or len(text) > 360 or protected(text):
            continue
        norm = normalized(text)
        if _CREDIT.search(text) or len(set(_PROMO.findall(text.lower()))) >= 2:
            result[key] = "promotion"
        if len(norm) < 9:
            continue
        other = seen.get(norm)
        if not other:
            for part in dict.fromkeys((norm[:5], norm[-5:])):
                window = buckets[part]
                for candidate in window:
                    if (
                        min(len(candidate), len(norm)) >= 14
                        and abs(len(candidate) - len(norm)) <= 3
                        and SequenceMatcher(None, candidate, norm).ratio() >= 0.92
                    ):
                        other = seen[candidate]
                        break
                window[:] = [norm, *window[:5]]
            seen[norm] = key
        if other:
            result.setdefault(key, "duplicate")
            result.setdefault(other, "duplicate")
    return result
