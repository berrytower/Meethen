# Meethen

**English** · [简体中文](docs/zh-CN/README.md) · [繁體中文](docs/zh-TW/README.md)

**Make room for what matters.**

[Windows setup](#run-the-desk-on-windows) · [Try the sample](#try-a-meeting) · [Privacy](SECURITY.md) · [Contributing](CONTRIBUTING.md)

Meethen is a local-first workspace for meeting notes. Read your notes beside the transcript, check what people agreed to last time and turn a passage into a task you can revisit.

**v0.1.0 · Early preview** — I work on Meethen in my spare time. Feedback and small contributions are welcome. Releases are occasional, and replies and reviews may take time.

![A fictional store meeting in Meethen. Three passages about the pilot appear beside a saved note distinguishing approval from a proposal.](docs/images/en/meeting.png)

**Did we agree to expand the pilot?** In the [two sample meetings](#try-a-meeting), the team approves two stores. A week later, someone proposes a nationwide rollout. The chair asks for a cost estimate and defers the vote.

- **Check the wording.** Search across meetings and read what came before and after a match.
- **Keep the source.** Create a task from the request for an estimate. Open its history to get back to the exact passage.
- **Review a draft.** With an optional model, proofread a transcript, ask about a passage or draft minutes. Follow the citations and choose what to keep.

| [Find the original words](docs/images/en/search.png) | [Follow a task back to its source](docs/images/en/task.png) |
| --- | --- |
| ![Transcript search across the two sample meetings in dark mode](docs/images/en/search.png) | ![The cost estimate task, its progress and the original request](docs/images/en/task.png) |

## Run the desk on Windows

This preview runs from source on a Windows PC for one trusted user. The sample works without an account, API key or GPU. You need internet access to install dependencies.

Install Python 3.12, uv, Node.js 22 and pnpm 10.30.1. Extract the source ZIP or clone the repository. Open PowerShell in the folder containing `pyproject.toml` and build the web app once.

```powershell
uv sync --frozen
pnpm --dir apps/web install --frozen-lockfile
pnpm --dir apps/web build
```

Start the desk with this command on each visit.

```powershell
.\.venv\Scripts\python.exe -m meethen.text_workspace
```

Open [My desk](http://127.0.0.1:8411/desk). The desk defaults to port 8411. If another desk is running, use a different port **and** a separate data directory. Check the port in the browser before adding material.

## Try a meeting

The desk follows your browser language. To use the English interface, open the language menu beside the Meethen logo and choose **English**. You can also choose 简体中文 or 繁體中文. Changing the interface leaves your meetings, tasks and notes in their original wording.

Choose **Add meeting → Paste written notes → Try sample meetings → Add both meetings** to load the [two fictional meetings](apps/api/meethen/samples/store-pilot.en.json) shown above. The sample follows the interface language. Adding it again reopens the same records. Each language has its own copy.

1. Open [Search & AI](http://127.0.0.1:8411/workspace) and search for `pilot`. Compare the May 6 approval with the May 13 proposal. Find “We won’t vote” in passage 5. For the search view in the dark screenshot, open **Meetings → Transcripts** and search for `two stores`.
2. Choose **Create task** on that passage, enter “Estimate staffing and equipment costs” and confirm. In [Action items](http://127.0.0.1:8411/followups), log progress and open **Original assignment and history** to check the quote.
3. Open the May 13 meeting, choose **Write notes** and save your conclusion. After saving any other edits and checking background jobs, stop the desk with Ctrl+C. Start it again with the same command and reopen the meeting and task.

<details>
<summary>Bring your own material and review a draft</summary>

Add a TXT, Markdown, VTT, SRT or recording. Only one caption file and one recording with the same base name pair automatically. Check the preview and pair other files by hand. Paired recordings use the captions and skip transcription.

[Choose a service](#optional-services) when you want AI assistance. Saving meeting settings only changes preferences. Open **AI proofreading…** to choose options, then start the check. Text proofreading sends the selected passages that need review together whenever they fit the model's available context. There is no fixed suggestion count. If the model runs out of room, only the affected part is split. Follow the current step, passage range and elapsed time, then review suggestions and apply the changes you want.

For a manual draft, start organizing directly or select proofreading first. Existing checks can be reused. Follow the citations, edit the draft and save it before closing the tab. On import you can instead select automatic proofreading and saving. This runs in the background while the desk is running, even after the tab closes. Check flagged items before relying on decisions. Enable automatic updates to refresh affected entries after corrections while preserving manual edits.

You can also create personal tasks, mark tasks complete or reopen them. When deleting a meeting, you can keep confirmed tasks and decisions without their original links or remove them too.

Long transcripts are split into batches to fit the selected model. Review the estimate before you start. Each saved edition records the selected range and its citations.

Completed chats are saved locally. With history enabled, recent exchanges in scope are sent to the selected model. A remote comparison after organizing needs separate confirmation and keeps the original case scope. Cancelling keeps the single-meeting draft. In meeting chat, you can ask what changed since the last meeting. Review the model and scope before sending a remote task. The assistant can look up passages across approved meetings without linking them by hand. Draft edits stay reversible until you save. Private reminders appear on the desk while it is open. See the [meeting assistant guide](docs/zh-TW/guide/ai-drafts.md#assistant).

</details>

## Preview limits

| Feature | What to expect |
| --- | --- |
| Text, captions, search, notes and tasks | Run locally without a model. |
| Proofreading, minutes and chat | Require a text service. Check names, figures and decisions against the source. |
| Recordings | Supply matching captions or connect a speech service. Running managed models locally requires compatible hardware. |
| Audio review and voice matching | Experimental. Provider support and recognition quality vary. |
| Platforms and updates | Windows is the primary target. Linux and macOS have limited testing. The interface and data formats may change. [Back up before updating](docs/zh-TW/guide/backup.md). |

## Language settings

- **Interface** is saved in this browser. Chinese searches also try the other script locally. Check the original passage for names and wording. The language selector for Markdown exports changes the headings and labels, leaving quotations and saved text intact.
- **AI responses** follow the interface by default. In Preferences, choose a specific language or ask the model to follow the source material. For mixed or unclear sources the prompt uses the task language as a fallback. You can override the choice in the model picker. Review the preview again if the request changes. Results depend on the model.
- **Speech** has separate controls for spoken language and Chinese transcript script. A new workspace opened in English keeps the recognizer’s script. A new Chinese workspace starts with the corresponding script. Older workspaces keep the previous Traditional Chinese behavior. Changing the interface later does not change this setting. The script choice affects new transcriptions only.

## Optional services

Open [System and data](http://127.0.0.1:8411/system) to set up text and speech independently. Select your defaults in [Preferences](http://127.0.0.1:8411/preferences). With local transcription and ChatGPT for text, the recording stays on your computer **while remote audio review is off**. Text still goes to ChatGPT. Enabling remote audio review sends clips, their transcripts and nearby text, which can extend beyond your selection. [Check what leaves your computer](SECURITY.md#protect-meeting-material).

| What you have | Where to start |
| --- | --- |
| A running text or speech service | [Connect an existing service](http://127.0.0.1:8411/system#providers). Use an OpenAI-compatible base URL such as `http://127.0.0.1:8002/v1` for text or `http://127.0.0.1:8001/v1` for speech. Use the model ID from your server. Other hosts require HTTPS and count as remote, even on a LAN. |
| A Windows PC for local models | [Set up local models](http://127.0.0.1:8411/system#models). With WSLC and a compatible NVIDIA GPU, run `./scripts/wslc.ps1 runtime` in PowerShell 7 to build the [shared vLLM image](docs/zh-TW/operations/recording.md#workspace-speech). Register existing weights or download a model under Advanced settings. Automatic speech selection covers desk-managed models only. |
| A ChatGPT subscription | Choose **Connect ChatGPT subscription**. This is the recommended cloud option for text proofreading, minutes and chat. For [optional audio review](docs/zh-TW/operations/recording.md#講者與複聽), use a local Codex installation signed in to ChatGPT with an audio-capable model, or configure an audio-capable API. |

Other API connections use separate credentials and billing. Refreshing a model list only checks discovery. For compatible endpoints and external vLLM, **Test model** previews a fixed fictional example. Confirm to test text streaming and then structured output. These calls may incur charges. Tool use and speech are untested by this control. Service checks use simulated responses in the automated suite. The test suite does not verify live audio input on other services.

A transcription service may return speaker labels. Cross-meeting voice matching needs a separate local model and confirmed samples. You can always label speakers manually. The [separate recording deployment](docs/zh-TW/operations/recording.md) has its own setup and data store.

If a failed transcription has no final transcript and can no longer resume with the original model, open the existing meeting and choose a model to restart from the beginning. Check the language, service and possible duplicate charges. This keeps notes and tasks and starts transcription only.

- Interactive text generation waits until the model finishes or you stop it. Provider limits and network failures can still interrupt a request.
- Text generation sends the reviewed material plus writing preferences, custom instructions, the selected template and the glossary to the selected model. Remote transcription requires confirmation for the listed recordings and sends the complete audio track in parts, with language settings and selected terms. [AI data scope](docs/zh-TW/guide/ai-drafts.md)
- Audio review is off by default. **Use Codex for audio review…** checks the account and available models in Codex. Starting a review with this option sends the target clips, their transcript and nearby text from the same meeting to OpenAI through Codex, which may use subscription quota. Meethen requests temporary sessions and saves the findings locally. You can use Meethen without installing Codex.

## Your data

Keep the desk on loopback for one trusted user. The default database is `../Meethen-data/workspace/meethen.db`. The same store contains the media and processing directories. Save edits and check background jobs before stopping with Ctrl+C. [Back up and restore](docs/zh-TW/guide/backup.md) before upgrades. A source checkout keeps the **Meethen-data** directory beside the repository. Reinstalling the source leaves this directory intact. An installed package defaults to the same directory name in your home folder.

| Location under Meethen-data | Contents |
| --- | --- |
| workspace | SQLite database, managed media, attachments and work in progress |
| models | Downloaded model files shared by workspaces using this root |
| backups | Suggested destination for manual snapshots. Keep another copy on a different disk. |
| temp, cache, logs | Local temporary uploads, cached files and diagnostic output |
| runtime | Optional Windows container storage. Configure WSLC separately before building. |

Use --root or MEETHEN_ROOT to choose the parent for these directories. Use --models-dir or MEETHEN_MODELS_DIR for a separate model disk. CLI switches take priority. An explicit --store alone isolates data and models for a separate desk. To share installed weights, specify --root alongside --store or pass --models-dir explicitly. Changing a path selects another location. It never moves or deletes existing files. Keep credentials in your private user profile.

Before changing locations, stop writers and run the backup tool with the same desk options. Use this example with the default desk.

~~~powershell
$copy = '../Meethen-data/backups/before-upgrade'
.\.venv\Scripts\python.exe -m meethen.backup create $copy --desk
.\.venv\Scripts\python.exe -m meethen.backup verify $copy
~~~

New media paths are relative to the workspace. Back up older stores at their original location and restore into a fresh directory to convert existing references. Snapshots exclude model weights, downloaded runtimes, stored sign-in tokens and service keys.

**Backups are unencrypted.** They can contain meeting material, text you pasted and subscription connection identifiers in audio review settings. Keep them private.

## Feedback and contributions

If something goes wrong, try reproducing it with the fictional meetings and include the steps in a [bug report](CONTRIBUTING.md). Keep real transcripts, recordings, keys and account details out of public issues. [Report security concerns privately](SECURITY.md#report-a-concern-privately).

[MIT license](LICENSE) · [Third-party notices](THIRD_PARTY.md)
