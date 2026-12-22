import type { WrittenPassageInput } from './writtenRecord'

interface Block { first: number; last: number; context: string; lines: string[] }
const heading = /^(#{1,6})\s+(.+?)\s*#*\s*$/
const listItem = /^(\s*)(?:[-*+]|\d+[.)])\s+(.*)$/
const fence = /^\s*(`{3,}|~{3,})/

function shortLabel(value: string) {
  return value.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/[*_`]+/g, '').trim().slice(0, 90)
}

function githubFile(raw: string) {
  try {
    const url = new URL(raw)
    if (url.protocol === 'https:' && url.hostname === 'github.com' && /^\/[^/]+\/[^/]+\/blob\/.+/.test(url.pathname)) {
      url.searchParams.set('plain', '1')
      return url
    }
  } catch { /* A record can be imported without a public source. */ }
  return null
}

export function markdownDetails(body: string, name: string) {
  const title = body.replace(/^\uFEFF/, '').split(/\r?\n/).find(line => /^#\s+/.test(line))?.replace(/^#\s+/, '').trim()
  const date = (name + ' ' + (title ?? '')).match(/\b(\d{4}-\d{2}-\d{2})\b/)?.[1]
  const parsed = date ? new Date(date + 'T12:00:00Z') : null
  return {
    title: (title || name.replace(/\.[^.]+$/, '')).slice(0, 240),
    date: parsed && Number.isFinite(parsed.getTime()) && parsed.toISOString().startsWith(date!) ? date! : '',
  }
}

export function splitWrittenMarkdown(body: string, sourceUrl: string): WrittenPassageInput[] {
  const blocks: Block[] = []
  const lines = body.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n')
  let section = ''
  let parent = ''
  let current: Block | null = null
  let fencing = ''
  for (const [index, line] of lines.entries()) {
    const number = index + 1
    const trimmed = line.trim()
    const marker = trimmed.match(fence)?.[1] ?? ''
    if (fencing && current) {
      current.lines.push(line); current.last = number
      if (marker[0] === fencing[0] && marker.length >= fencing.length && trimmed === marker) {
        fencing = ''; current = null
      }
      continue
    }
    if (!trimmed) { current = null; continue }
    const header = trimmed.match(heading)
    const bullet = line.match(listItem)
    if (header) { section = shortLabel(header[2]); parent = '' }
    const rootItem = bullet && !bullet[1]
    if (rootItem) parent = shortLabel(bullet[2])
    if (!current || header || bullet || marker) {
      const context = bullet && !rootItem && parent ? parent : section
      current = { first: number, last: number, lines: [line], context }
      blocks.push(current)
    } else {
      current.lines.push(line); current.last = number
    }
    if (marker) fencing = marker
    if (header) current = null
  }
  const file = githubFile(sourceUrl)
  return blocks.map(block => {
    const range = 'L' + block.first + (block.last === block.first ? '' : '–' + block.last)
    const passage: WrittenPassageInput = {
      text: block.lines.join('\n').trim(), locator: [block.context, range].filter(Boolean).join(' · '),
    }
    if (file) {
      file.hash = 'L' + block.first + (block.last === block.first ? '' : '-L' + block.last)
      passage.source_url = file.href
    }
    return passage
  })
}
