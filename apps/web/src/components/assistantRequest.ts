import type { OutputLanguage } from '../languages'
import { msg } from '../messages'
import { ApiError, caseQuery, request } from '../api'
import type { Effort } from '../preferences'
import { liveRequest, type Activity, type ShowPreview } from './livePreview'
import type { MinutesContent } from './meetingMinutes'
import type { DraftDestination, Language } from './draftRequest'
import type { Reminder } from './reminders'

export type MeetingRef = { id: string; title: string; revision: number }
export type Turn = { question: string; answer: string; activities: Activity[]; created_at: string; reset: boolean }
export type Intent = 'ask' | 'edit' | 'note' | 'reminder'
export type Task = {
  meeting_id: string; case_id?: string; model: string; reasoning: Effort; language: Language; output_language?: OutputLanguage
  mode: 'chat' | 'extend' | 'index' | 'index_all'; intent: Intent
  question: string; focus: string; focus_refs?: string[]; scope: 'meeting' | 'workspace'
  draft_revision?: number; notes: boolean; history: boolean; remind: boolean; direct_reminder?: boolean; draft?: MinutesContent
}
type Usage = { used: number; context: number }
export type Approval = Usage & DraftDestination & { token: string; tools: boolean; meetings: number; sources: MeetingRef[]; excluded?: number }
export type Result = Usage & {
  answer: string; activities: Activity[]; draft?: MinutesContent | null; note?: string | null
  reminder?: Reminder | null; reminder_proposal?: Reminder | null; stale: string[]; continuation?: string | null
}
export type Decision = 'continue' | 'answer' | 'stop'

export function reminderScope(en: boolean, workspace: boolean, caseId?: string) {
  if (workspace && caseId) return msg(en, 'assistantRequest.privateRemindersInThisCaseAndThose')
  if (workspace) return msg(en, 'assistantRequest.privateRemindersInAvailableMeetingsAndThose')
  return msg(en, 'assistantRequest.privateRemindersForThisMeetingAndThose')
}

const post = (value: object, signal: AbortSignal): RequestInit => ({
  method:'POST', headers:{ 'Content-Type':'application/json' }, body:JSON.stringify(value), signal, cache:'no-store',
})
const history = (id:string) => '/assistant/history/' + encodeURIComponent(id)
export const assistant = {
  history: (id: string, signal: AbortSignal, caseId?: string) => request<{ turns: Turn[] }>(history(id) + caseQuery(caseId), { signal, cache:'no-store' }),
  remove: (id: string, signal: AbortSignal, caseId?: string) => request(history(id) + caseQuery(caseId), { method:'DELETE', signal, cache:'no-store' }),
  reset: (id: string, signal: AbortSignal, caseId?: string) => request(history(id) + '/reset' + caseQuery(caseId), post({}, signal)),
  dismiss: (ref: MeetingRef, signal: AbortSignal, caseId?: string) => request('/assistant/index/' + encodeURIComponent(ref.id)
    + '/dismiss?revision=' + ref.revision + caseQuery(caseId, '&'), post({}, signal)),
  async preview(task: Task, signal: AbortSignal) {
    const data = await request<Approval>('/assistant/preview', post(task, signal))
    if (!data.token || !data.sources?.some(m => m.id === task.meeting_id) ||
      data.sources.length !== data.meetings || (task.scope === 'meeting' && data.meetings !== 1)) {
      throw new ApiError(409, 'preview_changed')
    }
    return data
  },
  async run(token: string, signal: AbortSignal, show: ShowPreview, decision?: Decision, confirmWorkspace?: boolean) {
    const result = await liveRequest<Result>('/assistant/run', post({ token, decision, confirm_workspace:confirmWorkspace || undefined }, signal), signal, show)
    if (!result || typeof result.answer !== 'string' || !Array.isArray(result.activities) || !Array.isArray(result.stale))
      throw new ApiError(502, 'invalid_draft')
    return result
  },
}
