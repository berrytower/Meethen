import { useRef, useState, type KeyboardEvent } from 'react'
import type { MinutesContent } from './meetingMinutes'
import { patch, type Patch, type Target } from './minutesReading'
import type { RevisionSeed, RevisionSnapshot } from './minutesRevisions'

type Entry = RevisionSnapshot & { paragraph?: Target }
type History = { past: Entry[]; current: Entry; future: Entry[] }

export function useRevisionHistory(content: MinutesContent, initial?: Patch, seed?: RevisionSeed) {
  const [history, setHistory] = useState<History>(() => {
    const original: RevisionSnapshot = { draft: content, omitted: new Set() }
    const current = seed?.current ?? (initial ? { ...original, draft: patch(content, initial), paragraph: initial } : original)
    return { past: current === original ? [] : [original], current, future: [] }
  })
  const typing = useRef<Target | undefined>(undefined)
  const endTyping = () => { typing.current = undefined }
  function record(next: Entry, field?: Target) {
    // Typing within the same focused field is one document edit. Its native
    // undo stack remains available while focus stays inside the textarea.
    const continuous = field && typing.current?.field === field.field && typing.current.index === field.index
    typing.current = field
    setHistory(({ past, current }) => ({
      past: continuous ? past : [...past, current], current: next, future: [],
    }))
  }
  function step(forward: boolean) {
    endTyping()
    setHistory(state => {
      const { past, current, future } = state
      const next = (forward ? future : past).at(-1)
      if (!next) return state
      return forward
        ? { past: [...past, current], current: next, future: future.slice(0, -1) }
        : { past: past.slice(0, -1), current: next, future: [...future, current] }
    })
  }
  return { current: history.current, canUndo: !!history.past.length, canRedo: !!history.future.length, record, endTyping, step }
}

export function revisionShortcut(event: KeyboardEvent) {
  if (event.defaultPrevented || (!event.ctrlKey && !event.metaKey) || event.altKey ||
    event.nativeEvent.isComposing || event.keyCode === 229 ||
    (event.target instanceof Element && event.target.closest('input, textarea, select, [contenteditable], [role="textbox"]'))) return
  const key = event.key.toLowerCase()
  if (key === 'z') return event.shiftKey ? 'redo' : 'undo'
  if (key === 'y' && !event.shiftKey) return 'redo'
}
