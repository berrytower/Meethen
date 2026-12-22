import { ApiError } from '../api'
import type { Effort } from '../preferences'
import { liveRequest, type ShowPreview } from './livePreview'
import type { DraftDestination, Language } from './draftRequest'
import type { ReviewQuote, ReviewScope } from './localReviewApi'

type Prior = { token: string; question: string; answer: string; clarification: string; suggestion: string }
export type ComparisonQuestion = ReviewScope & {
  meeting_id: string
  language: Language
  output_language?: import('../languages').OutputLanguage
  digest: string
  remote_digest?: string | null
  selected: string[]
  allow_notes: boolean
  allow_past: boolean
  question: string
  history: Prior[]
  model: string
  reasoning?: Effort
}
type ComparisonPreview = DraftDestination & { sources: ReviewQuote[]; token: string; prompt_version: string }
type Approved = ComparisonQuestion & { token: string }
type Result = { answer: string; question: string; suggestion: string; citations: string[] }
export type ComparisonTurn = { sent: Approved; reply: Result }

function post<T>(action: 'preview' | 'generate' | 'check', payload: object, signal: AbortSignal, show?: ShowPreview) {
  return liveRequest<T>('/workspace/ai/comparison/' + action, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Meethen-Draft': '1' },
    signal, cache: 'no-store', body: JSON.stringify(payload),
  }, signal, show)
}

export async function approveComparison(prompt: ComparisonQuestion, selected: ReviewQuote[], signal: AbortSignal) {
  const preview = await post<ComparisonPreview>('preview', prompt, signal)
  if (!preview.token || !selected.length || preview.sources.length !== selected.length ||
    !preview.sources.every((row, i) => {
      const s = selected[i]
      return row.key === s.key && row.meeting_id === s.meeting_id && row.kind === s.kind &&
        row.title === s.title && row.number === s.number && row.revision === s.revision && row.text === s.text
    })) throw new ApiError(409, 'preview_changed')
  return preview
}

export async function askComparison(sent: Approved, signal: AbortSignal, show?: ShowPreview): Promise<ComparisonTurn> {
  const reply = await post<Result>('generate', sent, signal, show)
  if (typeof reply.answer !== 'string' || !reply.answer.trim() || typeof reply.question !== 'string' ||
    typeof reply.suggestion !== 'string' || !Array.isArray(reply.citations) || !reply.citations.length ||
    new Set(reply.citations).size !== reply.citations.length || reply.citations.some(key => !sent.selected.includes(key))) {
    throw new ApiError(502, 'invalid_draft')
  }
  return { sent, reply }
}

export function checkComparison(turn: ComparisonTurn, signal: AbortSignal) {
  return post<null>('check', { ...turn.sent, result: turn.reply }, signal)
}
