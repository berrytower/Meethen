"""Generate the source inventory without importing or starting Meethen."""

from __future__ import annotations

import argparse
import ast
import re
from collections import Counter, defaultdict
from importlib.util import resolve_name
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
REPORT = Path(".cache/architecture.md")
REPO_LINK = "../" * len(REPORT.parent.parts)
API = "apps/api/meethen/"
WEB = "apps/web/src/"
SKIP = {
    "node_modules",
    "dist",
    "build",
    "coverage",
    "data",
    "models",
    "samples",
    "fixtures",
    "design-demos",
    "__pycache__",
    "results",
    "test-results",
    "playwright-report",
    "artifacts",
}
TREES = (
    API,
    WEB,
    "apps/web/qa/",
    "tests/",
    "alembic/",
    "scripts/",
    "infra/",
    ".github/workflows/",
)
WEB_CONFIG = {
    "apps/web/" + name
    for name in (
        "index.html",
        "package.json",
        "eslint.config.js",
        "tsconfig.json",
        "tsconfig.app.json",
        "tsconfig.node.json",
        "vite.config.ts",
    )
}
OPS = {
    "pyproject.toml",
    "Dockerfile",
    "compose.yaml",
    "alembic.ini",
    ".python-version",
    "requirements/diarization.txt",
}
CATEGORIES = (
    "後端 Python",
    "Web 程式",
    "Web 樣式",
    "Web 入口與建置設定",
    "Python 與 PowerShell 測試",
    "Web 測試與初始化",
    "瀏覽器演練與輔助程式",
    "資料庫遷移",
    "維護腳本與範本",
    "部署、依賴與環境設定",
    "CI 工作流程",
)
METHODS = {"get", "post", "delete", "patch", "put", "head", "options", "trace", "api_route"}
FUNCTIONS = (ast.FunctionDef, ast.AsyncFunctionDef)
WEB_TEST = re.compile(r"\.(test|spec)\.")
Edges = dict[tuple[str, str], bool]  # True only if every import of that module is in a function.


def layer(path: str) -> str | None:
    suffix = Path(path).suffix
    if path.startswith(API) and suffix == ".py":
        return "後端 Python"
    if path in WEB_CONFIG:
        return "Web 入口與建置設定"
    if path.startswith(WEB):
        if suffix == ".css":
            return "Web 樣式"
        if suffix in {".ts", ".tsx", ".js", ".jsx"}:
            if WEB_TEST.search(path) or "/test/" in path:
                return "Web 測試與初始化"
            return "Web 程式"
    if path.startswith("tests/") and suffix in {".py", ".ps1"}:
        return "Python 與 PowerShell 測試"
    if path.startswith("apps/web/qa/") and suffix in {".py", ".mjs"}:
        return "瀏覽器演練與輔助程式"
    if path.startswith("alembic/versions/") and suffix == ".py":
        return "資料庫遷移"
    if path.startswith("scripts/") and suffix in {".py", ".js", ".mjs", ".css", ".html", ".ps1"}:
        return "維護腳本與範本"
    if path.startswith(".github/workflows/") and suffix in {".yml", ".yaml"}:
        return "CI 工作流程"
    if path in OPS or path in {"alembic/env.py", "alembic/script.py.mako"}:
        return "部署、依賴與環境設定"
    if path.startswith("infra/") and (
        suffix in {".yml", ".yaml", ".patch", ".psd1"} or Path(path).name.startswith("Dockerfile.")
    ):
        return "部署、依賴與環境設定"
    return None


def sources(root: Path) -> dict[str, str]:
    """Walk only allowlisted directories. Do not follow file or directory links."""
    files = {}
    prefixes = (*TREES, *WEB_CONFIG, *OPS)

    def allowed(path: Path) -> bool:
        if path.name in SKIP or (path.name.startswith(".") and path.name != ".github"):
            return False
        name = path.relative_to(root).as_posix() + "/"
        included = name.startswith(TREES) or any(p.startswith(name) for p in prefixes)
        return included and not path.is_junction() and not path.is_symlink()

    def fail(error: OSError) -> None:
        raise error

    for base, dirs, names in root.walk(on_error=fail):
        dirs[:] = [d for d in dirs if allowed(base / d)]
        for name in names:
            path = base / name
            key = path.relative_to(root).as_posix()
            if layer(key) and not path.is_symlink() and path.is_file():
                files[key] = path.read_text(encoding="utf-8-sig")
    return files


def module(path: str) -> str:
    name = path.removeprefix("apps/api/").removesuffix(".py")
    return name.removesuffix("/__init__").replace("/", ".")


def imports(trees: dict[str, ast.Module]) -> Edges:
    return analyze_imports(trees)[0]


