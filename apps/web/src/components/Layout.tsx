import { msg } from '../messages'
import { InterfaceLanguage } from '../InterfaceLanguage'
import { focusSection } from '../focusSection'
import { lazy, Suspense, useEffect, useRef, useState, type MouseEvent, type ReactNode } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ArrowLeft, AudioLines, FolderOpen, LockKeyhole, Menu, PanelsTopLeft, Plus, Settings, Layers, ClipboardList, Search, BookOpen, Trash2, X, Maximize2, Minimize2, PanelLeftOpen, PanelLeftClose, SlidersHorizontal } from 'lucide-react'
import { Link, matchPath, NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { api } from '../api'
import { preferencesEnabled } from '../preferences'
import { textOnly } from '../textMode'
import { preparePage } from '../routePages'
import { atTools } from '../deskView'
import { pruneReadingPlaces } from '../readingPlace'
import type { MeetingListItem } from '../types'
import { QuickFind, QuickFindButton } from './QuickFind'
import { useQuickFind } from './useQuickFind'
import { datedTitle } from './meetingList'
import { ResumeMeetingLink } from './ResumeMeetingLink'
import { useWorkbenchLayout } from './useWorkbenchLayout'
import { ReadingRoute } from './useReadingPlace'
import { minutesJobs } from './minutesJobs'
import { BackgroundWork } from './BackgroundWork'
import { DeleteMeetingDialog } from './DeleteMeetingDialog'
import { Users } from 'lucide-react'
import { PeopleDialog } from './PeopleDialog'
import { UploadContext, type FilingCase } from './upload-context'
import './workbenchLayout.css'

const MeetingIntake = lazy(() => import('./MeetingIntake'))

function Brand() {
  return <span className="wb-brand"><AudioLines size={26} aria-hidden="true"/><span>Meethen</span></span>
}

function keepSelection(event: MouseEvent) {
  // Moving a docked composer into the document can put it below the fold.
  // Leave keyboard focus on the toggle in that case to avoid a hidden send.
  if (document.activeElement?.closest('.mr-panel, .meeting-tools, .meeting-rail-panel')) return
  if (event.button === 0 && (window.getSelection()?.isCollapsed === false ||
    document.activeElement?.matches('textarea, input, [contenteditable]'))) event.preventDefault()
}

function CaseReturnLink() {
  const { t } = useTranslation()
  const { state, search, pathname } = useLocation()
  const caseId = pathname.startsWith('/meetings/') && new URLSearchParams(search).get('case')
  const origin = caseId && state?.caseReturn?.id !== caseId ? { id: caseId } : state?.caseReturn
  const query = state?.deskSearchReturn
  if (!origin && typeof query === 'string' && query.trim() && query.length <= 200) return <div>
    <Link className="wb-back" to={'/desk?' + new URLSearchParams({ q: query })}><ArrowLeft size={17}/>{t('deskSearch.back', { query })}</Link>
  </div>
  if (typeof origin?.id !== 'string') return null
  return <div><Link className="wb-back" to={{ pathname: '/cases/' + encodeURIComponent(origin.id), search: typeof origin.search === 'string' ? origin.search : '' }}>
    <ArrowLeft size={17}/>{t(typeof origin.title === 'string' ? 'desk.returnNamed' : 'desk.returnCase', { name: origin.title })}
  </Link></div>
}

export type RequestMeetingDeletion = (meeting: MeetingListItem, trigger: HTMLButtonElement, focusAfter?: HTMLElement | null) => void

// Only group adjacent, explicitly dated titles. Import times are not meeting dates.
function recentMeetings(items: MeetingListItem[]) {
  const groups: { name: string; rows: { meeting: MeetingListItem; date?: string }[] }[] = []
  for (const meeting of items.slice(0, 3)) {
    const { name, date } = datedTitle(meeting.title)
    const row = { meeting, date }
    const previous = groups.at(-1)
    if (date && previous?.name === name && previous.rows.every(entry => entry.date && entry.date !== date)) previous.rows.push(row)
    else groups.push({ name, rows: [row] })
  }
  return groups
}

function Navigation({ openUpload, onNavigate, requestDeletion, quickFind, desktop }: {
  desktop?: { compact: boolean; toggle: () => void; focus: ReactNode }
  quickFind?: () => void
  openUpload: () => void
  onNavigate: () => void
  requestDeletion: RequestMeetingDeletion
}) {
  const { t, i18n } = useTranslation()
  const meetings = useQuery({
    queryKey: ['meetings'], queryFn: api.meetings,
    refetchInterval: query => query.state.data?.some(item => !['ready', 'failed', 'archived'].includes(item.status)) ? 3000 : false,
  })
  const refreshed = !!desktop && meetings.isFetchedAfterMount && meetings.isSuccess && !meetings.isFetching
  useEffect(() => {
    if (refreshed && meetings.data) pruneReadingPlaces(meetings.data)
  }, [refreshed, meetings.data])
  const recent = recentMeetings(meetings.data ?? [])
  const location = useLocation()
  const { pathname } = location
  const tools = pathname === '/desk' && atTools(location)
  const hasPageUpload = pathname === '/meetings' || (pathname === '/desk' && !tools && meetings.isSuccess)
  const compact = desktop?.compact
  const en = i18n.resolvedLanguage === 'en'
  const toggle = compact ? (msg(en, 'Layout.expandNavigation')) : (msg(en, 'Layout.collapseNavigation'))
  const ToggleIcon = compact ? PanelLeftOpen : PanelLeftClose
  const system = t(textOnly ? 'shell.systemData' : 'shell.system')
  const personalize = msg(en, 'Layout.preferences')
  const [people, openPeople] = useState(false)
  const brand = <NavLink className="wb-brand-link" to="/desk" onClick={onNavigate} aria-label={t('shell.home')} title={t('shell.home')}><Brand/></NavLink>
  return <>
    {desktop ? <div className="wb-nav-heading">
      {brand}
      <InterfaceLanguage compact/>
      <button type="button" className="wb-icon-button" aria-label={toggle} title={toggle} aria-expanded={!compact}
        aria-controls="wb-primary-nav" onMouseDown={keepSelection} onClick={desktop.toggle}><ToggleIcon size={19} aria-hidden="true"/></button>
    </div> : <div className="wb-nav-heading">{brand}<InterfaceLanguage compact/></div>}
    {quickFind && <QuickFindButton open={quickFind} compact={compact}/>}
    <nav className="wb-nav" aria-label={t('shell.navigation')}>
      <Link to="/desk" aria-current={pathname === '/desk' && !tools ? 'page' : undefined} onClick={onNavigate} title={t('desk.desk')}><PanelsTopLeft size={20}/><span>{t('desk.desk')}</span></Link>
      <NavLink to="/meetings" onClick={onNavigate} title={t('shell.meetings')}><FolderOpen size={20}/><span>{t('shell.meetings')}</span></NavLink>
      <Link to="/desk?view=work" aria-current={tools ? 'page' : undefined} onClick={onNavigate} title={t('desk.tools')}><Layers size={20}/><span>{t('desk.tools')}</span></Link>
      <NavLink to="/workspace" onClick={onNavigate} title={t('desk.verify')}><Search size={20}/><span>{t('desk.verify')}</span></NavLink>
      <NavLink to="/followups" onClick={onNavigate} title={t('shell.actions')}><ClipboardList size={20}/><span>{t('shell.actions')}</span></NavLink>
      <NavLink to="/ledger" onClick={onNavigate} title={t('workspace.conclusionsTitle')}><BookOpen size={20}/><span>{t('workspace.conclusionsTitle')}</span></NavLink>
    </nav>
    {desktop?.focus}
    {(!quickFind || !hasPageUpload) &&
      <button className="wb-upload-button" aria-haspopup="dialog" title={t('intake.title')} onClick={() => openUpload()}><Plus size={20}/><span>{t('intake.title')}</span></button>}
    {recent.length > 0 && <div className="wb-recent"><p>{t('shell.recent')}</p>
      {recent.map(({ name, rows }) => <div key={rows[0].meeting.id} className={rows.length > 1 ? 'wb-recent-series' : undefined}
        role={rows.length > 1 ? 'group' : undefined} aria-label={rows.length > 1 ? name : undefined}>
        {rows.length > 1 && <span className="wb-series-name" title={name}>{name}</span>}
        {rows.map(({ meeting, date }) => <div className="wb-recent-row" key={meeting.id}>
          <ResumeMeetingLink meeting={meeting} recent onClick={onNavigate} title={meeting.title} aria-label={meeting.title}>
            {rows.length === 1 && <span className="wb-recent-name">{name}</span>}
            {date && <time dateTime={date}>{date}</time>}
          </ResumeMeetingLink>
          <button type="button" className="wb-recent-delete" aria-haspopup="dialog"
            title={t('workspace.deleteNamedMeeting', { title: meeting.title })}
            aria-label={t('workspace.deleteNamedMeeting', { title: meeting.title })}
            onClick={event => requestDeletion(meeting, event.currentTarget)}>
            <Trash2 size={15} aria-hidden="true"/>
          </button>
        </div>)}
      </div>)}
    </div>}
    <div className="wb-sidebar-footer">
      {textOnly && <button title={msg(en, 'Layout.people')} onClick={() => openPeople(true)}>
        <Users size={18}/><span>{msg(en, 'Layout.people')}</span></button>}
      {people && <PeopleDialog en={en} close={() => openPeople(false)}/>}
      {preferencesEnabled() && <NavLink to="/preferences" onClick={onNavigate} title={personalize}><SlidersHorizontal size={18}/><span>{personalize}</span></NavLink>}
      <NavLink to="/system" onClick={onNavigate} title={system}><Settings size={18}/><span>{system}</span></NavLink>
      <p><LockKeyhole size={15}/>{t('shell.local')}</p>
    </div>
  </>
}

export function Layout() {
  const { t, i18n } = useTranslation()
  const location = useLocation()
  const meeting = !!matchPath('/meetings/:id', location.pathname)
  const layout = useWorkbenchLayout(meeting ? location.pathname : undefined)
  const en = i18n.resolvedLanguage === 'en'
  const focusLabel = layout.focused ? (msg(en, 'Layout.exitFocusedReading')) : (msg(en, 'Layout.focusedReading'))
  const FocusIcon = layout.focused ? Minimize2 : Maximize2
  const focus = meeting && <button type="button" className="wb-focus-reading" title={focusLabel}
    aria-label={focusLabel} aria-pressed={layout.focused} onMouseDown={keepSelection} onClick={layout.toggleFocus}>
    <FocusIcon size={19} aria-hidden="true"/><span>{focusLabel}</span>
  </button>
  const resizeHint = msg(en, 'Layout.dragOrUseArrowKeysDoubleClick')
  const navigate = useNavigate()
  const client = useQueryClient()
  const [deletion, setDeletion] = useState<{ meeting: MeetingListItem; trigger: HTMLButtonElement; focusAfter?: HTMLElement | null }>()
  const [notice, setNotice] = useState<{ path: string; message: string }>()
  const [intake, setIntake] = useState<{ filingCase?: FilingCase } | null>(null)
  const intakeOrigin = useRef<{ trigger: HTMLElement; url: string } | null>(null)
  const drawerRef = useRef<HTMLDialogElement>(null)
  const mainRef = useRef<HTMLDivElement>(null)
  const view = location.pathname === '/desk' && atTools(location) ? 'tools' : location.pathname
  const lastPath = useRef(view)
  const quick = useQuickFind(!!intake || !!deletion)
  const openUpload = (filingCase?: FilingCase) => {
    if (document.activeElement instanceof HTMLElement) intakeOrigin.current = { trigger: document.activeElement, url: window.location.href }
    setIntake({ filingCase })
  }
  const closeUpload = () => {
    setIntake(null)
    const origin = intakeOrigin.current
    requestAnimationFrame(() => {
      if (origin?.url === window.location.href && origin.trigger.isConnected) origin.trigger.focus()
    })
  }
  const closeDrawer = () => drawerRef.current?.close()
  function prepareNavigation(event: MouseEvent) {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
    const link = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>('a[href]') : null
    if (!link || link.origin !== window.location.origin || link.target || link.hasAttribute('download') || link.pathname === location.pathname) return
    void preparePage(link.pathname)?.catch(() => {})
  }
  const requestDeletion: RequestMeetingDeletion = (meeting, trigger, focusAfter) => {
    setNotice(undefined)
    setDeletion({ meeting, trigger, focusAfter })
  }
  const cancelDeletion = () => {
    setDeletion(undefined)
    requestAnimationFrame(() => deletion?.trigger.focus())
  }
  const finishDeletion = async (cleanupPending: boolean) => {
    if (!deletion) return
    const { meeting, focusAfter } = deletion
    minutesJobs(client).clear(meeting.id)
    await client.cancelQueries({ queryKey: ['meetings'] })
    client.setQueryData<MeetingListItem[]>(['meetings'], rows => rows?.filter(row => row.id !== meeting.id))
    const viewingDeleted = matchPath('/meetings/:id', location.pathname)?.params.id === meeting.id
    setNotice({
      path: viewingDeleted ? '/meetings' : location.pathname,
      message: t(cleanupPending ? 'workspace.meetingCleanupPending' : 'workspace.meetingDeleted', { title: meeting.title }),
    })
    setDeletion(undefined)
    closeDrawer()
    if (viewingDeleted) navigate('/meetings', { replace: true })
    client.removeQueries({ queryKey: ['meeting', meeting.id] })
    client.removeQueries({ queryKey: ['transcript', meeting.id] })
    client.removeQueries({ queryKey: ['local-speech', meeting.id] })
    void client.invalidateQueries({ queryKey: ['local-speech'] })
    client.removeQueries({ queryKey: ['reading-position', meeting.id] })
    void client.invalidateQueries({ queryKey: ['workspace-search'] })
    for (const key of ['meetings', 'decisions', 'actions', 'transcript-search', 'desk-search', 'cases', 'case', 'followups', 'action-history', 'transcript-segments']) {
      void client.invalidateQueries({ queryKey: [key] })
    }
    requestAnimationFrame(() => (focusAfter?.isConnected ? focusAfter : mainRef.current)?.focus())
  }

  useEffect(() => {
    if (lastPath.current !== view) {
      setNotice(previous => previous?.path === location.pathname ? previous : undefined)
      drawerRef.current?.close()
      window.scrollTo({ top: 0 })
      mainRef.current?.focus()
      lastPath.current = view
    }
  }, [location.pathname, view])

  useEffect(() => {
    const viewport = window.matchMedia('(min-width: 851px)')
    const closeOnDesktop = () => { if (viewport.matches) drawerRef.current?.close() }
    viewport.addEventListener('change', closeOnDesktop)
    return () => viewport.removeEventListener('change', closeOnDesktop)
  }, [])

  return <UploadContext.Provider value={{ openUpload }}>
    <a className="skip-link" href="#main-content" onClick={focusSection}>{t('shell.skip')}</a>
    <div className="workbench-app" data-compact={layout.compact || undefined} data-reading-focus={layout.focused || undefined}
      style={layout.style} onClickCapture={prepareNavigation}>
      <header className="wb-mobile-bar"><Brand/><QuickFindButton open={quick.open} compact/>{focus}
        <button className="wb-icon-button" onClick={() => drawerRef.current?.showModal()} aria-label={t('shell.openMenu')} aria-haspopup="dialog"><Menu size={24}/></button></header>
      <aside className="wb-sidebar" id="wb-primary-nav"><Navigation quickFind={quick.open} openUpload={openUpload} onNavigate={closeDrawer}
        requestDeletion={requestDeletion} desktop={{ compact: layout.compact, toggle: layout.toggleNavigation, focus }}/></aside>
      <dialog ref={drawerRef} className="wb-navigation-dialog" aria-label={t('shell.navigation')} onClick={event => { if (event.target === event.currentTarget) closeDrawer() }}>
        <div className="wb-drawer-inner">
          <button className="wb-drawer-close wb-icon-button" aria-label={t('shell.closeMenu')} onClick={closeDrawer}><X size={22}/></button>
          <Navigation openUpload={openUpload} onNavigate={closeDrawer} requestDeletion={requestDeletion}/>
        </div>
      </dialog>
      <main className="wb-main">
        {meeting && <div className="wb-rail-resize" role="separator" aria-orientation="vertical"
          aria-label={msg(en, 'Layout.resizeRightPanel')} aria-description={resizeHint} title={resizeHint}
          tabIndex={0} onMouseDown={keepSelection} {...layout.separator}/>}
        <div className="wb-document" id="main-content" ref={mainRef} tabIndex={-1}>
          <CaseReturnLink/>
          {notice?.path === location.pathname && <p role="status" className="wb-meeting-delete-notice">{notice.message}</p>}
          <Suspense key={location.pathname} fallback={<p role="status">{t('desk.loading')}</p>}>
            <ReadingRoute.Provider value={location.search}><Outlet context={requestDeletion}/></ReadingRoute.Provider>
          </Suspense>
        </div>
      </main>
      <BackgroundWork/>
      {quick.place && <QuickFind place={quick.place} close={quick.close}/>}
      {deletion && <DeleteMeetingDialog meeting={deletion.meeting} onCancel={cancelDeletion} onDeleted={finishDeletion}/>}
      {intake && <Suspense fallback={null}><MeetingIntake filingCase={intake.filingCase} onClose={closeUpload}/></Suspense>}
    </div>
  </UploadContext.Provider>
}
