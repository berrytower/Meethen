import { msg } from '../messages'
import { useEffect, useLayoutEffect, useRef, type ReactNode } from 'react'
import { CheckCheck, Copy, Files, MessageCircle, NotebookPen, Pause, Pencil, Play, X } from 'lucide-react'
import type { Language } from './draftRequest'
import { type MeetingReading, type Picker, type Evidence, type PassagePlayback } from './meetingReading'
import { PreviousEvidence } from './PreviousEvidence'
import './readingLayer.css'

type Props = {
  id: string
  language: Language
  caseId?: string | null
  revision: number
  total: number
  reading: MeetingReading
  playback?: PassagePlayback
  locate: (id: string, trigger: HTMLButtonElement) => void
  notes?: ReactNode
  compare: boolean
  locating?: boolean
  readOnly?: boolean
}
function SelectionMenu({ selection, en, reading, readOnly, playback }: Pick<Props, 'reading' | 'readOnly' | 'playback'> & { selection: Picker; en: boolean }) {
  const toolbar = useRef<HTMLDivElement>(null)
  const { origin, rect, text, ask, edit, source } = selection
  const { pick, addNote, allowAI, choose, announce } = reading
  const playing = playback?.playing
  useLayoutEffect(() => {
    const el = toolbar.current
    if (!el) return
    const size = el.getBoundingClientRect()
    const x = (rect.left + rect.right - size.width) / 2
    const above = rect.top - size.height - 9
    const y = above >= 8 ? above : Math.min(rect.bottom + 9, innerHeight - size.height - 8)
    el.style.left = Math.max(8, Math.min(x, innerWidth - size.width - 8)) + 'px'
    el.style.top = Math.max(8, y) + 'px'
  }, [rect, playing])
  useEffect(() => {
    const outside = (event: Event) => {
      if (!toolbar.current?.contains(event.target as Node)) pick(undefined)
    }
    function keys(event: KeyboardEvent) {
      if (event.isComposing || event.keyCode === 229) return
      if (event.key === 'Escape') {
        event.preventDefault()
        pick(undefined)
        origin.focus({ preventScroll: true })
      } else if (event.key === 'Tab' && !toolbar.current?.contains(event.target as Node)) {
        event.preventDefault()
        toolbar.current?.querySelector('button')?.focus({ preventScroll: true })
      }
    }
    const selected = window.getSelection()
    const native = selected?.rangeCount ? selected.getRangeAt(0).cloneRange() : null
    function copy(event: ClipboardEvent) {
      const control = document.activeElement
      const current = window.getSelection()
      if (control?.matches('input, textarea, [contenteditable]') || !source || !event.clipboardData ||
          !native || !current?.rangeCount || current.isCollapsed) return
      const range = current.getRangeAt(0)
      if (range.compareBoundaryPoints(Range.START_TO_START, native) || range.compareBoundaryPoints(Range.END_TO_END, native)) return
      event.preventDefault()
      event.clipboardData.setData('text/plain', text)
    }
    const dismiss = () => pick(undefined)
    document.addEventListener('pointerdown', outside, true)
    document.addEventListener('keydown', keys, true)
    document.addEventListener('copy', copy)
    window.addEventListener('resize', dismiss)
    window.addEventListener('scroll', dismiss)
    return () => {
      document.removeEventListener('pointerdown', outside, true)
      document.removeEventListener('keydown', keys, true)
      document.removeEventListener('copy', copy)
      window.removeEventListener('resize', dismiss)
      window.removeEventListener('scroll', dismiss)
    }
  }, [origin, source, text, pick])
  async function copy() {
    try {
      await navigator.clipboard.writeText(text)
      announce(msg(en, 'ReadingLayer.selectionCopied'))
    } catch {
      announce(msg(en, 'ReadingLayer.useCtrlCToCopyTheSelection'))
    }
  }
  const consecutive = source && source.every((passage, i) => passage.number === source[0].number + i)
  return <div className="reading-selection" role="group" aria-label={msg(en, 'ReadingLayer.selectionTools')} ref={toolbar}
    onMouseDown={event => event.preventDefault()} onClick={() => pick(undefined)}>
    <button type="button" onClick={() => void copy()}><Copy size={15}/>{msg(en, 'ReadingLayer.copy')}</button>
    {playback && <button type="button" onClick={event => { event.stopPropagation(); playback.toggle() }}
      title={playing ? (msg(en, 'ReadingLayer.pausePlayback')) : (msg(en, 'ReadingLayer.listenFromTheFirstSelectedPassage'))}>
      {playing ? <Pause size={15}/> : <Play size={15}/>}{playing ? (msg(en, 'ReadingLayer.pause')) : (msg(en, 'ReadingLayer.listen'))}
    </button>}
    {ask && allowAI && !readOnly && <button type="button" onClick={ask}><MessageCircle size={15}/>{msg(en, 'ReadingLayer.askAI')}</button>}
    {edit && !readOnly && <button type="button" onClick={edit}><Pencil size={15}/>{msg(en, 'ReadingLayer.edit')}</button>}
    {addNote && !readOnly && <button type="button" onClick={() => addNote(text, origin)}><NotebookPen size={15}/>{msg(en, 'ReadingLayer.addToNotes')}</button>}
    {allowAI && !readOnly && source && consecutive && <button type="button" onClick={() => choose(source[0].number, source.at(-1)!.number)}>
      <Files size={15}/>{msg(en, 'ReadingLayer.organizePassages')}</button>}
  </div>
}

