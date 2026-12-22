import { msg } from '../messages'
import { useEffect, useRef, useState, type FormEvent } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ArrowLeft, Search } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom'
import { useDraftLeave } from '../useDraftLeave'
import { api, ApiError } from '../api'
import { caseFolders, casePath, filingPath, type CaseDetail } from '../caseFolders'
import type { MeetingListItem } from '../types'
import './cases.css'

interface EditorProps {
  existing?: CaseDetail
  title: string
  selected: string[]
  meetings: MeetingListItem[]
  cancelPath: string
  reload: () => Promise<unknown>
}

function CaseEditor({ existing, title: initialTitle, selected, meetings, cancelPath, reload }: EditorProps) {
  const { t, i18n } = useTranslation()
  const navigate = useNavigate()
  const client = useQueryClient()
  // Freeze the version and the selection used to start this edit, including across background refetches.
  const [baseline] = useState(existing)
  const [originalTitle] = useState(initialTitle)
  const [initialIds] = useState(() => new Set(selected))
  const [title, setTitle] = useState(initialTitle)
  const [note, setNote] = useState(existing?.return_note ?? '')
  const [ids, setIds] = useState(() => new Set(selected))
  const [filter, setFilter] = useState('')
  const [limit, setLimit] = useState(20)
  const requestId = useRef('')
  const available = new Set(meetings.map(item => item.id))
  const liveIds = [...ids].filter(id => available.has(id))
  const query = filter.trim().toLocaleLowerCase()
  const matching = meetings.filter(item => item.title.toLocaleLowerCase().includes(query))
    .sort((a, b) => Number(initialIds.has(b.id)) - Number(initialIds.has(a.id)))
  const save = useMutation({
    mutationFn: () => {
      const body = { title: title.trim(), return_note: note.trim(), meeting_ids: liveIds }
      if (baseline) return caseFolders.update(baseline.id, baseline.version, body)
      requestId.current ||= crypto.randomUUID()
      return caseFolders.create(requestId.current, body)
    },
    onSuccess: async folder => {
      await client.cancelQueries({ queryKey: ['case', folder.id] })
      client.setQueryData(['case', folder.id], folder)
      for (const key of ['cases', 'related-work', 'desk-search', 'followups', 'transcript-search']) {
        void client.invalidateQueries({ queryKey: [key] })
      }
    },
  })
  const dirty = title !== originalTitle || note !== (baseline?.return_note ?? '') ||
    ids.size !== initialIds.size || [...ids].some(id => !initialIds.has(id))
  const warning = msg(i18n.resolvedLanguage === 'en', 'CaseEditorPage.discardChangesToThisCase')
  useDraftLeave(dirty && !save.isSuccess, warning)
  useEffect(() => {
    if (save.isSuccess) void navigate(casePath(save.data.id), { replace: true })
  }, [navigate, save.isSuccess, save.data])
  const conflict = save.error instanceof ApiError && save.error.status === 409
  const [reloading, setReloading] = useState(false)
  async function loadLatest() {
    if (dirty && !window.confirm(warning)) return
    setReloading(true)
    try { await reload() } finally { setReloading(false) }
  }
  const busy = save.isPending || reloading
  const tooLong = [...note].length > 4000
  const valid = title.trim() && !conflict && !tooLong
  function submit(event: FormEvent) {
    event.preventDefault()
    if (valid && !busy) save.mutate()
  }
  return <div className="case-page">
    <header className="wb-page-header"><Link className="wb-back" to={cancelPath}><ArrowLeft size={17}/>{t(baseline ? 'desk.returnCase' : 'desk.cancel')}</Link>
      <h1>{t(baseline ? 'desk.edit' : 'desk.create')}</h1></header>
    <form className="case-form" onSubmit={submit}>
      <fieldset disabled={busy}>
        <label className="case-field">{t('desk.caseName')}<input required maxLength={240} value={title} onChange={event => setTitle(event.target.value)}/></label>
        <details open={!!baseline?.return_note} className="case-note-editor">
          <summary>{baseline?.return_note || note.trim() ? t('desk.note') : msg(i18n.resolvedLanguage === 'en', 'CaseEditorPage.addNote')}</summary>
          <label className="case-field"><span className="sr-only">{t('desk.note')}</span>
            <textarea rows={4} aria-invalid={tooLong} placeholder={t('desk.noteHint')} value={note} onChange={event => setNote(event.target.value)}/>
          </label>
        </details>
        {tooLong && <p role="alert">{t('desk.noteTooLong')}</p>}
        <fieldset className="case-select"><legend>{t('desk.choose')}</legend>
          {liveIds.length !== ids.size && <p role="status">{t('desk.removedMeetings')}</p>}
          {!meetings.length ? <p className="case-muted">{t('desk.noAvailable')}</p> : <>
            <div className="wb-search"><Search size={17}/><input type="search" aria-label={t('desk.filterMeetings')} placeholder={t('desk.filterMeetings')}
              value={filter} onChange={event => { setFilter(event.target.value); setLimit(20) }}/></div>
            <p className="case-muted" role="status">{t('desk.selected', { count: liveIds.length })}</p>
            <div className="case-checks">{matching.slice(0, limit).map(meeting =>
              <label key={meeting.id}><input type="checkbox" checked={ids.has(meeting.id)}
                onChange={event => {
                  const next = new Set(ids)
                  if (event.target.checked) next.add(meeting.id)
                  else next.delete(meeting.id)
                  setIds(next)
                }}/><span>{meeting.title}</span></label>
            )}
            {!matching.length && <p className="case-muted">{t('desk.noMatching')}</p>}
            {matching.length > limit && <button type="button" className="wb-text-button" onClick={() => setLimit(limit + 30)}>{t('desk.moreMeetings')}</button>}</div>
          </>}
        </fieldset>
        <div className="case-tools"><button className="wb-primary" disabled={!valid || busy}>{t(save.isPending ? 'desk.saving' : baseline ? 'desk.save' : 'desk.create')}</button>
          {!busy && <Link className="wb-text-button" to={cancelPath}>{t('desk.cancel')}</Link>}</div>
        {save.isError && <p role="alert" className="wb-error">{t(conflict ? 'desk.conflict' : 'desk.saveError')} {conflict &&
          <button type="button" className="wb-text-button" disabled={busy} onClick={() => void loadLatest()}>{t('desk.reload')}</button>}</p>}
      </fieldset>
    </form>
  </div>
}

