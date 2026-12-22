import { type Locale, type OutputLanguage } from '../languages'
import { ApiError } from '../api'
import type { Effort } from '../preferences'
import { liveRequest, type ShowPreview } from './livePreview'
import type { TranscriptMatch } from '../types'

export type Mode = 'reply' | 'brief' | 'check'
export type Language = Locale
export type DraftDestination = {
  subscription: {
    account_id: string; email: string | null; model: string; model_name?: string | null
    revision?: number; provider?: string; host?: string; remote?: boolean; generation?: string; effort?: string | null
  } | null
  subscription_error?: 'models_unavailable' | null
}
export type Preview = DraftDestination & { token: string; sources: TranscriptMatch[]; meetings?: number; excluded?: number }
export type Answer = {
  draft: string
  follow_up: string
  claims: { text: string; kind: 'fact' | 'caution'; citations: string[] }[]
}
export type DraftTurn = { question: string; draft: string }
export type Prompt = {
  question: string; mode: Mode; language: Language; output_language?: OutputLanguage; model?: string; reasoning?: Effort; previous?: DraftTurn
  case_id: string | null; meeting_ids: string[]; segment_ids: string[]
}
type Approval = { token: string; selected: string[] }

// Explicitly allow only prompt fields, source IDs and the server's opaque consent token.
// Edited text, local selection and account data are never part of these requests.
function post<T>(step: 'preview' | 'generate' | 'check', prompt: Prompt, signal: AbortSignal, approval?: Approval, show?: ShowPreview) {
  const { question, mode, language, output_language, case_id, meeting_ids, segment_ids, model, reasoning, previous } = prompt
  const body = {
    question, mode, language, output_language, case_id, meeting_ids, segment_ids, model, reasoning,
    previous: previous && { question: previous.question, draft: previous.draft },
    token: approval?.token, selected: approval?.selected,
  }
  return liveRequest<T>('/workspace/ai/' + step, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Meethen-Draft': '1' },
    body: JSON.stringify(body), signal, cache: 'no-store',
  }, signal, show)
}

export const draftRequest = {
  preview: (prompt: Prompt, signal: AbortSignal) => post<Preview>('preview', prompt, signal),
  async follow(prompt: Prompt, sources: TranscriptMatch[], matches: (value: DraftDestination) => boolean, signal: AbortSignal) {
    const preview = await post<Preview>('preview', prompt, signal)
    if (!preview.token || !sameQuotes(preview.sources, sources)) throw new ApiError(409, 'preview_changed')
    if (preview.subscription_error) throw new ApiError(503, preview.subscription_error)
    if (!matches(preview)) throw new ApiError(409, 'subscription_changed')
    return { prompt, preview }
  },
  async generate(prompt: Prompt, approval: Approval, signal: AbortSignal, show?: ShowPreview) {
    const result = await post<Answer>('generate', prompt, signal, approval, show)
    if (!result.draft.trim() || !result.claims.length || result.claims.some(claim =>
      !claim.citations.length || claim.citations.some(ref => !approval.selected.includes(ref)))) {
      throw new ApiError(502, 'invalid_draft')
    }
    return result
  },
  check: (prompt: Prompt, approval: Approval, signal: AbortSignal) => post<void>('check', prompt, signal, approval),
}

// A follow-up reuses only the visible, approved quotes. The server must return
// exactly those quotes before a new single-use token can authorize generation.
function sameQuotes(rows: TranscriptMatch[], reviewed: TranscriptMatch[]) {
  return rows.length === reviewed.length && rows.every((row, i) => {
    const previous = reviewed[i]
    return row.id === previous.id && row.meeting_id === previous.meeting_id &&
      row.meeting_title === previous.meeting_title && row.meeting_date === previous.meeting_date &&
      row.text === previous.text && row.speaker === previous.speaker &&
      row.start_ms === previous.start_ms && row.locator === previous.locator &&
      row.attribution === previous.attribution && row.source_url === previous.source_url
  })
}

type DraftFailure = 'failed' | 'tooLarge' | 'expired' | 'accountChanged' | 'modelsUnavailable' | 'invalid' | 'stale' | 'limit' | 'busy' | 'offline'
  | 'localRequired' | 'noSources' | 'unsupportedLanguage' | 'incompleteComparison'

export function draftFailure(err: unknown): DraftFailure {
  if (!(err instanceof ApiError)) return 'failed'
  if (err.message === 'local_model_required') return 'localRequired'
  if (err.message === 'unsupported_output_language') return 'unsupportedLanguage'
  if (err.message === 'incomplete_comparison') return 'incompleteComparison'
  if (err.message === 'no_sources') return 'noSources'
  if (err.status === 401 || err.status === 403) return 'expired'
  if (err.message === 'subscription_changed') return 'accountChanged'
  if (err.message === 'models_unavailable') return 'modelsUnavailable'
  if (err.message === 'invalid_draft') return 'invalid'
  if (err.status === 409 || err.status === 410) return 'stale'
  if (err.status === 413) return 'tooLarge'
  if (err.status === 422) return 'limit'
  if (err.status === 429) return 'busy'
  if (err.status >= 502 && err.status <= 504) return 'offline'
  return 'failed'
}
