import { msg } from '../messages'
import { chinese, uiLanguage } from '../languages'
import { meetingDate } from '../meetingDate'
import { lazy, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { ArrowRight, ChevronRight, FileText, Plus } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Link, useLocation, useSearchParams } from 'react-router-dom'
import { PrivateReminders } from '../components/PrivateReminders'
import { preferencesEnabled } from '../preferences'
import { api } from '../api'
import { speechEnabled } from '../components/speechClient'
import { ContinueReading } from '../components/ContinueReading'
import { ResumeMeetingLink } from '../components/ResumeMeetingLink'
import { canOrganize, listTitle, meetingAction, statusKeys } from '../components/meetingList'
import { MinutesActionLabel } from '../components/BackgroundWork'
import { useUpload } from '../components/upload-context'
import { atTools } from '../deskView'
import type { MeetingListItem } from '../types'
import '../workspace-pages.css'
import './meetingHome.css'

const Tools = lazy(() => import('./DeskPage'))

export default function MeetingHome() {
  return atTools(useLocation()) ? <Tools/> : <MeetingInbox/>
}

const hasMinutes = (item: MeetingListItem) => !!item.minutes_revision
const needsMinutes = (item: MeetingListItem) => !hasMinutes(item) && canOrganize(item)
const pageSize = 6

function MeetingInbox() {
  const { t, i18n } = useTranslation()
  const en = i18n.resolvedLanguage === 'en'
  const { openUpload } = useUpload()
  // The shell already loads this list. Never start an inference or load cases to render home.
  const library = useQuery({ queryKey: ['meetings'], queryFn: api.meetings, enabled: false })
  const [params, setParams] = useSearchParams()
  const view = params.get('minutes')
  const [size, setSize] = useState(pageSize)
  const all = library.data ?? []
  const pending = all.filter(needsMinutes)
  const saved = all.filter(hasMinutes)
  const rows = view === 'pending' ? pending : view === 'saved' ? saved : all
  const choices = [
    { value: null, label: msg(en, 'MeetingHome.recent') },
    { value: 'pending', label: msg(en, 'MeetingHome.toOrganize'), count: pending.length },
    { value: 'saved', label: msg(en, 'MeetingHome.saved'), count: saved.length },
  ]
  const change = (value: string | null) => {
    setSize(pageSize)
    setParams(value ? { minutes: value } : {}, { replace: true, preventScrollReset: true })
  }
  const dates = new Intl.DateTimeFormat(uiLanguage(en), { year: 'numeric', month: 'short', day: 'numeric' })
  const add = <button type="button" className="wb-primary" onClick={() => openUpload()} aria-haspopup="dialog"><Plus size={18}/>{t('intake.title')}</button>

  return <div className="meeting-home">
    <header className="wb-page-header"><div className="wb-title-row">
      <h1>{t('desk.desk')}</h1>{!!all.length && add}
    </div></header>
    {preferencesEnabled() && <PrivateReminders en={en}/>}
    {library.isPending && <p role="status">{t('workspace.loadingMeetings')}</p>}
    {library.isError && <p className="wb-inline-error" role="alert">{t('workspace.meetingsLoadError')}
      <button type="button" className="wb-text-button" onClick={() => void library.refetch()} disabled={library.isFetching}>{t('workspace.retry')}</button>
    </p>}
    {library.isSuccess && all.length === 0 && <section className="wb-empty">
      <FileText size={32} aria-hidden="true"/>
      <h2>{msg(en, 'MeetingHome.addYourFirstMeeting')}</h2>
      <p>{speechEnabled()
        ? (msg(en, 'MeetingHome.selectATranscriptionModelForAudioOr'))
        : (msg(en, 'MeetingHome.pasteTextOrImportCaptionsToStart'))}</p>
      {add}
    </section>}
    {!!all.length && <section aria-label={t('shell.meetings')}>
      <div className="meeting-filters">
        <div className="meeting-views" role="group" aria-label={msg(en, 'MeetingHome.minutesStatus')}>
          {choices.map(({ value, label, count }) =>
            <button key={label} type="button" aria-pressed={view === value} onClick={() => change(value)}>
              <span>{label}{en && value === 'saved' && <span className="meeting-prefix-detail"> minutes</span>}</span>
              {count !== undefined && <span className="meeting-count">{count}</span>}
            </button>)}
        </div>
        <Link to="/meetings" className="meeting-directory" aria-label={msg(en, 'MeetingHome.allMeetings')}>
          <span>{msg(en, 'MeetingHome.all')}{!en && <span className="meeting-prefix-detail">{chinese(chinese('會議', '会议'), '会议')}</span>}<span className="meeting-directory-rest">{msg(en, 'MeetingHome.meetings')}</span></span>
          <ArrowRight size={16} aria-hidden="true"/>
        </Link>
      </div>
      {rows.slice(0, size).map(item => <HomeMeeting key={item.id} item={item} en={en} date={dates.format(meetingDate(item.created_at, item.meeting_date))}/>)}
      {!rows.length && <p className="meeting-home-empty" role="status">{view === 'saved'
        ? (msg(en, 'MeetingHome.noSavedMinutesYetOpenAMeeting'))
        : (msg(en, 'MeetingHome.noMoreMeetingsWithSourceTextTo'))}
        <button className="wb-text-button" type="button" onClick={() => change(null)}>{msg(en, 'MeetingHome.showRecentMeetings')}</button>
      </p>}
      {size < rows.length && <footer>
        <button type="button" className="wb-text-button" onClick={() => setSize(n => n + pageSize)}>{msg(en, 'MeetingHome.showMore')}</button>
      </footer>}
    </section>}
    <ContinueReading/>
  </div>
}

function HomeMeeting({ item, en, date }: {item: MeetingListItem; en: boolean; date: string}) {
  const { t } = useTranslation()
  const path = '/meetings/' + encodeURIComponent(item.id)
  const saved = hasMinutes(item)
  const action = meetingAction(item, en)
  const total = item.transcript_count
  return <article className="home-meeting">
    <h2><ResumeMeetingLink meeting={item} title={item.title} aria-label={item.title}>{listTitle(item)}</ResumeMeetingLink></h2>
    <p>
      <time dateTime={item.meeting_date ?? item.created_at}>{date}</time>
      {item.status !== 'ready' && <span className={`wb-meeting-state wb-meeting-state-${item.status}`}>{t(statusKeys[item.status])}</span>}
      {total != null && <span>{total > 0 ? (en ? total + (total === 1 ? ' passage' : ' passages') : '原文 ' + total + ' 段') : (msg(en, 'MeetingHome.noSourceText'))}</span>}
      {saved && <span className="home-revision">{msg(en, 'MeetingHome.version', { minutes_revision: item.minutes_revision })}</span>}
      {!!item.summary?.trim() && <span>{msg(en, 'MeetingHome.withNotes')}</span>}
    </p>
    {action ? <Link className="home-meeting-action" to={path + action.search}>
      <MinutesActionLabel id={item.id} en={en} fallback={action.label}/><ChevronRight size={16} aria-hidden="true"/>
    </Link> : <ResumeMeetingLink className="home-meeting-action" meeting={item}>
      {msg(en, 'MeetingHome.open')}<ChevronRight size={16} aria-hidden="true"/>
    </ResumeMeetingLink>}
  </article>
}
