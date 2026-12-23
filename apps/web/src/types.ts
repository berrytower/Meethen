export type MeetingStatus = 'queued' | 'transcribing' | 'aligning' | 'analyzing' | 'ready' | 'failed' | 'archived'
export type AnalysisProvider = 'local' | 'codex' | 'transcript'

export interface AnalysisPreview {
  preview_id: string
  destination: string
  account_email: string | null
  model: string
  segments: Array<{ id: string; sequence: number; speaker: string; start_ms: number; end_ms: number; text: string }>
}
export interface AnalysisModel { id: string; name: string; is_default: boolean; thinking?: string[]; context?: number; tools?: boolean }
export type AccountAction = 'login' | 'cancel' | 'logout' | { profile: string }
export interface ChatGPTAccount {
  preferred_model?: string | null
  status: 'connected' | 'disconnected' | 'pending' | 'unavailable'
  email?: string | null
  plan?: string | null
  verification_url?: string | null
  account_id?: string | null
  profiles?: Array<{ id: string; email: string }>
  problem?: 'plan_disabled' | 'revocation_unconfirmed' | 'login_failed' | null
}
export type ReviewStatus = 'draft' | 'confirmed' | 'rejected'

interface Speaker {
  id: string
  label: string
  display_name: string | null
  source: string
  unidentified?: boolean
}

export interface MeetingListItem {
  meeting_date?: string | null
  media_available?: boolean
  transcript_count?: number | null
  minutes_revision?: number
  id: string
  title: string
  status: MeetingStatus
  language: string
  speaker_mode: string
  duration_ms: number | null
  created_at: string
  updated_at: string
  summary: string | null
}

export interface TranscriptSegment {
  attribution?: string | null
  locator?: string | null
  source_url?: string | null
  id: string
  sequence: number
  start_ms: number | null
  end_ms: number | null
  text: string
  avg_logprob: number | null
  overlap: boolean
  speaker: Speaker | null
}

export interface TranscriptMatch {
  reference?: { minutes: string | null; keyword: string | null; pending: boolean; changed: boolean }
  meeting_date?: string | null
  attribution?: string | null
  locator?: string | null
  source_url?: string | null
  id: string
  meeting_id: string
  meeting_title: string
  meeting_created_at: string
  speaker: string | null
  start_ms: number | null
  text: string
}

export interface Keyword {
  id: string
  meeting_id: string
  label: string
  review_status: ReviewStatus
  evidence_segment_ids: string[]
  source: string
}

export interface Decision {
  id: string
  meeting_id: string | null
  statement: string
  rationale: string | null
  review_status: ReviewStatus
  lifecycle_status: 'active' | 'superseded'
  supersedes_decision_id: string | null
  evidence_segment_ids: string[]
  created_at: string
  updated_at: string
}

export interface ActionItem {
  source_pending?: boolean
  case_id?: string | null
  followup?: { report_id: string; body: string; created_at: string } | null
  id: string
  meeting_id: string | null
  task: string
  assignee: string | null
  due_date: string | null
  review_status: ReviewStatus
  workflow_status: 'open' | 'in_progress' | 'done' | 'cancelled'
  evidence_segment_ids: string[]
  created_at: string
  updated_at: string
}

export interface ActionRevision {
  report_body?: string | null
  report_id?: string | null
  source_missing?: boolean
  id: string
  action: string
  created_at: string
  before: Record<string, string | null>
  after: Record<string, string | null>
  sources: Array<Omit<TranscriptMatch, 'id'> & { segment_id: string; end_ms: number | null }>
}

export interface MeetingDetail extends MeetingListItem {
  caption_record?: { filename: string; source_url: string | null; attribution: string | null; meeting_date: string | null } | null
  written_record?: { attribution?: string | null; kind: 'minutes' | 'transcript'; meeting_date: string | null; source_url: string | null; imported_at: string } | null
  transcript_available?: boolean
  analysis_provider?: AnalysisProvider
  analysis_model?: string | null
  media_filename: string | null
  media_deleted_at: string | null
  glossary: string[]
  open_questions: Array<{ question: string; evidence_segment_ids: string[] }>
  error_code: string | null
  error_message: string | null
  speakers: Speaker[]
  sections: Array<{ id: string; title: string; start_ms: number; end_ms: number; presenter: string | null }>
  keywords: Keyword[]
  decisions: Decision[]
  action_items: ActionItem[]
}

export type TranscriptPageAnchor = number | string
export interface TranscriptWindow { page: number; total: number; anchors: TranscriptPageAnchor[]; rows: TranscriptSegment[] }
