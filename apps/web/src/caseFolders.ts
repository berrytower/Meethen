import { request } from './api'
import type { MeetingListItem } from './types'

export interface CaseSummary {
  id: string
  title: string
  return_note: string
  meeting_count: number
  updated_at: string
  version: number
}
export interface CaseDetail extends CaseSummary {
  meetings: MeetingListItem[]
}
interface CaseInput { title: string; return_note: string; meeting_ids: string[] }
interface WrittenSourceTemplate {
  meeting_id: string
  title: string
  source_url: string | null
  attribution: string | null
}

export function filingPath(meetingIds: string[], caseId?: string) {
  const params = new URLSearchParams({ meetings: [...new Set(meetingIds)].join(',') })
  if (caseId) params.set('case', caseId)
  return '/case-intake?' + params
}
export const casePath = (id: string) => '/cases/' + encodeURIComponent(id)
const write = (method: string, body: unknown): RequestInit => ({
  method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
})

export const caseFolders = {
  list: (signal?: AbortSignal) => request<CaseSummary[]>('/cases', { signal }),
  detail: (id: string, signal?: AbortSignal) => request<CaseDetail>(casePath(id), { signal }),
  related: (id: string, signal?: AbortSignal) =>
    request<CaseSummary[]>('/meetings/' + encodeURIComponent(id) + '/cases', { signal }),
  writtenSources: (id: string, signal?: AbortSignal) =>
    request<WrittenSourceTemplate[]>(casePath(id) + '/written-sources', { signal }),
  file: (id: string, version: number, meetingIds: string[]) => request<CaseDetail>(
    casePath(id) + '/meetings', write('POST', { expected_version: version, meeting_ids: meetingIds }),
  ),
  create: (id: string, body: CaseInput) => request<CaseDetail>('/cases', write('POST', { ...body, id })),
  update: (id: string, version: number, body: CaseInput) =>
    request<CaseDetail>(casePath(id), write('PUT', { ...body, expected_version: version })),
}
