# Write, review and export meeting notes

**English** · [简体中文](../../zh-CN/guide/notes.md) · [繁體中文](../../zh-TW/guide/notes.md)

Open a meeting and choose **Write notes**. Type your conclusion beside the transcript and choose **Save changes**. Reopen it from [Meetings](http://127.0.0.1:8411/meetings). You can [export saved notes](#export) without a model.

<a id="check"></a>

## Check a transcript

- **By ear.** With a recording and timestamps, select a passage to play it. Choose **Edit passage → Save correction** to fix the text. To undo a change, choose the text from **Earlier versions** and save again. The original caption file stays intact.
- **With a model.** Save any draft you want to keep before correcting the transcript. Choose **AI proofreading…**, check the [model and material](preferences.md#privacy) and select **Start proofreading**. Saving meeting settings alone starts no work.
- **Before applying changes.** Open **AI suggestions → View context** and compare the wording. Apply individual fixes or use **Apply selected**. Suggestions only change the transcript when applied.

To check the audio, open an individual suggestion or choose an audio review mode. Smart review covers flagged or important clips. Full review covers every eligible clip in the range. [Check what audio and nearby text will be sent](preferences.md#privacy) first. [Detailed proofreading guide (Traditional Chinese)](../../zh-TW/guide/proofreading.md)

The desk sends the passages that need review together when they fit. There is no fixed suggestion count. If the model runs out of room, only the affected part is split. Check progress by step, passage range and elapsed time.

<a id="draft"></a>

## Generate and check minutes

1. Select a text model and range. Check the batch estimate for long transcripts. Choose **Start organizing** or enable **Check before organizing** first. The desk can reuse existing checks.
2. Follow the citations to verify names, figures, conditions and decisions. If a proposal appears as a decision, correct the draft and choose **Apply to draft**.
3. **A manual draft lives in this tab until you choose Accept and save.** Each saved version records the selected range and citations. Check the range before treating it as a summary of the entire meeting.

<a id="auto"></a>

## Run automatically after import

Choose proofreading, automatic minutes or both during import. Automatic minutes are saved in the background while the desk runs, even if you close the tab. Review flagged items. If processing stops, resume from the transcript. An incomplete draft leaves the last saved version intact.

With automatic updates enabled, correcting a passage refreshes affected entries and preserves manual edits for review. Existing tasks and their progress stay unchanged.

<a id="chat"></a>

## Ask about a passage

Select text or a paragraph and ask a question. Check the model, scope and [data sent](preferences.md#privacy) first. Try “Did the chair set a date?” and follow the citations. Answers leave the draft unchanged until you apply an edit. Completed chats are saved locally. Including history sends recent exchanges in scope to the model.

The assistant can search approved meetings for earlier decisions. Remote comparison after organizing needs separate confirmation within the original case. Cancelling keeps the single-meeting draft. Private reminders appear while the desk is open. See [meeting assistant details (Traditional Chinese)](../../zh-TW/guide/ai-drafts.md#assistant).

<a id="export"></a>

## Export Markdown

Open **More actions** and check which saved version is selected. Switch versions first to export an older one.

| What you need | What to choose |
| --- | --- |
| Saved minutes | **Meeting minutes Markdown** includes the full saved version, with its source range and passage numbers. |
| Personal notes or transcript | With saved minutes, choose **Save notes as Markdown** or **Save notes and meeting items as Markdown**. Without minutes, check the description under **Meeting notes Markdown**. Download the transcript separately. |
| Only the visible passages | Filter the draft and copy. Saving still includes the hidden items. |

Unsaved edits stay out of the download. **Markdown headings** changes labels and headings only. Your notes and quotations keep their original wording.

[User guides](../../../README.md#user-guides) · [Follow a task back to its source](../operations/samples.md#tasks)
