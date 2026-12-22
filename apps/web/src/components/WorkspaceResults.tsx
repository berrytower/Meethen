import { useInfiniteQuery } from '@tanstack/react-query'
import { Check, Plus } from 'lucide-react'
import { useEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { meetingDate } from '../meetingDate'
import { passagePath } from '../readingPlace'
import { request } from '../api'
import type { VerificationCopy } from '../locales/verification'
import type { TranscriptMatch } from '../types'
import { CopyPassage } from './CopyPassage'
import { PassageTasks } from './SourceTaskButton'
import { PassageLink } from './PassageLink'
import { sourcePosition } from './mediaTime'
import { SearchReference } from './SearchReference'

interface SearchPage {
  items: { hit: TranscriptMatch; following: TranscriptMatch | null; continuation?: TranscriptMatch | null; meeting_date: string | null }[]
  has_more: boolean
}

export function WorkspaceResults({ c, records, term, chosen, onToggle, onReady, caseId }: {
  c: VerificationCopy; records: { id: string; title: string }[]; term: string; chosen: TranscriptMatch[]
  onToggle?: (source: TranscriptMatch) => void
  onReady: (first: HTMLAnchorElement | null) => void
  caseId?: string
}) {
  const { t, i18n } = useTranslation()
  const ids = records.map(row => row.id)
  const results = useInfiniteQuery({
    queryKey: ['workspace-search', caseId, ids, term],
    initialPageParam: 0,
    queryFn: ({ pageParam, signal }) => request<SearchPage>('/workspace/search', {
      method: 'POST', signal, headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ case_id: caseId, meeting_ids: ids, q: term, offset: pageParam }),
    }),
    getNextPageParam: (last, _, offset) => last.has_more ? offset + last.items.length : undefined,
  })
  const hits = results.data?.pages.flatMap(page => page.items)
  const root = useRef<HTMLDivElement>(null)
  useEffect(() => {
    // Highlight literal occurrences without altering the text users quote or copy.
    if (!root.current || !globalThis.CSS?.highlights || !globalThis.Highlight) return
    const pattern = term.replace(/[.*+?^$()|{}[\]\\]/g, '\\$&').replace(/[台臺]/g, '[台臺]')
    const matcher = new RegExp(pattern, 'giu')
    const painted = new Highlight()
    for (const paragraph of root.current.querySelectorAll('blockquote > p')) {
      const node = paragraph.firstChild
      if (!(node instanceof Text)) continue
      let count = 0
      for (const match of node.data.matchAll(matcher)) {
        const range = new Range()
        range.setStart(node, match.index)
        range.setEnd(node, match.index + match[0].length)
        painted.add(range)
        if (++count === 12) break
      }
    }
    CSS.highlights.set('workspace-term', painted)
    return () => { CSS.highlights.delete('workspace-term') }
  }, [results.data, term])
  useEffect(() => {
    if (!results.isPending) onReady(root.current?.querySelector<HTMLAnchorElement>('blockquote footer a') ?? null)
  }, [onReady, results.isPending])
  const matched = new Map(hits?.map(row => [row.hit.id, row.hit]))
  const shown = new Set<string>()
  function passage(source: TranscriptMatch, offset: number) {
    if (shown.has(source.id)) return null
    shown.add(source.id)
    const match = matched.get(source.id)
    const next = !match
    const active = chosen.some(row => row.id === source.id)
    const url = passagePath(source, caseId)
    return <blockquote className={next ? 'verify-following' : ''} key={source.id}>
      <SearchReference value={match?.reference}/>
      <div className="case-muted">{[next ? (offset === 1 ? c.next : c.continuation) : match.reference ? c.original : c.hit, source.speaker, sourcePosition(source)].filter(Boolean).join(' · ')}</div>
      <p>{source.text}</p>
      <footer className="case-tools">
        {onToggle && <button className="wb-text-button" aria-pressed={active} disabled={!active && chosen.length >= 12} onClick={() => onToggle(source)}>
          {active ? <Check size={16}/> : <Plus size={16}/>}{active ? c.chosen : c.choose}
        </button>}
        <PassageLink to={url} newTabLabel={c.newTab}>{c.open}</PassageLink>
        <CopyPassage meetingTitle={source.meeting_title} recordDate={meetingDate(source.meeting_created_at, source.meeting_date).toLocaleDateString(i18n.language)}
          text={source.text} speaker={source.speaker || t('meeting.unknownSpeaker')} time={sourcePosition(source)}
          sourceUrl={source.source_url} attribution={source.attribution}/>
        <PassageTasks source={source} caseId={caseId} records={records}/>
      </footer>
    </blockquote>
  }
  if (results.isPending) return <p role="status">{t('desk.loading')}</p>
  return <div className="verify-results" ref={root}>
    {results.isError && <p role="alert">{t('desk.loadError')}{' '}
      <button className="wb-text-button" onClick={() => void (results.isFetchNextPageError ? results.fetchNextPage() : results.refetch())}>{t('desk.retry')}</button></p>}
    {hits && <section><h2>{c.original}</h2>
      {hits.length > 0 ? <p className="case-muted">{c.caution}</p> : <p role="status">{c.noHits}</p>}
      {chosen.length === 12 && <p role="status">{c.maxQuotes}</p>}
      {hits.map(({ hit, following, continuation, meeting_date }) => {
        const parts = [hit, following, continuation].map((part, offset) => part && passage({ ...part, meeting_date }, offset))
        return parts.some(Boolean) && <article key={hit.id}>
          <h3>{hit.meeting_title}{(!meeting_date || !hit.meeting_title.includes(meeting_date)) && <small> · {meeting_date || c.unknown}</small>}</h3>
          {parts}
        </article>
      })}
      {results.hasNextPage && !results.isFetchNextPageError && <button className="wb-secondary" disabled={results.isFetchingNextPage}
        onClick={() => void results.fetchNextPage()}>{t('workspace.moreTranscriptMatches')}</button>}
    </section>}
  </div>
}
