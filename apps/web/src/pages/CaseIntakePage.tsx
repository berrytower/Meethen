import { copyKey } from '../languages'
import { useRef, useState, type FormEvent } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ArrowLeft } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import { api, ApiError } from '../api'
import { caseFolders, casePath } from '../caseFolders'
import { intakeCopy } from '../locales/caseIntake'
import './cases.css'
import './case-intake.css'

function FilingForm({ ids, initialCase }: { ids: string[]; initialCase: string }) {
  useTranslation()
  const c = intakeCopy[copyKey()]
  const cache = useQueryClient()
  const navigate = useNavigate()
  const [busy, setBusy] = useState(false)
  const [issue, setIssue] = useState<'changed' | 'failure' | ''>('')
  const attempt = useRef<number | null>(null)
  const [target, setTarget] = useState(initialCase)
  const [chosen, setChosen] = useState(new Set(ids))
  const meetings = useQuery({ queryKey: ['meetings'], queryFn: api.meetings })
  const cases = useQuery({ queryKey: ['cases'], queryFn: ({ signal }) => caseFolders.list(signal) })
  const folder = useQuery({ queryKey: ['case', target], queryFn: ({ signal }) => caseFolders.detail(target, signal), enabled: !!target })
  const catalog = new Map(meetings.data?.map(meeting => [meeting.id, meeting.title]))
  const members = new Set(folder.data?.meetings.map(meeting => meeting.id))
  const selected = ids.filter(id => chosen.has(id) && catalog.has(id))
  const additions = selected.filter(id => !members.has(id))
  const missingCase = folder.error instanceof ApiError && folder.error.status === 404

  function resetAttempt() { attempt.current = null; setIssue('') }
  function toggle(id: string) {
    resetAttempt()
    setChosen(previous => {
      const next = new Set(previous)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  async function file(event: FormEvent) {
    event.preventDefault()
    if (busy || !folder.data || !additions.length || issue === 'changed') return
    setBusy(true); setIssue('')
    attempt.current ??= folder.data.version
    try {
      const saved = await caseFolders.file(target, attempt.current, selected)
      cache.setQueryData(['case', saved.id], saved)
      for (const key of ['cases', 'desk-search', 'followups', 'transcript-search', 'related-work']) void cache.invalidateQueries({ queryKey: [key] })
      navigate(casePath(saved.id), { replace: true, state: { filing: { id: saved.id, count: additions.length } } })
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) setIssue('changed')
      else setIssue('failure')
    } finally { setBusy(false) }
  }

  return <div className="case-page intake-page">
    <header className="wb-page-header"><Link className="wb-back" to="/desk"><ArrowLeft size={16}/>{c.back}</Link><h1>{c.heading}</h1></header>
    {!ids.length ? <p>{c.nothing} <Link to="/meetings">{c.pick}</Link></p> : <>
      <form className="case-form" onSubmit={event => void file(event)}>
        <fieldset disabled={busy}>
          <label className="case-field">{c.destination}
            <select value={target} onChange={event => { setTarget(event.target.value); resetAttempt() }}>
              <option value="">{c.choose}</option>
              {cases.data?.map(item => <option key={item.id} value={item.id}>{item.title}</option>)}
            </select>
          </label>
          {(meetings.isPending || cases.isPending || !!target && folder.isPending) && <p role="status">{c.loading}</p>}
          {(meetings.isError || cases.isError || folder.isError) && <p role="alert">{missingCase ? c.noCase : c.failure}{' '}
            <button className="wb-text-button" type="button" onClick={() => {
              if (meetings.isError) void meetings.refetch()
              if (cases.isError) void cases.refetch()
              if (target && folder.isError) void folder.refetch()
            }}>{c.retry}</button></p>}
          <fieldset className="case-checks"><legend>{c.records}</legend>
            {ids.map(id => <label key={id}>
              <input type="checkbox" checked={chosen.has(id) && catalog.has(id)} disabled={!catalog.has(id)}
                onChange={() => toggle(id)}/>
              <span>{catalog.get(id) || (meetings.isPending ? c.loading : c.missing)}{members.has(id) && ' · ' + c.already}</span>
            </label>)}
          </fieldset>
          {folder.data && <p role="status">{c.count(members.size, additions.length)}</p>}
          {issue && <p role="alert">{c[issue]}{' '}
            {issue === 'changed' && <button type="button" className="wb-text-button" onClick={async () => {
              if ((await folder.refetch()).isSuccess) resetAttempt()
            }}>{c.refresh}</button>}</p>}
          <div className="case-tools">{folder.data && selected.length > 0 && !additions.length
            ? <Link className="wb-primary" to={casePath(target)}>{c.open}</Link>
            : <button className="wb-primary" disabled={!folder.data || !additions.length || issue === 'changed'}>
              {busy ? c.saving : c.file(additions.length)}
            </button>}
            {!!selected.length && <Link className="wb-text-button" to={'/cases/new?' + new URLSearchParams({ meetings: selected.join(',') })}>{c.create}</Link>}</div>
        </fieldset>
      </form>
    </>}
  </div>
}

export default function CaseIntakePage() {
  const [params] = useSearchParams()
  const raw = params.get('meetings') ?? ''
  const ids = [...new Set(raw.split(',').filter(Boolean))]
  const initialCase = params.get('case') ?? ''
  return <FilingForm key={raw + '/' + initialCase} ids={ids} initialCase={initialCase}/>
}
