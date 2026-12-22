import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent } from 'react'
import { appearanceChanged, navigationChanged, navKey, widthKey, railLimits } from '../appearance'

const { min: minWidth, max: maxWidth } = railLimits

function preference(key: string) {
  try { return window.localStorage.getItem(key) } catch { return null }
}

function remember(key: string, value: string | null) {
  try {
    if (value === null) window.localStorage.removeItem(key)
    else window.localStorage.setItem(key, value)
  } catch { /* These controls also work without persistent browser storage. */ }
}

function savedWidth() {
  const width = Number(preference(widthKey))
  return Number.isInteger(width) && width >= minWidth && width <= maxWidth ? width : null
}

// Anchor the text under the reader's eye before changing its line breaks.
// This is local to a layout change, never a saved reading position.
function readingAnchor() {
  if (window.scrollY <= 0 || document.hidden) return
  const line = window.innerHeight / 3
  const blocks = document.querySelectorAll<HTMLElement>(
    '.wb-utterance, .minutes-group [data-item] > :is(.mr-text,textarea), [data-live-item], .wb-summary-section',
  )
  for (const block of blocks) {
    const rect = block.getBoundingClientRect()
    if (rect.height <= 0 || rect.bottom <= line || rect.top >= window.innerHeight) continue
    const caret = document.caretPositionFromPoint?.(rect.left + rect.width / 2, line)
    if (caret?.offsetNode.nodeType === Node.TEXT_NODE && block.contains(caret.offsetNode)) {
      const range = document.createRange()
      range.setStart(caret.offsetNode, caret.offset)
      range.collapse(true)
      if (range.getClientRects().length) return { element: range, top: range.getBoundingClientRect().top }
    }
    return { element: block, top: rect.top }
  }
}

const availableWidth = () => document.documentElement.clientWidth || window.innerWidth

export function useWorkbenchLayout(meetingPath?: string) {
  const [viewport, setViewport] = useState(availableWidth)
  const [compact, setCompact] = useState(() => preference(navKey) === '1')
  const [chosen, setChosen] = useState(savedWidth)
  const [focusedPath, setFocusedPath] = useState<string>()
  const focused = !!meetingPath && focusedPath === meetingPath
  const anchor = useRef<ReturnType<typeof readingAnchor>>(undefined)
  const drag = useRef<{ x: number; width: number; before: number | null } | null>(null)
  useLayoutEffect(() => {
    const sync = () => { setCompact(preference(navKey) === '1'); setChosen(savedWidth()) }
    window.addEventListener(appearanceChanged, sync)
    return () => window.removeEventListener(appearanceChanged, sync)
  }, [])
  useLayoutEffect(() => {
    const measure = () => setViewport(availableWidth())
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure)
    observer?.observe(document.documentElement)
    window.addEventListener('resize', measure)
    return () => { observer?.disconnect(); window.removeEventListener('resize', measure) }
  }, [])
  useLayoutEffect(() => {
    const saved = anchor.current
    anchor.current = undefined
    if (saved && document.scrollingElement) {
      document.scrollingElement.scrollTop += saved.element.getBoundingClientRect().top - saved.top
    }
  })
  useEffect(() => {
    if (!focused) { setFocusedPath(undefined); return }
    const escape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || event.keyCode === 229 ||
        document.querySelector('dialog[open]') || (event.target instanceof Element &&
          event.target.closest('input, textarea, select, [contenteditable], details[open], [role="dialog"]'))) return
      anchor.current = readingAnchor()
      setFocusedPath(undefined)
    }
    window.addEventListener('keydown', escape)
    return () => window.removeEventListener('keydown', escape)
  }, [focused])

  const navigation = compact ? 72 : viewport < 1240 ? 210 : 236
  const gap = viewport < 1240 ? 20 : 24
  const pad = viewport < 1240 ? 16 : Math.max(28, Math.floor((viewport - navigation - 1540) / 2))
  // The main column has a 16px outer inset and two 1px borders.
  const maximum = Math.max(minWidth, Math.min(maxWidth, viewport - navigation - 18 - 2 * pad - gap - 544))
  const clamp = (width: number) => Math.min(maximum, Math.max(minWidth, Math.round(width)))
  const width = clamp(chosen ?? Math.min(520, viewport * 0.3))
  const style = {
    '--wb-navigation': navigation + 'px',
    '--meeting-gap': gap + 'px',
    '--meeting-pad': pad + 'px',
    '--meeting-rail': width + 'px',
    '--meeting-rail-right': pad + 17 + 'px',
  } as CSSProperties

  function toggleNavigation() {
    anchor.current = readingAnchor()
    setCompact(!compact)
    remember(navKey, compact ? null : '1')
    window.dispatchEvent(new CustomEvent(navigationChanged, { detail: !compact }))
  }
  function toggleFocus() {
    anchor.current = readingAnchor()
    setFocusedPath(focused ? undefined : meetingPath)
  }
  function resize(next: number | null, persist = true) {
    const value = next === null ? null : clamp(next)
    if (chosen === value) return
    anchor.current = readingAnchor()
    setChosen(value)
    if (persist) remember(widthKey, value === null ? null : String(value))
  }
  const separator = {
    'aria-valuemin': minWidth, 'aria-valuemax': maximum, 'aria-valuenow': width,
    onKeyDown(event: KeyboardEvent) {
      if (event.nativeEvent.isComposing || event.keyCode === 229 || event.altKey || event.metaKey || event.ctrlKey) return
      const step = event.shiftKey ? 48 : 12
      switch (event.key) {
        case 'ArrowLeft': resize(width + step); break
        case 'ArrowRight': resize(width - step); break
        case 'Home': resize(minWidth); break
        case 'End': resize(maximum); break
        case 'Enter': resize(null); break
        default: return
      }
      event.preventDefault()
    },
    onDoubleClick() { resize(null) },
    onPointerDown(event: PointerEvent) {
      if (event.button !== 0 || !event.isPrimary) return
      event.currentTarget.setPointerCapture(event.pointerId)
      drag.current = { x: event.clientX, width, before: chosen }
    },
    onPointerMove(event: PointerEvent) {
      const start = drag.current
      if (start && event.isPrimary) resize(start.width + start.x - event.clientX, false)
    },
    onPointerUp(event: PointerEvent) {
      if (!event.isPrimary || !drag.current) return
      if (chosen !== drag.current.before && chosen !== null) remember(widthKey, String(chosen))
      drag.current = null
    },
    onLostPointerCapture() {
      if (drag.current) resize(drag.current.before, false)
      drag.current = null
    },
  }
  return { compact, focused, style, toggleFocus, toggleNavigation, separator }
}
