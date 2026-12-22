import { msg } from '../messages'
import { copyKey } from '../languages'
import { useQuery } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import { ArrowLeft, ArrowRight, ChevronDown, ClipboardList, Pencil, Plus, Search, Sparkles, X } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Link, useLocation, useParams, useSearchParams } from 'react-router-dom'
import { ApiError } from '../api'
import { caseFolders, casePath } from '../caseFolders'
import { intakeCopy } from '../locales/caseIntake'
import { useUpload } from '../components/upload-context'
import { WrittenPassageText } from '../components/WrittenPassageText'
import { TranscriptSearchResults } from '../components/TranscriptSearchResults'
import { DeskSearchResults } from '../components/DeskSearchResults'
import '../workspace-pages.css'
import { draftsEnabled } from '../draftMode'
import { followupCopy } from '../locales/followups'
import './case-overview.css'

function CaseNote({ text, origin }: { text: string; origin: { id: string; title: string; search: string } }) {
  const { t, i18n } = useTranslation()
  const en = i18n.resolvedLanguage === 'en'
  const [expanded, setExpanded] = useState(false)
  const long = text.length > 200 || text.split('\n').length > 5
  return <section className="case-summary-note" aria-labelledby="case-note-title">
    <div className="case-note-heading">
      <h2 id="case-note-title">{t('desk.note')}</h2>
      {long && <button type="button" className="wb-text-button" aria-expanded={expanded} aria-controls="case-note-body"
        onClick={() => setExpanded(!expanded)}>
        {expanded ? (msg(en, 'CasePage.collapse')) : (msg(en, 'CasePage.readFullNote'))}<ChevronDown size={16} aria-hidden="true"/>
      </button>}
    </div>
    <div id="case-note-body">
      {long && !expanded
        ? <p className="case-note case-note-preview">{text.replace(/\[([^\]\n]+)\]\([^)]+\)/g, '$1')}</p>
        : <WrittenPassageText text={text} className="case-note" workspaceLinks={origin}/>}
    </div>
  </section>
}

function CaseSearch({ id, title, meetings }: { id: string; title: string; meetings: string[] }) {
  const { t } = useTranslation()
  const [params, setParams] = useSearchParams()
  const query = params.get('q') ?? ''
  // Shared links from the original, passages-only case search contain just ?q=.
  const scope = params.get('scope') ?? (query ? 'transcript' : 'work')
  const quotes = scope === 'transcript'
  const [composition, setComposition] = useState<string | null>(null)
  const [settled, setSettled] = useState(query.trim())
  const field = useRef<HTMLInputElement>(null)
  const needle = query.trim()
  useEffect(() => {
    const timer = window.setTimeout(() => setSettled(needle), 180)
    return () => clearTimeout(timer)
  }, [needle])
  function update(value: string, nextScope = quotes ? 'transcript' : 'work') {
    const next = new URLSearchParams(params)
    if (value) next.set('q', value)
    else next.delete('q')
    if (value || nextScope === 'transcript') next.set('scope', nextScope)
    else next.delete('scope')
    setParams(next, { replace: true, preventScrollReset: true })
  }
  function changeScope(nextScope: string) {
    update(composition ?? query, nextScope)
    setComposition(null)
  }
  return <section className="case-section case-search-panel" aria-label={t('desk.caseSearch')}>
    <div className="case-search-bar">
      <div className="wb-search-scopes" role="group" aria-label={t('workspace.searchScope')}>
        <button type="button" aria-pressed={!quotes} onClick={() => changeScope('work')}>{t('desk.caseWorkScope')}</button>
        <button type="button" aria-pressed={quotes} onClick={() => changeScope('transcript')}>{t('desk.caseQuotesScope')}</button>
      </div>
      <div className="wb-search"><Search size={19} aria-hidden="true"/>
        <input ref={field} type="search" aria-label={t('desk.caseSearch')} placeholder={t(quotes ? 'desk.quoteHint' : 'desk.caseWorkHint')}
          maxLength={200} value={composition ?? query}
          onCompositionStart={event => setComposition(event.currentTarget.value)}
          onCompositionEnd={event => { setComposition(null); update(event.currentTarget.value) }}
          onChange={event => { if (composition === null) update(event.target.value); else setComposition(event.target.value) }}/>
        {query && <button type="button" aria-label={t('workspace.clearSearch')} onClick={() => { setComposition(null); update(''); field.current?.focus() }}><X size={18}/></button>}
      </div>
    </div>
    {composition === null && needle && (quotes
      ? <TranscriptSearchResults query={needle} caseId={id} caseTitle={title} caseMeetings={meetings} searchWork={() => changeScope('work')}/>
      : settled === needle ? <DeskSearchResults query={needle} origin={{ id, title, search: params.toString() }} searchPassages={() => changeScope('transcript')}/>
        : <p role="status">{t('desk.loading')}</p>)}
  </section>
}

