# Report a bug or send a fix

I maintain Meethen in my spare time. Replies and reviews may take a while, and there is no release schedule.

## Report a problem

Try reproducing it with the [two fictional meetings](docs/en/operations/samples.md). Include the version or commit, operating system, browser, steps, expected result and what actually happened.

Keep real transcripts, recordings, keys and account details out of public issues. [Report security concerns privately](SECURITY.md#report-a-concern-privately).

## Suggest a change

Small fixes to code or documentation are welcome. For larger changes, open an issue to discuss the idea first.

Describe what a person will do differently and how to verify it after reopening the meeting. For changes to stored data or model inputs, include a recovery example and describe what leaves the computer.

## Local setup

Use Python 3.12, uv, Node.js 22 and pnpm 10.30.1. From the project root in PowerShell, install development dependencies and build the client.

```powershell
uv sync --frozen --extra dev
pnpm --dir apps/web install --frozen-lockfile
pnpm --dir apps/web build
$py = '.\.venv\Scripts\python.exe'
```

On Linux or macOS use `.venv/bin/python`. Keep local configuration, recordings, transcripts, credentials and weights outside the source tree or in ignored directories. Test writes and identity changes with disposable data. Use synthetic inputs in bug reports, screenshots and pull requests.

## Check module boundaries

Consult the [implementation index](docs/architecture/README.md#boundaries). Python tests check dependency direction and cycles. For new web features, declare module ownership in the [browser checker](apps/web/qa/module-boundaries.mjs). Review each new dependency before updating its baseline.

```powershell
uv run ruff check .
uv run ruff format --check .
uv run mypy apps/api/meethen
& $py -m pytest
pnpm --dir apps/web lint
node apps/web/qa/module-boundaries.mjs
pnpm --dir apps/web test
pnpm --dir apps/web build
```

For a local inventory, run `python scripts/architecture_audit.py`. It writes `.cache/architecture.md` outside the tracked source tree. Add `--check` to compare an existing report with the working tree. The test suite checks cycles and module boundaries independently.

## Add a language

Start with [languages.json](apps/api/meethen/languages.json). Enable the interface, samples, documentation, model output and spoken language independently. An interface locale such as `zh-CN` and a speech code such as `zh` serve different purposes.

- Add interface text to the [i18next resources](apps/web/src/locales/base.ts) and the relevant [message group](apps/web/src/messages.ts). Use stable keys and named placeholders. Keep names, quotations, URLs and user input out of translation tables. Check the browser aliases, the language picker and date formatting in [languages.ts](apps/web/src/languages.ts).
- Keep [API types](apps/api/meethen/schemas.py), prompt instructions and model restrictions consistent. Only declare language limits when the provider specifies them. An absent list means support is unknown. Verify that changing the request invalidates its preview and that a resumed job still uses its original settings.
- For samples, keep the dates, speaker roles and approval status aligned across the [two meetings](apps/api/meethen/samples). Use fictional data for screenshots. Link the translated guide from the main README.
- Run the [language tests](tests/test_languages.py), [web checks](apps/web/src/languages.test.ts) and the workflows below. Check keyboard access, unsaved edits, narrow screens and exact quotations in the exported Markdown.

## Check public contracts and browser workflows

```powershell
& $py scripts/check_contracts.py --check
& $py scripts/evaluate_prompts.py
& $py -m pytest tests/test_documentation.py
& $py apps/web/qa/workspace_scenarios.py --organize --port 8496
& $py apps/web/qa/workspace_scenarios.py --scenarios --port 8495
```

Review API and SQLite differences before refreshing a baseline. Keep schema changes, migrations, the [SQLite layout check](apps/api/meethen/workspace_schema.py) and restore tests together. Run the initial migration only against an empty database. The desk initializes a fresh store on startup. Model replay uses fixtures. The [browser checks](apps/web/qa/README.md) describe the local Chrome requirement and the available workflows. Run the relevant scenario against the build that you changed.

To compare a running desk with your web build and API baseline without accessing meeting content, use `& $py scripts/check_contracts.py --workspace --port 8411`. Supply the port you started. This check does not verify edits or data recovery.

Please update user instructions when visible behavior changes. For security reports, see the [security policy](SECURITY.md).
