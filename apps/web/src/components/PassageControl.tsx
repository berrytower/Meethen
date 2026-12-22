import { msg } from '../messages'
import { useContext, useRef, type KeyboardEvent, type PointerEvent } from 'react'
import { Check, CornerLeftUp, MessageCircle, NotebookPen } from 'lucide-react'
import type { TranscriptSegment } from '../types'
import { asPassage, ReadingContext } from './meetingReading'

export function PassageControl({ row, en, tools = false }: { row: TranscriptSegment; en: boolean; tools?: boolean }) {
  const reading = useContext(ReadingContext)
  const pending = useRef<{ pointer: number; start: number; end: number } | undefined>(undefined)
  if (!reading) return null
  const number = row.sequence + 1
  const allowed = reading.allowAI
  const links = reading.connected?.items.filter(item => item.ids.includes(row.id)) ?? []
  const bounds = reading.drag ?? reading.range
  const selected = bounds && number >= bounds.first && number <= bounds.last
  const origin = () => document.getElementById('transcript-' + row.id)
  if (tools) return <>
    {allowed && <button type="button" className="wb-text-button" aria-controls="meeting-assistant"
      onClick={e => reading.organize.current?.ask(e.currentTarget, [asPassage(row)])}>
      <MessageCircle size={16}/>{msg(en, 'PassageControl.askAboutThisPassage')}</button>}
    {allowed && <button type="button" className="wb-text-button" onClick={() => reading.choose(number)}>
      {msg(en, 'PassageControl.startRangeHere')}</button>}
    {allowed && reading.anchor !== undefined && reading.anchor !== number &&
      <button type="button" className="wb-text-button" onClick={() => reading.choose(reading.anchor!, number)}>
        {msg(en, 'PassageControl.extendSelectionHere')}</button>}
    {reading.addNote && <button type="button" className="wb-text-button" onClick={e => reading.addNote?.(row.text, e.currentTarget)}>
      <NotebookPen size={16}/>{msg(en, 'PassageControl.addToNotes')}</button>}
    {links.map(link => <button key={link.key} type="button" className="wb-text-button" onClick={() => reading.jump(link)}>
      <CornerLeftUp size={15}/>{(msg(en, 'PassageControl.minutes')) + link.label}</button>)}
  </>
  function handleKey(event: KeyboardEvent<HTMLButtonElement>) {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    if (event.key === 'Escape') {
      pending.current = undefined
      reading?.highlight(undefined)
    }
    if (event.shiftKey && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
      const target = origin()?.[event.key === 'ArrowDown' ? 'nextElementSibling' : 'previousElementSibling']
      const neighbor = target?.querySelector<HTMLButtonElement>('.passage-select')
      if (neighbor && reading) {
        event.preventDefault()
        reading.choose(reading.anchor ?? number, Number(neighbor.dataset.number))
        neighbor.focus()
      }
    }
  }
  function move(e: PointerEvent<HTMLButtonElement>) {
    const active = pending.current
    if (!active || e.pointerId !== active.pointer) return
    const article = document.elementFromPoint(e.clientX, e.clientY)?.closest<HTMLElement>('[data-source-number]')
    const end = Number(article?.dataset.sourceNumber)
    if (end > 0 && end !== active.end) {
      active.end = end
      reading?.highlight({ first: Math.min(active.start, end), last: Math.max(active.start, end) })
    }
  }
  return <>
    {allowed && <button type="button" className="passage-select" data-number={number}
      aria-pressed={!!selected} onKeyDown={handleKey}
      aria-label={msg(en, 'PassageControl.selectPassageForMinutes', { number })}
      title={msg(en, 'PassageControl.clickDragOrShiftClickToSelect')}
      onPointerDown={event => {
        if (!event.isPrimary || event.button !== 0) return
        const start = event.shiftKey ? reading.anchor ?? number : number
        pending.current = { pointer: event.pointerId, start, end: number }
        event.currentTarget.setPointerCapture(event.pointerId)
        reading.highlight({ first: Math.min(start, number), last: Math.max(start, number) })
      }}
      onPointerMove={move} onPointerUp={event => {
        if (pending.current?.pointer !== event.pointerId) return
        move(event)
        const { start, end } = pending.current
        pending.current = undefined
        reading.highlight(undefined)
        reading.choose(start, end)
      }}
      onLostPointerCapture={() => { pending.current = undefined; reading.highlight(undefined) }}
      onClick={event => { if (!event.detail) reading.choose(event.shiftKey ? reading.anchor ?? number : number, number) }}>
      {selected ? <Check size={14}/> : <span aria-hidden="true">{number}</span>}
    </button>}
    {allowed && <button type="button" className="passage-ask" aria-controls="meeting-assistant"
      aria-label={msg(en, 'PassageControl.askAIAboutPassage', { number })}
      onClick={event => reading.organize.current?.ask(event.currentTarget, [asPassage(row)])}>
      <MessageCircle size={14} aria-hidden="true"/>{msg(en, 'PassageControl.askAI')}
    </button>}
    {!!links.length && <button type="button" className="passage-related" onClick={() => reading.jump(links[0])}
      title={links.map(link => link.label).join(' · ')}>
      <CornerLeftUp size={14} aria-hidden="true"/>{msg(en, 'PassageControl.minutes2')}{links.length > 1 && ' · ' + links.length}
    </button>}
  </>
}
