import { request } from '../api'
import { isRecordingFile, pairedRecording } from './meetingFiles'
import { markdownDetails } from './writtenMarkdown'
import { readWrittenTurns } from './writtenTurns'
import { exceedsWrittenLimit, fileSource, isWebUrl, readWrittenFile, writtenKind, writtenPassages, type ImportedRecord } from './writtenFiles'
import type { WrittenRecordInput } from './writtenRecord'

type BatchKind = WrittenRecordInput['kind'] | 'recording' | 'captions'
export interface BatchRow {
  file: File
  title: string
  date: string
  source?: string | null
  kind: BatchKind
  preview: string
  media?: File
  readError?: boolean
}

export type Preview = { digest: string; existing?: ImportedRecord | null }

export async function prepareRow(file: File, files: File[] = []): Promise<BatchRow> {
  const metadata = markdownDetails('', file.name)
  const kind = isRecordingFile(file) ? 'recording' : /\.(srt|vtt)$/i.test(file.name) ? 'captions' : 'minutes'
  try {
    if (kind === 'recording') return { ...metadata, file, kind, preview: (file.size / 1048576).toFixed(1) + ' MB' }
    if (kind === 'captions') {
      if (file.size > 4 * 1024 * 1024) throw new Error()
      const text = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer())
      return { ...metadata, file, kind, preview: text.trim().slice(0, 150), media: pairedRecording(file, files) }
    }
    const input = await readWrittenFile(file)
    const turns = readWrittenTurns(input.text)
    return { file, kind: writtenKind(input.text), preview: input.text.trim().slice(0, 120),
      title: turns?.title || input.title, date: input.date || turns?.date || '' }
  } catch {
    return { ...metadata, file, kind, preview: '', readError: true }
  }
}

export function sourceFor(row: BatchRow, folder: string) {
  return (row.source ?? fileSource(folder, row.file.name) ?? '').trim()
}

export function details(row: BatchRow, folder: string, credit: string) {
  const source = sourceFor(row, folder)
  if (!row.title.trim()) throw new Error('written.batchTitleNeeded')
  if (source && !isWebUrl(source)) throw new Error('written.batchBadSource')
  if (row.readError) throw new Error(row.kind === 'captions' ? 'captions.invalid' : 'written.fileError')
  return { title: row.title.trim(), meeting_date: row.date || undefined, source_url: source || undefined,
    attribution: credit.trim() || undefined }
}

export async function writtenPayload(row: BatchRow, folder: string, credit: string): Promise<WrittenRecordInput> {
  const meta = details(row, folder, credit)
  const kind = row.kind
  if (kind !== 'minutes' && kind !== 'transcript') throw new Error('written.fileError')
  const input = await readWrittenFile(row.file)
  const passages = writtenPassages(input.text, kind, meta.source_url ?? '', input.markdown)
  if (!passages.length) throw new Error('written.batchEmpty')
  if (exceedsWrittenLimit(input.text, passages)) throw new Error('written.tooLong')
  return { ...meta, kind, passages }
}

const digests = new WeakMap<File, string>()
async function fingerprint(file: File, signal: AbortSignal) {
  const prior = digests.get(file)
  if (prior) return prior
  const sha = file.size <= 32 * 1024 * 1024 && crypto.subtle
    ? Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', await file.arrayBuffer())),
      byte => byte.toString(16).padStart(2, '0')).join('')
    : await request<string>('/imports/digest', { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: file, signal })
  digests.set(file, sha)
  return sha
}

export async function previewRow(row: BatchRow, folder: string, credit: string, signal: AbortSignal) {
  const input = row.kind === 'recording' ? { kind: row.kind, media: await fingerprint(row.file, signal) }
    : row.kind === 'captions' ? { kind: row.kind, ...details(row, folder, credit),
      captions: await fingerprint(row.file, signal), media: row.media && await fingerprint(row.media, signal) }
    : await writtenPayload(row, folder, credit)
  return request<Preview>('/imports/preview', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input), signal })
}
