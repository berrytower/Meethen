import { copyKey } from '../languages'
import { useEffect, useId, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { X } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Link, useSearchParams } from 'react-router-dom'
import { api, ApiError, request } from '../api'
import { followupPath, listFollowups } from '../followups'
import { followupCopy } from '../locales/followups'
import type { ActionItem, TranscriptMatch } from '../types'
import { sourcePosition, speakerName } from './mediaTime'
import './workspace-amendment.css'

const copy = {
  zh: {
    list: '查看待辦事項', open: '更新待辦', close: '關閉待辦更新', select: '選擇正式待辦', pick: '請選擇要更新的那一筆',
    empty: '這批紀錄中沒有適用的正式待辦。只能更新已確認、未結案且未用這段原話交辦的工作。',
    newSource: '這次的原話', missing: '部分交辦原話已無法讀取。', preview: '預覽變更', back: '返回修改',
    review: '請核對以下變更。確認後只會更新所選的正式待辦，並保留這次的原話。',
    confirm: '確認更新這筆待辦', saved: '已更新這筆待辦。可在待辦事項的變更紀錄查回這段原話。',
    failed: '無法確認更新結果，可用相同內容重試。', retry: '重試這次更新',
    conflict: '這筆待辦可能已變更或結案。本次修改尚未套用，請重讀後核對。',
    reload: '重讀這筆待辦', refreshed: '已重讀最新內容，保留了想修改的欄位。請重新預覽再確認。',
    unavailable: '待辦或原話已不在本案或無法使用。請回到案件重新核對。', rejected: '請核對原話是否仍可使用，以及修改欄位是否有效。',
    invalid: '待辦內容須為 1 至 4,000 字，負責人最多 160 字。', optional: '清空負責人或期限可取消指定。',
  },
  cn: {
    list: '查看待办事项', open: '更新待办', close: '关闭待办更新', select: '选择正式待办', pick: '请选择要更新的那一条',
    empty: '这批记录中没有适用的正式待办。只能更新已确认、未结案且未用这段原话交办的工作。',
    newSource: '这次的原话', missing: '部分交办原话已无法读取。', preview: '预览变更', back: '返回修改',
    review: '请核对以下变更。确认后只会更新所选的正式待办，并保留这次的原话。',
    confirm: '确认更新这条待办', saved: '已更新这条待办。可在待办事项的变更记录查回这段原话。',
    failed: '无法确认更新结果，可用相同内容重试。', retry: '重试这次更新',
    conflict: '这条待办可能已变更或结案。本次修改尚未应用，请重读后核对。',
    reload: '重读这条待办', refreshed: '已重读最新内容，保留了想修改的字段。请重新预览再确认。',
    unavailable: '待办或原话已不在本案或无法使用。请回到案件重新核对。', rejected: '请核对原话是否仍可使用，以及修改字段是否有效。',
    invalid: '待办内容须为 1 至 4,000 字，负责人最多 160 字。', optional: '清空负责人或期限可取消指定。',
  },
  en: {
    list: 'View tasks', open: 'Update task', close: 'Close task update', select: 'Choose a confirmed task', pick: 'Select the task to change',
    empty: 'No eligible tasks in these records. Choose an open, confirmed task originally assigned using a different passage.',
    newSource: 'New passage', missing: 'Some original passages are unavailable.', preview: 'Preview changes', back: 'Edit changes',
    review: 'Review the changes. Confirming updates only the selected task and records this passage as its source.',
    confirm: 'Confirm task update', saved: 'Task updated. Its change history links to this passage.',
    failed: 'Could not confirm the update. Retry with the same details.', retry: 'Retry this update',
    conflict: 'This task may have changed or closed. Your changes were not applied. Reload and review.',
    reload: 'Reload this task', refreshed: 'Latest task loaded. Your proposed fields are preserved. Preview again before confirming.',
    unavailable: 'The task or passage left this case or is unavailable. Check the case again.', rejected: 'Check that the passage is still available and the changes are valid.',
    invalid: 'Enter a task of 1 to 4,000 characters and an owner of up to 160 characters.', optional: 'Clear the owner or due date to unset it.',
  },
}

type AmendmentProps = { source: TranscriptMatch; records?: { id: string; title: string }[] }
type Fields = Pick<ActionItem, 'task' | 'assignee' | 'due_date'>
type Step = 'edit' | 'review' | 'saving' | 'failed' | 'conflict' | 'rejected' | 'unavailable' | 'saved'
const keys = ['task', 'assignee', 'due_date'] as const

function originalFields({ task, assignee, due_date }: ActionItem): Fields {
  return { task, assignee, due_date }
}

