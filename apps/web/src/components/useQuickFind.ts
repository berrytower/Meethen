import { useCallback, useEffect, useState } from 'react'

function rememberPlace() {
  const active = document.activeElement instanceof HTMLElement ? document.activeElement : document.body
  const field = active instanceof HTMLTextAreaElement || active instanceof HTMLInputElement ? active : null
  const start = field?.selectionStart
  const end = field?.selectionEnd
  const direction = field?.selectionDirection
  const selection = !field && window.getSelection()
  const range = selection && selection.rangeCount ? selection.getRangeAt(0).cloneRange() : null
  const positions: { node: HTMLElement; top: number; left: number }[] = []
  for (let node: HTMLElement | null = active; node; node = node.parentElement) {
    positions.push({ node, top: node.scrollTop, left: node.scrollLeft })
  }
  return { restore() {
    if (!active.isConnected) return
    active.focus({ preventScroll: true })
    if (field && start != null && end != null) field.setSelectionRange(start, end, direction ?? 'none')
    if (selection && range?.commonAncestorContainer.isConnected) {
      selection.removeAllRanges()
      selection.addRange(range)
    }
    for (const { node, top, left } of positions) {
      node.scrollTop = top
      node.scrollLeft = left
    }
  } }
}

function obstructed() {
  return document.querySelector('dialog[open], [aria-modal="true"], [role="dialog"]:not([hidden]), [role="alertdialog"]:not([hidden])') ||
    (window.CSS?.supports?.('selector(:popover-open)') && document.querySelector(':popover-open'))
}

export function useQuickFind(blocked: boolean) {
  const [place, setPlace] = useState<ReturnType<typeof rememberPlace>>()
  const open = useCallback(() => {
    if (!blocked && !obstructed()) setPlace(rememberPlace())
  }, [blocked])
  useEffect(() => {
    let composing = false
    const start = () => { composing = true }
    const end = () => { composing = false }
    const key = (e: globalThis.KeyboardEvent) => {
      if (e.defaultPrevented || e.repeat || e.isComposing || composing || e.keyCode === 229 ||
        e.altKey || e.shiftKey || e.ctrlKey === e.metaKey || e.key.toLowerCase() !== 'k' ||
        blocked || obstructed() || (e.target instanceof Element && e.target.closest('audio,video'))) return
      e.preventDefault()
      open()
    }
    window.addEventListener('compositionstart', start)
    window.addEventListener('compositionend', end)
    window.addEventListener('keydown', key)
    return () => {
      window.removeEventListener('compositionstart', start)
      window.removeEventListener('compositionend', end)
      window.removeEventListener('keydown', key)
    }
  }, [blocked, open])
  return { open, place, close: () => setPlace(undefined) }
}
