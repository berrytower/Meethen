# Add text, captions and recordings

**English** · [简体中文](../../zh-CN/guide/import.md) · [繁體中文](../../zh-TW/guide/import.md)

Open [My desk](http://127.0.0.1:8411/desk) and choose **Add meeting**. Text and caption files work without a model.

## Paste text

1. Choose **Paste written notes** and enter a meeting name. Leave a blank line between paragraphs.
2. Check **Paragraph preview** and select **Import record**.
3. Open the meeting to [write notes](notes.md). To use a file, choose TXT, Markdown, VTT or SRT in **Add meeting**.

<a id="batch"></a>

## Import a batch and pair captions

Select or drop up to 80 files. Review the detected types, pairings and duplicates before importing.

| Files | What to check |
| --- | --- |
| TXT or Markdown | Speaker labels help identify transcripts. If a transcript appears as finished notes, change its type before importing. Finished notes are stored as supplied. |
| VTT or SRT with audio or video | A single `review.srt` and a single `review.mp4` pair automatically. Pair other names manually or import captions alone. Check the timing. Paired files use the captions and skip transcription. |
| Unpaired recordings | Each becomes a separate meeting. Choose a speech service below. Only recordings that need transcription appear in the remote confirmation. |

Choose whether to keep only the transcript, proofread it, generate and save minutes, or do both. [Check the services and automatic processing settings](notes.md#auto) before starting.

Duplicates reuse the existing meeting and keep edits and AI settings. Importing the same file again will not restore removed media. For text and captions, changing metadata such as the title, date or source can create another meeting. Retry failed items without resending completed ones.

If a caption fails to import, check the cue number in the message. For example, if cue 2 ends before it starts, correct the second time range in the file and try again. Save the file as UTF-8. A VTT file needs `WEBVTT` on the first line and a blank line before the first cue.

<a id="speech"></a>

## Transcribe audio or video

1. [Connect a speech service](preferences.md#services) and choose the file. Check the meeting name, model, spoken language and any terms you want the recognizer to use.
2. For a local model, choose **Start local transcription**. For a remote service, check the destination and files before confirming **Send for transcription**. **The entire audio track goes to the provider in parts**, along with language settings and selected terms. Charges may apply.
3. Read the draft or write notes while waiting. Times marked `≈` are estimates. Wait for the final transcript before quoting, exporting or [reviewing it](notes.md#check).

You can label speakers manually. Speaker labels from a service can restart with each segment. Matching a voice across meetings needs a separate local model and confirmed samples. See [speaker identification (Traditional Chinese)](../../zh-TW/guide/people.md).

### If the job stops

- If the upload status is unclear, keep the window open and check the existing job. If you closed it, check the meeting list first. Resending audio to a remote service can incur duplicate charges.
- Check the queue in [System and data](http://127.0.0.1:8411/system). Managed local models can resume saved segments. Cancelling discards the transcription draft and keeps the media and saved notes.
- If transcription failed before producing a final transcript and the original model cannot resume, choose a model in the same meeting to start over. Check the language, service and possible charges first. This reruns transcription only and keeps your notes and tasks.

<a id="remove"></a>

## Remove a recording

The desk keeps a copy for playback. After checking the transcript, open **Sources and tools → Delete original recording → Delete recording**. This removes the original file from the desk and prevents transcription retries. **Processed audio segments may remain.** The source file on your computer and earlier backups are unaffected. To remove the segments as well, see [local audio cleanup (Traditional Chinese)](../../zh-TW/guide/clear-audio.md).

[User guides](../../../README.md#user-guides) · [Write and export notes](notes.md)
