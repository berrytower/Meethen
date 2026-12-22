import { msg } from '../messages'
import { uiLanguage, languages, interfaces, type Locale } from '../languages'
import { useContext, useId, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import i18n from '../i18n'
import type { MeetingDetail } from '../types'
import { canSave, minutes, minutesMarkdown } from './meetingMinutes'
import { ReadingContext } from './meetingReading'

function credits(item: MeetingDetail) {
  const source = item.written_record ?? item.caption_record
  return [source?.attribution, source?.source_url].filter((line): line is string => !!line?.trim())
}

function notesMarkdown(item: MeetingDetail, language: Locale) {
  const t = i18n.getFixedT(language)
  const personal = item.written_record || item.caption_record || item.analysis_provider === 'transcript'
  const lines = ['# ' + item.title, '', ...credits(item)]
  if (item.summary?.trim()) {
    lines.push('> ' + t(personal ? 'written.noteCredit' : 'meeting.recordSummary'), '',
      '## ' + t('meeting.summary'), '', item.summary, '')
  }
  if (item.action_items.length) {
    lines.push('## ' + t('meeting.actions'), '')
    for (const action of item.action_items) {
      const task = (action.workflow_status === 'done' ? '- [x] ' : '- [ ] ') + action.task
      const owner = action.assignee ?? t('meeting.unassignedOwner')
      const date = action.due_date && /^\d{4}-\d{2}-\d{2}$/.test(action.due_date)
        ? new Date(action.due_date + 'T12:00:00').toLocaleDateString(language, { dateStyle: 'long' })
        : action.due_date
      const due = date ? t('meeting.dueDate', { date }) : t('meeting.noDueDate')
      const status = t('meeting.review.' + action.review_status)
      const cancelled = action.workflow_status === 'cancelled' ? ' · ' + t('meeting.cancelled') : ''
      lines.push([task, owner, due, status].join(' · ') + cancelled)
    }
    lines.push('')
  }
  if (item.decisions.length) {
    lines.push('## ' + t('meeting.conclusions'), '')
    for (const decision of item.decisions) {
      const status = t('meeting.review.' + decision.review_status)
      const later = decision.lifecycle_status === 'superseded' ? ' · ' + t('meeting.superseded') : ''
      lines.push('- ' + decision.statement + ' · ' + status + later)
    }
    lines.push('')
  }
  return lines.join('\n')
}

function download(title: string, suffix: string, text: string) {
  const link = document.createElement('a')
  const url = URL.createObjectURL(new Blob([text], { type: 'text/markdown;charset=utf-8' }))
  link.href = url
  link.download = (title.replace(/[<>:"/\\|?*]/g, '-').slice(0, 100) || 'meeting') + suffix + '.md'
  document.body.append(link)
  try { link.click() }
  finally {
    link.remove()
    window.setTimeout(() => URL.revokeObjectURL(url), 1000)
  }
}

export function MeetingExport({ item, revision, pending }: { item: MeetingDetail; revision: number; pending: boolean }) {
  const reading = useContext(ReadingContext)
  const { t } = useTranslation()
  const [output, setOutput] = useState<Locale>()
  const language = uiLanguage()
  const en = language === 'en'
  const primary = useRef<HTMLButtonElement>(null)
  const controller = useRef<AbortController | null>(null)
  const [state, setState] = useState<'idle' | 'loading' | 'minutes-error' | 'notes-error'>('idle')
  const description = useId()
  const hasItems = !!(item.action_items.length || item.decisions.length)
  const hasNotes = !!item.summary?.trim() || hasItems
  const loading = state === 'loading'

  useLayoutEffect(() => {
    const menu = primary.current?.closest('details')
    function reset() {
      if (!menu?.open) {
        controller.current?.abort()
        controller.current = null
        setOutput(undefined)
        setState('idle')
      }
    }
    menu?.addEventListener('toggle', reset)
    return () => {
      menu?.removeEventListener('toggle', reset)
      controller.current?.abort()
      controller.current = null
    }
  }, [])

  async function save(version: number) {
    if (controller.current || pending || (!version && !hasNotes)) return
    const menu = primary.current?.closest('details')
    const request = new AbortController()
    controller.current = request
    try {
      if (version) {
        setState('loading')
        const result = await minutes.read(item.id, request.signal, version)
        if (request.signal.aborted || !menu?.open) return
        if (!result || result.revision !== version || !result.content.summary.text.trim() ||
          (!result.stale && !canSave(result.content, result.sources))) throw Error('Minutes unavailable')
        download(item.title, '-minutes-v' + version, minutesMarkdown(item.title, result, output ?? language, credits(item)))
      } else {
        download(item.title, '-notes', notesMarkdown(item, output ?? language))
      }
      setState('idle')
      if (menu) {
        menu.open = false
        menu.querySelector('summary')?.focus({ preventScroll: true })
      }
      reading?.announce(version ? (msg(en, 'MeetingExport.exportedSavedMinutesRevision', { version }))
        : t('meeting.exported'))
    } catch {
      if (!request.signal.aborted) setState(version ? 'minutes-error' : 'notes-error')
    } finally {
      if (controller.current === request) controller.current = null
    }
  }

  const label = en && revision ? 'Meeting minutes Markdown' : t('meeting.exportCurrent')
  const notesLabel = hasItems ? (msg(en, 'MeetingExport.saveNotesAndMeetingItemsAsMarkdown'))
    : (msg(en, 'MeetingExport.saveNotesAsMarkdown'))
  const notesError = msg(en, 'MeetingExport.notesExportFailedPressAgainToRetry')
  const failed = state === 'minutes-error' || (!revision && state === 'notes-error')
  function hint() {
    if (pending) return msg(en, 'MeetingExport.updatingTheSavedRevision')
    if (loading) return msg(en, 'MeetingExport.preparingDownload')
    if (state === 'minutes-error') return msg(en, 'MeetingExport.revisionFailedPressAgainToRetry', { revision })
    if (revision) return msg(en, 'MeetingExport.savedRevisionAllSections', { revision })
    if (state === 'notes-error') return notesError
    if (hasItems) return msg(en, 'MeetingExport.savedNotesAndMeetingItems')
    if (hasNotes) return msg(en, 'MeetingExport.savedNotes')
    return msg(en, 'MeetingExport.saveMinutesOrNotesToExport')
  }
  return <>
    {(!!revision || hasNotes) && <label className="task-language">{msg(en, 'MeetingExport.language')}
      <select value={output ?? language} disabled={loading} onChange={e => setOutput(e.target.value as Locale)}>
        {interfaces.map(lang => <option key={lang} value={lang}>{languages[lang].name}</option>)}
      </select>
    </label>}
    <button className="wb-export-record" ref={primary} type="button" disabled={pending || (!revision && !hasNotes)}
      aria-disabled={loading || undefined} aria-busy={loading || undefined}
      aria-label={label} aria-describedby={description} onClick={() => void save(revision)}>
      {label}<span id={description} role={failed ? 'alert' : 'status'}>{hint()}</span>
    </button>
    {!!revision && hasNotes && <button type="button" className="wb-export-record" aria-label={notesLabel}
      disabled={pending || loading} onClick={() => void save(0)}>
      {notesLabel}{state === 'notes-error' && <span role="alert">{notesError}</span>}
    </button>}
  </>
}