function QuotePanel({ sheet, props }: { sheet: Evidence; props: Props }) {
  const { id, language, reading, locate, compare, caseId } = props
  const en = language === 'en'
  if ((sheet.latestRevision ?? sheet.revision) !== props.revision || sheet.total !== props.total) return <>
    <p role="alert">{msg(en, 'ReadingLayer.theMeetingChangedReopenTheCurrentMinutes')}</p>
    <button type="button" className="wb-secondary" onClick={() => reading.close()}>{msg(en, 'ReadingLayer.close')}</button>
  </>
  return <>
    <header><strong>{sheet.focus ? (msg(en, 'ReadingLayer.checkTheWording')) : (msg(en, 'ReadingLayer.sourcePreview'))}</strong>
      <button type="button" className="wb-icon-button" onClick={() => reading.close()} aria-label={msg(en, 'ReadingLayer.closeSourcePreview')}><X size={18}/></button>
    </header>
    <div className="reading-context">
      <span>{sheet.label}</span>
      {sheet.focus && <strong>{sheet.focus}</strong>}
      <p>{sheet.sentence}</p>
    </div>
    <div className="reader-quotes">
      {sheet.refs.map(row => <blockquote key={row.id}>
        <div><span>{msg(en, 'ReadingLayer.original')}{msg(en, 'ReadingLayer.passage', { number: row.number })}</span>
          <button type="button" className="wb-text-button" onClick={event => locate(row.id, event.currentTarget)}>
            {msg(en, 'ReadingLayer.goToPassage', { number: row.number })}
          </button>
        </div>
        <p>{row.text}</p>
      </blockquote>)}
      {!!sheet.nearby?.length && <details><summary>{msg(en, 'ReadingLayer.nearbyConditions')}</summary>
        {sheet.nearby.map(row => <blockquote key={row.id}>
          <button type="button" className="wb-text-button" onClick={event => locate(row.id, event.currentTarget)}>
            {msg(en, 'ReadingLayer.goToPassage', { number: row.number })}
          </button><p>{row.text}</p>
        </blockquote>)}
      </details>}
    </div>
    {compare && sheet.revision === props.revision && !!sheet.refs.length && <PreviousEvidence id={id} language={language} sources={sheet.refs}
      focus={sheet.focus || sheet.sentence} revision={sheet.revision} total={sheet.total} caseId={caseId}/>}
    <div className="minutes-actions">
      {sheet.ask && !props.readOnly && <button type="button" className="wb-primary" onClick={() => { reading.close(false); sheet.ask?.() }}>
        <MessageCircle size={16}/>{msg(en, 'ReadingLayer.askAI2')}</button>}
      {sheet.edit && !props.readOnly && <button type="button" className="wb-text-button" onClick={() => { reading.close(false); sheet.edit?.() }}>
        <Pencil size={16}/>{msg(en, 'ReadingLayer.edit2')}</button>}
    </div>
  </>
}

export function ReadingLayer(props: Props) {
  const { reading, language, notes } = props
  const { menu, layer, notice, announce } = reading
  const en = language === 'en'
  const pane = useRef<HTMLElement>(null)
  useLayoutEffect(() => {
    const panel = pane.current
    if (!layer || !panel) return
    panel.scrollTop = 0
    if (layer.kind === 'evidence') panel.querySelector('button')?.focus({ preventScroll: true })
    if (layer.kind === 'note') panel.querySelector('textarea')?.focus({ preventScroll: true })
  }, [layer])
  useEffect(() => {
    if (!notice) return
    const timer = window.setTimeout(() => announce(''), 3200)
    return () => window.clearTimeout(timer)
  }, [announce, notice])
  const show = layer && (layer.kind !== 'note' || !!notes)
  return <>
    {menu && <SelectionMenu en={en} selection={menu} reading={reading} readOnly={props.readOnly} playback={props.playback}/>}
    {notice && <p role="status" className="reading-notice"><CheckCheck size={16}/>{notice}</p>}
    {show && <aside ref={pane} className="meeting-rail-panel reading-layer" data-panel={layer.kind} data-locating={props.locating || undefined}
      aria-label={layer.kind === 'note' ? (msg(en, 'ReadingLayer.notes')) : (msg(en, 'ReadingLayer.sourcePreview'))}
      onKeyDown={event => {
        if (event.key !== 'Escape' || event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229) return
        event.preventDefault()
        event.stopPropagation()
        reading.close()
      }}>
      {layer.kind === 'evidence' ? <QuotePanel sheet={layer} props={props}/>
        : <><header><strong>{msg(en, 'ReadingLayer.notesNotSaved')}</strong>
            <button type="button" className="wb-icon-button" aria-label={msg(en, 'ReadingLayer.collapseNotes')} onClick={() => reading.close()}><X size={18}/></button>
          </header>{notes}</>}
    </aside>}
  </>
}
