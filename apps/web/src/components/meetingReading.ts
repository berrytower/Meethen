import { msg } from '../messages'
import { createContext, useCallback, useEffect, useRef, useState, type MouseEvent, type RefObject } from 'react'
import type { TranscriptSegment } from '../types'
import { groups, headings, type MinutesSource, type MinutesContent, type MinutesItem } from './meetingMinutes'
import type { SourcePassage } from './sourcePassages'

type Bounds = { first: number; last: number }
type OrganizeControls = {
  choose: (bounds: Bounds) => boolean; reveal: () => void
  ask: (origin: HTMLElement, sources: SourcePassage[]) => void
}
export type Evidence = {
  kind: 'evidence'; label: string; sentence: string; focus?: string; refs: MinutesSource[]
  nearby?: MinutesSource[]; revision: number; latestRevision?: number; total: number; origin: HTMLElement
  ask?: () => void; edit?: () => void
}
type Layer = Evidence | { kind: 'note'; origin: HTMLElement }
type Reference = { key: string; label: string; ids: string[] }
type Connection = { items: Reference[]; go: (key: string) => void }
export function references(content: MinutesContent, language: keyof typeof headings, omitted?: Set<MinutesItem>) {
  const labels = headings[language]
  const items: Reference[] = []
  for (const field of ['summary', ...groups] as const) {
    const rows = field === 'summary' ? [content.summary] : content[field]
    rows.forEach((row, i) => {
      if (!omitted?.has(row)) items.push({
        key: field + i, ids: row.citations, label: labels[field] + (field === 'summary' ? '' : ' ' + (i + 1)),
      })
    })
  }
  return items
}

export function revealItem(root: HTMLElement | null, key: string) {
  const target = root?.querySelector<HTMLElement>('[data-item="' + key + '"] > .mr-text')
  target?.scrollIntoView?.({ block: target.offsetHeight > innerHeight - 100 ? 'start' : 'center' })
  target?.focus({ preventScroll: true })
}
export type Picker = {
  origin: HTMLElement; text: string; rect: DOMRect; ask?: () => void; edit?: () => void
  source?: SourcePassage[]
}
export function useMeetingReading(allowAI: boolean, note: ((text: string) => boolean) | undefined, en = false) {
  const organize = useRef<OrganizeControls>(null)
  const [exportView, setExportView] = useState<{ id: string; revision: number; pending: boolean }>()
  const [range, reflect] = useState<Bounds>()
  const [drag, highlight] = useState<Bounds>()
  const [anchor, start] = useState<number>()
  const [layer, show] = useState<Layer>()
  const [discussing, discuss] = useState<MinutesSource[]>()
  const [menu, pick] = useState<Picker>()
  const [connected, index] = useState<Connection>()
  const [match, mark] = useState<Reference>()
  const [notice, announce] = useState('')
  function close(restore = true) {
    const origin = layer?.origin
    mark(undefined)
    show(undefined)
    if (restore && origin) window.requestAnimationFrame(() => {
      if (origin.isConnected) origin.focus({ preventScroll: true })
    })
  }
  function preview(next: Layer) {
    pick(undefined)
    if (next.kind !== 'evidence') mark(undefined)
    show(next)
  }
  const clearReferences = useCallback(() => {
    pick(current => current?.source ? current : undefined)
    show(current => current?.kind === 'evidence' ? undefined : current)
    mark(undefined)
  }, [])
  function choose(first: number, last = first) {
    const accepted = organize.current?.choose({ first: Math.min(first, last), last: Math.max(first, last) })
    if (accepted) {
      start(first)
      close(false)
    }
    return accepted
  }
  function jump(ref: Reference) {
    close(false)
    mark(ref)
    organize.current?.reveal()
    connected?.go(ref.key)
  }
  function addNote(text: string, origin: HTMLElement) {
    if (!note) return
    if (note(text)) preview({ kind: 'note', origin })
    else announce(msg(en, 'meetingReading.notesAreLimitedTo20000Characters'))
  }
  return {
    organize, exportView, setExportView, allowAI, addNote: note && addNote, menu, pick, layer, preview, close, announce, notice,
    range, reflect, drag, highlight, choose, anchor, connected, index, jump, mark, match, clearReferences, discussing, discuss,
  }
}
export type MeetingReading = ReturnType<typeof useMeetingReading>
export const ReadingContext = createContext<MeetingReading | null>(null)

export type PassagePlayback = { playing: boolean; toggle: () => void; clickText: (event: MouseEvent) => void }

