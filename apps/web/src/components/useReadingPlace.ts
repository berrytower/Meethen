import { createContext, useContext, useEffect, type RefObject } from 'react'
import { forgetMeetingPlace, readingPlace, setReadingPlace } from '../readingPlace'
import type { TranscriptSegment } from '../types'

export function rememberPassage(meetingId: string, row: TranscriptSegment) {
  setReadingPlace({ meetingId, kind: 'passage', segmentId: row.id, number: row.sequence + 1 })
}

export const ReadingRoute = createContext('')

function trackScrolling(meetingId: string, saveAt: (line: number) => void) {
  // Browser restoration and source-link focus also scroll. Only track a reading gesture.
  let intent = false
  let expiry = 0
  let settling = 0
  let expected = readingPlace(meetingId)
  const arm = (event: Event) => {
    if (event.target instanceof Element && event.target.closest('dialog, .wb-sidebar, .meeting-tools, .mr-panel, .meeting-rail-panel, .wb-rail-resize')) return
    intent = true
    expected = readingPlace(meetingId)
    // A wheel at the edge or a key handled by a widget may not move the
    // document. Do not let a subsequent programmatic jump inherit it.
    clearTimeout(expiry)
    expiry = window.setTimeout(() => { intent = false }, 350)
  }
  const keyDown = (event: KeyboardEvent) => {
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229 ||
        event.target instanceof Element && event.target.closest('input, textarea, select, [contenteditable], dialog')) return
    if (['ArrowDown', 'ArrowUp', 'PageDown', 'PageUp', 'Home', 'End', ' '].includes(event.key)) arm(event)
  }
  const scrollbar = (event: PointerEvent) => {
    if (event.clientX >= document.documentElement.clientWidth) arm(event)
  }
  const sample = () => {
    clearTimeout(settling)
    const moved = settling !== 0
    settling = 0
    intent = false
    if (!moved || document.hidden || window.scrollY <= 0 || readingPlace(meetingId) !== expected) return
    saveAt(window.innerHeight / 3)
  }
  const scroll = () => {
    if (!intent) return
    clearTimeout(expiry)
    clearTimeout(settling)
    settling = window.setTimeout(sample, 180)
  }
  window.addEventListener('wheel', arm, { passive: true })
  window.addEventListener('touchmove', arm, { passive: true })
  window.addEventListener('pointerdown', scrollbar)
  window.addEventListener('keydown', keyDown)
  window.addEventListener('scroll', scroll, { passive: true })
  window.addEventListener('scrollend', sample)
  // A reader can follow a link or open the drawer while touch momentum is
  // still settling. Capture before navigation replaces the current rows.
  window.addEventListener('click', sample, true)
  window.addEventListener('pagehide', sample)
  return () => {
    clearTimeout(expiry)
    clearTimeout(settling)
    window.removeEventListener('wheel', arm)
    window.removeEventListener('touchmove', arm)
    window.removeEventListener('pointerdown', scrollbar)
    window.removeEventListener('keydown', keyDown)
    window.removeEventListener('scroll', scroll)
    window.removeEventListener('scrollend', sample)
    window.removeEventListener('click', sample, true)
    window.removeEventListener('pagehide', sample)
  }
}

