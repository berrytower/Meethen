import { afterEach, expect, test, vi } from 'vitest'

afterEach(() => { vi.unstubAllGlobals(); vi.resetModules() })

test('a damaged position is ignored and a new passage replaces it', async () => {
  let value: string | null = 'broken JSON'
  vi.stubGlobal('localStorage', {
    getItem: () => value, setItem: (_key: string, raw: string) => { value = raw }, removeItem: () => { value = null },
  })
  const { readingPlace, setReadingPlace, forgetMeetingPlace } = await import('./readingPlace')
  expect(readingPlace()).toBeNull()
  value = JSON.stringify({ kind: 'audio', meetingId: 'a', ms: -10 })
  expect(readingPlace()).toBeNull()
  const passage = { meetingId: 'a', kind: 'passage', number: 65, segmentId: 'b' } as const
  setReadingPlace(passage)
  expect(readingPlace()).toEqual(passage)
  forgetMeetingPlace('a', 'audio')
  forgetMeetingPlace('another')
  expect(readingPlace()).toEqual(passage)
  forgetMeetingPlace('a')
  expect(value).toBeNull()
})

test('quota failure preserves a new position in memory and removes the obsolete disk value', async () => {
  let disk: string | null = JSON.stringify({ meetingId: 'old', kind: 'audio', ms: 1800 })
  vi.stubGlobal('localStorage', {
    getItem: () => disk, setItem: () => { throw new DOMException('Full', 'QuotaExceededError') },
    removeItem: () => { disk = null },
  })
  const { readingPlace, setReadingPlace, temporaryReadingPlace } = await import('./readingPlace')
  const recent = { meetingId: 'next', kind: 'audio', ms: 4567 } as const
  setReadingPlace(recent)
  expect(disk).toBeNull()
  expect(readingPlace()).toEqual(recent)
  expect(temporaryReadingPlace()).toBe(true)
  setReadingPlace(null)
  expect(readingPlace()).toBeNull()
})

test('keeps the last position per meeting across reloads and only clears the requested source', async () => {
  const disk = new Map<string, string>()
  const passage = { meetingId: 'a', kind: 'passage', number: 65, segmentId: 'p65' } as const
  const audio = { meetingId: 'b', kind: 'audio', ms: 4600 } as const
  disk.set('meethen.reading-place.v1', JSON.stringify(passage))
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => disk.get(key) ?? null, setItem: (key: string, raw: string) => { disk.set(key, raw) },
    removeItem: (key: string) => { disk.delete(key) },
  })
  const first = await import('./readingPlace')
  first.setReadingPlace(audio)
  vi.resetModules()
  const { readingPlace, setReadingPlace, forgetMeetingPlace } = await import('./readingPlace')
  expect(readingPlace()).toEqual(audio)
  expect(readingPlace('a')).toEqual(passage)
  expect(readingPlace('b')).toEqual(audio)
  expect(readingPlace('c')).toBeNull()
  const next = { ...passage, segmentId: 'p66', number: 66, text: 'private text', title: 'private title' }
  setReadingPlace(next)
  expect(readingPlace('a')).toEqual({ ...passage, segmentId: 'p66', number: 66 })
  expect([...disk.values()].join('')).not.toContain('private')
  forgetMeetingPlace('b', 'passage')
  expect(readingPlace('b')).toEqual(audio)
  forgetMeetingPlace('b', 'audio')
  expect(readingPlace('b')).toBeNull()
  expect(readingPlace()?.meetingId).toBe('a')
  setReadingPlace(null)
  expect(readingPlace('a')).toBeNull()
  expect(disk.size).toBe(0)
})

test('per-tab positions still work when browser storage is blocked', async () => {
  vi.stubGlobal('localStorage', { getItem: () => { throw new DOMException('Blocked', 'SecurityError') } })
  const { readingPlace, setReadingPlace, temporaryReadingPlace } = await import('./readingPlace')
  const passage = { meetingId: 'a', kind: 'passage', number: 41, segmentId: 'p41' } as const
  setReadingPlace(passage)
  setReadingPlace({ meetingId: 'b', kind: 'audio', ms: 2000 })
  setReadingPlace(null)
  expect(temporaryReadingPlace()).toBe(true)
  expect(readingPlace('a')).toEqual(passage)
  expect(readingPlace('b')).toBeNull()
})

test('a fresh full library removes vanished positions, preserving unrelated entries and newer open tabs', async () => {
  vi.stubGlobal('localStorage', sessionStorage)
  sessionStorage.clear()
  const { readingPlace, setReadingPlace, pruneReadingPlaces } = await import('./readingPlace')
  setReadingPlace({ meetingId: 'deleted', kind: 'audio', ms: 1000 })
  setReadingPlace({ meetingId: 'noAudio', kind: 'audio', ms: 1250 })
  setReadingPlace({ meetingId: 'noText', kind: 'passage', segmentId: 'p5', number: 5 })
  setReadingPlace({ meetingId: 'revised', kind: 'minutes', revision: 1, item: 'summary0' })
  setReadingPlace({ meetingId: 'newer', kind: 'minutes', revision: 4, item: 'actions1' })
  setReadingPlace({ meetingId: 'current', kind: 'passage', segmentId: 'p42', number: 42 })
  sessionStorage.setItem('meethen.unrelated', 'unchanged')
  pruneReadingPlaces([
    { id: 'noAudio', media_available: false }, { id: 'noText', transcript_count: 0 },
    { id: 'revised', minutes_revision: 2 }, { id: 'newer', minutes_revision: 3 }, { id: 'current' },
  ])
  for (const id of ['deleted', 'noAudio', 'noText', 'revised']) expect(readingPlace(id)).toBeNull()
  expect(readingPlace('newer')).toMatchObject({ kind: 'minutes', revision: 4 })
  expect(readingPlace()).toMatchObject({ meetingId: 'current', segmentId: 'p42' })
  expect(sessionStorage.getItem('meethen.unrelated')).toBe('unchanged')
  sessionStorage.clear()
})
