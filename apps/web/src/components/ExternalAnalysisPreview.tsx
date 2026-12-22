import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { api } from '../api'
import type { AnalysisPreview } from '../types'
import './external-analysis.css'

const pageSize = 20

export function ExternalAnalysisPreview({ id, model, onConfirm }: {
  id: string
  model: string
  onConfirm: (previewId: string) => void
}) {
  const { t } = useTranslation()
  const [preview, setPreview] = useState<AnalysisPreview>()
  const [page, setPage] = useState(0)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState(false)

  async function toggle() {
    if (preview) { setPreview(undefined); return }
    setPending(true)
    setError(false)
    setPage(0)
    try {
      const result = await api.previewAnalysis(id, model)
      if (!result.preview_id || !result.segments.length || result.model !== model) setError(true)
      else setPreview(result)
    } catch { setError(true) }
    finally { setPending(false) }
  }

  const rows = preview?.segments ?? []
  const first = page * pageSize
  const last = Math.min(first + pageSize, rows.length)
  return <div className="external-analysis">
    <button className="wb-secondary" type="button" disabled={pending || !model}
      aria-expanded={!!preview} onClick={() => void toggle()}>
      {t(pending ? 'meeting.preparingPreview' : preview ? 'meeting.closePreview' : 'meeting.previewAnalysis')}
    </button>
    {error && <p role="alert">{t('meeting.previewFailed')}</p>}
    {preview && <section aria-label={t('meeting.previewAnalysis')}>
      <strong>{t('meeting.destination', { model: preview.model, account: preview.account_email })}</strong>
      <div dir="ltr">{preview.destination}</div>
      <p>{t('meeting.previewScope', { total: rows.length })}</p>
      <div className="external-pages">
        <span role="status">{t('meeting.previewPage', { first: first + 1, last, total: rows.length })}</span>
        {rows.length > pageSize && <>
          <button type="button" className="wb-secondary" disabled={first === 0} onClick={() => setPage(page - 1)}>{t('meeting.previousPreview')}</button>
          <button type="button" className="wb-secondary" disabled={last === rows.length} onClick={() => setPage(page + 1)}>{t('meeting.nextPreview')}</button>
        </>}
      </div>
      <ol key={page} tabIndex={0} aria-label={t('meeting.previewWords')}>
        {rows.slice(first, last).map(row => <li key={row.id}>
          <strong><bdi>{row.speaker}</bdi></strong>
          <div>{t('meeting.previewTime', { sequence: row.sequence, start: row.start_ms, end: row.end_ms })}</div>
          <code dir="ltr">ID {row.id}</code>
          <p dir="auto">{row.text}</p>
        </li>)}
      </ol>
      <p>{t('meeting.previewAuthority')}</p>
      <button className="wb-primary" type="button" onClick={() => {
        setPreview(undefined)
        onConfirm(preview.preview_id)
      }}>{t('meeting.confirmAnalysis', { total: rows.length })}</button>
    </section>}
  </div>
}
