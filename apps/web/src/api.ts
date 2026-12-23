import type { Locale } from './languages'
import type { AccountAction, ActionItem, ActionRevision, AnalysisModel, AnalysisPreview, AnalysisProvider, ChatGPTAccount, Decision, MeetingDetail, MeetingListItem, TranscriptMatch, TranscriptSegment, TranscriptWindow } from './types'

const API = '/api/v1'

export class ApiError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

export async function request<T>(path: string, options?: RequestInit, read?: (response: Response) => Promise<T>): Promise<T> {
  const response = await fetch(`${API}${path}`, options)
  if (!response.ok) {
    const payload = await response.json().catch(() => ({ detail: response.statusText }))
    const detail: unknown = payload.detail
    throw new ApiError(response.status, typeof detail === 'string' ? detail : `Request failed (${response.status})`)
  }
  if (response.status === 204) return undefined as T
  if (read) return read(response)
  return response.json() as Promise<T>
}

async function allPages<T extends { id: string }>(path: string, limit: number): Promise<T[]> {
  const items: T[] = []
  const seen = new Set<string>()
  for (let offset = 0; ; offset += limit) {
    const page = await request<T[]>(`${path}?limit=${limit}&offset=${offset}`)
    const previousSize = seen.size
    for (const item of page) {
      if (!seen.has(item.id)) {
        seen.add(item.id)
        items.push(item)
      }
    }
    if (page.length < limit) return items
    if (seen.size === previousSize) throw new Error('The server returned the same page again. Reload the updated API and retry.')
  }
}

export function caseQuery(caseId?: string, join = '?') {
  return caseId ? join + new URLSearchParams({ case_id: caseId }) : ''
}

export function meetingQueryKey(id: string | null, caseId?: string) {
  return caseId ? ['meeting', id, caseId] : ['meeting', id]
}

