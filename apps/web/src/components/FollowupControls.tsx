import { useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { ApiError } from '../api'
import { postFollowup, updateFollowups, useTabDraft } from '../followups'
import type { FollowupCopy } from '../locales/followups'
import type { ActionItem } from '../types'
import { ActionHistory } from './ActionHistory'
import { SourceDisclosure } from './SourceDisclosure'

export function TaskSources({ item, c, caseId }: { item: ActionItem; c: FollowupCopy; caseId?: string }) {
  const { t } = useTranslation()
  return <SourceDisclosure caseId={caseId} meetingId={item.meeting_id} segmentIds={item.evidence_segment_ids}
    summaryLabel={c.links} sourceHeading={t('workspace.originalAssignment')}>
    <ActionHistory itemId={item.id} caseId={caseId}/>
  </SourceDisclosure>
}

type ProgressDraft = { body: string; version: string; requestId?: string }

export function Progress({ item, caseId, c }: { item: ActionItem; caseId: string; c: FollowupCopy }) {
  const cache = useQueryClient()
  const panel = useRef<HTMLDetailsElement>(null)
  const { draft, edit, local } = useTabDraft<ProgressDraft>('meethen-progress:' + caseId + ':' + item.id,
    { body: '', version: item.updated_at }, row => typeof row.body === 'string' && typeof row.version === 'string')
  const [busy, setBusy] = useState(false)
  const [issue, setIssue] = useState<'failed' | 'stale'>()
  const [saved, setSaved] = useState(false)
  const stale = issue === 'stale' || !!draft.body && !draft.requestId && draft.version !== item.updated_at
  const body = draft.body.trim()
  const tooLong = [...body].length > 4000
  async function submit() {
    if (!body || tooLong || busy || stale) return
    setBusy(true)
    setIssue(undefined)
    setSaved(false)
    try {
      const requestId = draft.requestId ?? crypto.randomUUID()
      edit({ ...draft, requestId })
      const result = await postFollowup<ActionItem>(encodeURIComponent(item.id) + '/progress', {
        request_id: requestId, case_id: caseId || undefined, expected_updated_at: draft.version, body,
      })
      updateFollowups(cache, [result], caseId)
      edit(null)
      setSaved(true)
      if (panel.current) {
        panel.current.open = false
        panel.current.querySelector('summary')?.focus()
      }
    } catch (error) {
      if (error instanceof ApiError && [404, 409, 422].includes(error.status)) {
        setIssue('stale')
        await cache.invalidateQueries({ queryKey: ['followups'] })
      } else setIssue('failed')
    } finally { setBusy(false) }
  }
  return <>
    {saved && <span role="status">{c.success}</span>}
    <details className="fu-progress" ref={panel}>
      <summary>{c.progress}{draft.body && ' · ' + c.unsent}</summary>
      <label className="fu-field">{c.progress}
        <textarea rows={3} value={draft.body} disabled={busy} onChange={event => {
          edit({ body: event.target.value, version: draft.body ? draft.version : item.updated_at })
          setSaved(false)
          if (!stale) setIssue(undefined)
        }}/>
      </label>
      {caseId && !item.case_id && <small>{c.visibility}</small>}
      {tooLong && <p role="alert">{c.reportSize}</p>}
      {!local && <p role="alert">{c.unsaved}</p>}
      {stale ? <p role="alert">{c.stale} <button type="button" className="wb-text-button" disabled={busy}
        onClick={() => { edit({ body: draft.body, version: item.updated_at }); setIssue(undefined) }}>{c.review}</button></p> : <>
        {issue && <p role="alert">{c[issue]}</p>}
        <button type="button" className="wb-primary" disabled={!body || tooLong || busy} onClick={() => void submit()}>
          {busy ? c.saving : issue || draft.requestId ? c.retry : c.submit}
        </button>
      </>}
    </details>
  </>
}
