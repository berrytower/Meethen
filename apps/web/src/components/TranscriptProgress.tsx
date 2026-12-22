import { msg } from '../messages'
import { useEffect, useRef, useState } from 'react'
import { Search } from 'lucide-react'
import type { TranscriptSegment } from '../types'
import { rememberPassage } from './useReadingPlace'

// Keep the page selector and deep link intact when navigating within a page.
// The progress count is relative to the search results, the labels use
// original passage numbers.
export function TranscriptProgress({ rows, offset, total, id, en, filtered, source }: {
  rows: TranscriptSegment[]; offset: number; total: number; id: string; en: boolean; filtered: boolean
  source?: string
}) {
  const bar = useRef<HTMLDivElement>(null)
  const directed = useRef<{ id: string; y: number } | undefined>(undefined)
  const [active, setActive] = useState(0)
  useEffect(() => {
    const root = bar.current?.parentElement
    if (!root) return
    const list = Array.from(root.querySelectorAll<HTMLElement>(':scope > [data-source-number]'))
    if (!list.length) return
    let frame = 0
    let current: HTMLElement | undefined
    function pointTo(row?: HTMLElement) {
      if (current === row) return
      current?.removeAttribute('aria-current')
      current = row
      current?.setAttribute('aria-current', 'location')
    }
    function measure() {
      frame = 0
      if (document.hidden) return
      const selected = directed.current
      if (selected && Math.abs(selected.y - window.scrollY) < 1) {
        const target = list.find(el => el.id === selected.id)
        if (target) { pointTo(target); return }
      }
      directed.current = undefined
      pointTo()
      const line = innerHeight / 3
      let lo = 0, hi = list.length - 1
      if (list[hi].getBoundingClientRect().bottom <= innerHeight) lo = hi
      while (lo < hi) {
        const mid = Math.floor((lo + hi) / 2)
        if (list[mid].getBoundingClientRect().bottom <= line) lo = mid + 1
        else hi = mid
      }
      setActive(lo)
    }
    const schedule = () => { if (!frame) frame = window.requestAnimationFrame(measure) }
    // Directed focus also comes from returning to a saved passage, following
    // a reference or asking about a paragraph. Retain it until the page moves.
    function follow(target: Element | null) {
      const article = target?.closest<HTMLElement>('[data-source-number]')
      if (!article) return
      const index = list.indexOf(article)
      if (index < 0) return
      pointTo(article)
      directed.current = { id: article.id, y: window.scrollY }
      setActive(index)
    }
    const focused = (event: FocusEvent) => follow(event.target instanceof Element ? event.target : null)
    root.addEventListener('focusin', focused)
    if (source) follow(document.getElementById('transcript-' + source))
    const resize = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(schedule)
    resize?.observe(root)
    window.addEventListener('scroll', schedule, { passive: true })
    window.addEventListener('resize', schedule)
    measure()
    return () => {
      pointTo()
      root.removeEventListener('focusin', focused)
      resize?.disconnect()
      if (frame) window.cancelAnimationFrame(frame)
      window.removeEventListener('scroll', schedule)
      window.removeEventListener('resize', schedule)
    }
  }, [rows, source])
  function go(row: TranscriptSegment) {
    const target = document.getElementById('transcript-' + row.id)
    if (!target) return
    target.scrollIntoView({ behavior: 'instant', block: target.offsetHeight >= innerHeight - 110 ? 'start' : 'center' })
    target.focus({ preventScroll: true })
    directed.current = { id: target.id, y: window.scrollY }
    setActive(rows.indexOf(row))
    rememberPassage(id, row)
  }
  const index = Math.min(rows.length - 1, active)
  const count = offset + index + 1
  const label = msg(en, 'TranscriptProgress.jumpWithinThisPage')
  return <div className="reading-progress" ref={bar}>
    <select value={index} title={label} aria-label={label} onChange={e => go(rows[Number(e.target.value)])}>
      {rows.map((row, i) => <option value={i} key={row.id}>
        {en ? 'Passage ' + (row.sequence + 1) : '第 ' + (row.sequence + 1) + ' 段'} · {[...row.text].slice(0, 25).join('')}
      </option>)}
    </select>
    <span>{filtered && (msg(en, 'TranscriptProgress.match'))}{count} / {total}</span>
    <button type="button" className="wb-icon-button" aria-label={msg(en, 'TranscriptProgress.backToTranscriptSearch')} onClick={() => {
      const search = bar.current?.parentElement?.querySelector<HTMLInputElement>('.wb-meeting-search input')
      search?.scrollIntoView({ block: 'center' })
      search?.focus({ preventScroll: true })
    }}><Search size={16} aria-hidden="true"/></button>
    <span className="reading-line" aria-hidden="true" style={{ transform: 'scaleX(' + count / total + ')' }}/>
  </div>
}
