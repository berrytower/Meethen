import { useLayoutEffect, useRef, useState } from 'react'
import type { LivePreview } from './livePreview'
import './conversation.css'

type Anchor = { owner: Element; scroll: number; top: number }
type Pending = { fieldTop?: number; anchor?: Anchor; answerTop?: number; previous: unknown }

function offscreen(element?: HTMLElement | null) {
  if (document.hidden || !element || element.closest('[hidden]')) return true
  const box = element.getBoundingClientRect()
  if (!box.height) return false
  let top = 0
  let bottom = innerHeight
  for (let node = element.parentElement; node; node = node.parentElement) {
    const style = getComputedStyle(node)
    if (style.visibility === 'hidden' || style.display === 'none') return true
    if (!/^(auto|scroll|hidden)$/.test(style.overflowY)) continue
    const parent = node.getBoundingClientRect()
    if (!parent.height) continue
    top = Math.max(top, parent.top)
    bottom = Math.min(bottom, parent.bottom)
  }
  return box.bottom <= top || box.top >= bottom
}

// Keep the focused field visible when the model picker arrives or the pane
// changes size. Never move the article or follow a reader scrolling the pane.
export function revealPanelInput(panel: HTMLElement, content: HTMLElement) {
  let last = panel.scrollTop
  function position() {
    if (document.hidden || Math.abs(panel.scrollTop - last) > 1 || !panel.clientHeight) return
    const field = content.querySelector('textarea')
    if (!field || field !== document.activeElement) return
    const rect = (field.closest('.mr-composer') ?? field).getBoundingClientRect()
    const box = panel.getBoundingClientRect()
    const gap = rect.bottom - box.bottom + 12
    if (gap > 0 && rect.top > box.top) panel.scrollTop += gap
    last = panel.scrollTop
  }
  position()
  if (typeof ResizeObserver === 'undefined') return
  const observer = new ResizeObserver(position)
  observer.observe(content)
  if (panel !== content) observer.observe(panel)
  // The rail itself has a fixed height. The account and model rows can
  // grow independently while the selected model loads.
  const options = content.querySelector('.mr-options')
  if (options) observer.observe(options)
  return () => observer.disconnect()
}

function scrollOwner(field: HTMLTextAreaElement) {
  const panel = field.closest<HTMLElement>('.mr-panel, .meeting-rail-panel')
  if (panel) return panel
  const tools = field.closest<HTMLElement>('.meeting-tools')
  if (tools && /^(auto|scroll)$/.test(getComputedStyle(tools).overflowY)) return tools
  return document.scrollingElement
}

// The transcript must stay put when the conversation occupies its own column.
// In a single column, don't compensate so far that the first reply is above the screen.
function placeComposer(field: HTMLTextAreaElement, button: HTMLButtonElement | null, log: HTMLElement | null, top: number) {
  const owner = scrollOwner(field)
  if (!owner) return
  const box = owner === document.scrollingElement ? null : owner.getBoundingClientRect()
  const start = box ? Math.max(0, box.top) + 8 : 56
  const end = Math.min(innerHeight, box?.bottom ?? innerHeight) - 8
  const rect = field.getBoundingClientRect()
  const logTop = log?.getBoundingClientRect().top ?? rect.top
  const controls = Math.max(rect.bottom, button?.getBoundingClientRect().bottom ?? 0)
  const bottom = controls - logTop <= end - start ? controls : rect.bottom
  const delta = Math.max(bottom - end, Math.min(rect.top - top, logTop - start))
  if (Math.abs(delta) > 0.5) owner.scrollTop += delta
  return { owner, scroll: owner.scrollTop, top: field.getBoundingClientRect().top }
}

