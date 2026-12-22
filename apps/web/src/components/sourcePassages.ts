import type { MinutesSource } from './meetingMinutes'
import type { ReviewQuote } from './localReviewApi'

// Selection offsets from a DOM Range are UTF-16 code units. The local API uses
// Unicode code points, so count them after slicing and reject split surrogates.
export type SourcePassage = MinutesSource & { start?: number; end?: number }
export type Excerpt = {
  quote: ReviewQuote & { number: number }
  original: string
  start: number
  end: number
}

export function excerpts(id: string, revision: number, total: number, sources: SourcePassage[]) {
  if (!sources.length || sources.length > 8 || new Set(sources.map(s => s.id)).size !== sources.length) return
  const rows: Excerpt[] = []
  let size = 0
  for (const source of sources) {
    const { number, text: original, start = 0, end = original.length } = source
    if (!source.id || !Number.isInteger(number) || number <= (rows.at(-1)?.quote.number ?? 0) || number > total ||
      (source.start === undefined) !== (source.end === undefined) || !Number.isInteger(start) || !Number.isInteger(end) ||
      start < 0 || start >= end || end > original.length) return
    const text = original.slice(start, end)
    if (!text.trim() || /[\uD800-\uDFFF]/u.test(text)) return
    const offset = [...original.slice(0, start)].length
    const count = [...text].length
    size += count
    if (size > 60000) return
    rows.push({
      quote: { key: source.id, kind: 'passage', meeting_id: id, title: '', number, revision, text },
      original, start: offset, end: offset + count,
    })
  }
  return rows
}

export async function identifyPassage({ quote, original, start, end }: Excerpt) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(original))
  const digest = Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('')
  return { id: quote.key, number: quote.number, start, end, digest }
}
