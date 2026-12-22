import { msg } from '../messages'
import { copyKey } from '../languages'
import { useEffect, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ArrowLeft } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Link, useSearchParams } from 'react-router-dom'
import { api } from '../api'
import { caseFolders, casePath } from '../caseFolders'
import { Progress, TaskSources } from '../components/FollowupControls'
import { SourceTaskButton } from '../components/SourceTaskButton'
import { completionPatch, listFollowups, updateFollowups } from '../followups'
import { followupCopy, type FollowupCopy } from '../locales/followups'
import type { ActionItem } from '../types'
import './followups.css'

function Board({ caseId, items, titles, caseNames, target, c }: {
  caseId: string; items: ActionItem[]; titles: Map<string, string>; caseNames: Map<string, string>; target: string; c: FollowupCopy
}) {
  const { t } = useTranslation()
  const [notice, setNotice] = useState('')
  const [query, setQuery] = useState('')
  const active = items.filter(item => item.workflow_status !== 'done')
  const completed = items.filter(item => item.workflow_status === 'done')
  const linked = items.find(item => item.id === target)
  const cache = useQueryClient()
  const completedGroup = useRef<HTMLDetailsElement>(null)
  const toggle = useMutation({
    mutationFn: (item: ActionItem) => api.patchAction(item.id, completionPatch(item), caseId || undefined),
    onMutate: () => setNotice(''),
    onSuccess: result => {
      updateFollowups(cache, [result], caseId)
      setNotice(t(result.workflow_status === 'done' ? 'meeting.taskCompleted' : 'meeting.taskReopened', { task: result.task }))
    },
  })
  useEffect(() => {
    if (!toggle.data || document.hidden || document.activeElement !== document.body) return
    const group = completedGroup.current
    if (toggle.data.workflow_status === 'done' && group && !group.open) group.querySelector('summary')?.focus()
    else document.getElementById('followup-' + toggle.data.id)?.querySelector<HTMLButtonElement>('button[data-completion]')?.focus()
  }, [toggle.data])

  useEffect(() => {
    if (!target) return
    const row = document.getElementById('followup-' + target)
    row?.focus({ preventScroll: true })
    row?.scrollIntoView?.({ block: 'center' })
  }, [target])

  function describe(item: ActionItem) {
    const scope = item.case_id ? caseNames.get(item.case_id) || c.inCase : item.meeting_id ? c.meetingWide : ''
    return [item.meeting_id && (titles.get(item.meeting_id) || c.missingMeeting), item.assignee, item.due_date, scope].filter(Boolean).join(' · ')
  }

  function row(item: ActionItem) {
    const complete = item.workflow_status === 'done'
    const note = item.followup?.body
    return <article key={item.id} data-action-id={item.id} tabIndex={-1}
      className="fu-item" id={'followup-' + item.id}>
      <div className="fu-item-top">
        <div>
          <h3>{item.task}</h3>
          {item.source_pending && <p>{msg(c === followupCopy.en, 'FollowupsPage.checkTheSourceItHasChangedOr')}</p>}
          {describe(item) && <small>{describe(item)}</small>}
        </div>
        <button className="wb-secondary" data-completion type="button"
          disabled={toggle.isPending} onClick={() => toggle.mutate(item)}>
          {toggle.isPending && toggle.variables.id === item.id ? c.saving : complete ? c.reopen : c.complete}
        </button>
      </div>
      {note && <p className="fu-note">{note}</p>}
      <div className="fu-tools">
        <TaskSources c={c} item={item} caseId={caseId}/>
        {!complete && <Progress item={item} caseId={caseId} c={c}/>}
      </div>
      {toggle.isError && toggle.variables.id === item.id && <p role="alert">{t('meeting.saveError')}</p>}
    </article>
  }
  const filter = query.trim().toLocaleLowerCase()
  const matches = (item: ActionItem) => !filter || [item.task, describe(item), item.followup?.body].join(' ').toLocaleLowerCase().includes(filter)
  const visible = active.filter(matches)
  const finished = completed.filter(matches)
  const workspace = '/workspace' + (caseId ? '?' + new URLSearchParams({ case: caseId }) : '')
  return <>
    <div className="fu-tools">
      {!caseId && <SourceTaskButton/>}
      <Link className="wb-text-button" to={workspace}>{c.find}</Link>
    </div>
    {target && !linked && <p role="status" className="fu-muted">{c.missing}</p>}
    {notice && <p className="fu-notice" role="status">{notice}</p>}
    <div className="fu-bar"><h2>{c.active} · {visible.length}</h2></div>
    {(!!items.length || query) && <input type="search" aria-label={c.findTask} placeholder={c.findTask} value={query} onChange={e => setQuery(e.target.value)}/>}

    {visible.length > 0 ? <div className="fu-list">{visible.map(row)}</div>
      : !finished.length && <p className="fu-muted">{filter ? c.noMatch : c.noTasks}</p>}
    {!!finished.length && <details ref={completedGroup} className="fu-complete" open={!!filter || linked?.workflow_status === 'done' || undefined}>
      <summary>{t('status.done')} · {finished.length}</summary>
      {finished.map(row)}
    </details>}
  </>
}

