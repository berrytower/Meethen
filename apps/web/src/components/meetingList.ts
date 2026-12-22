import { msg } from '../messages'
import { draftsEnabled } from '../draftMode'
import type { MeetingListItem, MeetingStatus } from '../types'

export const statusKeys: Record<MeetingStatus, string> = {
  queued: 'workspace.statusQueued', transcribing: 'workspace.statusTranscribing', aligning: 'workspace.statusAligning',
  analyzing: 'workspace.statusAnalyzing', ready: 'workspace.statusReady', failed: 'workspace.statusFailed', archived: 'workspace.statusArchived',
}

// Group only explicitly dated names. The original title remains the link's accessible name.
export function datedTitle(title: string) {
  const match = /^(.+) (\d{4}-\d{2}-\d{2})$/.exec(title.trim().replace(/\s+/g, ' '))
  if (match) {
    const date = new Date(match[2])
    if (Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === match[2]) {
      return { name: match[1], date: match[2] }
    }
  }
  return { name: title, date: undefined }
}

// Only remove a repeated date when the date printed beside the title is the same local day.
export function listTitle(item: Pick<MeetingListItem, 'title' | 'created_at'>) {
  const { name, date } = datedTitle(item.title)
  if (!date) return item.title
  const day = new Date(item.created_at)
  const [year, month, dayOfMonth] = date.split('-').map(Number)
  return day.getFullYear() === year && day.getMonth() + 1 === month && day.getDate() === dayOfMonth
    ? name : item.title
}

export const canOrganize = (item: MeetingListItem) => !!item.transcript_count && ['ready', 'failed'].includes(item.status)

export function meetingAction(item: MeetingListItem, en: boolean) {
  if (item.minutes_revision) return { label: msg(en, 'meetingList.viewMinutes'), search: '?tab=minutes' }
  if (!canOrganize(item)) return null
  return draftsEnabled()
    ? { label: msg(en, 'meetingList.organizeMinutes'), search: '?tab=minutes' }
    : { label: msg(en, 'meetingList.notes'), search: '?tab=notes' }
}