export const api = {
  meetings: () => allPages<MeetingListItem>('/meetings', 200),
  meeting: (id: string, caseId?: string) => request<MeetingDetail>('/meetings/' + encodeURIComponent(id) + caseQuery(caseId)),
  readingPosition: (id: string, segmentId: string | null, signal?: AbortSignal) =>
    request<{ title: string; locator: string | null; start_ms: number | null }>(
      `/meetings/${encodeURIComponent(id)}/reading-position` + (segmentId ? '?' + new URLSearchParams({ segment_id: segmentId }) : ''), { signal },
    ),
  transcript: (id: string) => allPages<TranscriptSegment>(`/meetings/${id}/transcript`, 2000),
  transcriptWindow: (id: string, page: number, query: string, focus: string | null, signal?: AbortSignal, picker?: 'passages' | 'audio') => {
    const params = new URLSearchParams({ page: String(page) })
    if (query) params.set('q', query)
    if (focus && focus.length <= 36) params.set('focus', focus)
    if (picker) params.set('picker', picker)
    return request<TranscriptWindow>(`/meetings/${encodeURIComponent(id)}/transcript-window?${params}`, { signal })
  },
  transcriptSegments: async (id: string, ids: string[], signal?: AbortSignal) => {
    const selected = [...new Set(ids)]
    const rows: TranscriptSegment[] = []
    for (let i = 0; i < selected.length; i += 100) {
      const batch = selected.slice(i, i + 100)
      const params = new URLSearchParams(batch.map(value => ['ids', value]))
      const result = await request<TranscriptSegment[]>(`/meetings/${encodeURIComponent(id)}/transcript?${params}`, { signal })
      rows.push(...result.filter(row => batch.includes(row.id)))
    }
    return rows
  },
  searchTranscript: (query: string, offset: number, signal?: AbortSignal, mediaOnly = false, caseId?: string) => {
    const params = new URLSearchParams({ q: query, limit: '20', offset: String(offset) })
    if (mediaOnly) params.set('media_only', 'true')
    if (caseId) params.set('case_id', caseId)
    return request<{ items: TranscriptMatch[]; has_more: boolean }>(`/search/transcript?${params}`, { signal })
  },
  passageContext: (meetingId: string, segmentId: string, signal?: AbortSignal) =>
    request<{ before: TranscriptMatch[]; after: TranscriptMatch[] }>(
      `/meetings/${encodeURIComponent(meetingId)}/transcript/${encodeURIComponent(segmentId)}/context`, { signal },
    ),
  decisions: () => allPages<Decision>('/decisions', 300),
  actionItems: () => allPages<ActionItem>('/action-items', 300),
  actionHistory: (id: string, signal?: AbortSignal, caseId?: string) =>
    request<ActionRevision[]>(`/action-items/${encodeURIComponent(id)}/history` +
      caseQuery(caseId), { signal }),
  systemModels: () => request<Record<string, unknown>>('/system/models'),
  chatgptAccount: (signal?: AbortSignal) => request<ChatGPTAccount>('/system/chatgpt', {
    headers: { 'X-Meethen-Account': '1' }, cache: 'no-store', signal,
  }),
  changeChatGPTAccount: (action: AccountAction) => request<ChatGPTAccount>(`/system/chatgpt/${typeof action === 'string' ? action : 'login'}`, {
    method: 'POST', headers: { 'X-Meethen-Account': '1', 'Content-Type': 'application/json' },
    body: typeof action === 'object' ? JSON.stringify(action) : undefined,
  }),
  chatgptModels: (signal?: AbortSignal) => request<AnalysisModel[]>('/system/chatgpt/models', {
    headers: { 'X-Meethen-Account': '1' }, cache: 'no-store', signal,
  }),
  uploadMeeting: (form: FormData) => request<MeetingListItem>('/meetings', { method: 'POST', body: form }),
  previewAnalysis: (id: string, model: string) => request<AnalysisPreview>(`/meetings/${encodeURIComponent(id)}/analysis-preview`, {
    method: 'POST', headers: { 'X-Meethen-Account': '1', 'Content-Type': 'application/json' },
    body: JSON.stringify({ analysis_model: model }), cache: 'no-store',
  }),
  retryMeeting: (id: string, provider?: AnalysisProvider, model?: string, confirmedPreview?: string) => request<MeetingListItem>(`/meetings/${id}/retry`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ analysis_provider: provider, analysis_model: model, confirmed_preview: confirmedPreview }),
  }),
  patchMeeting: async (id: string, body: { title?: string; summary?: string; expected_summary?: string | null }, caseId?: string) => {
    const meeting = await request<MeetingDetail>('/meetings/' + encodeURIComponent(id) + caseQuery(caseId), {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    })
    if (body.summary !== undefined && meeting.summary !== body.summary.trim()) {
      throw new Error('The server did not save the summary. Restart the updated API and try again.')
    }
    return meeting
  },
  deleteMedia: (id: string) => request<void>(`/meetings/${id}/media`, { method: 'DELETE' }),
  deleteMeeting: (id: string, deleteRelated = false, count = 0, remove = false) => {
    const params = new URLSearchParams()
    if (deleteRelated) params.set('delete_related', 'true')
    if (count) {
      params.set('voice_count', String(count))
      params.set('remove_voice', String(remove))
    }
    return request<{ cleanup_pending: true } | undefined>(
      `/meetings/${encodeURIComponent(id)}/permanent` + (params.size ? '?' + params : ''), { method: 'DELETE' })
  },
  patchDecision: (id: string, body: Partial<Decision>) =>
    request<Decision>(`/decisions/${id}`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }),
  patchAction: (id: string, body: Partial<ActionItem>, caseId?: string) =>
    request<ActionItem>('/action-items/' + encodeURIComponent(id) + caseQuery(caseId), {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }),
}

export const mediaUrl = (meetingId: string) => `${API}/meetings/${meetingId}/media`
export const exportUrl = (meetingId: string, format: string, language?: Locale) =>
  `${API}/meetings/${meetingId}/exports/${format}` + (language ? '?language=' + language : '')
