import { chinese } from '../languages'
import { msg } from '../messages'
import { type Locale } from '../languages'
import { request } from '../api'
import { identifyPassage, type Excerpt } from './sourcePassages'

export type ReviewRange = { first: number; last: number }
export type ReviewTargets = { case_id: string | null; meeting_ids: string[] }
export type ReviewScope = ReviewRange & ReviewTargets
export type ReviewOptions = {
  cases: { id: string; title: string }[]
  meetings: { id: string; title: string }[]
}
type Source = {
  kind: 'note' | 'passage' | 'minutes'
  meeting_id: string
  title: string
  number: number | null
  revision: number | null
}
export type ReviewQuote = Source & { key: string; text: string }
type StatementStatus = 'record' | 'approval' | 'proposal' | 'pending'
export type ReviewRelation = {
  kind: 'change' | 'continued' | 'conflict' | 'gap' | 'related'
  current: string
  prior: string
  current_status: StatementStatus
  prior_status: StatementStatus
  prior_date: string | null
}
export type ReviewComparison = {
  quotes: ReviewQuote[]
  issues: { kind: 'conflict' | 'gap'; question: string; refs: string[] }[]
  limited: boolean
  relations?: ReviewRelation[]
}
export type LocalView = ReviewComparison & {
  digest: string
  remote_digest?: string | null
  visible_meeting_ids: string[]
}

export function available(options: ReviewOptions, scope: ReviewTargets, pinned: string | null) {
  if (pinned !== null && scope.case_id !== pinned) return false
  return scope.case_id !== null
    ? !scope.meeting_ids.length && options.cases.some(c => c.id === scope.case_id)
    : scope.meeting_ids.every(id => options.meetings.some(m => m.id === id))
}

export function rangeLabel({ first, last }: ReviewRange, en: boolean) {
  return msg(en, 'localReviewApi.passages', { first, last })
}

export function scopeName(options: ReviewOptions, scope: ReviewTargets, en: boolean) {
  if (scope.case_id) return options.cases.find(row => row.id === scope.case_id)?.title
  if (!scope.meeting_ids.length) return msg(en, 'localReviewApi.thisMeetingOnly')
  const first = options.meetings.find(row => row.id === scope.meeting_ids[0])?.title
  if (!first || scope.meeting_ids.length === 1) return first
  return first + (en ? ' and ' + (scope.meeting_ids.length - 1) + ' more' : ' 等 ' + scope.meeting_ids.length + chinese(' 場', ' 场'))
}

export function sourceName(source: Source, en: boolean) {
  const kind = source.kind === 'note' ? (msg(en, 'localReviewApi.savedNotes'))
    : source.kind === 'minutes' ? (msg(en, 'localReviewApi.savedMinutes')) : (msg(en, 'localReviewApi.original'))
  const version = source.revision === null ? '' : (msg(en, 'localReviewApi.v', { revision: source.revision }))
  const number = source.number === null ? '' : (msg(en, 'localReviewApi.passage', { number: source.number }))
  return source.title + ' · ' + kind + version + number
}

const path = (id: string) => '/meetings/' + encodeURIComponent(id) + '/local-review'

export function reviewOptions(id: string, origin: string | null, signal: AbortSignal) {
  const params = new URLSearchParams()
  if (origin !== null) params.set('case_id', origin)
  return request<ReviewOptions>(path(id) + (params.size ? '?' + params : ''), { signal, cache: 'no-store' })
}

export async function previousRequest(id: string, scope: ReviewTargets, language: Locale,
  revision: number, total: number, rows: Excerpt[], signal: AbortSignal) {
  const passages = await Promise.all(rows.map(identifyPassage))
  signal.throwIfAborted()
  const { case_id, meeting_ids } = scope
  return request<ReviewComparison>(path(id) + '/previous', {
    method: 'POST', signal, cache: 'no-store', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ case_id, meeting_ids, language, revision, total, passages }),
  })
}

export function reviewRequest(id: string, scope: ReviewScope, language: Locale, signal: AbortSignal) {
  const { first, last, case_id, meeting_ids } = scope
  return request<LocalView>(path(id) + '/preview', {
    method: 'POST', signal, cache: 'no-store', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ first, last, language, case_id, meeting_ids }),
  })
}