export function usePassagePlayback(audio: RefObject<HTMLAudioElement | null>, enabled: boolean,
  clearSeek: () => void, onError: () => void) {
  const [playingFrom, setPlayingFrom] = useState<TranscriptSegment>()
  const pending = useRef<number>(undefined)
  useEffect(() => {
    const player = audio.current
    if (!enabled || !player) return
    const cancel = () => window.clearTimeout(pending.current)
    const stopped = () => setPlayingFrom(undefined)
    const seeking = () => {
      const time = Math.round(player.currentTime * 1000)
      setPlayingFrom(row => row && row.start_ms != null && time >= row.start_ms &&
        (row.end_ms == null || time <= row.end_ms) ? row : undefined)
    }
    document.addEventListener('pointerdown', cancel, true)
    document.addEventListener('keydown', cancel, true)
    player.addEventListener('pause', stopped)
    player.addEventListener('ended', stopped)
    player.addEventListener('seeking', seeking)
    return () => {
      cancel()
      stopped()
      document.removeEventListener('pointerdown', cancel, true)
      document.removeEventListener('keydown', cancel, true)
      player.removeEventListener('pause', stopped)
      player.removeEventListener('ended', stopped)
      player.removeEventListener('seeking', seeking)
    }
  }, [audio, enabled])

  // Inline listening owns just this interval. Native player controls still allow continuous playback.
  useEffect(() => {
    const player = audio.current
    if (!enabled || !player || playingFrom?.start_ms == null) return
    const end = playingFrom.end_ms != null && playingFrom.end_ms > playingFrom.start_ms
      ? playingFrom.end_ms / 1000 : playingFrom.start_ms / 1000 + 10
    let timer: number | undefined
    const check = () => {
      window.clearTimeout(timer)
      const remaining = end - player.currentTime
      if (remaining <= 0) {
        player.pause()
        setPlayingFrom(undefined)
      } else if (!player.paused && player.playbackRate > 0) {
        timer = window.setTimeout(check, Math.max(15, remaining * 1000 / player.playbackRate))
      }
    }
    const events = ['timeupdate', 'playing', 'ratechange', 'seeked']
    events.forEach(event => player.addEventListener(event, check))
    check()
    return () => {
      window.clearTimeout(timer)
      events.forEach(event => player.removeEventListener(event, check))
    }
  }, [audio, enabled, playingFrom])

  return (row?: TranscriptSegment): PassagePlayback | undefined => {
    if (!enabled || row?.start_ms == null) return
    const start = row.start_ms / 1000
    const playing = playingFrom?.id === row.id
    function toggle() {
      window.clearTimeout(pending.current)
      const player = audio.current
      if (!player || player.error) return
      if (playing) { player.pause(); setPlayingFrom(undefined); return }
      if (start >= player.duration) { onError(); return }
      clearSeek()
      try {
        player.currentTime = start
        setPlayingFrom(row)
        void player.play().catch((error: unknown) => {
          if (audio.current !== player || (error instanceof DOMException && error.name === 'AbortError')) return
          setPlayingFrom(current => current === row ? undefined : current)
          onError()
        })
      } catch { setPlayingFrom(undefined); onError() }
    }
    function clickText(event: MouseEvent) {
      window.clearTimeout(pending.current)
      if (event.detail > 1 || event.shiftKey || event.ctrlKey || event.altKey || event.metaKey ||
          window.getSelection()?.isCollapsed === false) return
      // Leave time for a second click to select a word before starting audio.
      const paragraph = event.currentTarget
      pending.current = window.setTimeout(() => {
        if (paragraph.isConnected && window.getSelection()?.isCollapsed !== false) toggle()
      }, 300)
    }
    return { playing, toggle, clickText }
  }
}

export function asPassage(row: TranscriptSegment): SourcePassage {
  return { id: row.id, number: row.sequence + 1, text: row.text }
}

export function selectedText(row: SourcePassage) {
  return row.text.slice(row.start ?? 0, row.end ?? row.text.length)
}

// Only intersect paragraph text. Native multi-paragraph selections also include
// the speaker, clock and control labels. Never present those as spoken words.
function selectedSources(root: HTMLElement, rows: TranscriptSegment[], range: Range) {
  const parts: SourcePassage[] = []
  for (const row of rows) {
    const text = document.getElementById('transcript-' + row.id)?.querySelector<HTMLElement>('.passage-content')
    if (!text || !root.contains(text) || !range.intersectsNode(text)) continue
    const cut = document.createRange()
    cut.selectNodeContents(text)
    if (text.contains(range.startContainer)) cut.setStart(range.startContainer, range.startOffset)
    if (text.contains(range.endContainer)) cut.setEnd(range.endContainer, range.endOffset)
    const quote = cut.toString()
    if (!quote.trim()) continue
    const before = document.createRange()
    before.selectNodeContents(text)
    before.setEnd(cut.startContainer, cut.startOffset)
    let start = before.toString().length
    if (text.textContent !== row.text) {
      // Formatted links hide their Markdown markup. Only a unique literal
      // substring can be mapped back safely. Do not expand to the whole row.
      start = row.text.indexOf(quote)
      if (start < 0 || start !== row.text.lastIndexOf(quote)) return undefined
    }
    if (row.text.slice(start, start + quote.length) !== quote) return undefined
    parts.push({ ...asPassage(row), start, end: start + quote.length })
  }
  return parts
}

export function pickPassages(root: HTMLElement, rows: TranscriptSegment[], reading: MeetingReading, en: boolean) {
  const selected = window.getSelection()
  if (!selected || selected.isCollapsed || selected.rangeCount !== 1) return
  const range = selected.getRangeAt(0)
  if (!root.contains(range.startContainer) || !root.contains(range.endContainer)) return
  const content = (node: Node) => (node instanceof Element ? node : node.parentElement)?.closest('.passage-content')
  if (!content(range.startContainer) || !content(range.endContainer)) return
  const source = selectedSources(root, rows, range)
  if (!source?.length) {
    reading.announce(msg(en, 'meetingReading.selectPlainTextInsideThePassageOr'))
    return
  }
  const origin = document.getElementById('transcript-' + source[0].id)
  if (!origin) return
  reading.pick({ origin, text: source.map(selectedText).join('\n'), rect: range.getBoundingClientRect(), source,
    ask: reading.allowAI ? () => reading.organize.current?.ask(origin, source) : undefined })
}
