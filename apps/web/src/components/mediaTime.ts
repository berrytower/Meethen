import type { TranscriptSegment } from '../types'

export function speakerName(speaker: TranscriptSegment['speaker'], fallback = '') {
  return speaker?.unidentified ? fallback : speaker?.display_name || speaker?.label || fallback
}

export function formatTimestamp(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1000))
  return `${Math.floor(seconds / 60).toString().padStart(2, '0')}:${(seconds % 60).toString().padStart(2, '0')}`
}

export function sourcePosition(source: { start_ms: number | null; locator?: string | null }) {
  return source.locator || captionTime(source.start_ms)
}

export function captionTime(ms: number | null) {
  if (ms === null) return '—'
  return formatTimestamp(ms) + (ms % 1000 ? '.' + String(ms % 1000).padStart(3, '0') : '')
}
