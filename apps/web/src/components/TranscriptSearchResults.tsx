import { meetingDate } from '../meetingDate'
import { useInfiniteQuery } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Link, useLocation } from 'react-router-dom'
import { passagePath } from '../readingPlace'
import { api } from '../api'
import { PassageContext } from './PassageContext'
import { CopyPassage } from './CopyPassage'
import { PassageTasks } from './SourceTaskButton'
import { sourcePosition } from './mediaTime'
import { SearchReference } from './SearchReference'

export function TranscriptSearchResults({ query, mediaOnly = false, caseId, caseTitle, caseMeetings, searchWork }: {
  query: string; mediaOnly?: boolean; caseId?: string; caseTitle?: string; caseMeetings?: string[]; searchWork?: () => void
}) {
  const { t, i18n } = useTranslation()
  const location = useLocation()
  const tooLong = [...query].length > 200
  const [settledQuery, setSettledQuery] = useState('')
  useEffect(() => {
    const timer = window.setTimeout(() => setSettledQuery(query), 200)
    return () => window.clearTimeout(timer)
  }, [query])
  const results = useInfiniteQuery({
    queryKey: ['transcript-search', query, mediaOnly, caseId, caseMeetings],
    enabled: !tooLong && query === settledQuery,
    queryFn: ({ pageParam, signal }) => caseId
      ? api.searchTranscript(query, pageParam, signal, mediaOnly, caseId)
      : api.searchTranscript(query, pageParam, signal, mediaOnly),
    initialPageParam: 0,
    getNextPageParam: (last, _, offset) => last.has_more ? offset + last.items.length : undefined,
  })
  const matches = results.data?.pages.flatMap(page => page.items) ?? []
  const formatDate = new Intl.DateTimeFormat(i18n.resolvedLanguage, { dateStyle: 'long' })

  if (tooLong) return <p className="wb-page-state" role="status">{t('workspace.shortenQuoteQuery')}</p>
  if (results.isPending) return <p className="wb-page-state" role="status">{t('workspace.searchingTranscript')}</p>
  if (results.isError && !results.data) return <div className="wb-page-state" role="alert">
    <p>{t('workspace.searchTranscriptFailed')}</p>
    <button type="button" className="wb-secondary" onClick={() => void results.refetch()}>{t('workspace.retry')}</button>
  </div>
  if (!matches.length && searchWork) return <div>
    <p role="status" className="case-muted">{t('desk.noCaseQuoteMatches', { query })}</p>
    <button type="button" className="wb-text-button" onClick={searchWork}>{t('desk.tryCaseWork')}</button>
  </div>
  if (!matches.length) return <div className="wb-empty" role="status">
    <h2>{t('workspace.noTranscriptMatches')}</h2><p>{t('workspace.trySpokenWord')}</p>
  </div>
  return <section className="wb-transcript-results" aria-label={t('workspace.transcriptMatches')}>
    <p className="wb-results-order">{t('workspace.quoteOrder')}</p>
    <ul>{matches.map(match => {
      const recordDate = formatDate.format(meetingDate(match.meeting_created_at, match.meeting_date))
      const speaker = match.speaker || t('meeting.unknownSpeaker')
      const time = sourcePosition(match)
      return <li key={match.id}>
        <Link to={passagePath(match, caseId)}
          state={caseId ? { caseReturn: { id: caseId, title: caseTitle, search: location.search } } : { searchReturn: location.pathname + location.search }}>
          <span className="wb-quote-origin">{recordDate} · {match.meeting_title}</span>
          <SearchReference value={match.reference}/>
          <span className="wb-quote-text">{match.text}</span>
          <span className="wb-quote-speaker">{speaker} · {time}</span>
        </Link>
        <div className="wb-passage-actions"><CopyPassage text={match.text} meetingTitle={match.meeting_title} recordDate={recordDate} speaker={speaker} time={time} sourceUrl={match.source_url} attribution={match.attribution}/>
          <PassageTasks source={match} caseId={caseId}/>
        </div>
        <PassageContext source={match} actions={row => <div className="wb-passage-actions"><CopyPassage text={row.text} meetingTitle={row.meeting_title} recordDate={recordDate} speaker={row.speaker || t('meeting.unknownSpeaker')} time={sourcePosition(row)} sourceUrl={row.source_url} attribution={row.attribution}/><PassageTasks source={row} caseId={caseId}/></div>}/>
      </li>
    })}</ul>
    {results.isFetchNextPageError && <p role="alert">{t('workspace.searchTranscriptFailed')}</p>}
    {results.hasNextPage && <button type="button" className="wb-secondary" disabled={results.isFetchingNextPage}
      onClick={() => void results.fetchNextPage()}>{t(results.isFetchingNextPage ? 'workspace.searchingTranscript' : 'workspace.moreTranscriptMatches')}</button>}
  </section>
}
