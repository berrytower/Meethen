"""Fold spelling variants in search only. Never rewrite the cited passage."""

import re
from threading import local
from unicodedata import normalize

from opencc import OpenCC

_DIGITS = {c: n for n, c in enumerate("零一二三四五六七八九")} | {"兩": 2, "〇": 0}
# Restrict Chinese numerals to standalone counts below 100. Names, dates
# and larger quantities should keep their original spelling.
_COUNT = re.compile(
    r"(?<![零〇一二兩三四五六七八九十百千萬億])"
    r"([一二三四五六七八九]?十[一二三四五六七八九]?|[零〇一二兩三四五六七八九])\s*([秒處])"
)


def _count(match: re.Match[str]) -> str:
    tens, ten, units = match[1].partition("十")
    value = _DIGITS.get(tens, 1) * 10 + _DIGITS.get(units, 0) if ten else _DIGITS[tens]
    return f"{value}{match[2]}"


def _fold(text: str) -> str:
    return normalize("NFKC", text).casefold().replace("臺", "台")


def workspace_key(text: str) -> str:
    folded = _fold(text)
    if "秒" not in folded and "處" not in folded:
        return folded
    counts = _COUNT.sub(_count, re.sub(r"(?<=\d)\s+(?=[秒處])", "", folded))
    # "每筆 30 秒" and "每筆三十秒" are the same duration in running Chinese text.
    return re.sub(r"(?<=[\u3400-\u9fff])[ \t]+(?=\d+[秒處])", "", counts)


_scripts = local()


def query_variants(query: str) -> tuple[str, ...]:
    """Expand only the query. Never fold stored names, evidence, or identity keys."""
    if not re.search(r"[\u3400-\u9fff]", query):
        return (query,)
    if not hasattr(_scripts, "converters"):
        _scripts.converters = tuple(OpenCC(profile) for profile in ("t2s", "s2t", "s2tw"))
    equivalents = [converter.convert(query) for converter in _scripts.converters]
    return tuple(dict.fromkeys([query, *equivalents]))


def workspace_contains(text: str, needle: str) -> bool:
    # Keep partial literal searches (e.g. "三十" inside "三十秒") discoverable.
    if "秒" not in needle and "處" not in needle:
        return needle in _fold(text)
    value = workspace_key(text)
    # "30 秒" should not be offered as evidence for 130 or 0.30 seconds.
    if re.match(r"\d+[秒處]", needle):
        return re.search(r"(?<![\d.])" + re.escape(needle), value) is not None
    return needle in value
