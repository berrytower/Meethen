import { markdownDetails, splitWrittenMarkdown } from './writtenMarkdown'
import { readWrittenTurns } from './writtenTurns'
import { splitWrittenRecord, type WrittenPassageInput, type WrittenRecordInput } from './writtenRecord'

export interface ImportedRecord { id: string; title: string; existing: boolean }

// Require a recognizable speaker label or multiple dialogue turns. A colon alone
// (a clock, URL, field name or section heading) is not proof of a transcript.
export function writtenKind(text: string): WrittenRecordInput['kind'] {
  if (readWrittenTurns(text)) return 'transcript'
  let turns = 0
  let explicit = false
  for (const line of text.split(/\r\n?|\n/)) {
    const label = line.trim().replace(/^(?:#{1,6}|[-*•]|\d+[.)、])\s*/u, '').replace(/\*+/gu, '')
    if (/^(?:決議|待辦(?:事項)?|會議(?:紀錄|記錄|摘要)|摘要|結論|出席(?:者|人員)?|日期|地點|議程|議題|負責人|時間|minutes|summary|decisions?|action items?|attendees|agenda|date|location|owner)\s*(?:[:：]|$)/iu.test(label)) return 'minutes'
    const turn = /^(?:\[([^\]]{1,160})\]\s*)?([\p{L}][\p{L}\d ._·-]{0,48})[:：](?!\/\/)\s*\S/u.exec(label)
    if (!turn) continue
    turns++
    explicit ||= !!turn[1] || /^(?:講者|說話者|speaker|spk)[\s_-]*\d+$/iu.test(turn[2].trim())
  }
  return explicit || turns >= 2 ? 'transcript' : 'minutes'
}

export async function readWrittenFile(file: File) {
  if (file.size > 4_000_000 || !/\.(txt|md|markdown)$/i.test(file.name)) throw new Error('written.fileError')
  const text = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer())
  const markdown = /\.m(?:arkdown|d)$/i.test(file.name)
  return { text, markdown, ...markdownDetails(markdown ? text : '', file.name) }
}

export function writtenPassages(text: string, kind: WrittenRecordInput['kind'], source: string, markdownFile: boolean) {
  if (kind === 'transcript') return readWrittenTurns(text)?.passages ?? splitWrittenRecord(text, kind)
  return kind === 'minutes' && (markdownFile || /^#{1,6}\s+.+/m.test(text))
    ? splitWrittenMarkdown(text, source) : splitWrittenRecord(text, kind)
}

export function exceedsWrittenLimit(body: string, passages: WrittenPassageInput[]) {
  return body.length > 1_000_000 || passages.length > 4000 || passages.some(p => p.text.length > 50_000)
}

export function isWebUrl(raw: string) {
  try { return ['https:', 'http:'].includes(new URL(raw).protocol) }
  catch { return false }
}

// Use file-like sources only. A publisher's article URL need not share a directory with local filenames.
export function sourceFolder(raw: string | null) {
  if (!raw || !isWebUrl(raw)) return ''
  const url = new URL(raw)
  if (url.username || url.password || !/\.(?:md|markdown|txt)$/i.test(url.pathname)) return ''
  if (url.hostname.toLowerCase() === 'github.com') {
    if (!/^\/[^/]+\/[^/]+\/blob\/[^/]+\//.test(url.pathname)) return ''
    url.pathname = url.pathname.replace(/^(\/[^/]+\/[^/]+)\/blob\//, '$1/tree/')
  }
  url.search = ''
  url.hash = ''
  url.pathname = url.pathname.slice(0, url.pathname.lastIndexOf('/') + 1)
  return url.href
}

// A selected local file supplies one path component. Preserve escaped branch/folder
// paths from the publisher and escape the filename itself exactly once.
export function fileSource(folder: string, name: string): string | null {
  if (!folder.trim()) return ''
  if (!isWebUrl(folder)) return null
  const url = new URL(folder)
  let path = url.pathname.replace(/\/+$/, '')
  if (url.hostname.toLowerCase() === 'github.com') {
    if (!/^\/[^/]+\/[^/]+\/tree\/[^/]+/.test(path)) return null
    path = path.replace(/^(\/[^/]+\/[^/]+)\/tree\//, '$1/blob/')
  }
  url.pathname = path + '/' + encodeURIComponent(name)
  url.hash = ''
  url.search = ''
  return url.href
}
