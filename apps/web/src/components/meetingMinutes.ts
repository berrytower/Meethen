import type { OutputLanguage } from '../languages'
import { uiLanguage } from '../languages'
import { msg } from '../messages'
import { ApiError, request } from '../api'
import type { Effort } from '../preferences'
import { liveRequest, type ShowPreview } from './livePreview'
import type { DraftDestination, Language } from './draftRequest'

export type MinutesSource = { id: string; number: number; text: string; speaker?: string | null; meeting_date?: string | null; start_ms?: number | null; end_ms?: number | null }
export type MinutesItem = { text: string; citations: string[] }
export type MinutesContent = {
  summary: MinutesItem
  highlights: MinutesItem[]
  decisions: MinutesItem[]
  actions: MinutesItem[]
  questions: MinutesItem[]
}
export type MinutesScope = { first: number; last: number; total: number; revision: number; sources: MinutesSource[]; history?: Record<string, {number:number;original:string;current:string}>; item_history?: Record<string,Record<string,{number:number;original:string;current:string}>>; protected?: string[] }
export type MinutesPreview = MinutesScope & DraftDestination & { language?: Language; output_language?: OutputLanguage | null; token: string; hidden?: number[]; batches?: number; extend?: boolean; reasoning?: Effort }
export type SavedMinutes = MinutesScope & { content: MinutesContent; stale: boolean; edited: boolean }
// Keep the reader in the order returned by the model so later sections append below the text in view.
export const groups = ['highlights', 'decisions', 'actions', 'questions'] as const
export const headings = {
  'zh-TW': { summary: '整理摘要', highlights: '重點', decisions: '決議', actions: '待辦', questions: '待釐清' },
  'zh-CN': { summary: '整理摘要', highlights: '重点', decisions: '决议', actions: '待办', questions: '待澄清' },
  en: { summary: 'Summary', highlights: 'Highlights', decisions: 'Decisions', actions: 'Action items', questions: 'Open questions' },
}

function submit<T>(step: 'preview' | 'generate' | 'save', body: object, signal: AbortSignal, show?: ShowPreview) {
  return liveRequest<T>('/workspace/ai/minutes/' + step, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Meethen-Draft': '1' },
    body: JSON.stringify(body), signal, cache: 'no-store',
  }, signal, show)
}

export const minutes = {
  read: (id: string, signal: AbortSignal, revision?: number) =>
    request<SavedMinutes | null>('/meetings/' + encodeURIComponent(id) + '/minutes' +
      (revision ? '?revision=' + revision : ''), { signal, cache: 'no-store' }),
  revise: (id: string, expected_revision: number, content: MinutesContent, signal: AbortSignal) =>
    request<SavedMinutes>('/meetings/' + encodeURIComponent(id) + '/minutes', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ expected_revision, content }), signal, cache: 'no-store',
    }),
  preview: async (meeting_id: string, first: number, last: number, language: Language, signal: AbortSignal, model?: string, reasoning?: Effort, case_id?: string, output_language?: OutputLanguage) => {
    const data = await submit<MinutesPreview>('preview', { meeting_id, first, last, language, model, reasoning, case_id, output_language }, signal)
    const hidden=new Set(data.hidden ?? [])
    const numbers=Array.from({length:last-first+1},(_,i)=>i+first).filter(n=>!hidden.has(n))
    if (!data.token || data.first !== first || data.last !== last || !numbers.length || data.sources.length !== numbers.length ||
      !data.sources.every((source, i) => source.number === numbers[i])) throw new ApiError(409, 'preview_changed')
    return data
  },
  generate: (token: string, signal: AbortSignal, show?: ShowPreview) => submit<{ content: MinutesContent }>('generate', { token }, signal, show),
  save: (token: string, content: MinutesContent, signal: AbortSignal) =>
    submit<SavedMinutes>('save', { token, content }, signal),
}

