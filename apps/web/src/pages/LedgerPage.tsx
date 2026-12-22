import { useQuery } from '@tanstack/react-query'
import { ArrowRight, ChevronDown } from 'lucide-react'
import { Link } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { api } from '../api'
import type { Decision } from '../types'
import '../workspace-pages.css'

export function LedgerPage() {
  const { t, i18n } = useTranslation()
  const date = new Intl.DateTimeFormat(i18n.resolvedLanguage, { dateStyle: 'medium' })
  const decisions = useQuery({ queryKey: ['decisions'], queryFn: api.decisions })
  const visible = decisions.data?.filter(item => item.review_status !== 'rejected') ?? []
  const excluded = decisions.data?.filter(item => item.review_status === 'rejected') ?? []
  const renderConclusion = (decision: Decision) => <article className={`wb-conclusion wb-ledger-item ${decision.review_status === 'rejected' ? 'wb-excluded' : ''}`} key={decision.id}>
    <h2>{decision.statement}</h2>
    {decision.rationale && <p>{decision.rationale}</p>}
    <footer>
      <span>
        {decision.created_at && <><time dateTime={decision.created_at}>{date.format(new Date(decision.created_at))}</time> · </>}
        {t(decision.review_status === 'confirmed' ? 'workspace.conclusionConfirmed' : decision.review_status === 'rejected' ? 'workspace.conclusionExcluded' : 'workspace.conclusionDraft')}
        {decision.lifecycle_status === 'superseded' && ` · ${t('workspace.conclusionSuperseded')}`}
      </span>
      {decision.meeting_id && <Link className="wb-text-button" to={`/meetings/${encodeURIComponent(decision.meeting_id)}`}>{t('workspace.openOriginalMeeting')}<ArrowRight size={17}/></Link>}
    </footer>
  </article>
  return <>
    <header className="wb-page-header"><div className="wb-title-row"><h1>{t('workspace.conclusionsTitle')}</h1></div>
      {decisions.data?.length === 0 && <p className="wb-page-meta">{t('workspace.conclusionsIntro')}</p>}
    </header>
    <section className="wb-conclusions" aria-label={t('workspace.conclusionsTitle')}>
      {decisions.isPending && <div className="wb-page-state" role="status"><p>{t('workspace.loadingConclusions')}</p></div>}
      {decisions.isError && <div className="wb-page-state wb-request-error" role="alert"><h2>{t('workspace.conclusionsLoadError')}</h2><p>{t('workspace.connectionRetry')}</p><button className="wb-secondary" onClick={() => void decisions.refetch()} disabled={decisions.isFetching}>{t('workspace.retry')}</button></div>}
      {decisions.data && <>{visible.map(renderConclusion)}{visible.length === 0 && <div className="wb-empty"><h2>{t('workspace.noConclusions')}</h2><p>{t('workspace.noConclusionsIntro')}</p><Link className="wb-text-button" to="/meetings">{t('workspace.openMeetings')}<ArrowRight size={18}/></Link></div>}{excluded.length > 0 && <details className="wb-completed"><summary>{t('workspace.excludedConclusions', { count: excluded.length })}<ChevronDown size={16}/></summary>{excluded.map(renderConclusion)}</details>}</>}
    </section>
  </>
}