function AmendmentDialog({ source, records, caseId, close }: AmendmentProps & { caseId: string; close: () => void }) {
  const { t } = useTranslation()
  const c = copy[copyKey()]
  const labels = followupCopy[copyKey()]
  const headingId = useId()
  const dialog = useRef<HTMLDialogElement>(null)
  const phaseTitle = useRef<HTMLHeadingElement>(null)
  const due = useRef<HTMLInputElement>(null)
  const attempt = useRef<{ key: string; id: string } | null>(null)
  const cache = useQueryClient()
  const actions = useQuery({
    queryKey: ['actions', 'amend', caseId], gcTime: 0, retry: false, refetchOnWindowFocus: false,
    queryFn: ({ signal }) => caseId ? listFollowups(caseId, signal) : api.actionItems(),
  })
  const titles = new Map(records?.map(record => [record.id, record.title]))
  const eligible = (item: ActionItem) => !!item.meeting_id && (!records || titles.has(item.meeting_id)) && item.review_status === 'confirmed'
    && ['open', 'in_progress'].includes(item.workflow_status) && !item.evidence_segment_ids.includes(source.id)
  const options = actions.data?.filter(eligible) ?? []
  // Freeze the selected record. A background refresh must never change the expected values.
  const [selected, setSelected] = useState<ActionItem>()
  const [draft, setDraft] = useState<Fields>({ task: '', assignee: null, due_date: null })
  const [step, setStep] = useState<Step>('edit')
  const [refreshed, setRefreshed] = useState(false)
  const [saved, setSaved] = useState<ActionItem>()
  const ids = selected?.evidence_segment_ids ?? []
  const original = useQuery({
    queryKey: ['transcript-segments', selected?.meeting_id, ids],
    queryFn: ({ signal }) => api.transcriptSegments(selected!.meeting_id!, ids, signal),
    enabled: !!selected && ids.length > 0, retry: false,
  })
  const segments = ids.flatMap(id => original.data?.find(row => row.id === id) ?? [])
  const changes: Partial<Fields> = {}
  if (selected) {
    if (draft.task.trim() !== selected.task.trim()) changes.task = draft.task.trim()
    if ((draft.assignee?.trim() || null) !== (selected.assignee?.trim() || null)) changes.assignee = draft.assignee?.trim() || null
    if (draft.due_date !== selected.due_date) changes.due_date = draft.due_date
  }
  const changed = keys.filter(key => key in changes)
  const invalid = !draft.task.trim() || [...(changes.task ?? '')].length > 4000 || [...(changes.assignee ?? '')].length > 160
  const saving = step === 'saving'

  useEffect(() => {
    const element = dialog.current
    element?.showModal()
    element?.querySelector('h2')?.focus()
    return () => element?.close()
  }, [])
  useEffect(() => { if (step !== 'saving') phaseTitle.current?.focus() }, [step])

  function description(item: ActionItem) {
    const scope = item.case_id ? labels.inCase + ' #' + item.case_id.slice(0, 8) : labels.meetingWide
    return [item.task, item.meeting_id && titles.get(item.meeting_id), item.assignee || t('meeting.unassignedOwner'),
      item.due_date || t('meeting.noDueDate'), '#' + item.id.slice(0, 8), scope].join(' · ')
  }

  function choose(item?: ActionItem, edits?: Partial<Fields>) {
    setSelected(item)
    if (item) setDraft({ ...originalFields(item), ...edits })
    setRefreshed(!!edits)
    setStep('edit')
  }

  async function reload() {
    const result = await actions.refetch()
    if (!result.isSuccess) return
    const current = result.data.find(item => item.id === selected?.id && eligible(item))
    if (current) choose(current, changes)
    else setStep('unavailable')
  }

  async function confirm() {
    if (!selected || !changed.length || invalid || (step !== 'review' && step !== 'failed')) return
    setStep('saving')
    const body = {
      segment_id: source.id, case_id: caseId || selected.case_id || null, expected_updated_at: selected.updated_at,
      expected: originalFields(selected), changes,
    }
    const key = JSON.stringify([selected.id, body])
    try {
      if (attempt.current?.key !== key) attempt.current = { key, id: crypto.randomUUID() }
      const result = await request<ActionItem>('/action-items/' + encodeURIComponent(selected.id) + '/amend', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ request_id: attempt.current.id, ...body }),
      })
      setSaved(result)
      setStep('saved')
      for (const queryKey of [['actions'], ['followups'], ['meeting', selected.meeting_id], ['action-history', selected.id]]) {
        void cache.invalidateQueries({ queryKey })
      }
    } catch (error) {
      const status = error instanceof ApiError ? error.status : 0
      if (status === 409) attempt.current = null
      setStep(status === 409 ? 'conflict' : status === 404 ? 'unavailable' : status === 422 ? 'rejected' : 'failed')
    }
  }

  return <dialog ref={dialog} className="wb-upload-dialog workspace-amendment" aria-labelledby={headingId}
    onCancel={event => { event.preventDefault(); if (!saving) close() }}>
    <header><h2 id={headingId} tabIndex={-1}>{c.open}</h2>
      <button type="button" className="wb-icon-button" disabled={saving} onClick={close} aria-label={c.close}><X size={19}/></button>
    </header>
    {step === 'unavailable' ? <p role="alert">{c.unavailable}</p> : <div className="amend-source">
      <strong>{c.newSource}</strong>
      <small>{[source.meeting_title, source.meeting_date, source.speaker, sourcePosition(source)].filter(Boolean).join(' · ')}</small>
      <p>{source.text}</p>
    </div>}
    {actions.isError && <p role="alert">{t('workspace.actionsLoadError')} <button type="button" className="wb-text-button"
      onClick={() => void actions.refetch()}>{t('workspace.retry')}</button></p>}
    {step === 'edit' && <>
      {actions.isPending && <p role="status">{t('workspace.loadingActions')}</p>}
      {actions.isSuccess && !options.length && <p role="status">{c.empty}</p>}
      {options.length > 0 && <label>{c.select}
        <select value={selected?.id ?? ''} onChange={event => choose(options.find(item => item.id === event.target.value))}>
          <option value="">{c.pick}</option>
          {options.map(item => <option key={item.id} value={item.id}>{description(item)}</option>)}
        </select>
      </label>}
    </>}
    {selected && !saved && step !== 'unavailable' && <>
      <h3 ref={phaseTitle} tabIndex={-1}>{description(selected)}</h3>
      <div className="amend-source">
        <strong>{t('workspace.originalAssignment')}</strong>
        {!ids.length ? <p>{t('meeting.noSource')}</p> : original.isPending ? <p role="status">{t('meeting.loadingSource')}</p>
          : original.isError ? <p role="alert">{t('meeting.sourceError')} <button type="button" className="wb-text-button"
            onClick={() => void original.refetch()}>{t('meeting.retry')}</button></p> : <>
            {segments.map(row => <div key={row.id}>
              <small>{[speakerName(row.speaker, t('meeting.unknownSpeaker')), sourcePosition(row)].filter(Boolean).join(' · ')}</small>
              <p>{row.text}</p>
            </div>)}
            {segments.length < ids.length && <p>{c.missing}</p>}
          </>}
      </div>
      {step === 'edit' ? <>
        {refreshed && <p role="status">{c.refreshed}</p>}
        <label>{t('workspace.historyFields.task')}<textarea rows={2} value={draft.task}
          onChange={event => setDraft({ ...draft, task: event.target.value })}/></label>
        <div className="amend-fields">
          <label>{t('workspace.historyFields.assignee')}<input type="text" value={draft.assignee ?? ''}
            onChange={event => setDraft({ ...draft, assignee: event.target.value })}/></label>
          <label>{t('workspace.historyFields.due_date')}<input type="date" ref={due} min="0001-01-01" max="9999-12-31"
            value={draft.due_date ?? ''} onChange={event => setDraft({ ...draft, due_date: event.target.value || null })}/></label>
        </div>
        <small>{c.optional}</small>
        {invalid && <p role="alert">{c.invalid}</p>}
        <button type="button" className="wb-primary" disabled={!changed.length || invalid || original.isLoading}
          onClick={() => { if (due.current?.reportValidity()) setStep('review') }}>{c.preview}</button>
      </> : <>
        <dl>{changed.map(key => <div key={key}>
          <dt>{t('workspace.historyFields.' + key)}</dt>
          <dd>{selected[key] || t('workspace.unsetValue')} → <strong>{changes[key] || t('workspace.unsetValue')}</strong></dd>
        </div>)}</dl>
        {step === 'review' && <p>{c.review}</p>}
        {step === 'saving' && <p role="status">{t('meeting.saving')}</p>}
        {(step === 'conflict' || step === 'rejected' || step === 'failed') && <p role="alert">{c[step]}</p>}
        <div className="amend-tools">
          {step === 'conflict' ? <button type="button" className="wb-secondary" disabled={actions.isFetching}
            onClick={() => void reload()}>{c.reload}</button>
            : <button type="button" className="wb-secondary" disabled={saving} onClick={() => setStep('edit')}>{c.back}</button>}
          {(step === 'review' || step === 'failed') && <button type="button" className="wb-primary"
            onClick={() => void confirm()}>{step === 'failed' ? c.retry : c.confirm}</button>}
        </div>
      </>}
    </>}
    {saved && <><h3 ref={phaseTitle} tabIndex={-1}>{description(saved)}</h3><p role="status">{c.saved}</p>
      <Link target="_blank" rel="noreferrer" to={followupPath(saved.id, caseId || saved.case_id || undefined)}>{c.list}</Link></>}
  </dialog>
}

export function WorkspaceAmendment({ source, records, caseId: scopeId }: AmendmentProps & { caseId?: string }) {
  const [params] = useSearchParams()
  const caseId = scopeId ?? params.get('case') ?? ''
  const scope = JSON.stringify([caseId, source.id, records?.map(row => row.id)])
  return <AmendmentTrigger key={scope} source={source} records={records} caseId={caseId}/>
}

function AmendmentTrigger({ source, records, caseId }: AmendmentProps & { caseId: string }) {
  useTranslation()
  const [open, setOpen] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  const c = copy[copyKey()]
  return <>
    <button ref={trigger} type="button" className="wb-text-button" aria-haspopup="dialog" onClick={() => setOpen(true)}>{c.open}</button>
    {open && <AmendmentDialog source={source} records={records} caseId={caseId} close={() => {
      setOpen(false)
      requestAnimationFrame(() => trigger.current?.focus({ preventScroll: true }))
    }}/>}
  </>
}
