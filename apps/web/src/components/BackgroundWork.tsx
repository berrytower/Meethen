import { msg } from '../messages'
import { useEffect, useRef, useState } from 'react'
import { Link, useLocation } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { meetingCaseId } from '../readingPlace'
import { api } from '../api'
import { Activity, Check, X } from 'lucide-react'
import { useDraftLeave } from '../useDraftLeave'
import { useMinutesJobs } from './minutesJobs'
import { useSpeech, speechLabel, type SpeechJob } from './speechClient'
import './backgroundWork.css'

function taskLabel(state: 'generating' | 'draft' | 'failed', en: boolean) {
  return state === 'generating' ? (msg(en, 'BackgroundWork.writingMinutes'))
    : state === 'draft' ? (msg(en, 'BackgroundWork.reviewDraftNotSaved'))
    : (msg(en, 'BackgroundWork.reviewIssue'))
}

export function MinutesActionLabel({ id, en, fallback }: { id: string; en: boolean; fallback: string }) {
  const { tasks } = useMinutesJobs()
  const current = tasks.find(task => task.id === id)
  return current ? taskLabel(current.state, en) : fallback
}

// Mounted once in the workspace shell. Nothing here sends an AI request or
// writes a meeting. Only the user can return to the checked draft and save.
export function BackgroundWork() {
  const en = useTranslation().i18n.resolvedLanguage === 'en'
  const client = useQueryClient()
  const meetings = useQuery({ queryKey: ['meetings'], queryFn: api.meetings, enabled: false })
  const location = useLocation()
  const { pathname } = location
  const { status } = useSpeech()
  const { tasks } = useMinutesJobs()
  const jobs = status.data?.jobs
  const previous = useRef<SpeechJob[]>([])
  const [finished, finish] = useState<SpeechJob[]>([])
  const [open, show] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  const root = useRef<HTMLDivElement>(null)
  const here = (id: string) => pathname === '/meetings/' + encodeURIComponent(id)
  useDraftLeave(tasks.some(task => task.state !== 'failed'), '', true)
  useEffect(() => {
    if (!jobs) return
    const ended = previous.current.filter(job => !jobs.some(next => next.id === job.id))
    previous.current = jobs
    if (ended.length) {
      for (const job of ended) void client.invalidateQueries({ queryKey: ['meeting', job.meeting_id] })
      void client.invalidateQueries({ queryKey: ['meetings'] })
      finish(old => [...ended, ...old].filter((job, i, all) => all.findIndex(item => item.id === job.id) === i).slice(0, 6))
    }
  }, [client, jobs])
  useEffect(() => {
    if (!open) return
    const close = (event: Event) => { if (!root.current?.contains(event.target as Node)) show(false) }
    document.addEventListener('pointerdown', close)
    return () => document.removeEventListener('pointerdown', close)
  }, [open])
  const listed = (id: string) => !meetings.isSuccess || meetings.data.some(meeting => meeting.id === id)
  const done = finished.filter(job => listed(job.meeting_id) && !here(job.meeting_id) && !jobs?.some(active => active.id === job.id))
  const elsewhere = tasks.filter(task => !here(task.id) || task.caseId !== (meetingCaseId(location) ?? null))
  const transcribing = jobs?.filter(job => listed(job.meeting_id) && !here(job.meeting_id)) ?? []
  const count = elsewhere.length + transcribing.length + done.length
  if (!count) return null
  const label = msg(en, 'BackgroundWork.backgroundTasks')
  return <div className="wb-background" ref={root} onKeyDown={event => {
    if (event.key === 'Escape' && !event.nativeEvent.isComposing) { show(false); trigger.current?.focus() }
  }}>
    <button type="button" ref={trigger} className="wb-secondary" aria-label={label + ' · ' + count}
      aria-expanded={open} onClick={() => show(value => !value)}>
      <Activity size={17} aria-hidden="true"/><span>{label}</span>{count}
    </button>
    {open && <section aria-label={label}>
      <header><strong>{label}</strong><button type="button" className="wb-icon-button"
        aria-label={msg(en, 'BackgroundWork.close')} onClick={() => { show(false); trigger.current?.focus() }}><X size={17}/></button></header>
      {elsewhere.map(task => <Link key={task.id} to={'/meetings/' + encodeURIComponent(task.id) + '?' + new URLSearchParams({ tab:'minutes', ...(task.caseId && { case:task.caseId }) })} onClick={() => show(false)}>
        <strong>{task.title}</strong>
        <span>{taskLabel(task.state, en)}</span>
      </Link>)}
      {!!elsewhere.length && <small>{msg(en, 'BackgroundWork.unsavedDraftsStayInThisTabUntil')}</small>}
      {transcribing.map(job => <Link key={job.id} to={'/meetings/' + encodeURIComponent(job.meeting_id)} onClick={() => show(false)}>
        <strong>{job.title}</strong><span>{speechLabel(job, en)}</span>
      </Link>)}
      {done.map(job => <div key={job.id} className="wb-task-ended"><Link to={'/meetings/' + encodeURIComponent(job.meeting_id)}
        onClick={() => { show(false); finish(old => old.filter(item => item.id !== job.id)) }}>
        <strong>{job.title}</strong><span>{msg(en, 'BackgroundWork.viewTranscriptionResult')}</span>
      </Link><button type="button" className="wb-icon-button" onClick={() => finish(old => old.filter(item => item.id !== job.id))}
        aria-label={(msg(en, 'BackgroundWork.dismiss')) + job.title}><Check size={17}/></button></div>)}
      {!!jobs?.length && <Link to="/system" onClick={() => show(false)}>{msg(en, 'BackgroundWork.manageSpeechService')}</Link>}
    </section>}
  </div>
}
