import ast
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from scripts import architecture_audit as audit

sys.path.pop(0)


def test_project_dependencies_are_acyclic_and_respect_task_boundaries() -> None:
    # Exercise real dependencies without coupling CI to a particular file or line count.
    trees = {
        name: ast.parse(code, filename=name)
        for name, code in audit.sources(audit.ROOT).items()
        if name.startswith(audit.API) and name.endswith(".py")
    }
    graph, violations = audit.analyze_imports(trees)
    assert graph
    assert not (cycles := audit.cycles(graph, include_deferred=True)), cycles
    assert not violations, violations
    for name, tree in trees.items():
        owner = audit.module(name)
        if owner != "meethen.ai" and not owner.startswith("meethen.ai."):
            continue
        forbidden = {"fastapi", "sqlalchemy", "sqlite3", "subprocess"}
        if owner == "meethen.ai.prompts" or owner.startswith("meethen.ai.prompts."):
            forbidden |= {"httpx", "requests", "socket"}
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                modules = [alias.name for alias in node.names]
            elif isinstance(node, ast.ImportFrom) and node.level == 0:
                modules = [node.module or ""]
            else:
                continue
            assert not forbidden.intersection(m.split(".")[0] for m in modules), name


def test_lower_layers_cannot_reach_back_into_workflows_even_without_cycles() -> None:
    files = {
        "models.py": "from . import minutes_workflow",
        "minutes_workflow.py": "from . import meeting_minutes",
        "meeting_minutes.py": "from .ai.agents.minutes import Content",
        "ai/agents/minutes.py": "from ..prompts import minutes",
        "ai/prompts/minutes.py": "from ...schemas import TranscriptSearchHit",
        "schemas.py": "",
        "draft_stream.py": "from .ai import live_text\ndef later():\n from . import minutes_workflow",
        "ai/live_text.py": "",
        "source_scope.py": "from . import comparison_dialogue",
        "subscription.py": "from . import local_review",
        "local_passages.py": "from . import comparison_dialogue",
        "comparison_dialogue.py": "",
        "ai/agents/draft.py": "from ... import local_review",
        "local_review.py": "",
        "ai/prompts/__init__.py": "from .. import responses",
        "ai/responses.py": "",
    }
    graph, violations = audit.analyze_imports(
        {audit.API + name: ast.parse(code) for name, code in files.items()}
    )
    assert not audit.cycles(graph, include_deferred=True)
    expected = [
        "ai.agents.draft -> local_review",
        "ai.prompts -> ai.responses",
        "draft_stream -> minutes_workflow",
        "local_passages -> comparison_dialogue",
        "models -> minutes_workflow",
        "source_scope -> comparison_dialogue",
        "subscription -> local_review",
    ]
    assert violations == expected
    report = audit.render({audit.API + name: code for name, code in files.items()})
    assert all(f"- `{edge}`" in report for edge in expected)


@pytest.mark.parametrize(
    ("statement", "forbidden"),
    [
        ("from .ai.agents.minutes import Content as Body, Source", None),
        ("from .ai.prompts.minutes import Language", None),
        ("from .ai.agents.minutes import Source, generate as run", "ai.agents.minutes"),
        ("from .ai.agents import minutes", "ai.agents.minutes"),
        ("import meethen.ai.agents.minutes as agent", "ai.agents.minutes"),
        ("from .ai.prompts.minutes import *", "ai.prompts.minutes"),
        ("from .ai.prompts.minutes import instructions", "ai.prompts.minutes"),
    ],
)
def test_records_share_only_named_minutes_types(statement: str, forbidden: str | None) -> None:
    _, violations = audit.analyze_imports(
        {
            audit.API + "meeting_minutes.py": ast.parse(statement),
            audit.API + "ai/agents/minutes.py": ast.parse(""),
            audit.API + "ai/prompts/minutes.py": ast.parse(""),
        }
    )
    assert violations == ([f"meeting_minutes -> {forbidden}"] if forbidden else [])