def analyze_imports(trees: dict[str, ast.Module]) -> tuple[Edges, list[str]]:
    """Check each imported name before collapsing repeated module pairs for cycle detection."""
    modules = {module(path) for path in trees}
    edges: Edges = {}
    violations: set[str] = set()
    for path, tree in trees.items():
        owner = module(path)
        package = owner if path.endswith("/__init__.py") else owner.rpartition(".")[0]
        deferred = {
            node
            for fn in ast.walk(tree)
            if isinstance(fn, FUNCTIONS)
            for node in ast.walk(fn)
            if isinstance(node, (ast.Import, ast.ImportFrom))
        }
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                targets: list[tuple[str, str | None]] = [(alias.name, None) for alias in node.names]
            elif isinstance(node, ast.ImportFrom):
                base = resolve_name("." * node.level + (node.module or ""), package)
                targets = [
                    (base + "." + a.name, None)
                    if base + "." + a.name in modules
                    else (base, a.name)
                    for a in node.names
                ]
            else:
                continue
            for target, member in targets:
                if target in modules and target != owner:
                    pair = (owner, target)
                    edges[pair] = edges.get(pair, True) and node in deferred
                    if not allowed_import(short(owner), short(target), member):
                        violations.add(f"{short(owner)} -> {short(target)}")
    return edges, sorted(violations)


def cycles(edges: Edges, *, include_deferred: bool) -> list[tuple[str, ...]]:
    """Strong components from mutual reachability on the small in-package graph."""
    reach: dict[str, set[str]] = defaultdict(set)
    for (src, dst), delayed in edges.items():
        if include_deferred or not delayed:
            reach[src].add(dst)
            reach.setdefault(dst, set())
    for via in reach:
        for seen in reach.values():
            if via in seen:
                seen.update(reach[via])
    return sorted(
        {
            tuple(sorted(t for t in targets if src in reach[t]))
            for src, targets in reach.items()
            if src in targets
        }
    )


def endpoints(trees: dict[str, ast.Module]) -> dict[str, Counter[str]]:
    return {
        path: Counter(
            d.func.attr.upper()
            for fn in ast.walk(tree)
            if isinstance(fn, FUNCTIONS)
            for d in fn.decorator_list
            if isinstance(d, ast.Call)
            and isinstance(d.func, ast.Attribute)
            and d.func.attr in METHODS
            and isinstance(d.func.value, ast.Name)
            and d.func.value.id in {"app", "router"}
        )
        for path, tree in trees.items()
    }


def top(counts: dict[str, int], n: int = 6) -> list[str]:
    return sorted(counts, key=lambda key: (-counts[key], key))[:n]


def short(name: str) -> str:
    return name.removeprefix("meethen.")


FOUNDATION = {
    "config",
    "db",
    "schemas",
    "models",
    "orm_base",
    "table_registry",
    "assistant_tables",
    "processing_tables",
    "people_tables",
    "record_links",
    "failure_messages",
    "local_storage",
    "workspace_terms",
    "workspace_schema",
    "evidence",
}
SOURCE_ACCESS = {"source_scope", "transcript_query", "transcript_store", "draft_sources"}
RECORDS = {
    "knowledge",
    "meeting_minutes",
    "local_passages",
    "local_comparison",
    "attention_text",
    "processing_state",
}


def allowed_import(owner: str, target: str, member: str | None) -> bool:
    """Direct project imports only. See docs/architecture for the responsibilities."""
    if owner in FOUNDATION:
        return target in FOUNDATION
    if owner in SOURCE_ACCESS:
        return target in FOUNDATION | SOURCE_ACCESS
    if owner in RECORDS:
        # Only the named value types are shared, never the generator or whole module.
        if target == "ai.agents.minutes":
            return member in {"Content", "Source"}
        if target == "ai.prompts.minutes":
            return member == "Language"
        return target in FOUNDATION | SOURCE_ACCESS | RECORDS
    if owner == "subscription":
        return target in {"config", "schemas"}
    if owner == "draft_stream":
        return target == "ai.live_text"
    if owner == "ai.prompts" or owner.startswith("ai.prompts."):
        return target == "schemas" or target == "ai.prompts" or target.startswith("ai.prompts.")
    if owner == "ai" or owner.startswith("ai.") or owner == "draft_subscription":
        return target in {"ai", "config", "schemas", "subscription"} or target.startswith("ai.")
    return True


def ranked(counts: dict[str, int], n: int = 6) -> str:
    return "、".join(f"`{short(k)}`（{counts[k]}）" for k in top(counts, n)) or "無"


