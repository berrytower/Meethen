import { msg } from '../messages'
import { uiLanguage } from '../languages'
import { meetingDate } from '../meetingDate'
import { useRef } from 'react'
import { useQuery } from '@tanstack/react-query'
import { ChevronRight, Plus, Search, Trash2, X } from 'lucide-react'
import { Link, useLocation, useOutletContext, useSearchParams } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { api } from '../api'
import { listTitle, meetingAction, statusKeys } from '../components/meetingList'
import { MinutesActionLabel } from '../components/BackgroundWork'
import { ResumeMeetingLink } from '../components/ResumeMeetingLink'
import { TranscriptSearchResults } from '../components/TranscriptSearchResults'
import { useUpload } from '../components/upload-context'
import type { RequestMeetingDeletion } from '../components/Layout'
import type { MeetingListItem } from '../types'
import '../workspace-pages.css'

function RecordStatus({ item, en }: { item: MeetingListItem; en: boolean }) {
  const total = item.transcript_count
  const imported = ['written', 'captions'].includes(item.speaker_mode)
  if (total == null && !imported) return null
  const ready = !!item.minutes_revision
  return <span className="wb-record-status">
    {total != null && <span>{total ? (en ? `${total} source passage${total === 1 ? '' : 's'}` : `原文 ${total} 段`) : (msg(en, 'MeetingsPage.noSourceText'))}</span>}
    {ready && <span className="wb-minutes-saved">{msg(en, 'MeetingsPage.savedMinutes')}</span>}
    {!total && !!item.summary?.trim() && <span>{msg(en, 'MeetingsPage.withNotes')}</span>}
  </span>
}

