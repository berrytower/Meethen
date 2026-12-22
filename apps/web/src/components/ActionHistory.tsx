import { useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router-dom'
import { passagePath } from '../readingPlace'
import { api } from '../api'
import { sourcePosition } from './mediaTime'

const fields = ['assignee', 'due_date', 'workflow_status', 'review_status', 'task'] as const

export function ActionHistory({ itemId, caseId }: { itemId: string; caseId?: string }) {
  const { t, i18n } = useTranslation()
  const history = useQuery({
    queryKey: ['action-history', itemId, caseId ?? ''],
    queryFn: ({ signal }) => api.actionHistory(itemId, signal, caseId),
    staleTime: caseId ? 0 : 30_000,
  })
  const revisions = caseId && (history.isFetching || history.isError) ? [] : history.data ?? []
  const date = new Intl.DateTimeFormat(i18n.resolvedLanguage, { dateStyle: 'medium' })
  const display = (field: typeof fields[number], value: string | null | undefined) => {
    if (value == null || value === '') return t('workspace.unsetValue')
    if (field === 'workflow_status' || field === 'review_status') return t(`status.${value}`, { defaultValue: value })
    return value
  }

  return <section className="wb-action-history" aria-label={t('workspace.changeHistory')}>
    <h4>{t('workspace.changeHistory')}</h4>
    {history.isPending && <p role="status">{t('workspace.loadingHistory')}</p>}
    {history.isError && <div role="alert"><p>{t('workspace.historyError')}</p>
      <button type="button" className="wb-text-button" onClick={() => void history.refetch()}>{t('workspace.retry')}</button></div>}
    {history.data?.length === 0 && <p>{t('workspace.noChanges')}</p>}
    {revisions.length > 0 && <ol>{revisions.slice().reverse().map(revision => {
      const changes = fields.filter(field => field in revision.after && revision.before[field] !== revision.after[field])
      return <li key={revision.id}>
        <time dateTime={revision.created_at}>{date.format(new Date(revision.created_at))}</time>
        {revision.report_body && <blockquote><p>{revision.report_body}</p></blockquote>}
        {changes.length ? <ul className="wb-history-values">{changes.map(field =>
          <li key={field}><strong>{t(`workspace.historyFields.${field}`)}</strong> {display(field, revision.before[field])} → {display(field, revision.after[field])}</li>
        )}</ul> : !revision.report_body && <p>{t('workspace.unchangedRevision')}</p>}
        {revision.sources.length ? revision.sources.map(source => {
          const target = passagePath({ meeting_id: source.meeting_id, id: source.segment_id }, caseId)
          return <blockquote key={source.segment_id}>
            <p>{source.text}</p>
            <cite><Link to={target}>
              {source.meeting_title} · {source.speaker ?? t('meeting.unknownSpeaker')} · {sourcePosition(source)}
            </Link></cite>
          </blockquote>
        }) : !revision.report_body && <p className="wb-history-note">{t(revision.source_missing ? 'workspace.removedRevisionSource' : 'workspace.noRevisionSource')}</p>}
      </li>
    })}</ol>}
  </section>
}
