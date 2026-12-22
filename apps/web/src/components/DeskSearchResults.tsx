import { useEffect, useMemo } from 'react'
import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query'
import { ArrowRight, Search } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router-dom'
import { request } from '../api'
import { chapterPath } from '../listeningChapters'

type Kind = 'case' | 'chapter'
type Match = { kind: Kind; id: string; parent_id: string; title: string; parent_title: string; excerpt: string; matched_term?: string }
type Page = { items: Match[]; has_more: boolean }

function destination(hit: Match, caseId?: string) {
  const id = encodeURIComponent(hit.id)
  switch (hit.kind) {
    case 'case': return '/cases/' + id
    case 'chapter': return chapterPath(hit.parent_id, Number(hit.id), caseId)
  }
}

function Highlight({ text, query }: { text: string; query: string }) {
  const at = text.toLowerCase().indexOf(query.toLowerCase())
  if (at < 0) return <>{text}</>
  const end = at + query.length
  return <>{text.slice(0, at)}<mark>{text.slice(at, end)}</mark>{text.slice(end)}</>
}

type CaseSearch = { id: string; title: string; search: string }

export function DeskSearchResults({ query, origin, searchPassages, newTab = false }: {
  query: string; origin?: CaseSearch; searchPassages?: () => void; newTab?: boolean
}) {
  const { t } = useTranslation()
  const target = newTab ? { target: '_blank', rel: 'noopener noreferrer' } : {}
  const client = useQueryClient()
  // Resetting a quick search must not clear the workbench's own results underneath it.
  const queryKey = useMemo(() => newTab
    ? ['desk-search', query, origin?.id, 'quick']
    : ['desk-search', query, origin?.id], [newTab, query, origin?.id])
  const results = useInfiniteQuery({
    ...(newTab && { retry: false, refetchOnWindowFocus: false, refetchOnReconnect: true, networkMode: 'always' as const, gcTime: 0 }),
    queryKey,
    staleTime: 0,
    initialPageParam: 0,
    queryFn: ({ pageParam, signal }) => {
      const params = new URLSearchParams({ q: query, offset: String(pageParam) })
      if (origin) params.set('case_id', origin.id)
      return request<Page>('/search/places?' + params, { signal })
    },
    getNextPageParam: (last, _, offset) => last.has_more ? offset + last.items.length : undefined,
  })
  useEffect(() => {
    if (!newTab) return
    // A normal refetch can join an in-flight first page or append. Reset cancels both
    // and clears every old link before fetching offset zero again.
    const restart = () => { void client.resetQueries({ queryKey, exact: true }) }
    let lostFocus = false
    const blur = () => { lostFocus = !document.hidden }
    const visibility = () => {
      lostFocus = false
      if (!document.hidden) restart()
    }
    const focus = () => {
      if (lostFocus && !document.hidden) restart()
      lostFocus = false
    }
    window.addEventListener('blur', blur)
    window.addEventListener('visibilitychange', visibility)
    window.addEventListener('focus', focus)
    return () => {
      window.removeEventListener('blur', blur)
      window.removeEventListener('visibilitychange', visibility)
      window.removeEventListener('focus', focus)
    }
  }, [newTab, client, queryKey])
  // A full refresh can invalidate every destination. Appending a page leaves the verified pages usable.
  const refreshing = newTab && results.fetchStatus !== 'idle' && !results.isFetchingNextPage
  const hideCached = refreshing || (newTab && results.isError && !results.isFetchNextPageError)
  const rows = hideCached ? undefined : results.data?.pages.flatMap(page => page.items)
  const transcript = '/meetings?' + new URLSearchParams({ scope: 'transcript', q: query })
  return <section className={origin ? 'desk-matches' : 'case-section desk-matches'} aria-label={t('deskSearch.results')}>
    {!origin && <div className="case-section-heading"><h2>{t('deskSearch.results')}</h2>
      <Link {...target} className="wb-text-button" to={transcript} state={{ deskSearchReturn: query }}><Search size={16}/>{t('deskSearch.original')}</Link>
    </div>}
    {(results.isPending || refreshing) && <p role="status">{t('desk.loading')}</p>}
    {results.isError && !refreshing && <p role="alert">{t('desk.loadError')}{' '}
      <button className="wb-text-button" type="button" onClick={() => void (results.isFetchNextPageError ? results.fetchNextPage() : results.refetch())}>{t('desk.retry')}</button></p>}
    {rows?.length === 0 && <div><p role="status" className="case-muted">{t(origin ? 'desk.noCaseWorkMatches' : 'deskSearch.empty', { query })}</p>
      {searchPassages && <button type="button" className="wb-text-button" onClick={searchPassages}>{t('desk.tryCaseQuotes')}</button>}</div>}
    {!!rows?.length && <ul className="case-list">{rows.map(hit => <li key={[hit.kind, hit.parent_id, hit.id].join('/')}>
      <Link {...target} className="case-row" to={destination(hit, origin?.id)} state={origin ? { caseReturn: origin } : { deskSearchReturn: query }}>
        <span><small>{t('deskSearch.' + hit.kind)}{hit.parent_title && ' · ' + hit.parent_title}</small>
          <strong><Highlight text={hit.title} query={hit.title.toLowerCase().includes(query.toLowerCase()) ? query : hit.matched_term ?? query}/></strong>
          {hit.excerpt && <span className="desk-excerpt"><Highlight text={hit.excerpt} query={hit.matched_term ?? query}/></span>}
        </span><ArrowRight size={17} aria-hidden="true"/>
      </Link>
    </li>)}</ul>}
    {!hideCached && results.hasNextPage && !results.isFetchNextPageError && <button type="button" className="wb-text-button"
      disabled={results.isFetchingNextPage} onClick={() => void results.fetchNextPage()}>{t('desk.more')}</button>}
  </section>
}