def render(files: dict[str, str]) -> str:
    groups: dict[str, dict[str, int]] = {key: {} for key in CATEGORIES}
    for path in sorted(files):
        scope = layer(path)
        if scope:
            groups[scope][path] = len(files[path].splitlines())
    api = groups["後端 Python"]
    web = groups["Web 程式"]
    css = groups["Web 樣式"]
    specs = groups["Web 測試與初始化"]
    tests = groups["Python 與 PowerShell 測試"]
    trees = {p: ast.parse(files[p], filename=p) for p in api}
    graph, violations = analyze_imports(trees)
    incoming = Counter(dst for _, dst in graph)
    outgoing = Counter(src for src, _ in graph)
    routes = endpoints(trees)
    verbs = sum(routes.values(), Counter())
    by_module = {module(k): row.total() for k, row in routes.items() if row}
    definitions = {
        p.removeprefix("tests/").removesuffix(".py"): sum(
            isinstance(f, FUNCTIONS) and f.name.startswith("test_")
            for f in ast.walk(ast.parse(files[p], filename=p))
        )
        for p in tests
        if p.endswith(".py")
    }
    page_count = len(
        re.findall(r"""^\s*pageRoute\(\s*['"]""", files.get(WEB + "routePages.tsx", ""), re.M)
    )
    out = [
        "# 維護盤點與依賴關係",
        "",
        "現況取自產生文件時的工作目錄，含未提交的原始碼。行數包含空行、註解和範例程式。統計只讀檔案，不載入應用程式，也不啟動服務或模型。",
        "",
        "## 各層規模",
        "",
        "| 範圍 | 檔數 | 行數 |",
        "| --- | ---: | ---: |",
    ]
    for name, paths in groups.items():
        out.append(f"| {name} | {len(paths)} | {sum(paths.values()):,} |")
    total = sum(sum(paths.values()) for paths in groups.values())
    out.append(f"| **合計** | {sum(map(len, groups.values()))} | {total:,} |")
    out += [
        "",
        "## 後端模組",
        "",
        f"HTTP 路由裝飾器共 {verbs.total()} 個，分布於 {len(by_module)} 個模組。依方法計有 {ranked(verbs, len(verbs))}。宣告較多的模組有 {ranked(by_module)}。",
        "",
        "以下依實體行數列前八個 Python 檔。匯入與被匯入以不同模組數計，包含函式內的延遲匯入。",
        "",
        "| 檔案 | 行數 | 路由宣告 | 匯入 | 被匯入 |",
        "| --- | ---: | ---: | ---: | ---: |",
    ]
    for p in top(api, 8):
        key = module(p)
        out.append(
            f"| [{short(key)}]({REPO_LINK}{p}) | {api[p]:,} | {routes[p].total()} | {outgoing[key]} | {incoming[key]} |"
        )
    out += [
        "",
        f"明示套件內匯入共 {len(graph)} 條，其中 {sum(graph.values())} 條只在函式內出現。",
        "",
        f"- 被較多模組匯入的有 {ranked(incoming)}。",
        f"- 匯入較多模組的有 {ranked(outgoing)}。",
        "",
        "### 可沿匯入路徑彼此抵達的模組",
        "",
        "依匯入發生的位置，分別列出循環依賴。",
        "",
    ]
    for delayed, label in ((False, "排除函式內匯入"), (True, "包含函式內匯入")):
        components = cycles(graph, include_deferred=delayed)
        out.append(f"{label}時有 {len(components)} 組強連通分量（至少兩個模組）。")
        for group in components:
            lazy = sorted(
                f"`{short(a)} → {short(b)}`"
                for (a, b), only in graph.items()
                if delayed and only and a in group and b in group
            )
            out.append("- " + "、".join(f"`{short(k)}`" for k in group) + "。")
            if lazy:
                out.append("  - 組內只在函式內匯入的方向為 " + "、".join(lazy) + "。")
        out.append("")
    out += [
        f"依[模組責任與依賴方向]({REPO_LINK}docs/architecture/README.md#boundaries)檢查，後端有 {len(violations)} 條不符合規則的直接匯入。",
        *(f"- `{edge}`" for edge in violations),
        "",
        "以 Python AST 計算 `meethen` 內的直接匯入，合併重複方向，排除自身、外部依賴、動態匯入及套件隱含初始化。函式外的條件匯入也計入。循環描述靜態結構，無法判斷執行時的載入次序。路由只計 `@app` 與 `@router` 的 HTTP 裝飾器，含獨立服務，實際掛載依啟動方式而異。",
        "",
        '<a name="agent-與提示詞"></a>',
        "",
        "### Agent 與提示詞",
        "",
        "以 `apps/api/meethen/ai/` 實體目錄為界，列出非初始化模組。下表只列直接匯入的專案模組。",
        "",
        "| 模組 | 行數 | 匯入本專案的模組 |",
        "| --- | ---: | --- |",
    ]
    for p in api:
        if p.startswith(API + "ai/") and not p.endswith("/__init__.py"):
            deps = sorted(short(b) for a, b in graph if a == module(p))
            out.append(
                f"| [{short(module(p))}]({REPO_LINK}{p}) | {api[p]} | "
                + ("、".join(deps) or "無")
                + " |"
            )
    out += [
        "",
        "## Web 程式與頁面",
        "",
        f"[主程式路由表]({REPO_LINK}{WEB}routePages.tsx) 有 {page_count} 個 `pageRoute` 路徑宣告。下表按 `apps/web/src` 第一層資料夾分組。測試包含初始化檔，樣式按獨立 CSS 檔計。",
        "",
        "| 目錄 | 程式檔 | 程式行 | 樣式檔 | 樣式行 | 測試檔 | 測試行 |",
        "| --- | ---: | ---: | ---: | ---: | ---: | ---: |",
    ]
    folders: dict[str, Counter[str]] = defaultdict(Counter)
    for category, layer_files in (("app", web), ("style", css), ("test", specs)):
        for p, lines in layer_files.items():
            folder = p.removeprefix(WEB).rpartition("/")[0].split("/")[0] or "根目錄"
            folders[folder][category] += 1
            folders[folder][category + "-lines"] += lines
    for folder, c in sorted(folders.items()):
        out.append(
            f"| {folder} | {c['app']} | {c['app-lines']:,} | {c['style']} | {c['style-lines']:,} | {c['test']} | {c['test-lines']:,} |"
        )
    out += ["", "依實體行數列出主要檔案。括號內為行數。", ""]
    for label, paths in (
        ("程式", web),
        ("樣式", css),
        ("測試", specs),
        ("瀏覽器演練", groups["瀏覽器演練與輔助程式"]),
    ):
        out.append(
            f"- {label}有 "
            + "、".join(f"[{Path(p).name}]({REPO_LINK}{p})（{paths[p]}）" for p in top(paths, 5))
            + "。"
        )
    jobs = [
        job
        for p in sorted(groups["CI 工作流程"])
        for job in re.findall(r"^  ([\w-]+):[ \t]*\n    runs-on:", files[p], re.M)
    ]
    out += [
        "",
        "## 測試、遷移與維運",
        "",
        f"- Python 有 {sum(v > 0 for v in definitions.values())} 個檔案定義 {sum(definitions.values())} 個 `test_*` 函式或方法。定義較多的有 {ranked(definitions)}。",
        f"- Web 有 {sum(bool(WEB_TEST.search(p)) for p in specs)} 個測試檔。瀏覽器演練目錄有 {sum(p.endswith('.mjs') for p in groups['瀏覽器演練與輔助程式'])} 個 MJS 檔，含共用驅動程式。這些數量未展開參數化案例，不能推算通過率或覆蓋率。",
        f"- [Alembic]({REPO_LINK}alembic/versions) 版本目錄有 {len(groups['資料庫遷移'])} 份 Python 檔。維護腳本含 `scripts` 下的程式及本盤點工具。",
        f"- [CI]({REPO_LINK}.github/workflows/ci.yml) 中第一個欄位為 `runs-on` 的工作有 "
        + "、".join(f"`{name}`" for name in jobs)
        + "。此處只讀工作流程檔。",
        "",
        "## 重跑範圍",
        "",
        f"掃描 `apps/api/meethen`、`apps/web/src`、`apps/web/qa`、`tests`、`alembic`、`scripts`、`infra`、`.github/workflows` 的程式與設定。其餘僅讀[腳本列出的入口與組態]({REPO_LINK}scripts/architecture_audit.py)。略過資料、模型、樣本檔、快取、依賴安裝目錄、設計示範、符號連結、字型、鎖定檔、文件。",
        "",
        f"在專案根目錄以 Python 3.12 或 3.13 執行。第一行重建本檔，第二行只比對內容。盤點時按需更新。[前後端邊界檢查]({REPO_LINK}CONTRIBUTING.md#check-module-boundaries)另查實際程式的循環與依賴方向，不限制行數。",
        "",
        "```sh",
        "python -B scripts/architecture_audit.py",
        "python -B scripts/architecture_audit.py --check",
        "```",
        "",
    ]
    return "\n".join(out)


def main(root: Path = ROOT, args: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="Report drift without writing")
    options = parser.parse_args(args)
    output = root / REPORT
    result = render(sources(root))
    if options.check:
        if not output.is_file() or output.read_text(encoding="utf-8") != result:
            print(f"Missing or outdated {REPORT}. Run python -B scripts/architecture_audit.py")
            return 1
    else:
        output.parent.mkdir(parents=True, exist_ok=True)
        output.write_text(result, encoding="utf-8", newline="\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
