# Meethen

**English** · [简体中文](docs/zh-CN/README.md) · [繁體中文](docs/zh-TW/README.md)

**Make room for what matters.**

Meethen is a local-first workspace for meeting notes. Take notes alongside a transcript and turn a passage into a task. When you check progress, follow the link back to the original request.

**v0.1.0 · Early preview** · [Windows setup](#run-the-desk-on-windows) · [Try the sample](#try-a-meeting) · [User guides](#user-guides)

![A fictional store meeting in Meethen. Three passages about the pilot appear beside a saved note distinguishing approval from a proposal.](docs/images/en/meeting.png)

## Run the desk on Windows

The sample needs no account, API key or GPU. The desk is for one person. Keep it on localhost.

**First-time setup.** Install Python 3.12, uv, Node.js 22 and pnpm 10.30.1. Unzip the source or clone the repository, then open PowerShell in the folder containing `pyproject.toml`. The first build needs internet access.

```powershell
uv sync --frozen
pnpm --dir apps/web install --frozen-lockfile
pnpm --dir apps/web build
```

**Every launch.** Run this in the same folder. Check the URL and database in the terminal, then open [My desk](http://127.0.0.1:8411/desk).

```powershell
.\.venv\Scripts\python.exe -m meethen.text_workspace
```

Before you stop the desk, save your edits in all tabs and wait for background jobs to finish. Press Ctrl+C in the terminal.

## Try a meeting

**Did the team agree to expand the pilot to all stores?**

Choose **Add meeting → Paste written notes → Try sample meetings → Add both meetings**.

Search for `pilot`, compare the two meetings and create a task from the request for a cost estimate. [Follow the walkthrough with screenshots](docs/en/operations/samples.md).

## User guides

| I want to… | Start here |
| --- | --- |
| Add my own material | [Import text or multiple files](docs/en/guide/import.md) · [Pair captions](docs/en/guide/import.md#batch) · [Transcribe audio or video](docs/en/guide/import.md#speech) |
| Write up a meeting | [Take notes](docs/en/guide/notes.md) · [Proofread a transcript](docs/en/guide/notes.md#check) · [Review AI minutes](docs/en/guide/notes.md#draft) · [Export Markdown](docs/en/guide/notes.md#export) |
| Follow up | [Search meetings](docs/en/operations/samples.md#search) · [Update a task](docs/en/operations/samples.md#tasks) · [Compare records](docs/en/operations/samples.md#compare) |
| <a id="optional-services"></a><a id="language-settings"></a>Use speech or AI | [Connect a service](docs/en/guide/preferences.md#services) · [Set languages](docs/en/guide/preferences.md#languages) · [Ask about a passage](docs/en/guide/notes.md#chat) |
| <a id="your-data"></a>Manage my data | [Find local files](docs/en/guide/backup.md#location) · [Back up and restore](docs/en/guide/backup.md) · [Remove a recording](docs/en/guide/import.md#remove) |

<a id="preview-limits"></a>

Text, captions, notes, search and tasks work locally. Transcription and AI require separate services. [Check what leaves your computer](docs/en/guide/preferences.md#privacy) before using a remote service. Audio review and voice matching are experimental.

I maintain Meethen in my spare time, with no fixed release schedule. Data formats may change during the preview. [Back up before upgrading](docs/en/guide/backup.md). Linux and macOS have had limited testing.

[Report a bug or send a fix](CONTRIBUTING.md) · [Report security concerns privately](SECURITY.md#report-a-concern-privately) · [MIT license](LICENSE) · [Third-party notices](THIRD_PARTY.md)