export default function CaseEditorPage() {
  const { t } = useTranslation()
  const { id } = useParams()
  const [params] = useSearchParams()
  const meetingId = params.get('meeting')
  const batch = params.get('meetings')
  const importedIds = batch?.split(',').filter(Boolean) ?? []
  const meetings = useQuery({ queryKey: ['meetings'], queryFn: api.meetings })
  const folder = useQuery({ queryKey: ['case', id], queryFn: ({ signal }) => caseFolders.detail(id!, signal), enabled: !!id })
  const [epoch, setEpoch] = useState(0)
  const cancelPath = id ? casePath(id) : meetingId ? '/meetings/' + encodeURIComponent(meetingId) : batch ? '/meetings' : '/desk'
  const sourceMeeting = meetings.data?.find(row => row.id === meetingId)
  const loading = meetings.isPending || (id && folder.isPending)
  if (loading) return <p role="status">{t('desk.loading')}</p>
  if (!meetings.data || (id && !folder.data) || (meetingId && !sourceMeeting)) {
    return <div><Link className="wb-back" to={cancelPath}><ArrowLeft size={17}/>{t('desk.cancel')}</Link>
      <p role="alert">{t(meetingId ? 'desk.missingSource' : 'desk.loadError')}</p>
      <button className="wb-secondary" onClick={() => { void meetings.refetch(); if (id) void folder.refetch() }}>{t('desk.retry')}</button></div>
  }
  return <>{!id && importedIds.length > 0 && <p className="intake-switch">
    {t('written.filesReady', { count: importedIds.length })} <Link className="wb-secondary" to={filingPath(importedIds)}>{t('written.fileExisting')}</Link>
  </p>}
  <CaseEditor key={JSON.stringify([id, meetingId, batch, epoch])} existing={folder.data} meetings={meetings.data}
    title={folder.data?.title ?? sourceMeeting?.title ?? ''}
    selected={folder.data?.meetings.map(item => item.id) ?? (sourceMeeting ? [sourceMeeting.id] : importedIds)}
    cancelPath={cancelPath} reload={async () => {
      const result = await folder.refetch()
      if (result.isSuccess) setEpoch(previous => previous + 1)
    }}/></>
}