// Only the active send can paint a preview. The caller owns the verified turns.
export function useConversation(sending: boolean, latest: { answer: string } | undefined, session: string) {
  const thread = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  const sendButton = useRef<HTMLButtonElement>(null)
  const pending = useRef<Pending | null>(null)
  const mounted = useRef<HTMLDivElement | null>(null)
  const [partial, display] = useState<LivePreview>()
  const preview = partial?.answer ?? ''
  const [unread, notify] = useState(false)
  const [paused, pause] = useState(false)
  const automatic = useRef(0)

  function begin(signal: AbortSignal) {
    const request = { fieldTop: input.current?.getBoundingClientRect().top, previous: latest }
    pending.current = request
    display(undefined)
    notify(false)
    return (value: LivePreview) => {
      if (value.answer && pending.current === request && !signal.aborted && !document.hidden) display(value)
    }
  }

  function move(log: HTMLDivElement, top: number) {
    log.scrollTop = Math.max(0, top)
    automatic.current = log.scrollTop
  }

  function onScroll() {
    const log = thread.current
    if (!log || document.hidden) return
    if (log.scrollHeight - log.clientHeight - log.scrollTop <= 2) {
      automatic.current = log.scrollTop
      pause(false)
      if (!offscreen(log)) notify(false)
    } else if (Math.abs(log.scrollTop - automatic.current) > 1) pause(true)
  }

  function resume() {
    const log = thread.current
    if (!log) return
    move(log, log.scrollHeight - log.clientHeight)
    pause(false)
    notify(false)
    input.current?.focus({ preventScroll: true })
  }

  function jump() {
    const text = thread.current?.lastElementChild?.querySelector<HTMLElement>('[data-answer]')
    if (!text) return
    text.focus({ preventScroll: true })
    text.scrollIntoView?.({ block: 'nearest' })
    notify(false)
  }

  useLayoutEffect(() => {
    pending.current = null
    display(undefined)
    notify(false)
    pause(false)
    automatic.current = 0
    mounted.current = null
  }, [session])

  useLayoutEffect(() => {
    if (!sending) return
    function hide() {
      if (!document.hidden) return
      display(undefined)
      pause(true)
    }
    document.addEventListener('visibilitychange', hide)
    return () => document.removeEventListener('visibilitychange', hide)
  }, [sending])

  useLayoutEffect(() => {
    const request = pending.current
    const log = thread.current
    const opened = mounted.current !== log
    mounted.current = log
    if (!sending) {
      pending.current = null
      display(undefined)
    }
    if (!log) { pause(false); notify(false) }
    if (!request && !opened) return
    const field = input.current
    const focused = document.activeElement
    const active = focused === document.body || focused === field || focused === sendButton.current
    const arrived = request && !sending && latest && latest !== request.previous
    if (arrived && (document.hidden || !active && focused !== log)) notify(true)
    if (document.hidden) return

    // Cancelling a first send can remove the log entirely. Restore the editable
    // question before checking for the log, unless the reader has moved on.
    if (request && !sending && request.previous === latest) {
      if (active && field && !field.readOnly && !field.matches(':disabled, [hidden] *')) {
        const anchor = request.anchor
        if (anchor && anchor.owner === scrollOwner(field) && Math.abs(anchor.owner.scrollTop - anchor.scroll) <= 1) {
          const restored = placeComposer(field, sendButton.current, null, anchor.top)
          // A stopped request can restore another unsent question in a
          // second React commit. Measure that row before the next paint too.
          if (restored) window.requestAnimationFrame(() => {
            if (document.hidden || !field.isConnected || document.activeElement !== field ||
                pending.current || field !== input.current || field.matches(':disabled, [hidden] *') ||
                restored.owner !== scrollOwner(field) || Math.abs(restored.owner.scrollTop - restored.scroll) > 1) return
            placeComposer(field, sendButton.current, null, restored.top)
          })
        }
        field.focus({ preventScroll: true })
      }
      return
    }
    if (!log) return
    if (request?.fieldTop !== undefined && field) {
      const top = request.fieldTop
      delete request.fieldTop
      if (active) request.anchor = placeComposer(field, sendButton.current, log, top)
      if (active && window.matchMedia?.('(pointer: fine)').matches) field.focus({ preventScroll: true })
    }
    const bottom = Math.max(0, log.scrollHeight - log.clientHeight)
    // Layout may run before the browser dispatches the user's scroll event.
    const changed = Math.abs(log.scrollTop - automatic.current) > 1
    if (!opened && (paused || changed || (!active && focused !== log))) {
      pause(bottom > log.scrollTop + 2)
      if (arrived) notify(true)
      return
    }
    if (sending) {
      move(log, bottom)
      const partial = log.lastElementChild?.querySelector<HTMLElement>('[aria-live="off"]')
      if (request && partial) request.answerTop = partial.offsetTop - log.scrollTop
      return
    }

    // Start long JSON replies and restored chats at the answer. After a
    // stream, keep its last visible lines above the new citations and actions.
    const text = log.lastElementChild?.querySelector<HTMLElement>('[data-answer]')
    if (text) {
      const author = text.previousElementSibling as HTMLElement | null
      const top = request?.answerTop !== undefined && preview && latest?.answer.startsWith(preview)
        ? text.offsetTop - request.answerTop : author?.offsetTop ?? text.offsetTop
      move(log, Math.min(bottom, top))
      if (arrived && offscreen(text)) notify(true)
    }
  }, [latest, preview, sending, paused, session])

  return { thread, input, sendButton, preview, checking: partial?.checking, begin, onScroll, paused, resume, unread, jump }
}