export function useSavedMinutesPlace(reader: RefObject<HTMLElement | null>, meetingId: string, revision?: number) {
  const search = useContext(ReadingRoute)
  useEffect(() => {
    const root = reader.current
    if (!revision || !root) return
    const blocks = () => root.querySelectorAll<HTMLElement>('[data-item]')
    const saved = readingPlace(meetingId)
    if (saved?.kind === 'minutes' && (saved.revision < revision ||
        (saved.revision === revision && !Array.from(blocks()).some(node => node.dataset.item === saved.item)))) {
      forgetMeetingPlace(meetingId, 'minutes')
    }
    const select = (event: Event) => {
      if (document.hidden || !(event.target instanceof Element)) return
      if (event instanceof KeyboardEvent && (event.isComposing || event.keyCode === 229 || !['Enter', ' '].includes(event.key))) return
      const item = event.target.closest<HTMLElement>('[data-item] > :is(.mr-text, .mr-trigger, .mr-edit-here)')?.parentElement?.dataset.item
      if (item) setReadingPlace({ meetingId, kind: 'minutes', revision, item })
    }
    root.addEventListener('click', select)
    root.addEventListener('keydown', select)
    const stop = trackScrolling(meetingId, line => {
      for (const block of blocks()) {
        const box = block.getBoundingClientRect()
        if (!block.dataset.item || box.bottom <= line || box.top > line + 48 || box.height <= 0) continue
        setReadingPlace({ meetingId, kind: 'minutes', revision, item: block.dataset.item })
        break
      }
    })
    return () => {
      stop()
      root.removeEventListener('click', select)
      root.removeEventListener('keydown', select)
    }
  }, [reader, meetingId, revision])
  useEffect(() => {
    const root = reader.current
    if (!revision || !root) return
    const params = new URLSearchParams(search)
    const item = params.get('item')
    if (!item || params.get('tab') !== 'minutes' || params.has('segment') || params.has('at') ||
        Number(params.get('revision')) !== revision) return
    const frame = window.requestAnimationFrame(() => {
      // Returning from a citation has already restored the exact trigger.
      if (document.hidden || root.contains(document.activeElement)) return
      const block = Array.from(root.querySelectorAll<HTMLElement>('[data-item]')).find(node => node.dataset.item === item)
      const target = block?.querySelector<HTMLElement>('.mr-text')
      if (!target) return
      target.scrollIntoView({ block: target.offsetHeight > innerHeight - 120 ? 'start' : 'center' })
      target.focus({ preventScroll: true })
    })
    return () => window.cancelAnimationFrame(frame)
  }, [reader, meetingId, revision, search])
}

function trackPlayback(meetingId: string, player: HTMLAudioElement) {
  let since: number | null = null
  let lastSaved = -1
  let expected = readingPlace(meetingId)
  const start = () => {
    since = player.currentTime
    lastSaved = -1
    expected = readingPlace(meetingId)
  }
  function save(final: boolean) {
    if (since === null || player.seeking || player.error || player.ended || player.currentTime - since < 0.75) return
    if (readingPlace(meetingId) !== expected) { since = null; return }
    const ms = Math.round(player.currentTime * 1000)
    if (!Number.isSafeInteger(ms) || ms < 0 || ms > 2147483647 || ms >= player.duration * 1000) return
    if (ms !== lastSaved && (final || lastSaved < 0 || ms - lastSaved >= 1000)) {
      setReadingPlace({ meetingId, kind: 'audio', ms })
      lastSaved = ms
      expected = readingPlace(meetingId)
    }
  }
  const timeUpdate = () => { if (!player.paused) save(false) }
  const pause = () => { save(true); since = null }
  const reset = () => { since = null }
  const seeked = () => { if (!player.paused) start() }
  const flush = () => save(true)
  const visibility = () => { if (document.hidden) flush() }
  const ended = () => {
    if (lastSaved >= 0 && expected?.kind === 'audio' && readingPlace(meetingId) === expected) forgetMeetingPlace(meetingId, 'audio')
    reset()
  }
  player.addEventListener('playing', start)
  player.addEventListener('seeking', reset)
  player.addEventListener('seeked', seeked)
  player.addEventListener('timeupdate', timeUpdate)
  player.addEventListener('pause', pause)
  player.addEventListener('ended', ended)
  window.addEventListener('pagehide', flush)
  document.addEventListener('visibilitychange', visibility)
  return () => {
    flush()
    player.removeEventListener('playing', start)
    player.removeEventListener('seeking', reset)
    player.removeEventListener('seeked', seeked)
    player.removeEventListener('timeupdate', timeUpdate)
    player.removeEventListener('pause', pause)
    player.removeEventListener('ended', ended)
    window.removeEventListener('pagehide', flush)
    document.removeEventListener('visibilitychange', visibility)
  }
}

export function useReadingPlace(meetingId: string, locationKey: string, rows: TranscriptSegment[] | undefined,
  audio: RefObject<HTMLAudioElement | null>, playerVisible: boolean) {
  useEffect(() => {
    if (rows?.length) return trackScrolling(meetingId, line => {
      for (const row of rows) {
        const box = document.getElementById('transcript-' + row.id)?.getBoundingClientRect()
        if (!box || box.bottom <= line || box.top > line + 48 || box.height <= 0) continue
        rememberPassage(meetingId, row)
        break
      }
    })
  }, [meetingId, locationKey, rows])
  useEffect(() => {
    if (playerVisible && audio.current) return trackPlayback(meetingId, audio.current)
  }, [meetingId, playerVisible, audio])
}
