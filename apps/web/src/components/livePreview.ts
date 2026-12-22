import { ApiError, request } from '../api'

const media = 'application/x-ndjson'
// Match the largest minutes payload accepted for adoption, including the full citation lists.
const maxLineLength = 3 * 1024 * 1024
const lists = ['highlights', 'decisions', 'actions', 'questions'] as const
type Section = typeof lists[number]
export type Activity = { name: string; data: Record<string, unknown> }
export type LivePreview = { activities?: Activity[]; answer?: string; summary?: string; checking?: true } & Partial<Record<Section, string[]>>
export type ShowPreview = (preview: LivePreview) => void

function invalid(): never { throw new ApiError(502, 'invalid_draft') }

// Only a display buffer. Never put partial text in history or return it as a completed draft.
function display(show: ShowPreview, signal: AbortSignal) {
  let value: LivePreview = {}
  const pending = new Map<string, { started: number; paint: (progress: number) => void }>()
  let frame = 0
  function draw() {
    frame = 0
    if (signal.aborted) return
    const time = performance.now()
    for (const [key, part] of pending) {
      const progress = Math.min(1, Math.max(0, time - part.started) / 85)
      part.paint(progress)
      if (progress === 1) pending.delete(key)
    }
    show(value)
    if (pending.size) frame = requestAnimationFrame(draw)
  }

  function append(field: string, index: number, text: string) {
    if (signal.aborted) return
    if (value.checking || !Number.isInteger(index) || index < 0 || index >= 12 ||
      typeof text !== 'string' || !text.trim() || text.length > (field === 'answer' ? 120000 : 2400)) invalid()
    const list = lists.find(k => field === k)
    if (!list && (index !== 0 || (field !== 'summary' && field !== 'answer'))) invalid()
    const key = field + index
    const previous = (list ? value[list]?.[index] : field === 'summary' ? value.summary : value.answer) ?? ''
    const put = (next: string) => {
      if (list) {
        const updated = (value[list] ?? []).slice()
        updated[index] = next
        value = { ...value, [list]: updated }
      } else value = { ...value, [field]: next }
    }
    // Small deltas are already paced by the model. Interpolate only bursts,
    // never delay the verified result or animate a second copy of old text.
    const tail = text.slice(previous.length)
    if (tail.length <= 3 || !text.startsWith(previous) || !window.requestAnimationFrame ||
      window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
      pending.delete(key)
      put(text)
    } else {
      const chars = typeof Intl.Segmenter === 'function'
        ? Array.from(new Intl.Segmenter().segment(tail), item => item.segment) : Array.from(tail)
      const paint = (progress: number) => put(previous + chars.slice(0, Math.max(1, Math.ceil(chars.length * progress))).join(''))
      paint(0)
      pending.set(key, { started: performance.now(), paint })
      if (!frame) frame = requestAnimationFrame(draw)
    }
    show(value)
  }
  function stop() {
    if (frame) cancelAnimationFrame(frame)
    frame = 0
    pending.clear()
  }
  return {
    append, stop,
    activity(name: string, data: Record<string, unknown>) {
      if (value.checking || typeof name !== 'string' || !name || !data || typeof data !== 'object' || Array.isArray(data)) invalid()
      value = { ...value, activities: [...(value.activities ?? []).slice(-99), { name, data }] }
      show(value)
    },
    checking() {
      if (value.checking || !Object.keys(value).length) invalid()
      // The provider has finished. Reveal any remaining characters without
      // ever treating the buffered prose as a verified response.
      for (const part of pending.values()) part.paint(1)
      stop()
      value = { ...value, checking: true }
      show(value)
    },
  }
}

export async function readLive<T>(response: Response, show: ShowPreview, signal: AbortSignal): Promise<T> {
  if (response.headers.get('Content-Type')?.split(';')[0] !== media) return response.json()
  const reader = response.body?.getReader()
  if (!reader) invalid()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const preview = display(show, signal)
  let pending = ''
  let result: T | undefined
  function cancel() {
    preview.stop()
    void reader!.cancel().catch(() => {})
  }
  signal.addEventListener('abort', cancel, { once: true })
  try {
    while (true) {
      signal.throwIfAborted()
      const { done, value } = await reader.read()
      signal.throwIfAborted()
      pending += decoder.decode(value, { stream: !done })
      const lines = pending.split('\n')
      pending = lines.pop() ?? ''
      if (pending.length > maxLineLength) invalid()
      for (const line of lines) {
        if (result !== undefined || !line || line.length > maxLineLength) invalid()
        const event = JSON.parse(line)
        if (event?.type === 'text') preview.append(event.field, event.index, event.text)
        else if (event?.type === 'activity') preview.activity(event.name, event.data)
        else if (event?.type === 'checking') preview.checking()
        else if (event?.type === 'result' && event.value && typeof event.value === 'object') result = event.value
        else if (event?.type === 'error' && Number.isInteger(event.status) && typeof event.detail === 'string') {
          throw new ApiError(event.status, event.detail)
        } else invalid()
      }
      if (done) break
    }
    if (pending || result === undefined) invalid()
    return result
  } catch (reason) {
    cancel()
    if (reason instanceof ApiError || signal.aborted) throw reason
    return invalid()
  } finally {
    preview.stop()
    signal.removeEventListener('abort', cancel)
    reader.releaseLock()
  }
}

export function liveRequest<T>(path: string, options: RequestInit, signal: AbortSignal, show?: ShowPreview) {
  if (!show) return request<T>(path, options)
  const headers = new Headers(options.headers)
  headers.set('Accept', media)
  headers.set('X-Meethen-Phases', '1')
  return request<T>(path, { ...options, headers }, response => readLive<T>(response, show, signal))
}
