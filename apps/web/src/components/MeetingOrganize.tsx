import type { OutputLanguage } from '../languages'
import { failureMessage, msg } from '../messages'
import { uiLanguage } from '../languages'
import { useContext, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ReadingContext, references, revealItem, selectedText } from './meetingReading'
import { FileText, Pencil, ChevronUp, MessageCircle } from 'lucide-react'
import { useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { ApiError } from '../api'
import { draftsEnabled } from '../draftMode'
import { textOnly } from '../textMode'
import type { Effort } from '../preferences'
import { draftCopy } from '../locales/draftAssistant'
import { useDraftLeave } from '../useDraftLeave'
import { draftFailure, type Language } from './draftRequest'
import { useStateQuery, type ReviewPanel } from './meetingProcessing'
import { MinutesRange } from './MinutesRange'
import { MeetingAssistant, type ChatFocus } from './MeetingAssistant'
import { PreviousEvidence } from './PreviousEvidence'
import type { ParagraphState } from './ParagraphEditor'
import { MinutesReview, type ReviewBridge } from './MinutesReview'
import { LocalReview } from './LocalReview'
import { LiveMinutes } from './LiveMinutes'
import { usePassageReturn, useReadingPosition } from './useReadingPosition'
import { useMinutesJobs } from './minutesJobs'
import type { Patch } from './minutesReading'
import type { RevisionSeed } from './minutesRevisions'
import { minutes, rangeOf, type MinutesContent, type MinutesPreview, type MinutesSource, type SavedMinutes } from './meetingMinutes'
import './minutes.css'
import './meetingTools.css'

type Panel =
  | { step: 'range'; preview?: MinutesPreview }
  | { step: 'draft'; preview: MinutesPreview; content: MinutesContent }
  | { step: 'edit'; result: SavedMinutes; initial?: Patch; seed?: RevisionSeed }
  | { step: 'saved'; result: SavedMinutes }
  | { step: 'read' }

type Step = 'read' | 'preview' | 'generate' | 'save'
type Props = {
  audio?:boolean
  viewResults?:(panel?:NonNullable<ReviewPanel>)=>void
  id: string
  caseId?: string
  title: string
  total: number
  revision: number
  archived: boolean
  requested?: boolean
  note?: string | null
  editing: boolean
  write: () => void
  writeNote?: (text: string) => void
  locate: (id: string, trigger: HTMLButtonElement) => void
}

function message(error: unknown, step: Step, lang: Language) {
  const en = lang === 'en'
  if (step === 'read') return msg(en, 'MeetingOrganize.couldNotOpenTheSavedMinutesTry')
  if (error instanceof ApiError) {
    if (error.message.startsWith('client_')) return failureMessage(en, error.message, msg(en, 'error.client_failed'))
    if (error.message === 'minutes_conflict') return msg(en, 'MeetingOrganize.anotherTabSavedNewerMinutesYourDraft')
    if (error.message === 'minutes_range_too_large') return msg(en, 'MeetingOrganize.thisModelCannotFitTheSourceAnd')
    if (error.message === 'minutes_range_invalid') return msg(en, 'MeetingOrganize.thisRangeIsUnavailableCheckTheFirst')
    if (step === 'save' && error.message === 'preview_changed') return msg(en, 'MeetingOrganize.theSourceChangedYourEditsAreHere')
    if (step === 'save' && [409, 410].includes(error.status)) return msg(en, 'MeetingOrganize.theSourceOrAuthorizationChangedCopyYour')
    if (error.status === 422) return draftCopy[lang].invalid
  }
  if (step === 'save') return msg(en, 'MeetingOrganize.saveNotConfirmedYourEditsAreHere')
  return draftCopy[lang][draftFailure(error)]
}

export function MeetingOrganize({ audio,viewResults,id, caseId, title, total, revision, archived, requested, note, editing, write, writeNote, locate }: Props) {
  useTranslation()
  const language = uiLanguage()
  const en = language === 'en'
  const client = useQueryClient()
  const reading = useContext(ReadingContext)
  const [open, show] = useState(false)
  const [assistant, chat] = useState<{ extension?: MinutesPreview; selection?: ChatFocus }>()
  const opener = useRef<HTMLElement | null>(null)
  const prepareChat = useRef<(() => boolean) | null>(null)
  const bridge = useRef<ReviewBridge | null>(null)
  const [titleVisible, setTitleVisible] = useState(false)
  useEffect(() => {
    const title = document.getElementById('meeting-title')
    if (!open || !title || typeof IntersectionObserver === 'undefined') return
    const observer = new IntersectionObserver(([entry]) => {
      setTitleVisible(entry.isIntersecting && entry.intersectionRatio >= 0.5)
    }, { threshold: [0, 0.5] })
    observer.observe(title)
    return () => observer.disconnect()
  }, [open])
  const { queue, tasks } = useMinutesJobs()
  const task = tasks.find(job => job.id === id)
  const generating = task?.state === 'generating'
  const [local, display] = useState<Panel>({ step: 'range' })
  const panel = useMemo<Panel>(() => task?.state === 'draft'
    ? { step: 'draft', content: task.content, preview: task.preview } : local, [task, local])
  const [first, setFirst] = useState(String(task?.preview.first ?? 1))
  const [last, setLast] = useState(String(task?.preview.last ?? total))
  const [operation, wait] = useState<Step>()
  const busy = generating ? 'generate' : operation
  const [noticeText, report] = useState('')
  const error = task?.state === 'failed' ? message(task.error, 'generate', language) : noticeText
  const [latest, remember] = useState(revision)
  const [conflict, conflictAt] = useState<number>()
  const [paragraph, lock] = useState<ParagraphState>()
  const pendingEdit = paragraph === 'dirty'
  const controller = useRef<AbortController | null>(null)
  const root = useRef<HTMLElement>(null)
  const { rememberOrigin, returnToOrigin } = usePassageReturn(root)
  const capture = useReadingPosition(root)
  const partial = generating ? task.partial : undefined
  const batch = partial?.activities?.slice().reverse().find(item => item.name === 'batch')?.data
  useLayoutEffect(() => {
    if (open) queue.before.set(id, capture)
    return () => { queue.before.delete(id) }
  }, [capture, open, queue, id])
  const [setupHeight, size] = useState(0)
  const trigger = useRef<HTMLButtonElement>(null)
  const heading = useRef<HTMLHeadingElement>(null)
  const notice = useRef<HTMLParagraphElement>(null)
  const focusResult = useRef<Step | undefined>(undefined)
  useLayoutEffect(() => {
    if (!focusResult.current || !open || busy) return
    const step = focusResult.current
    focusResult.current = undefined
    if (step === 'generate') {
      // Do not jump back to the heading when the reader has moved on.
      const rect = heading.current?.getBoundingClientRect()
      if (!document.hidden && document.activeElement === document.body && rect && rect.top >= 0 && rect.bottom <= innerHeight)
        heading.current?.focus({ preventScroll: true })
    } else focus('heading')
  }, [open, panel, busy])
  const reviewing = panel.step === 'draft' || panel.step === 'edit'
  const saved = revision > 0 || panel.step === 'saved'
  const allowed = draftsEnabled() && !archived && total > 0
  const selection = assistant?.selection
  const discuss = reading?.discuss
  useLayoutEffect(() => {
    discuss?.(allowed && selection?.original ? selection.sources : undefined)
    return () => discuss?.(undefined)
  }, [allowed, discuss, selection])
  const openChat = allowed ? (origin: HTMLElement, text?: string, sources: MinutesSource[] = [], original = false) => {
    if (original && paragraph) {
      reading?.announce(msg(en, 'MeetingOrganize.finishOrCloseTheParagraphEditFirst'))
      return
    }
    if (prepareChat.current && !prepareChat.current()) {
      reading?.announce(msg(en, 'MeetingOrganize.finishOrStopTheCurrentRequestFirst'))
      return
    }
    reading?.close(false)
    opener.current = origin
    chat({ selection:text ? { text, sources, original } : undefined })
  } : undefined
  useEffect(() => {
    if (!allowed || !open || assistant || task?.state !== 'draft' || !task.preview.extend) return
    if (queue.claimExtension(task, caseId)) chat({ extension:task.preview })
  }, [allowed, open, assistant, queue, task, caseId])
  useDraftLeave(panel.step === 'draft' || generating, '', true)
  useLayoutEffect(() => () => controller.current?.abort(), [])
  useEffect(() => {
    if (!requested) return
    const frame = window.requestAnimationFrame(() => {
      const button = trigger.current
      if (button?.getAttribute('aria-expanded') === 'false') button.click()
    })
    return () => window.cancelAnimationFrame(frame)
  }, [requested])

  function focus(target: 'heading' | 'error' | 'trigger') {
    window.requestAnimationFrame(() => {
      const active = document.activeElement
      // Navigation puts focus on the document wrapper before the requested minutes mount.
      if (document.hidden || (!active?.contains(root.current) && !root.current?.contains(active))) return
      const element = (target === 'error' ? notice : target === 'heading' ? heading : trigger).current
      element?.focus({ preventScroll: true })
      const tools = element?.closest<HTMLElement>('.meeting-tools')
      if (element && tools && getComputedStyle(tools).position === 'fixed') {
        const offset = element.getBoundingClientRect().top - tools.getBoundingClientRect().top + tools.scrollTop
        tools.scrollTop = offset > tools.clientHeight / 2 ? offset - 16 : 0
        return
      }
      const title = element?.hasAttribute('data-range') && document.getElementById('meeting-title')
      const anchor = title && element && element.getBoundingClientRect().top - title.getBoundingClientRect().top < window.innerHeight / 2
        ? title : element
      const rect = anchor?.getBoundingClientRect()
      if (rect && rect.top >= 0 && rect.bottom <= innerHeight) return
      anchor?.scrollIntoView?.({ block: target === 'trigger' ? 'nearest' : 'start' })
    })
  }
  function stop() {
    queue.clear(id)
    controller.current?.abort()
    controller.current = null
    wait(undefined)
    report('')
  }
  // Local previews and reads stop on navigation. Confirmed generation belongs
  // to the tab and stays available in the background queue until resolved.
  async function run(step: Step, operation: (signal: AbortSignal) => Promise<Panel>) {
    if (controller.current) return
    const task = new AbortController()
    controller.current = task
    wait(step)
    report('')
    try {
      const result = await operation(task.signal)
      if (task.signal.aborted) return
      focusResult.current = step === 'preview' ? undefined : step
      display(result)
      conflictAt(undefined)
      if (result.step === 'saved') remember(value => Math.max(value, result.result.revision))
      if (step === 'save') {
        queue.clear(id)
        void client.invalidateQueries({ queryKey: ['meeting', id] })
        void client.invalidateQueries({ queryKey: ['meetings'] })
        void client.invalidateQueries({ queryKey: ['processing',id] })
      }
    } catch (cause) {
      if (task.signal.aborted) return
      report(message(cause, step, language))
      if (step === 'save' && cause instanceof ApiError && cause.message === 'minutes_conflict') {
        if (panel.step === 'edit') conflictAt(panel.result.revision)
        if (panel.step === 'draft') conflictAt(panel.preview.revision)
      }
      if (cause instanceof ApiError && cause.status === 409) void client.invalidateQueries({ queryKey: ['meeting', id] })
      focus('error')
    } finally {
      if (controller.current === task) { controller.current = null; wait(undefined) }
    }
  }

  function read(version?: number) {
    historyView(version!==undefined && version<Math.max(revision,latest))
    reading?.clearReferences()
    display({ step: 'read' })
    void run('read', async signal => {
      const result = await minutes.read(id, signal, version)
      if (!result) throw new Error('missing minutes')
      return { step: 'saved', result }
    })
  }
  function review(model?: string, reasoning?: Effort, output?: OutputLanguage, target = language) {
    if (controller.current || !allowed || generating || reviewing) return
    if (task?.state === 'failed') queue.clear(id)
    display({ step: 'range' })
    void run('preview', async signal => ({
      step: 'range', preview: await minutes.preview(id, Number(first), Number(last), target, signal, model, reasoning,caseId,output),
    }))
  }
  function restart() {
    historyView(false)
    reading?.clearReferences()
    queue.clear(id)
    report('')
    focus('heading')
    if (panel.step === 'saved') {
      const { first: start, last: end } = panel.result
      const from = String(end <= total ? start : 1)
      const to = String(Math.min(total, end))
      setFirst(from); setLast(to)
    }
    display({ step: 'range' })
  }
  function generate(preview: MinutesPreview) {
    if (!allowed || controller.current || panel.step !== 'range') return
    const start = root.current?.querySelector('.minutes-setup')
    const end = start?.parentElement?.lastElementChild
    const tools = start?.closest<HTMLElement>('.meeting-tools')
    const docked = tools && getComputedStyle(tools).position === 'fixed'
    size(!docked && start && end ? end.getBoundingClientRect().bottom - start.getBoundingClientRect().top : 0)
    if (docked && (root.current?.getBoundingClientRect().top ?? 0) < 0) focus('heading')
    display({ step: 'range' })
    focusResult.current = 'generate'
    report('')
    void queue.start(id, title, preview, caseId ?? null)
  }
  function close(discard = false) {
    if (busy === 'save') return
    reading?.clearReferences()
    if (discard || busy === 'preview' || busy === 'read') stop()
    if (discard) display({ step: 'range' })
    const restoring = returnToOrigin()
    show(false)
    if (restoring) trigger.current?.focus({ preventScroll: true })
    else focus('trigger')
  }
  function toggle() {
    if (open) return close()
    rememberOrigin()
    show(true)
    if (!reviewing && !task) {
      if (saved) read()
      else display({ step: 'range' })
    }
    focus('heading')
  }

  const buttonLabel = generating ? (msg(en, 'MeetingOrganize.viewProgress'))
    : task?.state === 'failed' ? (msg(en, 'MeetingOrganize.reviewIssue'))
    : reviewing ? (msg(en, 'MeetingOrganize.continueDraft'))
    : saved ? (msg(en, 'MeetingOrganize.viewMinutes')) : (msg(en, 'MeetingOrganize.organizeMeeting'))
  const preview = panel.step === 'range' ? panel.preview : undefined
  const canOpen = allowed || saved || reviewing
  const scope = panel.step === 'draft' ? panel.preview : panel.step === 'edit' || panel.step === 'saved' ? panel.result : null
  const latestRevision = Math.max(revision, latest)
  const processing = useStateQuery(viewResults && open && allowed ? id : '',caseId).data
  const findings=processing?.review.findings?.length ?? 0
  const proofread=!!(processing?.review.id || processing?.review.audio || findings)
  const checks=(processing?.suggestions.length??0)+(processing?.pending?.length??0)
  const [historical, historyView]=useState(false)
  const prior=panel.step==='saved'?panel.result:null
  const reviewedVersion=processing && JSON.stringify([processing.review.id,processing.version,findings,checks,processing.status])
  const shownVersion=useRef<string | undefined>(undefined)
  // Follow a new saved edition after a local decision. Never replace an open edit or a historical view.
  useEffect(()=>{
    if(!prior || !open || historical || paragraph || assistant || busy) return
    const changed=reviewedVersion && shownVersion.current && reviewedVersion!==shownVersion.current
    if(prior.revision>=latestRevision && !changed){
      shownVersion.current=reviewedVersion
      return
    }
    const request=new AbortController()
    void minutes.read(id,request.signal,latestRevision).then(next=>{
      if(!next || request.signal.aborted)return
      shownVersion.current=reviewedVersion
      display(current=>current.step==='saved' && current.result===prior
        ? {step:'saved',result:next}:current)
    },()=>{ /* Navigation still offers an explicit retry via Next revision. */ })
    return ()=>request.abort()
  },[prior,open,historical,paragraph,assistant,busy,id,latestRevision,reviewedVersion])
  // Pass only the version to the menu. Local edits and streamed drafts are never export inputs.
  const exportRevision = open && (panel.step === 'saved' || panel.step === 'edit')
    ? panel.result.revision : latestRevision
  const switchingRevision = busy === 'read' || busy === 'save'
  const setExportView = reading?.setExportView
  useLayoutEffect(() => {
    setExportView?.({ id, revision: exportRevision, pending: switchingRevision })
    return () => setExportView?.(undefined)
  }, [setExportView, id, exportRevision, switchingRevision])
  const publish = reading?.index
  const collapsed = !open && !task && !reviewing && (panel.step === 'saved' || !requested)
  const cached = panel.step === 'saved' && panel.result.revision === latestRevision ? panel.result : undefined
  // A transcript deep link can be the first page opened. Build the reverse
  // index from the same local revision, without mounting any AI controls.
  useEffect(() => {
    if (!publish || !collapsed || !latestRevision) return
    const request = new AbortController()
    function connect(result: SavedMinutes | null) {
      if (!result || request.signal.aborted || result.stale || result.revision !== latestRevision) return
      publish?.({ items: references(result.content, language), go: key => {
        if (request.signal.aborted) return
        display({ step: 'saved', result })
        requestAnimationFrame(() => revealItem(root.current, key))
      } })
    }
    if (cached) connect(cached)
    else void minutes.read(id, request.signal, latestRevision).then(connect, () => {
      // Explicitly opening the minutes still runs the visible, retryable read.
    })
    return () => {
      request.abort()
      publish(undefined)
    }
  }, [collapsed, publish, latestRevision, cached, language, id])
  const newer = scope && (conflict === scope.revision || latestRevision > scope.revision)
  function rebase(result: SavedMinutes, seed: RevisionSeed) {
    if (!reviewing || !scope || !newer || archived || busy || pendingEdit || result.stale ||
      result.revision <= scope.revision || result.revision < latestRevision) return
    remember(result.revision)
    queue.clear(id)
    conflictAt(undefined)
    report('')
    display({ step: 'edit', result, seed })
  }
  const from = scope?.first ?? Number(first)
  const to = scope?.last ?? Number(last)
  const active = open && panel.step !== 'read' && Number.isInteger(from) && Number.isInteger(to) &&
    from > 0 && from <= to && to <= total ? { first: from, last: to } : undefined
  const reflect = reading?.reflect
  const selectedFirst = panel.step === 'range' ? active?.first : undefined
  const selectedLast = panel.step === 'range' ? active?.last : undefined
  useLayoutEffect(() => {
    reflect?.(selectedFirst && selectedLast && (selectedFirst !== 1 || selectedLast !== total)
      ? { first: selectedFirst, last: selectedLast } : undefined)
  }, [reflect, selectedFirst, selectedLast, total])
  useImperativeHandle(reading?.organize, () => ({
    choose: ({ first: start, last: end }) => {
      if (!allowed || start < 1 || end > total || start > end) return false
      if (generating || reviewing || pendingEdit || busy === 'save') {
        reading?.announce(generating ? (msg(en, 'MeetingOrganize.finishOrStopTheCurrentGenerationFirst'))
          : (msg(en, 'MeetingOrganize.finishTheCurrentDraftBeforeSelectingA')))
        return false
      }
      if (open && panel.step === 'range' && Number(first) === start && Number(last) === end &&
          (busy === 'preview' || preview)) return true
      chat(undefined)
      reading?.clearReferences()
      capture()
      stop()
      display({ step: 'range' })
      setFirst(String(start)); setLast(String(end))
      show(true)
      requestAnimationFrame(() => {
        const tools = root.current?.querySelector<HTMLElement>('.meeting-tools')
        if (tools && getComputedStyle(tools).position === 'fixed') tools.scrollTop = 0
        else reading?.announce(msg(en, 'MeetingOrganize.selectedPassages', { start, end }))
      })
      return true
    },
    reveal: () => { rememberOrigin(); show(true) },
    ask: (origin, sources) => openChat?.(origin, sources.map(selectedText).join('\n'), sources, true),
  }))
  const subheading = panel.step === 'edit' ? (msg(en, 'MeetingOrganize.editingRevisionNotSaved', { revision: panel.result.revision }))
    : reviewing ? (msg(en, 'MeetingOrganize.aIDraftNotSaved'))
    : panel.step === 'saved' ? (msg(en, 'MeetingOrganize.savedMinutesRevision', { revision: panel.result.revision }))
      + (panel.result.revision < Math.max(revision, latest) ? (msg(en, 'MeetingOrganize.olderRevision')) : '')
      : panel.step === 'read' ? (msg(en, 'MeetingOrganize.meetingMinutes')) : (msg(en, 'MeetingOrganize.organizeMinutes'))
  const setup = panel.step === 'range' && !generating
  const dock = canOpen || (textOnly && !archived && total > 0)
  return <section className="meeting-organize" data-dock={dock || undefined} ref={root} aria-label={msg(en, 'MeetingOrganize.meetingMinutes2')}>
    <div className={'minutes-actions minutes-entry' + (dock ? ' meeting-tools' : '')}>
      {dock && !open && <div className="meeting-tools-title">
        <strong>{msg(en, 'MeetingOrganize.meetingTools')}</strong>
        {total > 0 && <span>{msg(en, 'MeetingOrganize.passages', { total })}</span>}
      </div>}
      {canOpen && <button aria-label={open ? (msg(en, 'MeetingOrganize.collapseMinutes')) : undefined} className={open ? 'wb-text-button collapse-minutes' : 'wb-primary'} type="button" aria-controls="meeting-minutes"
        aria-expanded={open} ref={trigger} onClick={toggle} disabled={busy === 'save' || pendingEdit}>
        {open ? <ChevronUp size={18} aria-hidden="true"/> : <FileText size={18} aria-hidden="true"/>}
        {open ? (msg(en, 'MeetingOrganize.organizeMinutes')) : buttonLabel}
      </button>}
      {openChat && <button className="wb-text-button" type="button" aria-controls="meeting-assistant"
        aria-expanded={!!assistant} onClick={event => openChat(event.currentTarget)}>
        <MessageCircle size={16} aria-hidden="true"/>{msg(en, 'MeetingOrganize.meetingChat')}
      </button>}
      {generating && <div className="minutes-background">
        <span role="status">{batch && !partial?.checking && typeof batch.current === 'number' && typeof batch.total === 'number' ?
          (batch.stage === 'merge' ? (msg(en, 'MeetingOrganize.merging')) : (msg(en, 'MeetingOrganize.batch'))) + ' ' + batch.current + ' / ' + batch.total
          : partial?.checking ? (msg(en, 'MeetingOrganize.checkingCitations'))
          : partial?.summary ? (msg(en, 'MeetingOrganize.writingMinutes')) : (msg(en, 'MeetingOrganize.waitingForTheFirstPassage'))}</span>
        <button type="button" className="wb-text-button" onClick={() => {
          stop(); report(draftCopy[language].cancelled); focus(open ? 'error' : 'trigger')
        }}>{msg(en, 'MeetingOrganize.stopOrganizing')}</button>
      </div>}
      {!archived && <button className={canOpen ? 'wb-text-button' : 'wb-primary'} type="button" onClick={write}>
        <Pencil size={16} aria-hidden="true"/>
        {editing ? (msg(en, 'MeetingOrganize.continueNotes')) : note?.trim() ? (msg(en, 'MeetingOrganize.editNotes')) : (msg(en, 'MeetingOrganize.writeNotes'))}
      </button>}
      {!open && (reviewing || !saved && !allowed && !archived) && <span className="minutes-hint">
        {reviewing ? (msg(en, 'MeetingOrganize.unsaved')) : total ? (msg(en, 'MeetingOrganize.aIIsOff')) : (msg(en, 'MeetingOrganize.noSourceText'))}
      </span>}
      {setup && <div id="meeting-minutes" hidden={!open}>
        {open && <div className="minutes-panel">
          <h2 className="sr-only" tabIndex={-1} ref={heading} data-range="">{subheading}</h2>
          {error && <p role="alert" tabIndex={-1} ref={notice}>{error}</p>}
          {allowed && <MinutesRange audio={audio} viewResults={viewResults} id={id} caseId={caseId} language={language} first={first} last={last} total={total} preview={preview} pending={busy === 'preview'}
            change={(from, to) => { stop(); display({ step: 'range' }); setFirst(from); setLast(to) }}
            review={review} failed={!!error} send={(extend, reasoning, ticket) => generate({ ...ticket, extend, reasoning })}/>}
        </div>}
      </div>}
      {textOnly && !archived && total > 0 && <LocalReview id={id} total={total} active={active}
        language={language} note={note} editing={editing}/>}
      {dock && (!open || !setup) && <div className="meeting-tools-context">
        {open && (reviewing || panel.step === 'saved') && allowed && <p className="minutes-note">
          {msg(en, 'MeetingOrganize.selectAParagraphToAskAboutIt')}
        </p>}
        {!!total && !editing && note?.trim() && <div className="meeting-note-preview">
          <strong>{msg(en, 'MeetingOrganize.savedNotes')}</strong><p>{note}</p>
        </div>}
      </div>}
    </div>
    {assistant && allowed && <MeetingAssistant id={id} caseId={caseId} prepare={prepareChat} language={language} revision={latestRevision} bridge={bridge}
      canEdit={!!(open && scope && !newer && !busy && (panel.step !== 'saved' || !panel.result.stale))}
      note={note} editing={editing} writeNote={writeNote} extension={assistant.extension}
      selection={selection} unselect={() => chat({})}
      close={() => {
        chat(undefined)
        const target = opener.current
        requestAnimationFrame(() => {
          if (target?.isConnected && !document.hidden && document.activeElement === document.body) target.focus({ preventScroll:true })
        })
      }}>
      {textOnly && !!selection?.sources.length && <PreviousEvidence id={id} language={language} caseId={caseId}
        revision={latestRevision} total={total} sources={selection.sources} focus={selection.original ? undefined : selection.text}/>}
    </MeetingAssistant>}
    {!setup && <div id="meeting-minutes" hidden={!open}>
      {open && <div className="minutes-panel">
        <h2 tabIndex={-1} ref={heading}>
          {panel.step === 'range' ? <>{subheading}{active && <small><span>{rangeOf({ ...active, total }, en)}</span></small>}</> : <>
            <span>{titleVisible ? subheading : title}</span>
            <small>{!titleVisible && <span>{subheading}</span>}{scope && <span>{rangeOf(scope, en)}</span>}</small>
          </>}
        </h2>
        {error && <p role="alert" tabIndex={-1} ref={notice}>{error}</p>}
        {task?.state === 'draft' && task.preview.extend && task.caseId !== (caseId ?? null) &&
          <p role="status">{msg(en, 'MeetingOrganize.theScopeChangedYourDraftIsHere')}</p>}
        {viewResults && !historical && (proofread || checks>0) && <div className="minutes-checkpoint" role="status">
          {proofread && (findings ? <button type="button" className="wb-text-button" onClick={()=>viewResults('ai')}>
            {msg(en, 'MeetingOrganize.viewAISuggestions')} · {findings}
          </button> : <span>{msg(en, 'MeetingOrganize.noOutstandingAISuggestions')}</span>)}
          {panel.step==='saved' && checks>0 && <button type="button" className="wb-text-button" onClick={()=>viewResults('minutes')}>
            {msg(en, 'MeetingOrganize.checkSavedMinutes')} · {checks}
          </button>}
          {!!findings && <small>{msg(en, 'MeetingOrganize.suggestionsOnlyApplyACorrectionToUpdate')}</small>}
        </div>}
        {panel.step === 'read' && (busy ? <p role="status">{msg(en, 'MeetingOrganize.opening')}</p>
          : <button className="wb-secondary" onClick={() => read()} type="button">{draftCopy[language].retry}</button>)}
        {generating && <LiveMinutes value={partial} language={language} height={setupHeight}
          label={draftCopy[language].cancel}
          cancel={() => { stop(); report(draftCopy[language].cancelled); focus('error') }}/>}
        {panel.step === 'saved' && <>
          {Math.max(revision, latest) > 1 && <div className="minutes-actions">
            {panel.result.revision > 1 && <button type="button" disabled={pendingEdit} className="wb-text-button" onClick={() => read(panel.result.revision - 1)}>{msg(en, 'MeetingOrganize.previousRevision')}</button>}
            {panel.result.revision < Math.max(revision, latest) && <button type="button" disabled={pendingEdit} className="wb-text-button" onClick={() => read(panel.result.revision + 1)}>{msg(en, 'MeetingOrganize.nextRevision')}</button>}
          </div>}
          <MinutesReview bridge={bridge} chat={openChat} key={panel.result.revision} id={id} visible={open} lock={lock} pendingEdit={pendingEdit}
            reviseWithAI={seed => display({ step:'edit', result:panel.result, seed })}
            language={language} title={title} scope={panel.result} content={panel.result.content}
            latestRevision={latestRevision}
            editSaved={!archived && !panel.result.stale && panel.result.revision === Math.max(revision, latest)
              ? initial => display({ step: 'edit', result: panel.result, initial }) : undefined}
            stale={panel.result.stale} edited={panel.result.edited} restart={allowed ? restart : undefined} locate={locate}/>
        </>}
      </div>}
      {panel.step === 'edit' && <div className="minutes-panel minutes-draft">
        <MinutesReview bridge={bridge} chat={openChat} key={panel.result.revision} id={id} visible={open} lock={lock} pendingEdit={pendingEdit}
          initial={panel.initial} language={language} title={title} manual scope={panel.result}
          seed={panel.seed} latestRevision={latestRevision} rebase={newer && !archived ? rebase : undefined}
          content={panel.result.content} edited={panel.result.edited} saving={busy === 'save'} readOnly={archived} locate={locate}
          discard={() => {
            report('')
            if (error || newer) read()
            else display({ step: 'saved', result: panel.result })
            focus('heading')
          }}
          save={content => void run('save', async signal => ({
            step: 'saved', result: await minutes.revise(id, panel.result.revision, content, signal),
          }))}/>
      </div>}
      {panel.step === 'draft' && <div className="minutes-panel minutes-draft">
        <MinutesReview bridge={bridge} chat={openChat} key={panel.preview.token} id={id} visible={open} lock={lock} pendingEdit={pendingEdit}
          language={language} title={title} scope={panel.preview} content={panel.content}
          latestRevision={latestRevision} rebase={newer && !archived ? rebase : undefined}
          saving={busy === 'save'} readOnly={archived} locate={locate} restart={restart} discard={() => close(true)}
          save={content => void run('save', async signal => ({
            step: 'saved', result: await minutes.save(panel.preview.token, content, signal),
          }))}/>
      </div>}
    </div>}
  </section>
}
