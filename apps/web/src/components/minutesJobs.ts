import { useSyncExternalStore } from 'react'
import { useQueryClient, type QueryClient } from '@tanstack/react-query'
import { ApiError } from '../api'
import type { LivePreview } from './livePreview'
import { canSave, minutes, type MinutesContent, type MinutesPreview } from './meetingMinutes'

// One browser tab only. An approval is consumed exactly once, even across route
// changes. Partial output stays separate from a checked, editable draft.
type Task = {
  id: string
  title: string
  caseId: string | null
  preview: MinutesPreview
  controller: AbortController
} & (
  | { state: 'generating'; partial?: LivePreview }
  | { state: 'draft'; content: MinutesContent }
  | { state: 'failed'; error: unknown }
)
type Listener = () => void
class MinutesJobs {
  private tasks: Task[] = []
  private extended = new WeakSet<MinutesPreview>()
  claimExtension(task: Task, caseId?: string) {
    if (!this.tasks.includes(task) || task.state !== 'draft' || task.caseId !== (caseId ?? null)) return false
    const { preview } = task
    if (!preview.extend || this.extended.has(preview)) return false
    this.extended.add(preview)
    return true
  }
  private listeners = new Set<Listener>()
  readonly before = new Map<string, (finishing: boolean) => void>()
  snapshot = () => this.tasks
  subscribe = (notify: Listener) => {
    this.listeners.add(notify)
    return () => { this.listeners.delete(notify) }
  }
  private set(id: string, next?: Task) {
    this.before.get(id)?.(next?.state === 'draft')
    const all = this.tasks.filter(task => task.id !== id)
    this.tasks = next ? [next, ...all] : all
    this.listeners.forEach(notify => notify())
  }
  clear(id: string) {
    const task = this.tasks.find(item => item.id === id)
    if (!task) return
    task.controller.abort()
    this.set(id)
  }
  async start(id: string, title: string, preview: MinutesPreview, caseId: string | null) {
    if (this.tasks.some(task => task.id === id)) return
    const controller = new AbortController()
    const base = { controller, preview, id, title, caseId }
    const { signal } = controller
    this.set(id, { ...base, state: 'generating' })
    try {
      const { content } = await minutes.generate(preview.token, signal, partial => {
        if (!signal.aborted) this.set(id, { ...base, state: 'generating', partial })
      })
      if (signal.aborted) return
      if (!canSave(content, preview.sources)) throw new ApiError(422, 'invalid_draft')
      this.set(id, { ...base, state: 'draft', content })
    } catch (error) {
      if (!signal.aborted) this.set(id, { ...base, state: 'failed', error })
    }
  }
}

const queues = new WeakMap<QueryClient, MinutesJobs>()
export function minutesJobs(client: QueryClient) {
  let queue = queues.get(client)
  if (!queue) {
    queue = new MinutesJobs()
    queues.set(client, queue)
  }
  return queue
}

export function useMinutesJobs() {
  const queue = minutesJobs(useQueryClient())
  const tasks = useSyncExternalStore(queue.subscribe, queue.snapshot)
  return { queue, tasks }
}