export default function CasePage() {
  const { id = '' } = useParams()
  const { t, i18n } = useTranslation()
  const receipt = useLocation().state?.filing
  const { openUpload } = useUpload()
  const [params] = useSearchParams()
  const query = params.get('q') ?? ''
  const result = useQuery({ queryKey: ['case', id], queryFn: ({ signal }) => caseFolders.detail(id, signal), staleTime: 0 })
  const folder = result.data
  const back = <Link className="wb-back" to="/desk?view=work"><ArrowLeft size={17}/>{t('desk.cases')}</Link>
  if (result.isPending) return <p role="status">{t('desk.loading')}</p>
  if (!folder) return <div>{back}<p role="alert">{t(result.error instanceof ApiError && result.error.status === 404 ? 'desk.missing' : 'desk.loadError')}</p>
    <button className="wb-secondary" onClick={() => void result.refetch()}>{t('desk.retry')}</button></div>
  const origin = { id, title: folder.title, search: params.toString() }
  const workspace = new URLSearchParams({ case: id })
  if (query.trim()) workspace.set('q', query.trim())
  if (params.get('scope') === 'transcript' || (query.trim() && params.get('scope') === 'work')) {
    workspace.set('scope', params.get('scope')!)
  }
  const en = i18n.resolvedLanguage === 'en'
  return <div className="case-page case-overview">
    <header className="wb-page-header">
      <div className="case-breadcrumb">{back}
        <Link to={casePath(id) + '/edit'}><Pencil size={15} aria-hidden="true"/>{t('desk.edit')}</Link>
      </div>
      <h1>{folder.title}</h1>
    </header>
    {receipt?.id === id && Number.isInteger(receipt.count) && <p role="status">
      {(intakeCopy[copyKey()]).result(receipt.count)}</p>}
    {!query.trim() && folder.return_note && <CaseNote key={'case-' + id} text={folder.return_note} origin={origin}/>}
    <nav className="case-actions" aria-label={msg(en, 'CasePage.caseTools')}>
      <Link to={'/workspace?' + workspace}><Search size={16} aria-hidden="true"/>{t('desk.verify')}</Link>
      <Link to={'/followups?' + new URLSearchParams({ case: id })}><ClipboardList size={16} aria-hidden="true"/>{followupCopy[copyKey(en)].title}</Link>
      {draftsEnabled() && <Link to={'/workspace?' + workspace + '&ai=1'}>
        <Sparkles size={16} aria-hidden="true"/>{msg(en, 'CasePage.askAIAboutThisCase')}
      </Link>}
    </nav>
    <CaseSearch key={id} id={id} title={folder.title} meetings={folder.meetings.map(meeting => meeting.id)}/>
    <div hidden={!!query.trim()}>
        <section className="case-section" aria-labelledby="case-meetings"><header className="case-section-heading">
          <h2 id="case-meetings">{t('desk.meetings')}</h2>
          <button className="wb-text-button" aria-haspopup="dialog" onClick={() => openUpload({ id, title: folder.title })}><Plus size={16} aria-hidden="true"/>{t('intake.addToCase')}</button>
        </header>
          {folder.meetings.length ? <ul className="case-list">{folder.meetings.map(meeting =>
            <li key={meeting.id}><Link className="case-row" state={{ caseReturn: origin }} to={'/meetings/' + encodeURIComponent(meeting.id) + '?' + new URLSearchParams({ case: origin.id })}>
              <strong>{meeting.title}</strong><small>{t(meeting.media_available === undefined ? 'desk.audioUnknown' : meeting.media_available ? 'desk.media' : 'desk.noMedia')}</small><ArrowRight size={17}/>
            </Link></li>
          )}</ul> : <p className="case-muted">{t('desk.noMeetings')}</p>}
        </section>
    </div>
  </div>
}
