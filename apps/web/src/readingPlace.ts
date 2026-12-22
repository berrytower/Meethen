import type { MeetingListItem } from './types'

const readingPlaceKey = 'meethen.reading-place.v1'
// Keep the original single position for the home shortcut. Once another
// meeting takes its place, keep the previous coordinates under that meeting.
const meetingKey = (id: string) => readingPlaceKey + '.' + id

type ReadingPlace =
  | { meetingId: string; kind: 'passage'; segmentId: string; number: number }
  | { meetingId: string; kind: 'minutes'; revision: number; item: string }
  | { meetingId: string; kind: 'audio'; ms: number }

export function minutesPlacePath(place: Extract<ReadingPlace, { kind: 'minutes' }>) {
  return '/meetings/' + encodeURIComponent(place.meetingId) + '?' +
    new URLSearchParams({ tab: 'minutes', revision: String(place.revision), item: place.item })
}

let memoryOnly = false
const memory = new Map<string, { raw: string; place: ReadingPlace }>()
const listeners = new Set<() => void>()

function coordinates(p: ReadingPlace | null): ReadingPlace | null {
  if (!p || typeof p.meetingId !== 'string' || !p.meetingId) return null
  if (p.kind === 'passage' && typeof p.segmentId === 'string' && p.segmentId && p.segmentId.length <= 36 &&
      Number.isSafeInteger(p.number) && p.number >= 1) {
    return { meetingId: p.meetingId, kind: 'passage', segmentId: p.segmentId, number: p.number }
  }
  if (p.kind === 'audio' && Number.isSafeInteger(p.ms) && p.ms >= 0 && p.ms <= 2147483647) {
    return { meetingId: p.meetingId, kind: 'audio', ms: p.ms }
  }
  if (p.kind === 'minutes' && Number.isSafeInteger(p.revision) && p.revision >= 1 &&
      typeof p.item === 'string' && /^(summary0|(highlights|decisions|actions|questions)\d{1,4})$/.test(p.item)) {
    return { meetingId: p.meetingId, kind: 'minutes', revision: p.revision, item: p.item }
  }
  return null
}

function read(key: string): ReadingPlace | null {
  const cached = memory.get(key)
  if (!memoryOnly) {
    try {
      const raw = window.localStorage.getItem(key)
      if (raw !== (cached?.raw ?? null)) {
        let place: ReadingPlace | null = null
        try { if (raw) place = coordinates(JSON.parse(raw)) } catch { /* Ignore a damaged position. */ }
        if (raw && place) memory.set(key, { raw, place })
        else memory.delete(key)
        return place
      }
    } catch { memoryOnly = true }
  }
  return cached?.place ?? null
}

export function readingPlace(meetingId?: string): ReadingPlace | null {
  const latest = read(readingPlaceKey)
  if (!meetingId || latest?.meetingId === meetingId) return latest
  const previous = read(meetingKey(meetingId))
  return previous?.meetingId === meetingId ? previous : null
}

export function temporaryReadingPlace() { return memoryOnly }

function notify() { for (const listener of listeners) listener() }

function storageChanged(event: StorageEvent) {
  if (event.key === null || event.key === readingPlaceKey || event.key.startsWith(readingPlaceKey + '.')) notify()
}

export function subscribeReadingPlace(listener: () => void) {
  listeners.add(listener)
  window.addEventListener('storage', storageChanged)
  return () => {
    listeners.delete(listener)
    if (!listeners.size) window.removeEventListener('storage', storageChanged)
  }
}

function write(key: string, place: ReadingPlace | null) {
  const raw = place ? JSON.stringify(place) : null
  if (raw && place) memory.set(key, { raw, place })
  else memory.delete(key)
  if (!memoryOnly) {
    try {
      if (raw === null) window.localStorage.removeItem(key)
      else window.localStorage.setItem(key, raw)
    } catch {
      memoryOnly = true
      // Quota can prevent replacing a stale value while still permitting its removal.
      try {
        window.localStorage.removeItem(key)
        window.localStorage.removeItem(readingPlaceKey)
      } catch { /* Storage is blocked. */ }
    }
  }
}

export function setReadingPlace(value: ReadingPlace | null) {
  const latest = readingPlace()
  const place = coordinates(value)
  if (value && !place) return
  if (JSON.stringify(latest) === JSON.stringify(place)) return
  if (place && latest?.meetingId !== place.meetingId) {
    if (latest) write(meetingKey(latest.meetingId), latest)
    write(meetingKey(place.meetingId), null)
  }
  write(readingPlaceKey, place)
  notify()
}

export function forgetMeetingPlace(meetingId: string, kind?: ReadingPlace['kind']) {
  const place = readingPlace(meetingId)
  if (!place || (kind && place.kind !== kind)) return
  if (readingPlace() === place) setReadingPlace(null)
  else {
    write(meetingKey(meetingId), null)
    notify()
  }
}

// Called after a complete library refresh, never against a search result or
// the sidebar's three entries. A different tab may already hold a newer revision.
export function pruneReadingPlaces(meetings: Pick<MeetingListItem, 'id' | 'media_available' | 'transcript_count' | 'minutes_revision'>[]) {
  const keys = new Set(memory.keys())
  if (!memoryOnly) {
    try {
      for (let index = 0; index < localStorage.length; index++) {
        const key = localStorage.key(index)
        if (key === readingPlaceKey || key?.startsWith(readingPlaceKey + '.')) keys.add(key)
      }
    } catch { /* Only cached coordinates are accessible in this tab. */ }
  }
  if (!keys.size) return
  const library = new Map(meetings.map(row => [row.id, row]))
  let changed = false
  for (const key of keys) {
    const place = read(key)
    const row = place && library.get(place.meetingId)
    if (!place || !row || (place.kind === 'audio' && row.media_available === false) ||
      (place.kind === 'passage' && row.transcript_count === 0) ||
      (place.kind === 'minutes' && (row.minutes_revision === 0 || (row.minutes_revision ?? 0) > place.revision))) {
      write(key, null)
      changed = true
    }
  }
  if (changed) notify()
}

export function meetingCaseId(location: { search: string; state?: { caseReturn?: { id?: string } } | null }): string | undefined {
  return new URLSearchParams(location.search).get('case') || location.state?.caseReturn?.id || undefined
}

export const passagePath = (s: { meeting_id: string; id: string }, caseId?: string) =>
  `/meetings/${encodeURIComponent(s.meeting_id)}?${new URLSearchParams({ tab: 'transcript', segment: s.id, ...(caseId && { case: caseId }) })}`
