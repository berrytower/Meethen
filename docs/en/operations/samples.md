# Trace a decision and follow up on a task

**English** · [简体中文](../../zh-CN/operations/samples.md) · [繁體中文](../../zh-TW/operations/samples.md)

[Start the desk and add the sample](../../../README.md#try-a-meeting). The [two fictional meetings](../../../apps/api/meethen/samples/store-pilot.en.json) use the interface language. Choose **English** beside the Meethen logo before adding them. Each language has its own copy. If you added the English sample before the wording changed, adding it again reopens your original meetings with your notes intact.

<a id="search"></a>

## 1. Check what the team approved

In [Search & AI](http://127.0.0.1:8411/workspace), search all meetings for `pilot`. Open the two matches below and read the chair’s words.

| Where to look | What the chair said |
| --- | --- |
| May 6, passage 3 | “We approve the pilot at two stores, Banqiao and Xindian.” |
| May 13, passage 5 | “We won’t vote on expanding the pilot today. Sales, please prepare a cost estimate. We’ll discuss it at the next meeting.” |

The team approved two stores. The start date and a wider rollout are still open. To see nearby passages, open **Meetings**, select **Transcripts** as the search scope and search for `two stores`.

![Transcript matches for “two stores” in the two meetings](../../images/en/search.png)

<a id="tasks"></a>

## 2. Keep the request with the task

1. On passage 5 of the May 13 meeting, choose **Passage tools → Create task**. Enter “Estimate staffing and equipment costs” and choose **Confirm and create task**.
2. In [Action items](http://127.0.0.1:8411/followups), open **Log progress**, write “Staffing estimate ready, waiting for equipment quote” and choose **Save progress**.
3. Open **Original assignment and history** and follow the quote back to the chair’s request.

![The cost estimate task with a progress update and the original request](../../images/en/task.png)

Progress keeps a task open. Use **Mark complete** when the work is done or **Reopen task** to resume it. You can also create a personal task without a meeting.

## 3. Leave a note for next week

In the May 13 meeting, choose **Write notes**. Enter “Two stores approved. Expansion pending a cost estimate.” Choose **Save changes**. [Stop and restart the desk](../../../README.md#run-the-desk-on-windows), then follow the task back to the meeting and check your note and progress.

<a id="compare"></a>

## Compare your own meetings

- Searching from a case limits results to that case. From the meeting, use local comparison to check your notes against a case or selected meetings. Save any conclusions in your notes before closing the comparison.
- For an [AI follow-up](../guide/notes.md#chat), check the selected meetings and the text to be sent. With the sample, ask “When does the pilot start?” and check the answer against the transcript.
- Save edits in every tab before removing a meeting from a case. If the desk loses its connection, keep the tab open and retry when the connection returns.

## Before deleting a meeting

By default, confirmed tasks and decisions keep their current text and manual progress. Links to the source and earlier revisions disappear. You can also delete the tasks and decisions. [Back up first](../guide/backup.md).

[User guides](../../../README.md#user-guides) · [Import your files](../guide/import.md) · [Export notes](../guide/notes.md#export)