def test_scope_skips_unrelated_files_before_reading(tmp_path: Path) -> None:
    selected = {
        audit.API + "ai/prompts/reply.py",
        audit.WEB + "pages/DeskPage.tsx",
        "apps/web/qa/check.mjs",
        "scripts/example.ps1",
        "tests/test_example.py",
        "alembic/versions/0001.py",
        "infra/runtime.yml",
        ".github/workflows/ci.yml",
        "apps/web/index.html",
        "pyproject.toml",
    }
    excluded = {
        "data/private.py",
        "models/private.py",
        ".local-preview/other.ts",
        "apps/web/design-demos/page.tsx",
        "apps/web/dist/output.js",
        "apps/web/src/node_modules/editor.js",
        "apps/web/qa/results/local.mjs",
        "docs/architecture/diagram.html",
        "scripts/__pycache__/data.py",
        "tests/fixtures/manual.py",
        ".env",
        "apps/api/meethen/samples/example.py",
    }
    for key in selected | excluded:
        path = tmp_path / key
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(b"\xef\xbb\xbf# example" if key in selected else b"\xff")
    assert audit.sources(tmp_path) == dict.fromkeys(selected, "# example")


def test_dependencies_resolve_packages_merge_edges_and_mark_delayed_cycles() -> None:
    examples = {
        "__init__.py": "VERSION = 1",
        "api.py": "from . import VERSION\nfrom .ai import draft\ndef run():\n import meethen.ai.draft",
        "ai/__init__.py": "from . import draft",
        "ai/draft.py": "import os\nfrom .. import models\nasync def later():\n from ..api import run",
        "models.py": "import meethen.ai.draft as draft",
        "outside.py": "from meethen import api\nfrom elsewhere import models",
    }
    graph = audit.imports({audit.API + name: ast.parse(code) for name, code in examples.items()})
    assert graph == {
        ("meethen.api", "meethen"): False,
        ("meethen.api", "meethen.ai.draft"): False,
        ("meethen.ai", "meethen.ai.draft"): False,
        ("meethen.ai.draft", "meethen.models"): False,
        ("meethen.ai.draft", "meethen.api"): True,
        ("meethen.models", "meethen.ai.draft"): False,
        ("meethen.outside", "meethen.api"): False,
    }
    assert audit.cycles(graph, include_deferred=False) == [("meethen.ai.draft", "meethen.models")]
    assert audit.cycles(graph, include_deferred=True) == [
        ("meethen.ai.draft", "meethen.api", "meethen.models")
    ]


def test_inventory_distinguishes_routes_files_styles_and_test_definitions() -> None:
    sample = {
        audit.API + "routes.py": "@router.get('/one')\n@app.post('/two')\nasync def f(): pass\n"
        "@cache.get('key')\ndef helper(): pass",
        audit.WEB + "routePages.tsx": "  pageRoute('desk', page),\n// pageRoute('no', page)",
        audit.WEB + "pages/a.tsx": "render()",
        audit.WEB + "pages/a.css": "body {}\n\na {}",
        audit.WEB + "pages/a.test.tsx": "test()",
        audit.WEB + "test/setup.ts": "setup()",
        "tests/test_one.py": "def test_a(): pass\nasync def test_b(): pass",
    }
    doc = audit.render(sample)
    assert "HTTP 路由裝飾器共 2 個" in doc
    assert "1 個 `pageRoute`" in doc and "| pages | 1 | 1 | 1 | 3 | 1 | 1 |" in doc
    assert "定義 2 個 `test_*`" in doc and "Web 有 1 個測試檔" in doc
    assert doc == audit.render(dict(reversed(sample.items())))


def test_check_does_not_write_or_execute_project_code(tmp_path: Path) -> None:
    source = tmp_path / audit.API / "main.py"
    source.parent.mkdir(parents=True)
    source.write_text("raise RuntimeError('do not execute')", encoding="utf-8")
    report = tmp_path / audit.REPORT
    assert audit.main(tmp_path, ["--check"]) == 1
    assert not report.exists()
    assert audit.main(tmp_path, []) == 0
    initial = report.read_bytes()
    assert audit.main(tmp_path, ["--check"]) == 0
    source.write_text("# first\n# second", encoding="utf-8")
    assert audit.main(tmp_path, ["--check"]) == 1
    assert report.read_bytes() == initial
    source.write_text("def broken(", encoding="utf-8")
    with pytest.raises(SyntaxError):
        audit.main(tmp_path, [])
    assert report.read_bytes() == initial
