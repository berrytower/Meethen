import { msg } from '../messages'
import { useEffect, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Plus, Search, X } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Link, useSearchParams } from 'react-router-dom'
import { caseFolders } from '../caseFolders'
import { CaseList } from '../components/CaseLists'
import { DeskSearchResults } from '../components/DeskSearchResults'
import { TranscriptSearchResults } from '../components/TranscriptSearchResults'
import '../workspace-pages.css'
import './desk.css'

export default function DeskPage() {
  const { t, i18n } = useTranslation()
  const [params, setParams] = useSearchParams()
  const query = params.get('q') ?? ''
  const quotes = params.get('scope') === 'transcript'
  const [composition, setComposition] = useState<string | null>(null)
  const [workQuery, setWorkQuery] = useState(query.trim())
  const en = i18n.resolvedLanguage === 'en'
  useEffect(() => {
    const timer = window.setTimeout(() => setWorkQuery(query.trim()), 180)
    return () => clearTimeout(timer)
  }, [query])
  const cases = useQuery({ queryKey: ['cases'], queryFn: ({ signal }) => caseFolders.list(signal) })
  const search = useRef<HTMLInputElement>(null)
  const needle = query.trim()
  function updateSearch(value: string, inQuotes = quotes) {
    const next = new URLSearchParams()
    if (value) next.set('q', value)
    else next.set('view', 'work')
    if (inQuotes) next.set('scope', 'transcript')
    setParams(next, { replace: true, preventScrollReset: true })
  }

  return <div className="case-page desk-page">
    <header className="wb-page-header"><div className="wb-title-row">
      <h1>{t('desk.tools')}</h1>
      <Link className="wb-secondary" to="/cases/new"><Plus size={16} aria-hidden="true"/>{t('desk.create')}</Link>
    </div></header>
    <div className="case-search wb-search">
      <select aria-label={t('workspace.searchScope')} value={quotes ? 'transcript' : 'work'} onChange={event => {
        updateSearch(composition ?? query, event.target.value === 'transcript')
        setComposition(null)
        search.current?.focus()
      }}>
        <option value="work">{msg(en, 'DeskPage.foldersChapters')}</option>
        <option value="transcript">{msg(en, 'DeskPage.quotes')}</option>
      </select>
      <Search size={18} aria-hidden="true"/>
      <input type="search" ref={search} aria-label={t(quotes ? 'workspace.searchSpokenWords' : 'deskSearch.label')}
        placeholder={quotes ? t('workspace.quoteSearchPlaceholder') : t('desk.searchHint')} maxLength={200}
        value={composition ?? query}
        onCompositionStart={event => setComposition(event.currentTarget.value)}
        onCompositionEnd={event => { setComposition(null); updateSearch(event.currentTarget.value) }}
        onChange={event => { if (composition === null) updateSearch(event.target.value); else setComposition(event.target.value) }}/>
      {query && <button type="button" aria-label={t('workspace.clearSearch')} onClick={() => {
        setComposition(null)
        updateSearch('')
        search.current?.focus()
      }}><X size={18}/></button>}
    </div>
    {needle ? (composition !== null ? null : quotes
      ? <TranscriptSearchResults query={needle}/>
      : workQuery === needle ? <DeskSearchResults query={needle}/> : <p role="status">{t('desk.loading')}</p>) : <>
    <section className="case-section" aria-label={t('desk.cases')}>
        {cases.isPending && <p role="status">{t('desk.loading')}</p>}
        {cases.isError && <p role="alert">{t('desk.loadError')} <button className="wb-text-button" onClick={() => void cases.refetch()}>{t('desk.retry')}</button></p>}
        {cases.data && (cases.data.length ? <CaseList cases={cases.data}/> : <p className="case-muted">{t('desk.emptyCases')}</p>)}
    </section>
    </>}
  </div>
}
