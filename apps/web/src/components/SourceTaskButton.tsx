import { copyKey } from '../languages'
import { useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router-dom'
import { ApiError } from '../api'
import { followupPath, postFollowup, updateFollowups, useTabDraft } from '../followups'
import { followupCopy } from '../locales/followups'
import type { ActionItem, TranscriptMatch } from '../types'
import { WorkspaceAmendment } from './WorkspaceAmendment'
import { FollowupDialog } from './FollowupDialog'
import { sourcePosition } from './mediaTime'

type TaskDraft = { task: string; owner: string; due: string; requestId?: string }
const blank: TaskDraft = { task: '', owner: '', due: '' }

function CreateDialog({ source, caseId, close }: { source?: TranscriptMatch; caseId: string; close: () => void }) {
  const { t } = useTranslation()
  const c = followupCopy[copyKey()]
  const cache = useQueryClient()
  const caseName = caseId && cache.getQueryData<{ title: string }>(['case', caseId])?.title
  const date = useRef<HTMLInputElement>(null)
  const { draft, edit, local } = useTabDraft('meethen-task-' + caseId + '-' + (source?.id ?? 'manual'), blank,
    value => [value.task, value.owner, value.due].every(field => typeof field === 'string'))
  const [busy, setBusy] = useState(false)
  const [issue, setIssue] = useState<'sourceLost' | 'failed'>()
  const [saved, setSaved] = useState<ActionItem>()
  const task = draft.task.trim()
  const owner = draft.owner.trim()
  const long = [...task].length > 4000 || [...owner].length > 160

  function update(fields: Partial<TaskDraft>) {
    setIssue(undefined)
    edit({ ...draft, ...fields, requestId: undefined })
  }

  async function create() {
    if (busy || !task || long || !date.current?.reportValidity()) return
    setBusy(true)
    setIssue(undefined)
    try {
      const requestId = draft.requestId ?? crypto.randomUUID()
      edit({ ...draft, requestId })
      const result = await postFollowup<ActionItem>(source ? 'from-passage' : '', {
        request_id: requestId, segment_id: source?.id, case_id: caseId || undefined, task,
        assignee: owner || null, due_date: draft.due || null,
      })
      updateFollowups(cache, [result], caseId)
      edit(null)
      setSaved(result)
    } catch (error) {
      setIssue(error instanceof ApiError && [404, 409, 422].includes(error.status) ? 'sourceLost' : 'failed')
    } finally { setBusy(false) }
  }

  return <FollowupDialog title={c.newTask} busy={busy} close={close}>
    {source && <div className="fu-quote">
      <small>{[source.meeting_title, source.meeting_date, source.speaker, sourcePosition(source)].filter(Boolean).join(' · ')}</small>
      <p>{source.text}</p>
    </div>}
    {saved ? <>
      <p role="status">{c.created} {saved.task}</p>
      <Link to={followupPath(saved.id, caseId || saved.case_id || undefined)} target="_blank" rel="noreferrer">{c.taskLink}</Link>
    </> : <>
      <fieldset disabled={busy} className="fu-inputs">
        <label>{t('workspace.historyFields.task')}
          <textarea rows={3} value={draft.task} placeholder={c.taskHint} onChange={e => update({ task: e.target.value })}/>
        </label>
        {source && !draft.task && <button type="button" className="wb-text-button" onClick={() => update({ task: source.text })}>{c.fromQuote}</button>}
        <div className="fu-pair">
          <label>{t('workspace.historyFields.assignee')}<input type="text" value={draft.owner} onChange={e => update({ owner: e.target.value })}/></label>
          <label>{t('workspace.historyFields.due_date')}<input ref={date} type="date" value={draft.due} min="0001-01-01" max="9999-12-31"
            onChange={e => update({ due: e.target.value })}/></label>
        </div>
        <small>{c.optional} {caseName && <strong>{caseName} · </strong>}{!source ? c.manual : caseId ? c.createInCase : c.createNote}</small>
      </fieldset>
      {long && <p role="alert">{c.invalid}</p>}
      {!local && <p role="alert">{c.unsaved}</p>}
      {issue && <p role="alert">{c[issue]}</p>}
      <button type="button" className="wb-primary" onClick={() => void create()} disabled={busy || !task || long}>
        {busy ? c.saving : issue === 'failed' ? c.retry : c.confirmTask}
      </button>
    </>}
  </FollowupDialog>
}

export function SourceTaskButton({ source, caseId = '' }: { source?: TranscriptMatch; caseId?: string }) {
  useTranslation()
  const [open, setOpen] = useState(false)
  const c = followupCopy[copyKey()]
  return <>
    <button type="button" className={source ? "wb-text-button" : "wb-primary"} aria-haspopup="dialog" onClick={() => setOpen(true)}>{c.newTask}</button>
    {open && <CreateDialog key={caseId + ':' + source?.id} source={source} caseId={caseId} close={() => setOpen(false)}/>}
  </>
}

export function PassageTasks({ source, caseId, records }: {
  source: TranscriptMatch; caseId?: string; records?: { id: string; title: string }[]
}) {
  return <>
    <SourceTaskButton source={source} caseId={caseId}/>
    <WorkspaceAmendment source={source} caseId={caseId} records={records}/>
  </>
}
