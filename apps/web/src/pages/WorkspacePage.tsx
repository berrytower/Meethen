import { msg } from '../messages'
import { copyKey } from '../languages'
import { useQuery } from '@tanstack/react-query'
import { ArrowLeft, FolderInput, Search, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Link, useSearchParams } from 'react-router-dom'
import { api } from '../api'
import { caseFolders, casePath, filingPath, type CaseDetail } from '../caseFolders'
import { WorkspaceIntake } from '../components/WorkspaceIntake'
import { RecordLinks } from '../components/RecordLinks'
import { WorkspaceResults } from '../components/WorkspaceResults'
import { FileInCase, type Filing } from '../components/FileInCase'
import { DraftAssistant } from '../components/DraftAssistant'
import { draftsEnabled } from '../draftMode'
import { useUpload } from '../components/upload-context'
import { verificationCopy } from '../locales/verification'
import type { MeetingListItem, TranscriptMatch } from '../types'
import './cases.css'
import './verification.css'

type RecordRef = Pick<MeetingListItem, 'id' | 'title'> & Partial<MeetingListItem>

function hasText(record: RecordRef) {
  return record.speaker_mode === 'written' || record.speaker_mode === 'captions' || record.duration_ms != null
}

function SearchRecords({ folder, library }: { folder?: CaseDetail; library: MeetingListItem[] }) {
  const { t, i18n } = useTranslation()
  const c = verificationCopy[copyKey()]
  const { openUpload } = useUpload()
  const [params, setParams] = useSearchParams()
  const cases = useQuery({ queryKey: ['cases'], queryFn: ({ signal }) => caseFolders.list(signal) })
  const caseTerm = params.get('q')?.trim().slice(0, 200) ?? ''
  const caseSearch = new URLSearchParams()
  if (caseTerm) caseSearch.set('q', caseTerm)
  if (params.get('scope') === 'transcript' || (caseTerm && params.get('scope') === 'work')) {
    caseSearch.set('scope', params.get('scope')!)
  }
  const searchBox = useRef<HTMLInputElement>(null)
  const jumpToMatch = useRef(false)
  const [batch, setBatch] = useState<RecordRef[]>(folder?.meetings ?? library)
  const [intake, setIntake] = useState(!batch.length)
  const [filing, setFiling] = useState<Filing>()
  const [filter, setFilter] = useState('')
  const [input, setInput] = useState(caseTerm)
  const [composing, setComposing] = useState(false)
  const [term, setTerm] = useState(caseTerm)
  const [quotes, setQuotes] = useState<TranscriptMatch[]>([])
  const catalog = new Map(library.map(row => [row.id, row]))
  const members = new Set(folder?.meetings.map(row => row.id))
  const records = batch.map(row => catalog.get(row.id) ?? row).filter(row => !folder || members.has(row.id))
  const ids = records.map(row => row.id)
  const additions = batch.filter(row => !members.has(row.id))
  const pending = records.filter(row => !hasText(row))
  const included = new Set(batch.map(row => row.id))
  const excluded = library.filter(row => !included.has(row.id) && (!folder || members.has(row.id)))
  const available = excluded.filter(row => row.title.toLowerCase().includes(filter.trim().toLowerCase()))
  const chosen = quotes.filter(row => ids.includes(row.meeting_id))
  const inUse = new Set(chosen.map(item => item.meeting_id))
  const needle = input.trim()
  useEffect(() => {
    if (composing) return
    const timer = window.setTimeout(() => setTerm(needle), 200)
    return () => window.clearTimeout(timer)
  }, [composing, needle])

  function include(rows: RecordRef[]) {
    setBatch(previous => [...new Map([...previous, ...rows].map(row => [row.id, row])).values()])
  }
  function toggle(source: TranscriptMatch) {
    setQuotes(chosen.some(row => row.id === source.id) ? chosen.filter(row => row.id !== source.id) : [...chosen, source])
  }
  function stateOf(row: RecordRef) {
    if (!hasText(row)) return t('status.' + row.status)
    return row.status === 'failed' || row.status === 'analyzing' ? c.partial : c.available
  }
  const hasResults = !composing && !!term && needle === term && !!ids.length
  const en = i18n.resolvedLanguage === 'en'
  return <div className="case-page verification">
    <header className="wb-page-header">
      <Link className="wb-back" to={folder ? casePath(folder.id) + (caseSearch.size ? '?' + caseSearch : '') : '/desk'}><ArrowLeft size={16}/>
        {folder ? t('desk.returnNamed', { name: folder.title }) : t('desk.returnDesk')}</Link>
      <div className="wb-title-row"><h1>{t('desk.verify')}</h1>
        <select className="verify-folder" value={folder?.id ?? ''} aria-label={c.scope} onChange={event => {
          setParams({ ...(event.target.value && { case: event.target.value }), ...(needle && { q: needle }) })
        }}>
          <option value="">{msg(en, 'WorkspacePage.allMeetings')}</option>
          {folder && !cases.data?.some(row => row.id === folder.id) && <option value={folder.id}>{folder.title}</option>}
          {cases.data?.map(row => <option key={row.id} value={row.id}>{row.title}</option>)}
        </select>
      </div>
    </header>
    {ids.length > 0 && <div className="wb-search"><Search size={19} aria-hidden="true"/>
      <input type="search" ref={searchBox} aria-label={c.search} placeholder={folder ? c.caseHint : c.hint} maxLength={200} aria-description={c.enter}
        onKeyDown={event => {
          if (event.key !== 'Enter' || composing || event.nativeEvent.isComposing || !needle) return
          event.preventDefault()
          const link = document.querySelector<HTMLAnchorElement>('.verify-results blockquote footer a')
          if (link) link.focus()
          else jumpToMatch.current = true
        }}
        onBlur={() => { jumpToMatch.current = false }}
        value={input} onChange={event => { jumpToMatch.current = false; setInput(event.target.value) }} onCompositionStart={() => setComposing(true)}
        onCompositionEnd={event => { setInput(event.currentTarget.value); setComposing(false) }}/>
      {input && <button type="button" aria-label={t('workspace.clearSearch')} onClick={() => { setInput(''); searchBox.current?.focus() }}><X size={18}/></button>}
    </div>}
    <section className="verify-scope" data-empty={!ids.length} aria-label={c.scope}>
      {ids.length > 0 && <details className="verify-batch">
        <summary><span className="verify-scope-label">{c.scope} · </span>{c.files(ids.length)}{pending.length > 0 && ' · ' + c.notReady(pending.length)}
          {excluded.length > 0 && (msg(en, 'WorkspacePage.excluded', { length: excluded.length }))}</summary>
        <p className="case-muted">{folder && c.fromCase} {c.selectHint} {inUse.size > 0 && c.inUse}</p>
        <ul>{records.map(row => <li key={row.id}>
          <div><Link to={'/meetings/' + encodeURIComponent(row.id) + (folder ? '?' + new URLSearchParams({ case: folder.id }) : '')} target="_blank" rel="noreferrer">{row.title}</Link> · {stateOf(row)}
            {row.speaker_mode === 'written' && <RecordLinks id={row.id}/>}
          </div>
          <button className="wb-icon-button" aria-label={c.remove + ' ' + row.title} disabled={inUse.has(row.id)}
            onClick={() => setBatch(batch.filter(item => item.id !== row.id))}><X size={17}/></button>
        </li>)}</ul>
        <button className="wb-text-button" disabled={!!inUse.size} onClick={() => setBatch([])}>{c.clear}</button>
        {!folder && <Link to={filingPath(ids)} target="_blank" rel="noreferrer" className="wb-text-button">
          <FolderInput size={16}/>{c.file}</Link>}
      </details>}
      <button type="button" className="wb-text-button" aria-expanded={intake} aria-controls="verify-intake" onClick={() => setIntake(!intake)}>{c.add}</button>
      {excluded.length > 0 && <button type="button" className="wb-text-button" onClick={()=>include(excluded)}>
        {msg(en, 'WorkspacePage.restoreFullScope')}</button>}
      {folder && additions.length > 0 && <button className="wb-text-button" onClick={() => setFiling({ id: additions[0].id, folder, options: additions })}>
        <FolderInput size={16}/>{c.file} · {additions.length}</button>}
    </section>
    <div id="verify-intake">
      <div className="verify-scope" hidden={!intake}>
        <details className="verify-chooser">
          <summary><span>{c.records}</span>{!ids.length && !!available.length && <small>{c.files(available.length)}</small>}</summary>
          <input aria-label={c.filter} placeholder={c.filter} value={filter} onChange={event => setFilter(event.target.value)}/>
          {!available.length && <p className="case-muted">{c.noRecords}</p>}
          <ul>{available.map(row => <li key={row.id}><button className="wb-text-button" onClick={() => include([row])}>
            <span>{row.title}</span><small>{stateOf(row)}</small>
          </button></li>)}</ul>
        </details>
        <button type="button" className="wb-text-button" aria-haspopup="dialog" title={c.mediaHelp}
          onClick={() => openUpload(folder && { id: folder.id, title: folder.title })}>{c.media}</button>
      </div>
      <WorkspaceIntake recordCount={ids.length}
        collapsed={!intake} onComplete={() => setIntake(false)}
        catalog={library.filter(row => row.speaker_mode === 'written')}
        onImported={rows => {
          include(rows.map(row => ({ ...row, status: 'ready', speaker_mode: 'written' })))
          requestAnimationFrame(() => searchBox.current?.focus())
        }}/>
    </div>
    {chosen.length > 0 && <details className="verify-batch"><summary>{msg(en, 'WorkspacePage.selectedQuotes')} · {chosen.length}</summary>
      <button type="button" className="wb-text-button" onClick={()=>setQuotes([])}>{msg(en, 'WorkspacePage.clearSelectedQuotes')}</button>
      {chosen.map(row => <p key={row.id}>{row.text} <button className="wb-text-button" onClick={() => toggle(row)}>{c.chosen}</button></p>)}
    </details>}
    {draftsEnabled() && <DraftAssistant question={caseTerm} defaultOpen={params.get('ai') === '1'}
      caseId={folder?.id} meetingIds={chosen.length ? [...inUse] : ids} segmentIds={chosen.map(row => row.id)}
      scopeLabel={chosen.length ? (msg(en, 'WorkspacePage.selectedQuotesOnly')) : (folder ? folder.title + ' · ' : '') + c.files(ids.length)}/>}
    {hasResults && <WorkspaceResults c={c} records={records} term={term} chosen={chosen} onToggle={draftsEnabled() ? toggle : undefined}
      caseId={folder?.id} onReady={link => {
        if (jumpToMatch.current) link?.focus()
        jumpToMatch.current = false
      }}/>}
    {filing && <FileInCase filing={filing} close={() => setFiling(undefined)}/>}
  </div>
}

export default function WorkspacePage() {
  const { t } = useTranslation()
  const [params] = useSearchParams()
  const id = params.get('case') ?? ''
  const meetings = useQuery({ queryKey: ['meetings'], queryFn: api.meetings })
  const result = useQuery({ queryKey: ['case', id], queryFn: ({ signal }) => caseFolders.detail(id, signal), enabled: !!id })
  if (id && !result.data) return result.isPending ? <p role="status">{t('desk.loading')}</p> : <p role="alert">{t('desk.loadError')}{' '}
    <button className="wb-text-button" onClick={() => void result.refetch()}>{t('desk.retry')}</button> <Link to="/desk">{t('desk.returnDesk')}</Link></p>
  if (!meetings.data) return meetings.isPending ? <p role="status">{t('desk.loading')}</p> : <p role="alert">{t('desk.loadError')}{' '}
    <button className="wb-text-button" onClick={() => void meetings.refetch()}>{t('desk.retry')}</button></p>
  return <SearchRecords key={id} folder={id ? result.data : undefined} library={meetings.data}/>
}