export function validText(text: string) {
  return !!text.trim() && [...text].length <= 1200
}

// Keep a stable index for removed items. Undo restores the original order and citations.
export function includedItems(content: MinutesContent, omitted: Set<MinutesItem>) {
  const result = { ...content }
  for (const field of groups) result[field] = content[field].filter(item => !omitted.has(item))
  return result
}

export function canSave(content: MinutesContent, sources: MinutesSource[]) {
  const ids = new Set(sources.map(source => source.id))
  return [content.summary, ...groups.flatMap(key => content[key])].every(item =>
    validText(item.text) && item.citations.length > 0 && item.citations.every(id => ids.has(id)))
}

export function rangeOf(scope: Pick<MinutesScope, 'first' | 'last' | 'total'>, locale: boolean | Language) {
  const language = typeof locale === 'boolean' ? uiLanguage(locale) : locale
  const en = language === 'en'
  const { first, last, total } = scope
  if (first === 1 && last === total) return en ? `Entire meeting · ${total} passage${total === 1 ? '' : 's'}` : language === 'zh-CN' ? '全场共 ' + total + ' 段' : '全場共 ' + total + ' 段'
  return msg(language, 'meetingMinutes.passagesOf', { first, last, total })
}

export function minutesCredit(language: Language, edited: boolean, revision: number) {
  const en = language === 'en'
  return {
    saved: (msg(language, 'meetingMinutes.savedMinutesRevision')) + revision + (en ? '' : ' 版'),
    credit: edited ? (msg(language, 'meetingMinutes.aIAssistedEditedByHand')) : (msg(language, 'meetingMinutes.aIGenerated')),
    caution: msg(language, 'meetingMinutes.decisionsAndTasksAreSuggestionsOnly'),
    staleNote: msg(language, 'meetingMinutes.theSourceHasChangedPreviousCitationsAre'),
  }
}

// Copy and download share section order and the source numbers of this revision.
function minutesSections(scope: MinutesScope, content: MinutesContent, language: Language,
  markdown: boolean, excerpt?: ReadonlySet<MinutesItem>) {
  const labels = headings[language]
  const numbers = new Map(scope.sources.map(source => [source.id, source.number]))
  const lines: string[] = []
  for (const field of ['summary', ...groups] as const) {
    const rows = field === 'summary' ? [content.summary] : content[field]
    const items = excerpt ? rows.filter(item => excerpt.has(item)) : rows
    if (!items.length) continue
    lines.push('', (markdown ? '## ' : '') + labels[field])
    if (markdown) lines.push('')
    for (const item of items) {
      const refs = item.citations.map(id => numbers.get(id)).filter(Boolean).join(', ')
      const text = markdown && field !== 'summary' ? '- ' + item.text.replace(/\n/g, '\n  ') : item.text
      lines.push(text + (refs ? (msg(language, 'meetingMinutes.passage', { refs })) : ''))
    }
  }
  return lines
}

export function minutesText(title: string, scope: MinutesScope, content: MinutesContent, language: Language,
  status: string, excerpt?: ReadonlySet<MinutesItem>) {
  const range = excerpt ? (msg(language, 'meetingMinutes.excerptSource')) + rangeOf(scope, language) : rangeOf(scope, language)
  return [title, status, range, ...minutesSections(scope, content, language, false, excerpt)].join('\n')
}

export function minutesMarkdown(title: string, result: SavedMinutes, language: Language, attribution: string[]) {
  const { saved, credit, caution, staleNote } = minutesCredit(language, result.edited, result.revision)
  const scope = result.stale ? { ...result, sources: [] } : result
  return [
    '# ' + title, '',
    '> ' + saved + ' · ' + rangeOf(scope, language),
    '> ' + credit + ' ' + caution,
    ...(result.stale ? ['> ' + staleNote] : []),
    ...attribution.map(line => '> ' + line),
    ...minutesSections(scope, result.content, language, true), '',
  ].join('\n')
}
