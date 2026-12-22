import { useState } from 'react'
import type { QueryClient } from '@tanstack/react-query'
import { request } from './api'
import type { ActionItem } from './types'

export function followupPath(id: string, caseId?: string) {
  const params = new URLSearchParams({ action: id })
  if (caseId) params.set('case', caseId)
  return '/followups?' + params
}

export async function listFollowups(caseId: string, signal: AbortSignal) {
  const items = new Map<string, ActionItem>()
  for (let offset = 0; ; offset += 300) {
    const params = new URLSearchParams({ review_status: 'confirmed', limit: '300', offset: String(offset) })
    if (caseId) params.set('case_id', caseId)
    const rows = await request<ActionItem[]>('/action-items?' + params, { signal })
    const before = items.size
    for (const item of rows) items.set(item.id, item)
    if (rows.length < 300) return [...items.values()].filter(item => !caseId || !item.case_id || item.case_id === caseId)
    if (items.size === before) throw new Error('Repeated page of tasks')
  }
}

export function postFollowup<T>(route: string, body: object) {
  return request<T>('/action-items' + (route ? '/' + route : ''), {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...body, confirmed: true }),
  })
}

export function updateFollowups(cache: QueryClient, updated: ActionItem[], caseId: string) {
  const changes = new Map(updated.map(item => [item.id, item]))
  cache.setQueryData<ActionItem[]>(['followups', caseId], rows => rows?.map(row => changes.get(row.id) ?? row))
  for (const name of ['actions', 'followups', 'meeting', 'action-history']) {
    void cache.invalidateQueries({ queryKey: [name] })
  }
}

export function completionPatch(item: ActionItem): Partial<ActionItem> {
  return { workflow_status: item.workflow_status === 'done' ? 'open' : 'done' }
}

// Callers key the editor by scope so changing cases can never carry a draft into another case.
export function useTabDraft<T>(key: string, blank: T, valid: (value: T) => boolean) {
  const [draft, setDraft] = useState(() => {
    try {
      const value = JSON.parse(sessionStorage.getItem(key) || 'null')
      if (value && valid(value)) return value as T
    } catch { /* Use an in-memory draft if storage is unavailable. */ }
    return blank
  })
  const [local, setLocal] = useState(true)
  function edit(next: T | null) {
    setDraft(next ?? blank)
    try {
      if (next) sessionStorage.setItem(key, JSON.stringify(next))
      else sessionStorage.removeItem(key)
      setLocal(true)
    } catch { setLocal(false) }
  }
  return { draft, edit, local }
}
