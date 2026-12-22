import { useQuery } from '@tanstack/react-query'
import { FolderPlus } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router-dom'
import { caseFolders } from '../caseFolders'
import { CaseList } from './CaseLists'

export default function RelatedContent({ meetingId }: { meetingId: string }) {
  const { t } = useTranslation()
  const related = useQuery({ queryKey: ['related-work', meetingId], queryFn: ({ signal }) => caseFolders.related(meetingId, signal) })
  return <div className="case-related">
    <Link className="wb-secondary" to={'/cases/new?' + new URLSearchParams({ meeting: meetingId })}><FolderPlus size={16}/>{t('desk.fromMeeting')}</Link>
    {related.isPending && <p role="status">{t('desk.loading')}</p>}
    {related.isError && <p role="alert">{t('desk.loadError')} <button className="wb-text-button" onClick={() => void related.refetch()}>{t('desk.retry')}</button></p>}
    {related.data && <>
      <section><h3>{t('desk.meetingCases')}</h3>{related.data.length ? <CaseList cases={related.data}/> : <p className="case-muted">{t('desk.noRelatedCases')}</p>}</section>
    </>}
  </div>
}
