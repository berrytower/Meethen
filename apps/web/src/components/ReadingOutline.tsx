import { msg } from '../messages'
import { ListTree } from 'lucide-react'
import { useEffect, useRef, useState, type RefObject } from 'react'
import { groups, headings, type MinutesContent } from './meetingMinutes'
import type { Language } from './draftRequest'
import './readingOutline.css'

type Section = keyof MinutesContent
const fields = ['summary', ...groups] as const

export function ReadingOutline({ reader, language, sections }: {
  reader: RefObject<HTMLDivElement | null>; language: Language; sections: Section[]
}) {
  const en = language === 'en'
  const dropdown = useRef<HTMLDetailsElement>(null)
  const [progress, report] = useState({ percent: 0, field: 'summary' })
  const key = sections.join(',')
  useEffect(() => {
    const root = reader.current
    if (!root) return
    let frame = 0
    function measure() {
      frame = 0
      if (!root?.isConnected || document.hidden) return
      const anchors = root.querySelectorAll<HTMLElement>('[data-reading-section]')
      if (!anchors.length) return
      const first = anchors[0].getBoundingClientRect()
      const last = anchors[anchors.length - 1].getBoundingClientRect()
      if (last.height < 1) return
      const distance = last.bottom - first.top
      const percent = Math.round(Math.max(0, Math.min(1, (innerHeight - first.top) / Math.max(1, distance))) * 100)
      let field = anchors[0].dataset.readingSection!
      for (const section of anchors) {
        if (section.getBoundingClientRect().top > Math.max(100, innerHeight / 3)) break
        field = section.dataset.readingSection!
      }
      report(old => old.percent === percent && old.field === field ? old : { percent, field })
    }
    function schedule() { if (!frame) frame = requestAnimationFrame(measure) }
    function dismiss(e: PointerEvent) {
      const el = dropdown.current
      if (el && !el.contains(e.target as Node)) el.open = false
    }
    measure()
    window.addEventListener('scroll', schedule, { passive: true })
    window.addEventListener('resize', schedule)
    document.addEventListener('pointerdown', dismiss)
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(schedule)
    observer?.observe(root)
    return () => {
      observer?.disconnect()
      window.removeEventListener('scroll', schedule)
      window.removeEventListener('resize', schedule)
      document.removeEventListener('pointerdown', dismiss)
      if (frame) cancelAnimationFrame(frame)
    }
  }, [key, reader])
  function jump(section: Section) {
    if (dropdown.current) dropdown.current.open = false
    const anchor = reader.current?.querySelector<HTMLElement>('[data-reading-section="' + section + '"]')
    anchor?.scrollIntoView?.({ block: 'start' })
    anchor?.querySelector<HTMLElement>('h3')?.focus({ preventScroll: true })
  }
  return <>
    <details className="reading-outline" ref={dropdown} onKeyDown={event => {
      if (event.key !== 'Escape' || !dropdown.current?.open) return
      event.stopPropagation()
      dropdown.current.open = false
      dropdown.current.querySelector('summary')?.focus()
    }}>
      <summary title={msg(en, 'ReadingOutline.jumpToSection')} aria-label={(msg(en, 'ReadingOutline.jumpToSection')) + ' · ' + progress.percent + '%'}>
        <ListTree size={16}/><span>{progress.percent}%</span>
      </summary>
      <nav aria-label={msg(en, 'ReadingOutline.minutesOutline')}>
        {fields.filter(field => sections.includes(field)).map(field => <button key={field} type="button"
          aria-current={progress.field === field ? 'location' : undefined} onClick={() => jump(field)}>{headings[language][field]}</button>)}
      </nav>
    </details>
    <span className="reading-line" aria-hidden="true" style={{ transform: 'scaleX(' + progress.percent / 100 + ')' }}/>
  </>
}