export function MeetingsPage() {
  const { t } = useTranslation()
  const { openUpload } = useUpload()
  const location = useLocation()
  const [params, setParams] = useSearchParams()
  const query = params.get('q') ?? ''
  const quotes = params.get('scope') === 'transcript'
  const mediaOnly = params.get('media') === 'audio'
  const toggleMedia = () => {
    const next = new URLSearchParams(params)
    if (mediaOnly) next.delete('media')
    else next.set('media', 'audio')
    setParams(next, { replace: true, preventScrollReset: true })
  }
  const updateSearch = (value: string, inQuotes: boolean) => {
    const next = new URLSearchParams(params)
    if (value) next.set('q', value)
    else next.delete('q')
    if (inQuotes) next.set('scope', 'transcript')
    else next.delete('scope')
    setParams(next, { replace: true, preventScrollReset: true })
  }
  const requestDeletion = useOutletContext<RequestMeetingDeletion>()
  const search = useRef<HTMLInputElement>(null)
  const meetings = useQuery({ queryKey: ['meetings'], queryFn: api.meetings, refetchInterval: result => result.state.data?.some(item => !['ready', 'failed', 'archived'].includes(item.status)) ? 3000 : false })
  const needle = query.trim().toLocaleLowerCase()
  const filtered = meetings.data?.filter(item => (!mediaOnly || item.media_available) && `${item.title} ${item.summary ?? ''}`.toLocaleLowerCase().includes(needle)) ?? []
  const locale = uiLanguage()
  const returnState = needle || mediaOnly || quotes ? { searchReturn: location.pathname + location.search } : undefined
  const dateLabel = (value: Date) => value.toLocaleDateString(locale, { year: 'numeric', month: 'long', day: 'numeric' })
  const durationLabel = (value: number | null) => value === null ? t('workspace.durationUnknown') : t('workspace.durationValue', { minutes: Math.floor(value / 60000), seconds: Math.floor((value % 60000) / 1000) })
  return <>
    <header className="wb-page-header wb-archive-header"><div className="wb-title-row"><h1>{t('workspace.meetingsTitle')}</h1><button className="wb-primary" aria-haspopup="dialog" onClick={() => openUpload()}><Plus size={18}/>{t('intake.title')}</button></div></header>
    <section className="wb-archive" aria-label={t('workspace.meetingsTitle')}>
      <div className="wb-archive-filters">
        <div role="group" aria-label={t('workspace.searchScope')} className="wb-search-scopes">
          <button type="button" aria-pressed={!quotes} onClick={() => updateSearch(query, false)}>{t('workspace.meetingSearchScope')}</button>
          <button type="button" aria-pressed={quotes} onClick={() => { updateSearch(query, true); search.current?.focus() }}>{t('workspace.quoteSearchScope')}</button>
        </div>
        {(mediaOnly || meetings.data?.some(item => item.media_available)) && <label className="wb-recording-filter">
          <input type="checkbox" checked={mediaOnly} onChange={toggleMedia}/>{t('captions.onlyAudio')}
        </label>}
        <div className="wb-search"><Search size={20} aria-hidden="true"/>
          <input ref={search} aria-label={t(quotes ? 'workspace.searchSpokenWords' : 'workspace.searchMeetings')}
            placeholder={t(quotes ? 'workspace.quoteSearchPlaceholder' : 'workspace.searchMeetingsPlaceholder')}
            value={query} maxLength={quotes ? 200 : undefined} onChange={event => updateSearch(event.target.value, quotes)}/>
          {query && <button type="button" aria-label={t('workspace.clearSearch')} onClick={() => { updateSearch('', quotes); search.current?.focus() }}><X size={18}/></button>}
        </div>
      </div>
      {quotes && !needle && <p className="wb-muted-note">{msg(locale === 'en', 'MeetingsPage.enterAPhraseToFindItIn')}</p>}
      {quotes && needle ? <TranscriptSearchResults query={query.trim()} mediaOnly={mediaOnly}/> : <>
      {meetings.isPending && <div className="wb-page-state" role="status"><p>{t('workspace.loadingMeetings')}</p></div>}
      {meetings.isError && <div className="wb-page-state wb-request-error" role="alert"><h2>{t('workspace.meetingsLoadError')}</h2><p>{t('workspace.connectionRetry')}</p><button className="wb-secondary" onClick={() => void meetings.refetch()} disabled={meetings.isFetching}>{t('workspace.retry')}</button></div>}
      {meetings.data && filtered.length > 0 && <div className="wb-meetings-list">{filtered.map(item => {
        const path = '/meetings/' + encodeURIComponent(item.id)
        const action = meetingAction(item, locale === 'en')
        return <article className="wb-archive-item" key={item.id}>
          <ResumeMeetingLink className="wb-archive-link" meeting={item} title={item.title} state={returnState}>
            <span className="wb-archive-identity"><strong>{listTitle(item)}</strong><span className="wb-archive-meta"><time dateTime={item.meeting_date ?? item.created_at}>{dateLabel(meetingDate(item.created_at, item.meeting_date))}</time><span aria-hidden="true"> · </span>{item.speaker_mode === 'written' ? t('written.archiveType') : item.speaker_mode === 'captions' ? (item.media_available === false ? t('captions.textOnly') : t('captions.archive')) : durationLabel(item.duration_ms)}{item.media_available && <> · {t('captions.playable')}</>}
              {item.status !== 'ready' && <span className={`wb-meeting-state wb-meeting-state-${item.status}`}>{t(statusKeys[item.status])}</span>}
            </span>
            <RecordStatus item={item} en={locale === 'en'}/>
            {item.summary?.trim() && <span className="wb-archive-summary">{item.summary}</span>}</span>
          </ResumeMeetingLink>
          {action && <Link className="wb-archive-action" to={path + action.search} state={returnState}>
            <MinutesActionLabel id={item.id} en={locale === 'en'} fallback={action.label}/>
            <ChevronRight size={16} aria-hidden="true"/><span className="sr-only">{' · ' + item.title}</span>
          </Link>}
          <div className="wb-meeting-row-actions"><button type="button" className="wb-text-button" aria-haspopup="dialog" title={t('workspace.deleteNamedMeeting', { title: item.title })}
            aria-label={t('workspace.deleteNamedMeeting', { title: item.title })}
            onClick={event => requestDeletion(item, event.currentTarget, search.current)}>
            <Trash2 size={17} aria-hidden="true"/>
          </button></div>
        </article>
      })}</div>}
      {!meetings.isPending && !meetings.isError && filtered.length === 0 && <div className="wb-empty"><h2>{t(mediaOnly ? 'captions.noAudioResults' : needle ? 'workspace.noSearchResults' : 'workspace.noMeetings')}</h2>{mediaOnly ? <button type="button" className="wb-secondary" onClick={toggleMedia}>{t('captions.clearAudio')}</button> : <p>{t(needle ? 'workspace.tryAnotherSearch' : 'workspace.firstMeetingIntro')}</p>}{needle ? <>
        <button type="button" className="wb-primary" onClick={() => updateSearch(query, true)}>{t('workspace.searchInTranscripts')}</button>
        <button type="button" className="wb-secondary" onClick={() => updateSearch('', false)}>{t('workspace.clearSearch')}</button>
      </> : null}</div>}
      </>}
    </section>
  </>
}
