import { caseQuery, request } from '../api'

export type Reminder = {
  id: string; text: string; due_at: string; meeting_id: string | null
  revision: number; state: 'pending' | 'done' | 'cancelled'
}
const path = '/assistant/reminders'
const headers = { 'Content-Type': 'application/json' }
export const reminders = {
  key: ['private-reminders'],
  list: (signal: AbortSignal) => request<Reminder[]>(path, { signal, cache: 'no-store' }),
  save: (entry: Reminder, caseId?: string) => {
    const { id, text, due_at, meeting_id, revision, state } = entry
    return request<Reminder>(path + (revision ? '/' + encodeURIComponent(id) : '') + caseQuery(caseId), {
      method: revision ? 'PUT' : 'POST', headers, cache: 'no-store',
      body: JSON.stringify(revision ? { text, due_at, state, revision } : { text, due_at, meeting_id, request_id: id }),
    })
  },
}
