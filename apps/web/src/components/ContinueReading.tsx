import { msg } from '../messages'
import { useEffect, useSyncExternalStore } from 'react'
import { useQuery } from '@tanstack/react-query'
import { ArrowRight, BookOpen, Headphones } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router-dom'
import { api, ApiError } from '../api'
import { chapterPath } from '../listeningChapters'
import { minutesPlacePath, readingPlace, setReadingPlace, subscribeReadingPlace, temporaryReadingPlace } from '../readingPlace'
import { passagePath } from '../readingPlace'
import { formatTimestamp } from './mediaTime'
import './continue-reading.css'

export function ContinueReading() {
  const { i18n } = useTranslation()
  const en = i18n.resolvedLanguage === 'en'
  const place = useSyncExternalStore(subscribeReadingPlace, readingPlace)
  const meetingId = place?.meetingId ?? ''
  const segmentId = place?.kind === 'passage' ? place.segmentId : null
  const minutes = place?.kind === 'minutes'
  const library = useQuery({ queryKey: ['meetings'], queryFn: api.meetings, enabled: false })
  const entry = minutes ? library.data?.find(m => m.id === meetingId) : null
  const source = useQuery({
    queryKey: ['reading-position', meetingId, segmentId],
    queryFn: ({ signal }) => api.readingPosition(meetingId, segmentId, signal),
    enabled: !!place && !minutes, retry: false, staleTime: 0,
  })
  const title = minutes ? entry?.title : source.data?.title
  const removed = !minutes && source.error instanceof ApiError && source.error.status === 404
  useEffect(() => {
    if (place && removed && !source.isFetching && readingPlace() === place) setReadingPlace(null)
  }, [place, removed, source.isFetching])
  if (!place || !title || removed || (minutes && entry?.minutes_revision !== place.revision)) return null
  const audio = place.kind === 'audio'
  const action = audio ? (msg(en, 'ContinueReading.continueListening')) : (msg(en, 'ContinueReading.continueReading'))
  const position = minutes ? (msg(en, 'ContinueReading.minutesRevision', { revision: place.revision }))
    : audio ? formatTimestamp(place.ms) : source.data?.locator || (source.data?.start_ms != null
      ? formatTimestamp(source.data.start_ms) : msg(en, 'ContinueReading.passage', { number: place.number }))
  const href = minutes ? minutesPlacePath(place)
    : audio ? chapterPath(meetingId, place.ms) : passagePath({ meeting_id: meetingId, id: place.segmentId })
  const Icon = audio ? Headphones : BookOpen
  const scope = temporaryReadingPlace() ? (msg(en, 'ContinueReading.thisTab')) : (msg(en, 'ContinueReading.thisBrowser'))
  return <section className="continue-reading" aria-label={action}>
    <Link to={href} className="continue-reading-link">
      <Icon size={19} aria-hidden="true"/>
      <span><strong>{action} <ArrowRight size={15} aria-hidden="true"/><small>{scope}</small></strong>
        <span>{title} · {position}</span></span>
    </Link>
    <button type="button" className="wb-text-button" onClick={() => {
      if (readingPlace() === place) setReadingPlace(null)
    }}>{msg(en, 'ContinueReading.clearPosition')}</button>
  </section>
}
