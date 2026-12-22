import { lazy, Suspense, useState } from 'react'
import { ChevronDown } from 'lucide-react'
import { useTranslation } from 'react-i18next'

const RelatedContent = lazy(() => import('./RelatedContent'))

export function MeetingRelatedWork({ meetingId }: { meetingId: string }) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  return <details className="wb-source" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>{t('desk.related')}<ChevronDown size={16}/></summary>
    {open && <Suspense fallback={<p role="status">{t('desk.loading')}</p>}><RelatedContent meetingId={meetingId}/></Suspense>}
  </details>
}
