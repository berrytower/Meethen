"""Conservative estimates for backends without a local tokenizer."""

import json
import re


def estimate(value: object) -> int:
    text = (
        value
        if isinstance(value, str)
        else json.dumps(value, ensure_ascii=False, separators=(",", ":"))
    )
    # Count punctuation separately. Han and other non-ASCII text need more
    # room than English prose; budget four bytes separately for emoji.
    total = len(re.findall(r"[^\w\s]|\n", text, flags=re.ASCII))
    total += sum((len(word) + 2) // 3 for word in re.findall(r"[a-zA-Z0-9_]+", text))
    total += sum(len(w) // 4 for w in re.findall(r"[ \t]{4,}", text))
    return total + sum(1 + (ord(c) > 65535) for c in text if not c.isascii())
