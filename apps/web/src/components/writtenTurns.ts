import type { WrittenPassageInput, WrittenRecordInput } from './writtenRecord'

interface WrittenTurns {
  title: string
  date: string
  kind: WrittenRecordInput['kind']
  passages: WrittenPassageInput[]
}

// Require a complete header, never a date mentioned in the middle of a sentence.
const calendar = /^([1-9]\d{3})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日(?:\s+((?:[01]?\d|2[0-3]):[0-5]\d))?$/u

function header(line: string) {
  const parts = calendar.exec(line.trim())
  if (!parts) return
  const date = [parts[1], parts[2].padStart(2, '0'), parts[3].padStart(2, '0')].join('-')
  const parsed = new Date(date + 'T00:00:00Z')
  if (Number.isFinite(parsed.getTime()) && parsed.toISOString().startsWith(date)) return { date, time: parts[4] }
}

// Ambiguous notes, tables and mixed formats fall back to the normal import path.
// Keep source line numbers even when the title and date are stored separately.
export function readWrittenTurns(text: string): WrittenTurns | undefined {
  const lines = text.replace(/^\uFEFF/, '').split(/\r\n?|\n/)
  const first = lines.findIndex(line => line.trim())
  if (first < 0 || lines.length < first + 3) return
  const title = lines[first].trim()
  const second = lines[first + 1].trim()
  const chat = header(title)
  if (chat?.time) {
    const sender = /^([\p{Script=Han}]{2,30})傳來訊息$/u.exec(second)
    const message = lines.slice(first + 2).join('\n').trim()
    if (!sender || !/^「[^「」]+」$/u.test(message) || !message.slice(1, -1).trim()) return
    return {
      title: second, date: chat.date, kind: 'transcript',
      passages: [{ speaker: sender[1], text: message, locator: chat.time }],
    }
  }

  const meeting = header(second)
  if (!meeting || meeting.time || title.length > 240 || !/[\p{Script=Han}](?:會|會議|座談|訪談)(?:紀錄|記錄)?$/u.test(title)) return
  const passages: WrittenPassageInput[] = []
  const speakers = new Set<string>()
  for (let i = first + 2; i < lines.length; i++) {
    const line = lines[i].trim()
    if (!line) continue
    const turn = /^([\p{Script=Han}]{2,5})\u3000+(.+)$/u.exec(line)
    if (!turn) return
    speakers.add(turn[1])
    passages.push({ speaker: turn[1], text: turn[2], locator: 'L' + (i + 1) })
  }
  if (speakers.size < 2 || !passages.some(item => /[。？！]/u.test(item.text))) return
  return { title, date: meeting.date, kind: 'transcript', passages }
}
