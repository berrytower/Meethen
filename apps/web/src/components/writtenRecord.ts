export interface WrittenPassageInput {
  text: string
  speaker?: string
  locator?: string
  source_url?: string
}

export interface WrittenRecordInput {
  title: string
  kind: 'minutes' | 'transcript'
  meeting_date?: string
  source_url?: string
  attribution?: string
  passages: WrittenPassageInput[]
}

const placePrefix = /^\[([^\]\r\n]{1,160})\]\s*/u
const namedTurn = /^([^\s:：][^:：\n]{0,49})[：:]\s*(.+)$/u

export function splitWrittenRecord(text: string, kind: WrittenRecordInput['kind']): WrittenPassageInput[] {
  const passages: WrittenPassageInput[] = []
  let current: WrittenPassageInput | null = null
  let pendingLocator: string | undefined
  for (const original of text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n')) {
    let line = original.trim()
    if (!line) { current = null; continue }
    const location = line.match(placePrefix)
    if (location) {
      line = line.slice(location[0].length)
      pendingLocator = location[1]
      current = null
      if (!line) continue
    }
    const turn = kind === 'transcript' && !/^[a-z][\w+.-]*:\/\//i.test(line) ? line.match(namedTurn) : null
    const listItem = /^([-*•]\s+|\d+[.)、]\s*)/.test(line)
    if (current && !turn && !location && !listItem) {
      current.text += '\n' + line
      continue
    }
    current = { text: turn ? turn[2] : line }
    if (pendingLocator) { current.locator = pendingLocator; pendingLocator = undefined }
    if (turn) current.speaker = turn[1].trim()
    passages.push(current)
  }
  return passages.filter(p => p.text.length > 0)
}
