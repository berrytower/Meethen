"""Check navigation and file moves without starting the app or fetching external URLs."""

import re
from collections.abc import Iterator
from functools import cache
from pathlib import Path
from urllib.parse import unquote, urlsplit

ROOT = Path(__file__).resolve().parents[1]
DOCS = ROOT / "docs"
ZH = DOCS / "zh-TW"


def links(page: Path) -> Iterator[tuple[Path, str]]:
    text = page.read_text(encoding="utf-8")
    pattern = r'href="([^"]+)"' if page.suffix == ".html" else r"\[[^\]\n]*\]\(([^)\n]+)\)"
    for href in re.findall(pattern, text):
        url = urlsplit(href)
        if url.scheme or url.netloc:
            continue
        path = (page.parent / unquote(url.path)).resolve() if url.path else page
        yield path, unquote(url.fragment)


@cache
def anchors(page: Path) -> set[str]:
    text = page.read_text(encoding="utf-8")
    headings = re.findall(r"^#{1,6} (.+)$", text, re.MULTILINE)
    ids = set(re.findall(r"""(?:name|id)=["']([^"']+)["']""", text))
    ids.update(re.sub(r"[^\w -]", "", h.lower()).strip().replace(" ", "-") for h in headings)
    return ids


def test_documentation_links() -> None:
    entry_points = [
        ROOT / "SECURITY.md",
        ROOT / "THIRD_PARTY.md",
        ROOT / "README.md",
        ROOT / "CONTRIBUTING.md",
        ROOT / "apps/web/qa/README.md",
    ]
    broken = []
    for page in [*entry_points, *DOCS.rglob("*.md"), *DOCS.rglob("*.html")]:
        for target, fragment in links(page):
            assert not target.is_relative_to(ROOT / "archive"), (
                f"{page.relative_to(ROOT)} depends on archived material: {target}"
            )
            if not target.exists() or (
                fragment and target.suffix in {".md", ".html"} and fragment not in anchors(target)
            ):
                broken.append(f"{page.relative_to(ROOT)} -> {target}#{fragment}")
    assert not broken, "\n".join(broken)


def test_docs_reachable_from_landing_page() -> None:
    missing = set(DOCS.rglob("*.md"))
    index = ZH / "README.md"
    missing.remove(index)
    pending = [index]
    while pending:
        for target, _ in links(pending.pop()):
            if target in missing:
                missing.remove(target)
                pending.append(target)
    assert not missing, "Unlinked documentation: " + ", ".join(
        str(p.relative_to(ROOT)) for p in sorted(missing)
    )
