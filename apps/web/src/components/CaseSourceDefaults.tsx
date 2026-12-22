import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { caseFolders } from '../caseFolders'
import { sourceFolder } from './writtenFiles'

export function CaseSourceDefaults({ caseId, onApply }: {
  caseId: string; onApply: (folder: string, credit: string) => void
}) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const [id, setId] = useState('')
  const [applied, setApplied] = useState(false)
  const query = useQuery({
    queryKey: ['case-written-sources', caseId], enabled: open,
    queryFn: ({ signal }) => caseFolders.writtenSources(caseId, signal),
  })
  const records = query.data?.filter(record => record.attribution || sourceFolder(record.source_url))
  const chosen = records?.find(record => record.meeting_id === id)
  return <details className="intake-templates" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>{t('written.templates')}</summary>
    {open && <>
      {query.isPending && <p role="status">{t('desk.loading')}</p>}
      {query.isError && <p role="alert">{t('written.templateError')} <button type="button" className="wb-text-button"
        onClick={() => void query.refetch()}>{t('desk.retry')}</button></p>}
      {records && (records.length ? <>
        <label className="wb-title-field">{t('written.templateMeeting')}
          <select value={id} onChange={event => { setId(event.target.value); setApplied(false) }}>
            <option value="">{t('written.chooseTemplate')}</option>
            {records.map(record => <option key={record.meeting_id} value={record.meeting_id}>{record.title}</option>)}
          </select>
        </label>
        <button type="button" className="wb-secondary" disabled={!chosen} onClick={() => {
          if (chosen) { onApply(sourceFolder(chosen.source_url), chosen.attribution ?? ''); setApplied(true) }
        }}>{t('written.applyTemplate')}</button>
        {applied && <p role="status">{t('written.templateReady')}</p>}
      </> : <p>{t('written.noTemplates')}</p>)}
    </>}
  </details>
}
