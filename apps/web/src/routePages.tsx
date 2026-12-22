import { lazy, type ComponentType } from 'react'
import { Link, matchRoutes, useLocation, useParams } from 'react-router-dom'
import { useTranslation } from 'react-i18next'

import { meetingCaseId } from './readingPlace'

function pageRoute(path: string, load: () => Promise<ComponentType>, keyById = false) {
  let ready: ComponentType | undefined
  async function preload() {
    ready ??= await load()
    return ready
  }
  function UnavailablePage() {
    const { t } = useTranslation()
    return <section className="wb-empty"><h1>{t('desk.loadError')}</h1>
      <button className="wb-secondary" onClick={() => window.location.reload()}>{t('desk.retry')}</button>
      <Link className="wb-back" to="/desk">{t('desk.returnDesk')}</Link>
    </section>
  }
  const Deferred = lazy(async () => ({ default: await preload().catch(() => UnavailablePage) }))
  function Page() {
    const { id } = useParams()
    const location = useLocation()
    const View = ready ?? Deferred
    return <View key={keyById ? JSON.stringify([id, meetingCaseId(location)]) : undefined}/>
  }
  return { path, preload, element: <Page/> }
}

const caseEditor = () => import('./pages/CaseEditorPage').then(page => page.default)
export const pages = [
  pageRoute('desk', () => import('./pages/MeetingHome').then(page => page.default)),
  pageRoute('workspace', () => import('./pages/WorkspacePage').then(page => page.default)),
  pageRoute('followups', () => import('./pages/FollowupsPage').then(page => page.default)),
  pageRoute('cases/new', caseEditor),
  pageRoute('case-intake', () => import('./pages/CaseIntakePage').then(page => page.default)),
  pageRoute('cases/:id/edit', caseEditor),
  pageRoute('cases/:id', () => import('./pages/CasePage').then(page => page.default)),
  pageRoute('meetings', () => import('./pages/MeetingsPage').then(page => page.MeetingsPage)),
  pageRoute('meetings/:id', () => import('./pages/MeetingDetailPage').then(page => page.MeetingDetailPage), true),
  pageRoute('ledger', () => import('./pages/LedgerPage').then(page => page.LedgerPage)),
  pageRoute('preferences', () => import('./pages/PreferencesPage').then(page => page.default)),
  pageRoute('system', () => import('./pages/SystemPage').then(page => page.SystemPage)),
]

export function preparePage(pathname: string) {
  const match = matchRoutes(pages, pathname === '/' ? '/desk' : pathname)?.[0]
  if (!match) return
  return match.route.preload()
}
