import { copyKey } from '../languages'
import { useLayoutEffect, useRef, useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Check, ChevronDown, RotateCcw } from 'lucide-react'
import { Link } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { api } from '../api'
import { completionPatch, followupPath } from '../followups'
import { followupCopy } from '../locales/followups'
import type { ActionItem, TranscriptSegment } from '../types'
import { SourceDisclosure } from './SourceDisclosure'
import { ActionHistory } from './ActionHistory'
import '../pages/meeting.css'

interface ActionItemsProps {
  items: ActionItem[]
  caseId?: string
  onSeek?: (segment: TranscriptSegment) => void
}

function ActionRow({ item, caseId, onSeek, onChanged }: { item: ActionItem; caseId?: string; onSeek?: (segment: TranscriptSegment) => void; onChanged: (item: ActionItem, patch: Partial<ActionItem>) => void }) {
  const { t } = useTranslation()
  const c = followupCopy[copyKey()]
  const client = useQueryClient()
  const mutation = useMutation({
    mutationFn: (patch: Partial<ActionItem>) => api.patchAction(item.id, patch, caseId),
    onSuccess: async (_, patch) => {
      await Promise.all([
        ...['actions', 'followups', 'meeting', 'decisions', 'meetings'].map(key => client.invalidateQueries({ queryKey: [key] })),
        client.invalidateQueries({ queryKey: ['action-history', item.id] }),
      ])
      onChanged(item, patch)
    },
  })
  const removed = item.workflow_status === 'cancelled' || item.review_status === 'rejected'
  const done = item.workflow_status === 'done'
  return <article data-action-id={item.id} className={`wb-task ${done ? 'wb-task-done' : ''} ${removed ? 'wb-task-removed' : ''}`}>
    <div className="wb-task-main">
      {removed ? <p className="wb-removed-task-title">{item.task}</p> : <label><input type="checkbox" checked={done} disabled={mutation.isPending} onChange={() => mutation.mutate(completionPatch(item))} aria-label={t(done ? 'meeting.reopenTask' : 'meeting.completeTask', { task: item.task })}/><span>{item.task}</span></label>}
      <p className="wb-action-meta"><span className={`wb-review-label wb-review-${item.review_status}`}>{t(`meeting.review.${item.review_status}`)}</span><span aria-hidden="true">·</span><span>{item.assignee ?? t('meeting.unassignedOwner')}</span><span aria-hidden="true">·</span><span>{item.due_date ? t('meeting.dueDate', { date: item.due_date }) : t('meeting.noDueDate')}</span>{item.workflow_status === 'in_progress' && <><span aria-hidden="true">·</span><span>{t('meeting.inProgress')}</span></>}
        {item.case_id && <span>{c.inCase} #{item.case_id.slice(0, 8)}</span>}
        {!removed && item.review_status === 'confirmed' && <Link to={followupPath(item.id, caseId)}>
          {c.taskLink}
        </Link>}
      </p>
      {removed && <button type="button" className="wb-text-button" disabled={mutation.isPending} onClick={() => mutation.mutate({ workflow_status: 'open', review_status: item.review_status === 'rejected' ? 'draft' : item.review_status })}><RotateCcw size={15}/>{t('meeting.restoreTask')}</button>}
    </div>
    <SourceDisclosure caseId={caseId} meetingId={item.meeting_id} segmentIds={item.evidence_segment_ids} onSeek={onSeek}
      summaryLabel={t('workspace.actionSources')} sourceHeading={t('workspace.originalAssignment')}
      review={{ status: item.review_status, onChange: review_status => mutation.mutate({ review_status }), pending: mutation.isPending, error: mutation.isError ? t('meeting.saveError') : undefined }}>
      <ActionHistory itemId={item.id} caseId={caseId}/>
    </SourceDisclosure>
    {mutation.isPending && <span className="wb-task-feedback" role="status">{t('meeting.saving')}</span>}
    {mutation.isError && <p className="wb-inline-error wb-task-feedback" role="alert">{t('meeting.saveError')} <button type="button" onClick={() => mutation.variables && mutation.mutate(mutation.variables)}>{t('meeting.retry')}</button></p>}
  </article>
}

export function ActionItems({ items, caseId, onSeek }: ActionItemsProps) {
  const { t } = useTranslation()
  const containerRef = useRef<HTMLDivElement>(null)
  const [change, update] = useState<{ id: string; patch: Partial<ActionItem>; message: string }>()
  const handled = useRef<typeof change>(undefined)
  const completedRef = useRef<HTMLDetailsElement>(null)
  const completedSummaryRef = useRef<HTMLElement>(null)
  const removedRef = useRef<HTMLDetailsElement>(null)
  const removedSummaryRef = useRef<HTMLElement>(null)
  const removed = items.filter(item => item.workflow_status === 'cancelled' || item.review_status === 'rejected')
  const active = items.filter(item => item.workflow_status !== 'cancelled' && item.review_status !== 'rejected')
  const open = active.filter(item => item.workflow_status !== 'done')
  const completed = active.filter(item => item.workflow_status === 'done')
  const onChanged = (item: ActionItem, patch: Partial<ActionItem>) => {
    const message = t(patch.workflow_status === 'done' ? 'meeting.taskCompleted' :
      patch.workflow_status === 'open' ? 'meeting.taskReopened' : 'meeting.taskUpdated', { task: item.task })
    update({ id: item.id, patch, message })
  }
  // Refetch can finish before React has moved a task to its new list.
  useLayoutEffect(() => {
    if (!change || handled.current === change) return
    const { id, patch } = change
    const task = items.find(item => item.id === id)
    if (!task) { handled.current = change; return }
    if ((patch.workflow_status && task.workflow_status !== patch.workflow_status) ||
        (patch.review_status && task.review_status !== patch.review_status)) return
    handled.current = change
    const active = document.activeElement
    if (document.hidden || (active !== document.body && active?.closest<HTMLElement>('[data-action-id]')?.dataset.actionId !== id)) return
    if (patch.workflow_status === 'done') { completedSummaryRef.current?.focus(); return }
    if (patch.review_status === 'rejected' || patch.workflow_status === 'cancelled') { removedSummaryRef.current?.focus(); return }
    const rows = containerRef.current?.querySelectorAll<HTMLElement>('[data-action-id]') ?? []
    const row = Array.from(rows).find(element => element.dataset.actionId === id)
    row?.querySelector<HTMLElement>(patch.workflow_status === 'open' ? 'input' : 'summary')?.focus()
  }, [items, change])
  return <div className="wb-action-items" ref={containerRef}>
    <div className="wb-task-list">{open.length ? open.map(item => <ActionRow key={item.id} item={item} caseId={caseId} onSeek={onSeek} onChanged={onChanged}/>) : <div className="wb-empty wb-actions-empty"><Check size={22}/><p>{t(items.length ? 'meeting.noOpenActions' : 'meeting.noActions')}</p></div>}</div>
    {completed.length > 0 && <details className="wb-completed" ref={completedRef}><summary ref={completedSummaryRef}>{t('meeting.completedCount', { count: completed.length })}<ChevronDown size={16}/></summary>{completed.map(item => <ActionRow key={item.id} item={item} caseId={caseId} onSeek={onSeek} onChanged={onChanged}/>)}<button className="wb-text-button wb-group-close" type="button" onClick={() => { if (completedRef.current) completedRef.current.open = false; completedSummaryRef.current?.focus() }}>{t('meeting.closeCompleted')}</button></details>}
    {removed.length > 0 && <details className="wb-completed wb-removed" ref={removedRef}><summary ref={removedSummaryRef}>{t('meeting.removedCount', { count: removed.length })}<ChevronDown size={16}/></summary>{removed.map(item => <ActionRow key={item.id} item={item} caseId={caseId} onSeek={onSeek} onChanged={onChanged}/>)}<button className="wb-text-button wb-group-close" type="button" onClick={() => { if (removedRef.current) removedRef.current.open = false; removedSummaryRef.current?.focus() }}>{t('meeting.closeRemoved')}</button></details>}
    <span className="sr-only" role="status" aria-live="polite">{change?.message}</span>
  </div>
}
