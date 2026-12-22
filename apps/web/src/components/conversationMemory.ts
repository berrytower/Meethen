import { useContext, useLayoutEffect, useMemo, useReducer, useRef, useState } from 'react'
import { QueryClientContext } from '@tanstack/react-query'

// The app has one client per tab. Use only its lifetime, never the query cache,
// persistent storage, or a history entry that could be copied into another tab.
export function useTabChats<T>(tabs: WeakMap<object, Map<string, T>>) {
  const owner = useContext(QueryClientContext)
  return useMemo(() => {
    const chats = owner && tabs.get(owner)
    if (chats) return chats
    const next = new Map<string, T>()
    if (owner) tabs.set(owner, next)
    return next
  }, [tabs, owner])
}

export function useChat<T>(chats: Map<string, T>, key: string) {
  const [, refresh] = useReducer(value => value + 1, 0)
  function store(value?: T) {
    if (value) chats.set(key, value)
    else chats.delete(key)
    refresh()
  }
  return [chats.get(key), store] as const
}

type Draft = { text: string; held: string[]; sent?: string }
const drafts = new WeakMap<object, Map<string, Draft>>()

function restore(memory: Map<string, Draft>, key: string, initial?: Draft): Draft {
  const saved = memory.get(key)
  if (!initial?.text && !initial?.held.length) return saved ?? { text: '', held: [] }
  // A newly opened editor can receive input before the model list finishes
  // loading. Keep that text local, separate from any draft it just unlocked.
  if (!saved) return initial
  return { text: initial.text, held: [...initial.held, saved.text, ...saved.held].filter(Boolean) }
}

function recover(draft: Draft, composing: boolean): Draft {
  const { sent, text, held } = draft
  if (!sent) return draft
  if (!text && !composing) return { text: sent, held }
  return { text, held: [sent, ...held] }
}

// A request owns the submitted text until it completes. While it runs, keep
// an interrupted copy so unmounting is equivalent to pressing Stop.
export function useQuestions(chats: object, session: string, sending: boolean, scope: string, accountId: string) {
  const memory = useMemo(() => {
    const book = drafts.get(chats) ?? new Map<string, Draft>()
    drafts.set(chats, book)
    return book
  }, [chats])
  const composing = useRef(false)
  // A known account can still be waiting for its model list. Store that
  // question independently of both the selected model and all other accounts.
  const unbound = session === scope
  const pending = JSON.stringify(['pending', scope, accountId])
  const anonymous = JSON.stringify(['pending', scope, ''])
  const key = unbound ? pending : session
  const load = () => {
    const text = accountId ? memory.get(anonymous) : undefined
    const waiting = restore(memory, pending, text)
    return { key, draft: unbound ? waiting : restore(memory, key, waiting) }
  }
  const [entry, write] = useState(load)
  if (entry.key !== key) {
    write(load())
  }
  const { draft } = entry
  useLayoutEffect(() => {
    // Consume only the provisional drafts restored in this account's render.
    if (accountId) memory.delete(anonymous)
    if (!unbound) memory.delete(pending)
    const saved = recover(draft, composing.current)
    if (saved.text || saved.held.length) memory.set(key, saved)
    else memory.delete(key)
    if (!sending && draft.sent) write({ key, draft: saved })
  }, [draft, key, memory, sending, unbound, accountId, anonymous, pending])
  function type(text: string) { write({ key, draft: { ...draft, text } }) }
  function begin(sent: string) { write({ key, draft: { ...draft, text: '', sent } }) }
  function complete() {
    // The user may have composed a new question since begin().
    write(current => current.key === key ? { key, draft: { ...current.draft, sent: undefined } } : current)
  }
  function take(index: number) {
    if (composing.current) return
    const held = draft.held.slice()
    const [text] = held.splice(index, 1, ...(draft.text ? [draft.text] : []))
    write({ key, draft: { ...draft, text, held } })
  }
  function remove(index: number) {
    write({ key, draft: { ...draft, held: draft.held.filter((_, i) => i !== index) } })
  }
  function attachToFirstSelection(nextKey: string) {
    if (!draft.text || draft.sent || unbound) return
    memory.set(nextKey, restore(memory, nextKey, draft))
    memory.delete(key)
  }
  const unsent = !!draft.text.trim() || !!draft.held.length || !!draft.sent
  return { ...draft, unsent, composing, type, begin, complete, take, remove, attachToFirstSelection }
}
