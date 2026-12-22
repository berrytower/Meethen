import { useRef, useState, type ReactNode } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ChevronDown, Link2 } from 'lucide-react'
import { Link } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { passagePath } from '../readingPlace'
import { api, meetingQueryKey } from '../api'
import { CopyPassage } from './CopyPassage'
import type { MeetingDetail, ReviewStatus, TranscriptSegment } from '../types'
import { sourcePosition } from './mediaTime'
import '../pages/meeting.css'

interface SourceReview {
  status: ReviewStatus
  onChange: (status: ReviewStatus) => void
  pending?: boolean
  error?: string | null
}

interface SourceDisclosureProps {
  meetingId: string | null
  caseId?: string
  segmentIds: string[]
  review?: SourceReview
  contextText?: string | null
  onSeek?: (segment: TranscriptSegment) => void
  summaryLabel?: string
  sourceHeading?: string
  children?: ReactNode
}

export function SourceDisclosure({ meetingId, caseId, segmentIds, review, contextText, onSeek, summaryLabel, sourceHeading, children }: SourceDisclosureProps) {
  const { t, i18n } = useTranslation()
  const [requested, setRequested] = useState(false)
  const detailsRef = useRef<HTMLDetailsElement>(null)
  const summaryRef = useRef<HTMLElement>(null)
  const client = useQueryClient()
  const meeting = client.getQueryData<MeetingDetail>(meetingQueryKey(meetingId, caseId))
  const full = client.getQueryData(['transcript', meetingId]) !== undefined || (meeting && meeting.transcript_count == null)
  const transcript = useQuery({ queryKey: full ? ['transcript', meetingId] : ['transcript-segments', meetingId, segmentIds],
    queryFn: ({ signal }) => full ? api.transcript(meetingId!) : api.transcriptSegments(meetingId!, segmentIds, signal),
    enabled: requested && Boolean(meetingId) && segmentIds.length > 0, staleTime: 60_000 })
  const sources = segmentIds.map(id => transcript.data?.find(segment => segment.id === id)).filter((segment): segment is TranscriptSegment => Boolean(segment))
  const close = () => {
    if (detailsRef.current) detailsRef.current.open = false
    summaryRef.current?.focus()
  }
  return <details className="wb-source" ref={detailsRef} onToggle={event => { if (event.currentTarget.open) setRequested(true) }}>
    <summary ref={summaryRef}><Link2 size={15}/>{summaryLabel ?? t('meeting.viewSource')}<ChevronDown size={15}/></summary>
    {requested && <div className="wb-source-content">
      {children}
      {sourceHeading && <h4>{sourceHeading}</h4>}
      {contextText && <p className="wb-source-context">{contextText}</p>}
      {!meetingId || segmentIds.length === 0 ? <p>{t('meeting.noSource')}</p> : transcript.isLoading || transcript.isPending ? <p role="status">{t('meeting.loadingSource')}</p> : transcript.isError ? <div className="wb-inline-error" role="alert"><p>{t('meeting.sourceError')}</p><button type="button" onClick={() => void transcript.refetch()}>{t('meeting.retry')}</button></div> : <>
        {sources.map(segment => <blockquote key={segment.id}>
          <header><strong>{segment.speaker?.display_name ?? segment.speaker?.label ?? t('meeting.unknownSpeaker')}</strong>{onSeek ? <button type="button" onClick={() => onSeek(segment)} aria-label={segment.locator || t('meeting.goToTime', { time: sourcePosition(segment) })}>{sourcePosition(segment)}</button> : <Link to={passagePath({ meeting_id: meetingId, id: segment.id }, caseId)}>{sourcePosition(segment)}</Link>}</header>
          <p>{segment.text}</p>
          {meeting && <CopyPassage meetingTitle={meeting.title} recordDate={new Date(meeting.created_at).toLocaleDateString(i18n.language, { dateStyle: 'long' })} text={segment.text} speaker={segment.speaker?.display_name || segment.speaker?.label || t('meeting.unknownSpeaker')}
            time={sourcePosition(segment)} sourceUrl={segment.source_url} attribution={segment.attribution}/>}
        </blockquote>)}
        {sources.length < segmentIds.length && <p className="wb-source-missing">{t('meeting.missingSource', { count: segmentIds.length - sources.length })} <Link to={'/meetings/' + encodeURIComponent(meetingId) + '?' + new URLSearchParams({ tab: 'transcript', ...(caseId && { case: caseId }) })}>{t('meeting.openTranscript')}</Link></p>}
      </>}
      <footer>{review && <div className="wb-optional-review"><span>{t(`meeting.review.${review.status}`)}</span>{review.status === 'draft' ? <><button type="button" disabled={review.pending} onClick={() => review.onChange('confirmed')}>{t('meeting.markReviewed')}</button><button type="button" disabled={review.pending} onClick={() => review.onChange('rejected')}>{t('meeting.exclude')}</button></> : <button type="button" disabled={review.pending} onClick={() => review.onChange('draft')}>{t('meeting.restoreDraft')}</button>}{review.pending && <span role="status">{t('meeting.saving')}</span>}</div>}<button type="button" className="wb-close-source" onClick={close}>{t('meeting.closeSource')}</button></footer>
      {review?.error && <p className="wb-inline-error" role="alert">{review.error}</p>}
    </div>}
  </details>
}
