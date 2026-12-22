import type { MouseEvent } from 'react'

// A native hash entry has no router history index. Jump within this page without
// creating one, so Back can still offer to keep an unsaved draft on the next page.
export function focusSection(event: MouseEvent<HTMLAnchorElement>) {
  if (event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return
  const target = document.getElementById(event.currentTarget.hash.slice(1))
  if (!target) return
  event.preventDefault()
  target.focus({ preventScroll: true })
  target.scrollIntoView?.({ block: 'start' })
}
