import { afterEach, expect, test, vi } from 'vitest'
import * as api from '../api'
import { liveRequest, readLive } from './livePreview'

const headers = { 'Content-Type': 'application/x-ndjson; charset=utf-8' }
const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value) + '\n')
const first = { type: 'text', field: 'answer', index: 0, text: '先試辦兩間。' }
const last = { type: 'result', value: { answer: '僅限兩間。', citations: [2] } }

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

test('opts in only for live requests and shows checking only after a checking event, preserving the full preview', async () => {
  const show = vi.fn()
  const signal = new AbortController().signal
  let stream!: ReadableStreamDefaultController<Uint8Array>
  const body = new ReadableStream<Uint8Array>({ start(controller) { stream = controller } })
  const request = vi.spyOn(api, 'request').mockImplementationOnce((_path, _options, read) => read!(new Response(body, { headers })))
    .mockResolvedValueOnce(last.value)
  const done = liveRequest('/test', { headers: { 'X-Meethen-Draft': '1' } }, signal, show)
  stream.enqueue(bytes(first))
  await vi.waitFor(() => expect(show).toHaveBeenCalled())
  expect(show.mock.lastCall?.[0].checking).toBeUndefined()
  stream.enqueue(bytes({ type: 'checking' }))
  await vi.waitFor(() => expect(show).toHaveBeenLastCalledWith({ answer: first.text, checking: true }))
  stream.enqueue(bytes(last))
  stream.close()
  expect(await done).toEqual(last.value)
  const optedIn = new Headers(request.mock.calls[0][1]?.headers)
  expect(optedIn.get('X-Meethen-Draft')).toBe('1')
  expect(optedIn.get('X-Meethen-Phases')).toBe('1')
  await liveRequest('/test', {}, signal)
  expect(new Headers(request.mock.calls[1][1]?.headers).has('X-Meethen-Phases')).toBe(false)
})

test('reports batch progress without text and only returns the checked result', async () => {
  const batch = { name:'batch', data:{ current:2, total:3, stage:'merge' } }
  const events = [{ type:'activity', ...batch }, { type:'checking' }, last]
  const response = new Response(new Uint8Array(events.flatMap(event => Array.from(bytes(event)))), { headers })
  const show = vi.fn()
  expect(await readLive(response,show,new AbortController().signal)).toEqual(last.value)
  expect(show).toHaveBeenCalledWith({ activities:[batch] })
  expect(show).toHaveBeenLastCalledWith({ activities:[batch], checking:true })
})

test('a verified draft with many citations survives chunk boundaries', async () => {
  const citations = Array.from({ length: 1200 }, (_, i) => String(i).padStart(36, '0'))
  const items = Array.from({ length: 12 }, () => ({ text: '已核對', citations }))
  const value = { content: { summary: items[0], decisions: items, actions: items } }
  const data = bytes({ type: 'result', value })
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(data.slice(0, -10))
      controller.enqueue(data.slice(-10))
      controller.close()
    },
  })
  const response = new Response(body, { headers })
  expect(await readLive(response, vi.fn(), new AbortController().signal)).toEqual(value)
})

test('reads a split UTF-8 character before the response ends and handles coalesced events', async () => {
  vi.stubGlobal('matchMedia', () => ({ matches: true }))
  const show = vi.fn()
  let stream!: ReadableStreamDefaultController<Uint8Array>
  const body = new ReadableStream<Uint8Array>({ start(controller) { stream = controller } })
  const done = readLive(new Response(body, { headers }), show, new AbortController().signal)
  const chunk = bytes(first)
  const start = chunk.findIndex(x => x > 127) + 1
  stream.enqueue(chunk.slice(0, start))
  stream.enqueue(chunk.slice(start))
  await vi.waitFor(() => expect(show).toHaveBeenCalledWith({ answer: first.text }))
  stream.enqueue(new Uint8Array([...bytes({ ...first, text: '僅限兩間。' }), ...bytes(last)]))
  stream.close()
  expect(await done).toEqual(last.value)
  expect(show).toHaveBeenCalledTimes(2)
})

test('stopping drops both the read and the next frame without waiting for the server', async () => {
  const cancel = vi.fn()
  vi.stubGlobal('requestAnimationFrame', () => 42)
  vi.stubGlobal('cancelAnimationFrame', vi.fn())
  const show = vi.fn()
  const controller = new AbortController()
  const body = new ReadableStream({ start(stream) { stream.enqueue(bytes(first)) }, cancel })
  const done = readLive(new Response(body, { headers }), show, controller.signal)
  await vi.waitFor(() => expect(show).toHaveBeenCalledWith({ answer: '先' }))
  controller.abort()
  await expect(done).rejects.toMatchObject({ name: 'AbortError' })
  expect(cancel).toHaveBeenCalledTimes(1)
  expect(cancelAnimationFrame).toHaveBeenCalledWith(42)
})

test.each([
  [[first], 502],
  [[{ ...first, field: 'suggestion' }, last], 502],
  [[first, { type: 'error', status: 409, detail: 'preview_changed' }], 409],
  [[last, first], 502],
  [[{ type: 'checking' }, last], 502],
  [[first, { type: 'checking' }, first, last], 502],
  [[first, { type: 'checking' }, { type: 'checking' }, last], 502],
] as const)('rejects an incomplete or invalid response %j', async (events, status) => {
  const body = new Uint8Array(events.flatMap(event => Array.from(bytes(event))))
  const done = readLive(new Response(body, { headers }), vi.fn(), new AbortController().signal)
  await expect(done).rejects.toMatchObject({ status })
})

test('accepts a complete JSON reply without replaying it', async () => {
  const show = vi.fn()
  const response = new Response(JSON.stringify(last.value), { headers: { 'Content-Type': 'application/json' } })
  expect(await readLive(response, show, new AbortController().signal)).toEqual(last.value)
  expect(show).not.toHaveBeenCalled()
})
