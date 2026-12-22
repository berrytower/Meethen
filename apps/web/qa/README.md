# Browser checks

## Personal workspace

Use Chrome and the [project environment](../../../README.md) from the repository root. Reuse the current build or run `pnpm --dir apps/web build` after frontend changes. Start with the affected scenario in a fresh PowerShell session.

Use a free test port and a disposable store. The scenario launcher accepts 84xx ports. The [reserved ports](reserved-ports.json) include 8000, 8401 and 8411. The launchers and browser checks that take a test URL or port reject these before opening the target.

```powershell
$py = '.\.venv\Scripts\python.exe'
$run = 'apps/web/qa/workspace_scenarios.py'
$env:MEETHEN_QA_DESKTOP = '1'
& $py -X utf8 $run --organize --port 8496
& $py -X utf8 $run --scenarios --port 8495
node apps/web/qa/workspace-text.mjs
```

[Search and tasks](workspace-scenarios.mjs) checks cross-meeting search, folder scope, creating a task from a passage, adding a personal task, progress, completion, reopening and both choices when deleting a meeting. The [launcher](workspace_scenarios.py) provides [fictional records](../../../tests/fixtures/workspace-stories.json) and removes the temporary store on exit.

[Text import](workspace-text.mjs) uses port 8484. It imports plain text, captions and two fictional sample meetings, restarts the service, checks for duplicates and verifies that offering ChatGPT sign-in leaves the isolated account directory untouched. It also cancels a simulated model download and checks that restarting clears an interrupted download from the temporary store. The browser blocks external requests.

[Organize](workspace-organize.mjs) creates 99 passages, selects 41–42, edits, saves and reopens the same citation. The [account and model](organize_fixture.py) are simulated. A synthetic WAV with two captions exercises actual playback in the transcript, priority checks and AI suggestion list, including switching passages, pausing and stopping at the end of a passage. No speech model is needed. The API checks consent, conflicting tabs, version history and handwritten notes in a disposable database.

Run `node apps/web/qa/minutes-range.mjs` from the repository root to check the meeting tools in Chrome. It builds in memory, intercepts every request and checks that opening the desktop rail, changing the range and inspecting the selected text keep the original passage in place. Narrow views use the inline layout. The [stream tests](../../../tests/test_live_text.py) and [reader tests](../src/components/livePreview.test.ts) exercise partial responses without a model connection.

Run the layout check for changes to reading or navigation and the speech check for changes to recording or transcription.

- `node apps/web/qa/meeting-layout.mjs` builds in memory and intercepts requests at 1366 × 768 and 1920 × 1080. Add `--reading-only` to check selection in the shared meeting chat, confirmation before sending, passage navigation, citation return and paragraph positions when opening and closing the right panel in focused reading. Use `--zoom-only` to check 200% browser zoom at three desktop widths, including switching sections with a quote open and keeping the composer and close button visible in both reading modes. The browser uses synthetic meeting text, simulated composition events and fixture replies.
- `& $py -X utf8 apps/web/qa/workspace_speech.py --web apps/web/dist --weights <downloaded-folder>` runs [the speech journey](speech-journey.mjs) on a temporary loopback port with an empty store. Use Windows with SAPI, Chrome and the [shared vLLM runtime](../../../docs/zh-TW/operations/recording.md#workspace-speech). Point the test at an existing Whisper or Qwen3-ASR download. Supply `--repo` for a folder without a download manifest. The temporary store registers the folder read-only after startup. The test synthesizes WAV and MP4 inputs and runs real recognition. It verifies partial reading, notes, pause and resume, playback, a successful opt-in removal and shutdown. No subscription is used.

Set `$env:MEETHEN_QA_IDLE='1'` before the speech test to keep the system page open after transcription. This adds three minutes to verify that the speech process stops on its own and the control becomes available again.

## Standalone API interface

With the Vite development server running on a free test port, use `pnpm --dir apps/web exec node qa/workbench.mjs http://127.0.0.1:5181 speaker-setup` to check the speaker setup guidance at three widths. Substitute the URL printed by Vite. This check intercepts API requests and requires no model.

## Longer fictional projects

To try cross-meeting search and revision history with a disposable database, choose `riverbank` ([eight meetings](../../../tests/fixtures/riverbank_case.py)) or `product-rnd` ([six meetings](../../../tests/fixtures/product_rnd_case.py)). From the repository root, use a free test port and a new directory.

```powershell
$py = '.\.venv\Scripts\python.exe'
$trial = Join-Path ([IO.Path]::GetTempPath()) ('meethen-' + [guid]::NewGuid())
& $py -m tests.fixtures.trial_demo riverbank --database (Join-Path $trial 'meethen.db')
if ($LASTEXITCODE -ne 0) { throw 'Could not create a trial workspace' }
& $py -m meethen.text_workspace --store $trial --port 8250
```

Open [the trial desk](http://127.0.0.1:8250/desk). For Riverbank, trace the change of the rainy-day meeting point. For the product trial, compare the release decisions for 敦南 and 板橋. Stop the trial with Ctrl+C, check the temporary path and remove the trial directory when finished.
