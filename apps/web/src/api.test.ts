import { afterEach, expect, test, vi } from 'vitest'
import fixture from '../qa/fixture.json'
import { api } from './api'

afterEach(() => { vi.unstubAllGlobals() })

test('a repeated full page cannot cause an infinite loop', async () => {
  const page = Array.from({ length: 300 }, (_, index) => ({ id: String(index) }))
  const fetch = vi.fn().mockImplementation(async () => Response.json(page))
  vi.stubGlobal('fetch', fetch)
  await expect(api.actionItems()).rejects.toThrow('same page')
  expect(fetch).toHaveBeenCalledTimes(2)
})

const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } })

test('requests only the selected passage IDs in bounded batches, and omits missing passages', async () => {
  const ids = Array.from({ length: 103 }, (_, i) => 'id-' + i)
  const sizes: number[] = []
  vi.stubGlobal('fetch', vi.fn(async (input: string) => {
    const requested = new URL(input, 'http://localhost').searchParams.getAll('ids')
    sizes.push(requested.length)
    return json(requested.filter(id => id !== 'id-1').map(id => ({ ...fixture.transcript[0], id })))
  }))
  const selected = await api.transcriptSegments('long', [...ids, ids[0]])
  expect(sizes).toEqual([100, 3])
  expect(selected.map(row => row.id)).toEqual(ids.filter(id => id !== 'id-1'))
})

test('a missing citation never triggers a full transcript fetch or includes unrelated passages', async () => {
  const fetch = vi.fn(async () => json([{ ...fixture.transcript[0], id: 'unrelated' }]))
  vi.stubGlobal('fetch', fetch)
  expect(await api.transcriptSegments('meeting', ['missing'])).toEqual([])
  expect(fetch).toHaveBeenCalledTimes(1)
})

test('loads every transcript page, including a cited source beyond segment 2000', async () => {
  const segments = Array.from({ length: 2001 }, (_, index) => ({ ...fixture.transcript[0], id: `segment-${index}`, sequence: index, text: index === 2000 ? '最後一頁的原話仍可核對。' : `逐字稿片段 ${index}` }))
  const requests: string[] = []
  vi.stubGlobal('fetch', vi.fn(async (input: string) => {
    requests.push(input)
    const url = new URL(input, 'http://localhost')
    expect(url.searchParams.get('limit')).toBe('2000')
    const offset = Number(url.searchParams.get('offset'))
    return json(segments.slice(offset, offset + 2000))
  }))

  const transcript = await api.transcript('long-meeting')

  expect(transcript).toHaveLength(2001)
  expect(transcript.find(segment => segment.id === 'segment-2000')?.text).toBe('最後一頁的原話仍可核對。')
  expect(new Set(transcript.map(segment => segment.id)).size).toBe(2001)
  expect(requests).toEqual([
    '/api/v1/meetings/long-meeting/transcript?limit=2000&offset=0',
    '/api/v1/meetings/long-meeting/transcript?limit=2000&offset=2000',
  ])
})

test('finishes an exact transcript page boundary after the empty following page', async () => {
  const segments = Array.from({ length: 2000 }, (_, index) => ({ ...fixture.transcript[0], id: `segment-${index}` }))
  const fetchMock = vi.fn(async (input: string) => json(input.includes('offset=0') ? segments : []))
  vi.stubGlobal('fetch', fetchMock)

  expect(await api.transcript('exact-boundary')).toHaveLength(2000)
  expect(fetchMock).toHaveBeenCalledTimes(2)
})

test('rejects a later transcript page failure instead of returning a partial transcript', async () => {
  const firstPage = Array.from({ length: 2000 }, (_, index) => ({ ...fixture.transcript[0], id: `segment-${index}` }))
  vi.stubGlobal('fetch', vi.fn(async (input: string) => input.includes('offset=0') ? json(firstPage) : json({ detail: 'The remaining transcript is unavailable' }, 503)))

  await expect(api.transcript('failed-second-page')).rejects.toThrow('The remaining transcript is unavailable')
})

test('meeting browsing includes records beyond the first 200 without duplicates', async () => {
  const meetings = Array.from({ length: 201 }, (_, index) => ({ ...fixture.meeting, id: `meeting-${index}`, title: `Meeting ${index}` }))
  const requests: string[] = []
  vi.stubGlobal('fetch', vi.fn(async (input: string) => {
    requests.push(input)
    const url = new URL(input, 'http://localhost')
    expect(url.searchParams.get('limit')).toBe('200')
    const offset = Number(url.searchParams.get('offset'))
    return json(meetings.slice(offset, offset + 200))
  }))

  const result = await api.meetings()
  expect(result).toHaveLength(201)
  expect(result.at(-1)?.id).toBe('meeting-200')
  expect(requests).toEqual(['/api/v1/meetings?limit=200&offset=0', '/api/v1/meetings?limit=200&offset=200'])
})

test('a retained decision remains reachable past the first 300 entries', async () => {
  const items = Array.from({ length: 301 }, (_, i) => ({ id: String(i), meeting_id: i < 300 ? 'live' : null }))
  const get = vi.fn(async (input: string) => {
    const offset = Number(new URL(input, 'http://localhost').searchParams.get('offset'))
    return json(items.slice(offset, offset + 300))
  })
  vi.stubGlobal('fetch', get)
  await expect(api.decisions()).resolves.toEqual(items)
  expect(get).toHaveBeenCalledTimes(2)
})
