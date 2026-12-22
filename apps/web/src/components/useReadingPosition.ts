import { useLayoutEffect, useRef, type RefObject } from 'react'

type Anchor = { element: Element; top: number; item?: string }

// The fixed rail can open saved minutes while halfway down the transcript.
// Remember the passage itself, since article height can change with zoom.
export function usePassageReturn(root: RefObject<HTMLElement | null>) {
  const prior = useRef<Anchor | null>(null)
  function visible(opening = false) {
    const article = root.current?.closest('.wb-document')
    const rows = article?.querySelectorAll<HTMLElement>('[data-source-number]')
    if (!rows || document.hidden) return null
    if (opening) {
      // With zoom, the related-minutes button may be on the last visible
      // line. Its paragraph is a stronger signal than the reading guide.
      const directed = document.activeElement?.closest<HTMLElement>('[data-source-number]') ??
        article?.querySelector<HTMLElement>('[data-source-number][aria-current="location"]')
      if (directed && article?.contains(directed)) {
        const rect = directed.getBoundingClientRect()
        if (rect.bottom > 0 && rect.top < innerHeight) return { element: directed, top: rect.top }
      }
    }
    const index = article?.querySelector<HTMLSelectElement>('.reading-progress select')?.selectedIndex
    const selected = index !== undefined && rows[index]
    if (selected) {
      const rect = selected.getBoundingClientRect()
      if (rect.bottom > 0 && rect.top < innerHeight / 1.5) return { element: selected, top: rect.top }
    }
    for (const element of rows) {
      const rect = element.getBoundingClientRect()
      if (rect.top > innerHeight / 3) break
      if (rect.bottom > innerHeight / 3) return { element, top: rect.top }
    }
    return null
  }
  function rememberOrigin() {
    prior.current = visible(true)
  }
  function returnToOrigin() {
    // If the user has since scrolled back to the original, keep the newly
    // visible passage. An unrelated page or query must never be restored.
    const anchor = visible() ?? prior.current
    prior.current = null
    if (!anchor?.element.isConnected) return false
    window.requestAnimationFrame(() => {
      if (document.hidden || !anchor.element.isConnected) return
      const delta = anchor.element.getBoundingClientRect().top - anchor.top
      if (Math.abs(delta) > 0.5) window.scrollBy?.(0, delta)
      if (anchor.element instanceof HTMLElement && root.current?.contains(document.activeElement)) {
        anchor.element.focus({ preventScroll: true })
      }
    })
    return true
  }
  return { rememberOrigin, returnToOrigin }
}

// Measure before a streamed update, then restore the same line before paint.
// Native anchoring may already have compensated, so apply only the remainder.
export function useReadingPosition(root: RefObject<HTMLElement | null>) {
  const anchor = useRef<Anchor | undefined>(undefined)
  const caret = useRef<Anchor | undefined>(undefined)
  useLayoutEffect(() => {
    const saved = anchor.current
    anchor.current = undefined
    if (!saved || document.hidden || !document.scrollingElement) return
    const element = saved.item
      ? root.current?.querySelector('[data-item="' + saved.item + '"] .mr-text') : saved.element
    if (!element?.isConnected) return
    const delta = (element === root.current ? element.getBoundingClientRect().bottom : element.getBoundingClientRect().top) - saved.top
    if (Math.abs(delta) <= 0.5) return
    const page = document.scrollingElement
    const target = page.scrollTop + delta
    if (target > page.scrollHeight - page.clientHeight) {
      // The first streamed paragraph can arrive while a short note still
      // fits on screen. Give only this open editor enough space to keep the
      // caret on its original line. The space goes away with the form.
      const form = element.closest<HTMLElement>('#meeting-notes-panel .wb-summary-editor')
      if (form) {
        const space = Math.ceil(delta + page.clientHeight - form.getBoundingClientRect().bottom)
        if (space > 0) {
          const existing = parseFloat(getComputedStyle(form).paddingBottom) || 0
          form.style.paddingBottom = existing + space + 'px'
        }
      }
    }
    page.scrollTop = target
  })
  function capture(finishing = false) {
    const container = root.current
    if (!container || document.hidden) return
    const active = document.activeElement
    if (active && active !== document.body && !container.contains(active) && !active.contains(container)) {
      const rect = active.getBoundingClientRect()
      if (rect.bottom > 0 && rect.top < innerHeight) {
        // scrollTop is rounded to device pixels. Keep the original caret
        // line across small rounding errors, but honor deliberate scrolling.
        const previous = caret.current
        const here = previous?.element === active && Math.abs(previous.top - rect.top) < 1.5
          ? previous : { element: active, top: rect.top }
        caret.current = active.closest('#meeting-notes-panel .wb-summary-editor') ? here : undefined
        anchor.current = here
        return
      }
    }
    caret.current = undefined
    const rect = container.getBoundingClientRect()
    if (rect.bottom < 0) {
      // The user has scrolled on to the transcript, including while no field is focused.
      anchor.current = { element: container, top: rect.bottom }
      return
    }
    if (!finishing) return
    for (const element of container.querySelectorAll<HTMLElement>('[data-live-item]')) {
      const line = element.getBoundingClientRect()
      if (line.bottom > 0 && line.top < innerHeight) {
        anchor.current = { element, top: line.top, item: element.dataset.liveItem }
        break
      }
    }
  }
  return capture
}