export default function FollowupsPage() {
  useTranslation()
  const c = followupCopy[copyKey()]
  const [params, setParams] = useSearchParams()
  const id = params.get('case') || ''
  const target = params.get('action') || ''
  const folders = useQuery({ queryKey: ['cases'], queryFn: ({ signal }) => caseFolders.list(signal) })
  const folder = useQuery({ queryKey: ['case', id], queryFn: ({ signal }) => caseFolders.detail(id, signal), enabled: !!id, retry: false })
  const meetings = useQuery({ queryKey: ['meetings'], queryFn: api.meetings, enabled: !id })
  const tasks = useQuery({ queryKey: ['followups', id], queryFn: ({ signal }) => listFollowups(id, signal),
    enabled: !id || folder.isSuccess, retry: false, staleTime: 0 })
  const titles = new Map((id ? folder.data?.meetings : meetings.data)?.map(record => [record.id, record.title]))
  const scoped = tasks.data?.filter(item => (!id || item.meeting_id && titles.has(item.meeting_id)) && item.review_status === 'confirmed'
    && (item.workflow_status === 'open' || item.workflow_status === 'in_progress' || item.workflow_status === 'done')) ?? []

  return <div className="followups">
    <header className="wb-page-header">
      <Link className="wb-back" to={id ? casePath(id) : '/desk'}><ArrowLeft size={16}/>{folder.data?.title || c.back}</Link>
      <div className="wb-title-row">
        <h1>{c.title}</h1>
        {(id || !!folders.data?.length) && <label className="fu-scope">{c.scope}
          <select value={id} onChange={event => setParams(event.target.value ? { case: event.target.value } : {})}>
            <option value="">{c.all}</option>
            {id && !folders.data?.some(item => item.id === id) && <option value={id}>{folder.data?.title || c.scope}</option>}
            {folders.data?.map(item => <option key={item.id} value={item.id}>{item.title}</option>)}
          </select>
        </label>}
      </div>
    </header>
    {folders.isError && <button className="wb-text-button" onClick={() => void folders.refetch()}>{c.retry} · {c.scope}</button>}
    {tasks.isError && !id && tasks.data && <p role="alert">{c.readError} <button className="wb-text-button" onClick={() => void tasks.refetch()}>{c.retry}</button></p>}
    {id && folder.isError ? <p role="alert">{c.scopeLost} <button className="wb-text-button" onClick={() => void folder.refetch()}>{c.retry}</button></p>
      : tasks.isError && (id || !tasks.data) ? <p role="alert">{c.readError} <button className="wb-text-button" onClick={() => void tasks.refetch()}>{c.retry}</button></p>
      : tasks.isPending || !!id && folder.isPending ? <p role="status">{c.loading}</p>
      : <Board key={id} caseId={id} target={target} items={scoped} titles={titles} c={c}
          caseNames={new Map(folders.data?.map(row => [row.id, row.title]))}/>}
  </div>
}
