"""Read timed text locally while retaining each cue's source order and millisecond bounds."""

import html
import re
from dataclasses import dataclass

_CLOCK = r"(?:(\d{2,5}):)?([0-5]\d):([0-5]\d)[.,](\d{3})"
_TIMING = re.compile(r"(\S+)[ \t]+-->[ \t]+(\S+)(?:[ \t]+.*)?")
_VOICE = re.compile(r"(<v(?:\.[^.\s<>]+)*\s+[^<>\s][^<>]*>|</v>)", re.I)
_FORMATTING = re.compile(r"</?(?:b|i|u|ruby|rt|c|lang|font)(?=[.\s>])[^<>]*>|<\d[\d:.]*>", re.I)
_NAMED_LINE = re.compile(r"^(?:[-–]\s*)?([^\W\d_][\w .’'()-]{0,59}?)(?:：\s*|:\s+)(\S.*)$")


@dataclass
class Caption:
    cue: int
    start_ms: int
    end_ms: int
    speaker: str | None
    text: str
    overlap: bool = False


def _milliseconds(clock: str, cue: int) -> int:
    match = re.fullmatch(_CLOCK, clock)
    if not match:
        raise ValueError(f"caption_timing:{cue}")
    hours, minutes, seconds, ms = (int(value or 0) for value in match.groups())
    return ((hours * 60 + minutes) * 60 + seconds) * 1000 + ms


def _turns(payload: str) -> list[tuple[str | None, str]]:
    turns: list[tuple[str | None, str]] = []
    voice: str | None = None
    named_voices = bool(_VOICE.search(payload))
    for part in _VOICE.split(payload):
        if _VOICE.fullmatch(part):
            voice = (
                None
                if part.lower() == "</v>"
                else html.unescape(part[:-1].split(maxsplit=1)[1]).strip()
            )
            continue
        text = html.unescape(_FORMATTING.sub("", part)).strip()
        if not text:
            continue
        if named_voices:
            turns.append((voice, text))
            continue
        # SRT and some VTT exporters use "Name: words" without voice markup.
        lines: list[str] = []
        speaker: str | None = None
        for line in text.splitlines():
            named = _NAMED_LINE.fullmatch(line.strip())
            if named:
                if lines:
                    turns.append((speaker, "\n".join(lines)))
                speaker, words = named.groups()
                lines = [words]
            else:
                lines.append(line)
        if lines:
            turns.append((speaker, "\n".join(lines)))
    return turns


def parse_captions(original: bytes, suffix: str) -> list[Caption]:
    text = original.decode("utf-8-sig").replace("\r\n", "\n").replace("\r", "\n")
    blocks = re.split(r"\n[ \t]*\n", text.strip())
    if suffix == ".vtt":
        header = blocks.pop(0)
        if not re.fullmatch(r"WEBVTT(?:[ \t].*)?", header.split("\n")[0]) or "-->" in header:
            raise ValueError("caption_header")
    rows: list[Caption] = []
    cue = 0
    for block in blocks:
        lines = block.strip().split("\n")
        if not lines[0] or (
            suffix == ".vtt" and re.match(r"^(?:NOTE|STYLE|REGION)(?:\s|$)", lines[0])
        ):
            continue
        cue += 1
        index = 0 if "-->" in lines[0] else 1
        timing = _TIMING.fullmatch(lines[index].strip()) if index < len(lines) else None
        if not timing or any(_TIMING.fullmatch(line.strip()) for line in lines[index + 1 :]):
            raise ValueError(f"caption_timing:{cue}")
        start, end = (_milliseconds(clock, cue) for clock in timing.groups())
        if end <= start:
            raise ValueError(f"caption_duration:{cue}")
        turns = _turns("\n".join(lines[index + 1 :]))
        if not turns:
            raise ValueError(f"caption_empty:{cue}")
        for speaker, words in turns:
            if speaker and len(speaker) > 120:
                raise ValueError(f"caption_speaker:{cue}")
            rows.append(Caption(cue, start, end, speaker, words))
        if len(rows) > 30_000:
            raise ValueError("caption_limit")
    if not rows:
        raise ValueError("caption_missing")
    # A passage intersects a prior passage or the very next start in time order.
    ordered = sorted(rows, key=lambda row: row.start_ms)
    latest_end = 0
    for index, row in enumerate(ordered):
        row.overlap = row.start_ms < latest_end or (
            index + 1 < len(ordered) and ordered[index + 1].start_ms < row.end_ms
        )
        latest_end = max(latest_end, row.end_ms)
    return rows
