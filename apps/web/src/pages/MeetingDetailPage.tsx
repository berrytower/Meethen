import { failureMessage, msg } from '../messages'
import { uiLanguage } from '../languages'
import { meetingDate } from '../meetingDate'
import { useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ArrowLeft, Check, ChevronDown, FileWarning, Pencil, RotateCcw, Search, Trash2, X } from 'lucide-react'
import { Link, useLocation, useParams, useSearchParams } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { api, ApiError, exportUrl, mediaUrl, meetingQueryKey } from '../api'
import { ActionItems } from '../components/ActionItems'
import { CopyPassage } from '../components/CopyPassage'
import { PassageTasks } from '../components/SourceTaskButton'
import { SourceDisclosure } from '../components/SourceDisclosure'
import { WrittenPassageText } from '../components/WrittenPassageText'
import { WrittenAttribution } from '../components/WrittenAttribution'
import { useTranscriptPage } from '../components/useTranscriptPage'
import { rememberPassage, useReadingPlace } from '../components/useReadingPlace'
import { forgetMeetingPlace, meetingCaseId, readingPlace } from '../readingPlace'
import { TranscriptPager, transcriptPageSize } from '../components/TranscriptPager'
import { TranscriptProgress } from '../components/TranscriptProgress'
import { useMinutesJobs } from '../components/minutesJobs'
import { ProcessingPanel } from '../components/Processing'
import { PassageEditor, TranscriptReview } from '../components/TranscriptReview'
import { PeopleDialog } from '../components/PeopleDialog'
import { useVoiceHints } from '../components/useVoiceHints'
import { TranscriptTiming } from '../components/TranscriptTiming'
import type { ChapterDraft } from '../listeningChapters'
import { ListeningChapters } from '../components/ListeningChapters'
import { parseChapterTime } from '../listeningChapters'
import { captionTime, sourcePosition, speakerName } from '../components/mediaTime'
import { speechEnabled } from '../components/speechClient'
import { SpeechProgress, SpeechResult } from '../components/SpeechPanel'
import { StatusPill } from '../components/StatusPill'
import { MeetingRelatedWork } from '../components/MeetingRelatedWork'
import { useChatGPTAccount } from '../components/useChatGPTAccount'
import { textOnly } from '../textMode'
import { draftsEnabled } from '../draftMode'
import { MeetingOrganize } from '../components/MeetingOrganize'
import { MeetingExport } from '../components/MeetingExport'
import { ReadingContext, useMeetingReading, usePassagePlayback, pickPassages, type MeetingReading } from '../components/meetingReading'
import { PassageControl } from '../components/PassageControl'
import { ReadingLayer } from '../components/ReadingLayer'
import { useDraftLeave } from '../useDraftLeave'
import { AnalysisProviderField } from '../components/AnalysisProviderField'
import { ExternalAnalysisPreview } from '../components/ExternalAnalysisPreview'
import type { AnalysisProvider, Decision, ReviewStatus, TranscriptSegment } from '../types'
import './meeting.css'

type Tab = 'notes' | 'transcript'

type CitationReturn = {
  panel?: MeetingReading['layer']
  id: string; trigger: HTMLButtonElement; search: string; at: number | null
  expanded: string | null; line: HTMLElement | null; top: number; scroll: number
}

function keepDatesTogether(text: string) {
  return text.split(/(\d{4}-\d{2}-\d{2})/).map((part, i) =>
    i % 2 ? <span key={i} className="wb-meeting-date">{part}</span> : part)
}

function transcriptSearchPath(topic = '') {
  const search = new URLSearchParams({ scope: 'transcript' })
  if (topic) search.set('q', topic)
  return `/meetings?${search}`
}

function Conclusion({ item, caseId, onSeek }: { item: Decision; caseId?: string; onSeek: (segment: TranscriptSegment) => void }) {
  const { t } = useTranslation()
  const client = useQueryClient()
  const review = useMutation({ mutationFn: (review_status: ReviewStatus) => api.patchDecision(item.id, { review_status }), onSuccess: async () => { await Promise.all(['meeting', 'decisions', 'meetings'].map(key => client.invalidateQueries({ queryKey: [key] }))) } })
  return <article className={`wb-conclusion ${item.review_status === 'rejected' ? 'wb-excluded' : ''}`}>
    <h3>{item.statement}<span className={`wb-review-label wb-review-${item.review_status}`}>{item.review_status === 'confirmed' && <Check size={16} aria-hidden="true"/>}{t(`meeting.review.${item.review_status}`)}</span></h3>
    {item.lifecycle_status === 'superseded' && <p className="wb-conclusion-meta">{t('meeting.superseded')}</p>}
    <SourceDisclosure caseId={caseId} meetingId={item.meeting_id} segmentIds={item.evidence_segment_ids} contextText={item.rationale} onSeek={onSeek} review={{ status: item.review_status, onChange: status => review.mutate(status), pending: review.isPending, error: review.isError ? t('meeting.saveError') : undefined }}/>
  </article>
}

export function MeetingDetailPage() {
  const { id = '' } = useParams()
  const { t, i18n } = useTranslation()
  const [params, setParams] = useSearchParams()
  const location = useLocation()
  const caseId = meetingCaseId(location)
  const [chapterDraft, setChapterDraft] = useState<ChapterDraft | null>(null)
  const returnPath = location.state?.searchReturn
  const searchReturn = typeof returnPath === 'string' && (returnPath.startsWith('/meetings?') || returnPath.startsWith('/desk?')) ? returnPath : null
  const client = useQueryClient()
  const [selectedProvider, setProvider] = useState<AnalysisProvider | null>(null)
  const [analysisOpen, setAnalysisOpen] = useState<string>()
  const [selectedModel, setSelectedModel] = useState<string>()
  const selectedSegment = params.get('segment')
  const query = params.get('q') ?? ''
  const rawPage = Number(params.get('page'))
  const requestedPage = Number.isSafeInteger(rawPage) && rawPage > 0 ? rawPage : 1
  const pendingPageFocus = useRef(params.has('page') && !selectedSegment)
  const [editing, setEditing] = useState(false)
  const [draftSummary, setDraftSummary] = useState('')
  const [originalSummary, setOriginalSummary] = useState<string | null>(null)
  const [citation, setCitation] = useState<CitationReturn>()
  const returning = useRef<CitationReturn | undefined>(undefined)
  const en = i18n.resolvedLanguage === 'en'
  useDraftLeave(!!chapterDraft, msg(en, 'MeetingDetailPage.discardThisUnsavedChapter'))
  useDraftLeave(editing && draftSummary !== (originalSummary ?? ''), msg(en, 'MeetingDetailPage.leaveWithoutSavingChangesToYourNotes'))
  const [notice, setNotice] = useState('')
  const [mediaError, setMediaError] = useState(false)
  const [deleteConfirm, setDeleteConfirm] = useState(false)
  const [pendingSeek, setPendingSeek] = useState<number | null>(null)
  const [expandedPassage, setExpandedPassage] = useState<string | null>(null)
  const {tasks}=useMinutesJobs()
  const [reviewRequest,requestReview]=useState<{panel:'ai'|'minutes'}>()
  const [correction, setCorrection] = useState<{ id: string; row: TranscriptSegment; suggestion?: string; hide?:boolean }>()
  const [people, setPeople] = useState<{ mid: string; anchor?: string }>()
  const summaryInput = useRef<HTMLTextAreaElement>(null)
  const editTrigger = useRef<HTMLButtonElement>(null)
  const wasEditing = useRef(false)
  const deleteTrigger = useRef<HTMLButtonElement>(null)
  const audio = useRef<HTMLAudioElement>(null)
  const locatedSource = useRef<string | null>(null)
  const excludedDetails = useRef<HTMLDetailsElement>(null)
  const excludedSummary = useRef<HTMLElement>(null)
  const moreDetails = useRef<HTMLDetailsElement>(null)
  const moreSummary = useRef<HTMLElement>(null)
  const meeting = useQuery({ queryKey: meetingQueryKey(id, caseId), queryFn: () => api.meeting(id, caseId),
    ...(caseId && { staleTime: 0, retry: false }), refetchInterval: query => textOnly || query.state.status === 'error' || ['ready', 'failed', 'archived'].includes(query.state.data?.status ?? '') ? false : 2000 })
  const localRecording = meeting.data?.speaker_mode === 'whisper'
  const transcribing = localRecording && !meeting.data?.transcript_available && meeting.data?.status !== 'archived'
  const contentAvailable = meeting.data?.status === 'ready' || meeting.data?.status === 'archived'
  const processed = meeting.data?.transcript_available ?? contentAvailable
  const transcriptAvailable = meeting.data?.transcript_count == null ? processed : meeting.data.transcript_count > 0
  const failedWithText = meeting.data?.status === 'failed' && transcriptAvailable
  const notesAvailable = contentAvailable || failedWithText || transcribing || (meeting.data?.status === 'failed' && !!meeting.data.summary?.trim())
  const hasMedia = meeting.data?.media_available ?? (Boolean(meeting.data?.media_filename) && !meeting.data?.media_deleted_at)
  const imported = Boolean(meeting.data?.written_record || meeting.data?.caption_record)
  const recordingKnown = Boolean(hasMedia || meeting.data?.media_filename || meeting.data?.media_deleted_at)
  const transcriptOnly = meeting.data?.analysis_provider === 'transcript'
  const personal = imported || transcriptOnly
  const sourceFirst = (imported || transcriptOnly || failedWithText) && (transcriptAvailable || recordingKnown)
  const activeTab: Tab = params.get('tab') === 'transcript' || (!notesAvailable && (transcriptAvailable || recordingKnown)) || (sourceFirst && params.get('tab') !== 'notes') ? 'transcript' : 'notes'
  const requestedProvider = selectedProvider ?? meeting.data?.analysis_provider ?? 'local'
  const provider = requestedProvider === 'transcript' && processed ? 'local'
    : requestedProvider === 'codex' && !processed ? 'transcript' : requestedProvider
  const showAnalysis = !textOnly && !imported && (meeting.data?.status === 'failed' || (meeting.data?.status === 'ready' && analysisOpen === id))
  const account = useChatGPTAccount(showAnalysis && provider === 'codex')
  const model = selectedModel ?? meeting.data?.analysis_model
  const transcript = useTranscriptPage(id, meeting.data?.transcript_count, Boolean(transcriptAvailable && activeTab === 'transcript'), query, requestedPage, selectedSegment)
  const pageRows = transcript.rows
  const playerVisible = activeTab === 'transcript' && hasMedia && !meeting.data?.written_record
  useReadingPlace(id, location.key, activeTab === 'transcript' && transcriptAvailable ? pageRows : undefined, audio, playerVisible)
  const { page, total, anchors } = transcript
  const pageStart = page * transcriptPageSize
  const refresh = async () => { await Promise.all(['meeting', 'meetings', 'actions', 'decisions'].map(key => client.invalidateQueries({ queryKey: [key] }))) }
  const saveSummary = useMutation({
    mutationFn: (summary: string) => api.patchMeeting(id, { summary, expected_summary: originalSummary }, caseId),
    onSuccess: async result => {
      client.setQueryData(meetingQueryKey(id, caseId), result)
      await refresh(); setEditing(false); setNotice(t('meeting.summarySaved'))
    },
    onError: async error => {
      if (error instanceof ApiError && error.status === 409) await meeting.refetch()
    },
  })
  const noteConflict = saveSummary.error instanceof ApiError && saveSummary.error.message === 'summary_conflict'
  const noteLocked = meeting.data?.status === 'archived' ||
    saveSummary.error instanceof ApiError && saveSummary.error.message === 'meeting_archived'
  const retry = useMutation({
    mutationFn: (confirmed?: string) => api.retryMeeting(id, provider, provider === 'codex' ? account.resolveModel(model) : undefined, confirmed),
    onSuccess: async () => { await refresh(); setProvider(null); setSelectedModel(undefined); setAnalysisOpen(undefined) },
  })
  const writable = meeting.data?.status === 'ready' || meeting.data?.status === 'failed'
  const hints = useVoiceHints(id, caseId, textOnly && writable && transcriptAvailable && hasMedia && activeTab === 'transcript')
  const reading = useMeetingReading(draftsEnabled() && writable && transcriptAvailable,
    writable && !saveSummary.isPending ? text => {
      const note = editing ? draftSummary : meeting.data?.summary ?? ''
      const value = note + (note.trim() ? '\n\n' : '') + text
      if (value.length > 20000) {
        setNotice(msg(en, 'MeetingDetailPage.thisWouldExceedThe20000Character'))
        return false
      }
      if (!editing) {
        setOriginalSummary(meeting.data?.summary ?? null)
        saveSummary.reset()
      }
      setDraftSummary(value)
      setEditing(true)
      return true
    } : undefined, en)
  const noteOpen = reading.layer?.kind === 'note'
  const discussing = reading.layer || citation ? undefined : reading.discussing
  const selectedRange = reading.drag ?? reading.range
  const playbackFor = usePassagePlayback(audio, playerVisible && !mediaError,
    () => setPendingSeek(null), () => reading.announce(t('captions.playError')))
  const selectionStart = reading.menu?.source?.[0]
  const selectionEnd = reading.menu?.source?.at(-1)
  const firstSelected = pageRows?.find(row=>row.id===selectionStart?.id)
  const lastSelected = pageRows?.find(row=>row.id===selectionEnd?.id)
  useEffect(() => {
    if (!editing && noteOpen) reading.close()
  }, [editing, noteOpen, reading])
  const removeMedia = useMutation({ mutationFn: () => api.deleteMedia(id), onSuccess: async () => {
    forgetMeetingPlace(id, 'audio')
    setDeleteConfirm(false)
    setPendingSeek(null)
    setMediaError(false)
    await Promise.all([refresh(), client.invalidateQueries({ queryKey: ['local-speech', id] })])
    setNotice(t('meeting.mediaDeleted'))
  } })

  useEffect(() => {
    // Legacy recordings return to the notes tab underneath the minutes reader.
    // Keep focus on the citation when a note is already open in the background.
    if (editing && activeTab === 'notes' && !(wasEditing.current && document.activeElement?.closest('.minutes-review'))) {
      summaryInput.current?.focus()
    } else if (!editing && wasEditing.current) editTrigger.current?.focus()
    wasEditing.current = editing
  }, [editing, activeTab])
  useEffect(() => {
    if (!caseId && meeting.error instanceof ApiError && meeting.error.status === 404) forgetMeetingPlace(id)
    else if (meeting.data && !hasMedia) forgetMeetingPlace(id, 'audio')
    if (meeting.data && !transcriptAvailable && contentAvailable) forgetMeetingPlace(id, 'passage')
  }, [id, caseId, meeting.data, meeting.error, hasMedia, transcriptAvailable, contentAvailable])
  useEffect(() => {
    if (returning.current) return
    if (!selectedSegment || activeTab !== 'transcript') { locatedSource.current = null; return }
    if (!transcriptAvailable || !pageRows) return
    const source = pageRows.find(segment => segment.id === selectedSegment)
    if (!source) {
      const place = readingPlace(id)
      if (!query && place?.kind === 'passage' && place.segmentId === selectedSegment) forgetMeetingPlace(id, 'passage')
      return
    }
    if (locatedSource.current === selectedSegment) return
    const frame = window.requestAnimationFrame(() => {
      const target = document.getElementById(`transcript-${selectedSegment}`)
      if (!target) return
      locatedSource.current = selectedSegment
      setPendingSeek(source.start_ms)
      target.scrollIntoView({ behavior: 'instant', block: target.offsetHeight > window.innerHeight - 120 ? 'start' : 'center' })
      target.focus({ preventScroll: true })
      if (!document.hidden && citation?.id !== selectedSegment) rememberPassage(id, source)
    })
    return () => window.cancelAnimationFrame(frame)
  }, [activeTab, selectedSegment, pageRows, transcriptAvailable, id, query, citation])
  useEffect(() => {
    if (!pendingPageFocus.current || activeTab !== 'transcript' || selectedSegment || !pageRows?.length) return
    const frame = window.requestAnimationFrame(() => {
      document.getElementById('transcript-' + pageRows[0].id)?.focus()
      if (!document.hidden) rememberPassage(id, pageRows[0])
      pendingPageFocus.current = false
    })
    return () => window.cancelAnimationFrame(frame)
  }, [activeTab, selectedSegment, pageRows, id])
  useEffect(() => {
    if (activeTab !== 'transcript' || pendingSeek === null || !audio.current || audio.current.readyState < 1) return
    try { audio.current.currentTime = pendingSeek / 1000; setPendingSeek(null) } catch { setNotice(t('meeting.seekUnavailable')); setPendingSeek(null) }
  }, [activeTab, pendingSeek, t])

  useEffect(() => {
    const prior = returning.current
    if (!prior || params.toString() !== prior.search || activeTab === 'transcript' && transcriptAvailable && !pageRows && !transcript.isError) return
    const frame = window.requestAnimationFrame(() => {
      returning.current = undefined
      const button = prior.trigger.isConnected && prior.trigger.getClientRects().length ? prior.trigger
        : document.querySelector<HTMLButtonElement>('.minutes-entry button')
      const line = prior.line?.isConnected ? prior.line : null
      const delta = line ? line.getBoundingClientRect().top - prior.top : prior.scroll - window.scrollY
      if (Math.abs(delta) > 0.5) window.scrollBy?.(0, delta)
      button?.focus({ preventScroll: true })
    })
    return () => window.cancelAnimationFrame(frame)
  }, [params, activeTab, pageRows, transcript.isError, transcriptAvailable])

  const setTab = (tab: Tab, focus = false) => {
    setExpandedPassage(null)
    const next = new URLSearchParams(params)
    if (tab === 'transcript') next.set('tab', 'transcript')
    else { if (sourceFirst) next.set('tab', 'notes'); else next.delete('tab'); next.delete('segment') }
    next.delete('q'); next.delete('page'); next.delete('at')
    pendingPageFocus.current = false
    setParams(next, { replace: true, state: location.state })
    if (focus) window.requestAnimationFrame(() => document.getElementById(`meeting-${tab}-tab`)?.focus())
  }
  const tabKeys = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
    event.preventDefault()
    setTab(event.key === 'Home' ? 'notes' : event.key === 'End' ? 'transcript' : activeTab === 'notes' ? 'transcript' : 'notes', true)
  }
  const seek = (segment: TranscriptSegment) => {
    rememberPassage(id, segment)
    transcript.reuseForFocus(segment.id)
    const next = new URLSearchParams(params); next.set('tab', 'transcript'); next.set('segment', segment.id)
    next.delete('q'); next.delete('page'); next.delete('at'); pendingPageFocus.current = false
    setParams(next, { replace: true, state: location.state }); setPendingSeek(segment.start_ms)
    setNotice(t('meeting.sourceSelected', { time: sourcePosition(segment) }))
    if (segment.start_ms !== null && audio.current?.readyState && audio.current.readyState >= 1) {
      try { audio.current.currentTime = segment.start_ms / 1000; setPendingSeek(null) } catch { setNotice(t('meeting.seekUnavailable')); setPendingSeek(null) }
    }
  }
  const cancelEdit = () => {
    if (draftSummary !== (originalSummary ?? '') && !window.confirm(msg(en, 'MeetingDetailPage.discardUnsavedChangesToYourNotes'))) return
    setEditing(false); saveSummary.reset()
  }

  if (meeting.isPending || caseId && !meeting.isFetchedAfterMount && meeting.isFetching) return <div className="wb-page-state" role="status"><p>{t('meeting.loadingMeeting')}</p></div>
  const revoked = caseId && meeting.error instanceof ApiError && [401, 403, 404, 409, 410].includes(meeting.error.status)
  const unavailable = <div className="wb-page-state" role="alert"><FileWarning size={26}/><h1>{t('meeting.loadError')}</h1><button className="wb-secondary" onClick={() => void meeting.refetch()}>{t('meeting.retry')}</button><Link className="wb-text-button" to="/meetings">{t('meeting.back')}</Link></div>
  if (!meeting.data || revoked) return unavailable
  const item = meeting.data
  const canCorrect = textOnly && writable && transcriptAvailable && (imported || localRecording)
  function startNotes() {
    if (noteLocked) return
    if (noteOpen) { summaryInput.current?.focus(); return }
    if (activeTab !== 'notes') setTab('notes')
    if (editing) { summaryInput.current?.focus(); return }
    setOriginalSummary(item.summary)
    setDraftSummary(item.summary ?? '')
    saveSummary.reset()
    setEditing(true)
  }
  function locateCitation(segment: string, trigger: HTMLButtonElement) {
    const anchor = reading.layer?.origin ?? trigger
    const line = anchor.closest('[data-item]')?.querySelector<HTMLElement>(':scope > .mr-text, :scope > textarea') ??
      anchor.closest<HTMLElement>('.wb-utterance') ?? null
    const top = line?.getBoundingClientRect().top
    const prior = citation && selectedSegment === citation.id ? citation : undefined
    setCitation({
      id: segment, trigger, line, panel: reading.layer,
      top: top === undefined || top < 0 || top > innerHeight - 48 ? innerHeight / 3 : top,
      scroll: prior?.scroll ?? window.scrollY, search: prior?.search ?? params.toString(),
      expanded: prior ? prior.expanded : expandedPassage,
      at: prior ? prior.at : audio.current ? Math.round(audio.current.currentTime * 1000) : null,
    })
    setExpandedPassage(null)
    transcript.reuseForFocus(segment)
    const next = new URLSearchParams(params)
    next.set('tab', 'transcript'); next.set('segment', segment)
    next.delete('q'); next.delete('page'); next.delete('at')
    pendingPageFocus.current = false
    setPendingSeek(null)
    // Revisit even the current deep link after the return button is mounted.
    // Scrolling first lets the progress control pin the focused paragraph.
    locatedSource.current = null
    setParams(next, { replace: true, state: location.state })
  }
  const failure = item.error_code || item.error_message ? failureMessage(en, item.error_code) : null
  const readerCopy = item.written_record ? 'written' : 'meeting'
  const originalTab = item.caption_record ? 'captions.originalTab' : item.written_record ? 'written.originalTab' : 'meeting.transcript'
  const recordDate = meetingDate(item.created_at, item.meeting_date).toLocaleDateString(i18n.language, { year: 'numeric', month: 'long', day: 'numeric' })
  const retryControls = <fieldset className="wb-upload-fields" disabled={retry.isPending}>
    <AnalysisProviderField purpose={processed ? 'analyze' : 'retry'} value={provider} onChange={setProvider} account={account} model={model} onModelChange={setSelectedModel}/>
    {provider === 'codex' ? <ExternalAnalysisPreview
      key={JSON.stringify([id, account.query.data?.account_id, account.resolveModel(model)])}
      id={id} model={account.resolveModel(model)} onConfirm={digest => retry.mutate(digest)}/>
      : <button className="wb-secondary" onClick={() => retry.mutate(undefined)}><RotateCcw size={17}/>{t(retry.isPending ? 'meeting.retrying' : provider === 'transcript' ? 'meeting.startTranscript' : transcriptAvailable ? 'meeting.retryAnalysis' : 'meeting.retryProcessing')}</button>}
    {retry.isError && <div role="alert">{failureMessage(en, retry.error.message, t('meeting.retryError'))}</div>}
  </fieldset>
  function goToPage(target: number) {
    setExpandedPassage(null)
    const next = new URLSearchParams(params)
    next.set('tab', 'transcript')
    next.set('page', String(target + 1))
    next.delete('segment'); next.delete('at')
    pendingPageFocus.current = true
    locatedSource.current = null
    setPendingSeek(null)
    setParams(next, { replace: true, state: location.state })
  }
  function searchSegments(value: string) {
    setExpandedPassage(null)
    const next = new URLSearchParams(params)
    if (value) next.set('q', value)
    else next.delete('q')
    next.delete('page'); next.delete('segment'); next.delete('at')
    pendingPageFocus.current = false
    locatedSource.current = null
    setPendingSeek(null)
    setParams(next, { replace: true, state: location.state, preventScrollReset: true })
  }
  const segmentCount = <p className="wb-transcript-note">{total > transcriptPageSize ? t('written.slice', { start: pageStart + 1, end: Math.min(total, pageStart + transcriptPageSize), count: total }) : t(item.written_record ? 'written.count' : 'meeting.segmentCount', { count: total })}</p>
  const pagerProps = { anchors, total, page, onPage: goToPage }
  const conclusions = item.decisions.filter(decision => decision.review_status !== 'rejected')
  const excluded = item.decisions.filter(decision => decision.review_status === 'rejected')
  const hasCurrentConclusion = conclusions.some(decision => decision.lifecycle_status === 'active')
  const keywords = item.keywords.filter(keyword => keyword.review_status !== 'rejected')
  const searchTopics = [...new Set(keywords.map(keyword => keyword.label.trim()).filter(label => label && label.length <= 200))].slice(0, 3)
  const historyLink = <Link className="wb-history-link" to={transcriptSearchPath()}>
    <Search size={16} aria-hidden="true"/>{t(`${readerCopy}.searchHistory`)}
  </Link>

  const exportView = reading.exportView?.id === id ? reading.exportView : undefined
  const exportRevision = exportView?.revision ?? item.minutes_revision ?? 0
  const canExportRecord = contentAvailable || !!exportRevision || (item.status === 'failed' && !!item.summary?.trim())

  const noteForm = editing && <form className="wb-summary-editor" onSubmit={event => {
    event.preventDefault()
    if (!noteLocked && draftSummary.trim() && !noteConflict && !saveSummary.isPending) saveSummary.mutate(draftSummary.trim())
  }}>
    <label className="sr-only" htmlFor="meeting-summary-input">{t('meeting.summaryInput')}</label>
    <textarea id="meeting-summary-input" ref={summaryInput} value={draftSummary} disabled={saveSummary.isPending} readOnly={noteLocked}
      maxLength={20000} onChange={event => setDraftSummary(event.target.value)}
      onKeyDown={event => { if (event.key === 'Escape' && !event.nativeEvent.isComposing && !saveSummary.isPending && !noteOpen) cancelEdit() }} required/>
    {noteLocked ? <p role="alert">{msg(en, 'MeetingDetailPage.thisMeetingWasArchivedCopyYourUnsaved')}</p> : noteConflict ? <section className="minutes-note-conflict">
      <p role="alert">{msg(en, 'MeetingDetailPage.theSavedNotesChangedYourEditsAre')}</p>
      {meeting.isError ? <button className="wb-secondary" type="button" onClick={() => void meeting.refetch()}>{t('meeting.retry')}</button>
        : <><h3>{msg(en, 'MeetingDetailPage.latestSavedNotes')}</h3>
          <p>{item.summary || t('meeting.summaryEmpty')}</p>
          <button className="wb-secondary" type="button" disabled={meeting.isFetching} onClick={() => {
            setOriginalSummary(item.summary); saveSummary.reset(); summaryInput.current?.focus()
          }}>{msg(en, 'MeetingDetailPage.iReviewedTheseNotesContinueEditing')}</button>
        </>}
    </section> : saveSummary.isError && <p className="wb-inline-error" role="alert">{t('meeting.saveError')}</p>}
    <div>
      <button className="wb-secondary" type="button" disabled={saveSummary.isPending} onClick={cancelEdit}>{t('meeting.cancel')}</button>
      <button className="wb-primary" type="submit" disabled={noteLocked || saveSummary.isPending || !draftSummary.trim() || noteConflict}>{t(saveSummary.isPending ? 'meeting.saving' : 'meeting.saveSummary')}</button>
    </div>
  </form>

  const content = <ReadingContext.Provider value={reading}>
    <header className="wb-page-header wb-meeting-header">
      <div className="wb-meeting-heading">
        <Link className="wb-back" to={searchReturn ?? '/meetings'}><ArrowLeft size={17}/>{t(searchReturn ? 'workspace.backToSearch' : 'meeting.back')}</Link>
        {(canExportRecord || transcriptAvailable) && <div className="wb-meeting-tools">
          <details className="wb-export-details" onKeyDown={event => {
            if (event.key !== 'Escape') return
            event.currentTarget.open = false
            event.currentTarget.querySelector('summary')?.focus()
          }}>
            <summary className="wb-export">{msg(en, 'MeetingDetailPage.moreActions')}<ChevronDown size={15}/></summary>
            <div className="wb-export-options" aria-label={t('meeting.exportLabel')}>
              {canCorrect && draftsEnabled() && <ProcessingPanel settingsOnly id={id} caseId={caseId} en={en} audio={false}/>}
              {historyLink}
              {canExportRecord && <MeetingExport key={JSON.stringify([id, exportRevision, exportView?.pending])}
                item={item} revision={exportRevision} pending={!!exportView?.pending}/>}
              {contentAvailable && transcriptAvailable && <>
              {item.caption_record ? <a href={exportUrl(id, 'original')}>{t('captions.export')}</a> : <a href={exportUrl(id, 'md', uiLanguage())}>{t(item.written_record ? 'written.export' : 'meeting.exportTranscriptMd')}</a>}
              {!imported && <><a href={exportUrl(id, 'srt', uiLanguage())}>{t('meeting.exportTranscriptSrt')}</a>
              <a href={exportUrl(id, 'vtt', uiLanguage())}>{t('meeting.exportTranscriptVtt')}</a>
              {!transcriptOnly && <a href={exportUrl(id, 'json')}>{t('meeting.exportOriginalJson')}</a>}</>}</>}
            </div>
          </details>
        </div>}
      </div>
      <h1 id="meeting-title">{keepDatesTogether(item.title)}</h1>
    </header>
    <div className="wb-meeting-info">
      <div className="wb-page-meta wb-detail-meta"><span>{t('meeting.recordDate', { date: recordDate })}</span>{item.duration_ms !== null && <span>{t('meeting.duration', { minutes: Math.floor(item.duration_ms / 60000), seconds: Math.floor(item.duration_ms % 60000 / 1000) })}</span>}{item.speakers.length > 0 && <span>{t('meeting.participants', { count: item.speakers.length })}</span>}{!textOnly && !contentAvailable && <StatusPill status={item.status}/>}
        {item.caption_record && <span className="written-source wb-caption-kind">{t('captions.archive')}</span>}
        {item.written_record && <span className="written-source">{t(item.written_record.kind === 'minutes' ? 'written.minutes' : 'written.transcript')}{item.written_record.source_url && <> · <a href={item.written_record.source_url} target="_blank" rel="noreferrer">{t('written.sourceLink')}</a></>}</span>}</div>
      <details className="wb-meeting-extras" onToggle={event => {
        if (!event.currentTarget.open && !removeMedia.isPending) setDeleteConfirm(false)
      }}>
        <summary>{msg(en, 'MeetingDetailPage.sourcesAndTools')}<ChevronDown size={16} aria-hidden="true"/></summary>
        <div className="wb-meeting-info wb-meeting-secondary">
          {item.written_record && <WrittenAttribution key={id} meetingId={id}/>}
          {item.caption_record && <details className="wb-source">
            <summary>{msg(en, 'MeetingDetailPage.captionSourceAndCredits')}<ChevronDown size={16}/></summary>
            <p className="wb-caption-credit">{item.caption_record.filename}
              {item.caption_record.attribution && <> · {item.caption_record.attribution}</>}
              {item.caption_record.source_url && <> · <a href={item.caption_record.source_url} target="_blank" rel="noreferrer">{t('captions.sourceLink')}</a></>}
            </p>
          </details>}
          <MeetingRelatedWork meetingId={id}/>
          {hasMedia && ['ready', 'failed'].includes(item.status) && <button type="button" ref={deleteTrigger} className="wb-text-button wb-delete-recording" onClick={() => setDeleteConfirm(true)}><Trash2 size={16}/>{t('meeting.deleteMedia')}</button>}
          {hasMedia && deleteConfirm && <div className="wb-delete-confirm" role="group" aria-label={t('meeting.deleteMedia')}>
            <p>{t(transcriptAvailable ? 'meeting.deleteConfirm' : transcribing
              ? 'meeting.deleteFailedRecordingConfirm' : 'meeting.deleteOnlyRecordingConfirm')}</p>
            <div>
              <button type="button" className="wb-secondary" disabled={removeMedia.isPending} onClick={() => {
                setDeleteConfirm(false)
                removeMedia.reset()
                deleteTrigger.current?.focus()
              }}>{t('meeting.cancel')}</button>
              <button type="button" className="wb-secondary wb-danger-button" disabled={removeMedia.isPending}
                onClick={() => removeMedia.mutate()}>{t(removeMedia.isPending ? 'meeting.deleting' : 'meeting.confirmDelete')}</button>
            </div>
            {removeMedia.isError && <p className="wb-inline-error" role="alert">{t('meeting.deleteError')}</p>}
          </div>}
        </div>
      </details>
    </div>
    <ReadingLayer id={id} language={uiLanguage(en)} reading={reading} locate={locateCitation}
      playback={firstSelected && playbackFor({...firstSelected,end_ms:lastSelected?.end_ms ?? firstSelected.end_ms})}
      locating={!!citation?.panel && citation.panel === reading.layer && citation.id === selectedSegment && !!pageRows?.some(row => row.id === selectedSegment)}
      notes={noteForm} revision={item.minutes_revision ?? 0} total={item.transcript_count ?? 0}
      compare={textOnly && writable} readOnly={!writable} caseId={caseId ?? null}/>
    {!caseId && meeting.isError && <div className="wb-inline-error wb-meeting-notice" role="alert"><p>{t('meeting.loadError')}</p><button onClick={() => void meeting.refetch()}>{t('meeting.retry')}</button></div>}
    {item.status === 'archived' && <p className="wb-meeting-notice">{t('meeting.archived')}</p>}
    {transcribing && (speechEnabled()
      ? <SpeechProgress key={'speech-' + id} id={id} reason={failure} hasMedia={hasMedia} write={startNotes} editing={editing}/>
      : <p className="wb-meeting-notice">{msg(en, 'MeetingDetailPage.startTheWorkspaceWithLocalSpeechEnabled')}</p>)}
    {localRecording && speechEnabled() && item.status === 'ready' &&
      <SpeechResult key={'speech-result-' + id} id={id}/>}
    {localRecording && item.error_code === 'speech_remove_pending' && <p role="alert">{failure}</p>}
    {!transcribing && (notesAvailable || !!item.minutes_revision) && (item.transcript_count != null || !!item.minutes_revision) &&
      <MeetingOrganize viewResults={canCorrect ? (panel='ai')=>{
        if(activeTab!=='transcript'){
          const next=new URLSearchParams(params)
          next.set('tab','transcript')
          setParams(next,{replace:true,state:location.state})
        }
        requestReview({panel})
      } : undefined} audio={hasMedia && !item.written_record} key={item.id} id={item.id} caseId={caseId} title={item.title} total={item.transcript_count ?? 0} revision={item.minutes_revision ?? 0}
        requested={params.get('tab') === 'minutes' || (!!item.minutes_revision && params.size === Number(params.has('case')) && !editing)} archived={!['ready', 'failed'].includes(item.status)}
        note={item.summary} editing={editing} write={startNotes} locate={locateCitation}
        writeNote={!writable || editing || noteLocked ? undefined : text => {
          startNotes()
          setDraftSummary(text)
        }}/>}
    {!textOnly && item.status === 'failed' && <section className="wb-processing-state" role="alert">
      <FileWarning size={26}/><h2>{t(transcriptAvailable ? 'meeting.analysisFailed' : 'meeting.failedTitle')}</h2>
      <p>{t(transcriptAvailable ? 'meeting.transcriptReady' : 'meeting.failedNote')}</p>
      {failure && <p className="wb-error-detail">{failure}</p>}{retryControls}
    </section>}
    {!textOnly && item.status === 'ready' && !imported && <details className="wb-source" onToggle={event => setAnalysisOpen(event.currentTarget.open ? id : undefined)}><summary>{t(transcriptOnly ? 'meeting.transcriptOptions' : 'meeting.analysisOptions')}</summary>{showAnalysis && retryControls}</details>}
    {!textOnly && !['ready', 'failed', 'archived'].includes(item.status) && <section className="wb-processing-state" aria-live="polite"><h2>{t('meeting.processingTitle')}</h2><StatusPill status={item.status}/><p>{t(transcriptAvailable ? 'meeting.transcriptReady' : 'meeting.processingNote')}</p></section>}
    {notesAvailable && <>
      <div className="wb-tabs wb-meeting-tabs" role="tablist" aria-label={t('meeting.tabsLabel')}>
        <button type="button" id="meeting-notes-tab" role="tab" aria-selected={activeTab === 'notes'} aria-controls="meeting-notes-panel"
          tabIndex={activeTab === 'notes' ? 0 : -1} onClick={() => setTab('notes')} onKeyDown={tabKeys}>
          {t(personal || !transcriptAvailable || failedWithText ? 'written.noteTab' : 'meeting.notes')}
        </button>
        <button type="button" id="meeting-transcript-tab" role="tab" aria-selected={activeTab === 'transcript'} aria-controls="meeting-transcript-panel"
          tabIndex={activeTab === 'transcript' ? 0 : -1} onClick={() => setTab('transcript')} onKeyDown={tabKeys}>
          {t(!transcriptAvailable && recordingKnown ? 'meeting.audio' : originalTab)}
        </button>
      </div>
      <div id="meeting-notes-panel" role="tabpanel" aria-labelledby="meeting-notes-tab" hidden={activeTab !== 'notes'}>
        <section className="wb-summary-section">
          <header className="wb-section-header"><h2>{t('meeting.summary')}</h2>
            {!editing && !noteLocked && <button type="button" ref={editTrigger} className="wb-text-button" onClick={startNotes}>
              <Pencil size={17}/>{t('meeting.editSummary')}
            </button>}
          </header>
          {(item.summary?.trim() || editing) && <p className="wb-summary-source">{t(personal ? 'written.noteCredit' : 'meeting.recordSummary')}</p>}
          {editing ? (noteOpen ? null : noteForm) : !item.summary?.trim() && (sourceFirst || personal || !transcriptAvailable) ? <>
            <p className="wb-summary-text">{msg(en, 'MeetingDetailPage.youHavenTWrittenAnyNotesYet')}</p>
            {transcriptAvailable && <button className="wb-text-button" type="button" onClick={() => setTab('transcript', true)}>
              {msg(en, 'MeetingDetailPage.readSourceText')}
            </button>}
          </> : <p className="wb-summary-text">{item.summary ?? t('meeting.summaryEmpty')}</p>}
        </section>
        {!!item.action_items.length && <section className="wb-tasks-section">
          <header className="wb-section-header">
            <h2>{t('meeting.actions')}</h2>
            <Link className="wb-text-button" to={caseId ? '/followups?' + new URLSearchParams({ case: caseId }) : '/followups'}>{caseId ? (msg(en, 'MeetingDetailPage.viewCaseTasks')) : (msg(en, 'MeetingDetailPage.viewAllTasks'))}</Link>
          </header>
          <ActionItems caseId={caseId} items={item.action_items} onSeek={seek}/>
        </section>}
        {!!item.decisions.length && <section className="wb-conclusions">
          <header className="wb-section-header"><h2>{t('meeting.conclusions')}</h2></header>
          {!hasCurrentConclusion && <>
            <p className="wb-muted-note">{t(conclusions.length ? 'meeting.onlySuperseded' : 'meeting.noConclusions')}</p>
            {searchTopics.length > 0 && <div className="wb-history-topics" role="group" aria-label={t('meeting.searchByTopic')}>
              <span>{t('meeting.searchByTopic')}</span>
              {searchTopics.map(topic => <Link key={topic} to={transcriptSearchPath(topic)}>{topic}</Link>)}
            </div>}
          </>}
          {conclusions.map(decision => <Conclusion caseId={caseId} key={decision.id} item={decision} onSeek={seek}/>)}
          {excluded.length > 0 && <details className="wb-completed" ref={excludedDetails}><summary ref={excludedSummary}>{t('meeting.excludedCount', { count: excluded.length })}<ChevronDown size={16}/></summary>{excluded.map(decision => <Conclusion caseId={caseId} key={decision.id} item={decision} onSeek={seek}/>)}<button type="button" className="wb-text-button wb-group-close" onClick={() => { if (excludedDetails.current) excludedDetails.current.open = false; excludedSummary.current?.focus() }}>{t('meeting.closeExcluded')}</button></details>}
        </section>}
        {(item.open_questions.length > 0 || keywords.length > 0) && <details className="wb-completed wb-more-content" ref={moreDetails}><summary ref={moreSummary}>{t('meeting.moreContent')}<ChevronDown size={16}/></summary>
          {item.open_questions.length > 0 && <section className="wb-open-questions"><header className="wb-section-header"><h2>{t('meeting.openQuestions')}</h2></header>{item.open_questions.map((question, index) => <article className="wb-conclusion" key={`${index}-${question.question}`}>
            <h3>{question.question}</h3><SourceDisclosure caseId={caseId} meetingId={id} segmentIds={question.evidence_segment_ids} onSeek={seek}/>
          </article>)}</section>}
          {keywords.length > 0 && <section className="wb-keywords"><h2>{t('meeting.keywords')}</h2><ul>{keywords.map(keyword => <li key={keyword.id}>{keyword.label}<span className={`wb-review-label wb-review-${keyword.review_status}`}>{t(`meeting.review.${keyword.review_status}`)}</span><SourceDisclosure caseId={caseId} meetingId={id} segmentIds={keyword.evidence_segment_ids} onSeek={seek}/></li>)}</ul></section>}
          <button className="wb-text-button wb-group-close" type="button" onClick={() => { if (moreDetails.current) moreDetails.current.open = false; moreSummary.current?.focus() }}>{t('meeting.closeMore')}</button>
        </details>}
      </div>
    </>}
      {(notesAvailable || transcriptAvailable || recordingKnown) && activeTab === 'transcript' && <section id="meeting-transcript-panel" className="wb-transcript-section"
        onMouseUp={event => { if (pageRows) pickPassages(event.currentTarget, pageRows, reading, en) }}
        onKeyUp={event => { if (pageRows && (event.key === 'Shift' || event.shiftKey)) pickPassages(event.currentTarget, pageRows, reading, en) }}
        role={notesAvailable ? 'tabpanel' : undefined} aria-labelledby={notesAvailable ? 'meeting-transcript-tab' : transcriptAvailable ? 'meeting-transcript-heading' : undefined}>
        {!notesAvailable && transcriptAvailable && <h2 id="meeting-transcript-heading">{t(originalTab)}</h2>}
        {transcriptAvailable && <div className="wb-meeting-search">
          <label className="wb-search"><Search size={20}/><input aria-label={t(`${readerCopy}.searchTranscript`)} maxLength={1000} value={query} onChange={event => searchSegments(event.target.value)} placeholder={t(`${readerCopy}.searchPlaceholder`)}/>{query && <button type="button" aria-label={t('meeting.clearSearch')} onClick={() => searchSegments('')}><X size={18}/></button>}</label>
          {!transcript.isPending && !transcript.isError && segmentCount}
          {canCorrect && <button type="button" className="wb-text-button" onClick={() => setPeople({ mid: id })}>
            {msg(en, 'MeetingDetailPage.people')}
          </button>}
        </div>}
        {canCorrect && people?.mid === id && <PeopleDialog {...people} en={en} caseId={caseId} close={() => setPeople(undefined)}
          hints={hints}/>}
        {canCorrect && <TranscriptReview reveal={reviewRequest} selection={selectedRange} total={item.transcript_count??0} key={id + ':' + caseId} id={id} caseId={caseId} en={en} audio={hasMedia && !item.written_record}
          edit={(row, suggestion,hide) => setCorrection({ id, row, suggestion,hide })}
          draft={tasks.some(task=>task.id===id && task.state==='draft')}
          returnToMinutes={reviewRequest ? ()=>{
            reading.organize.current?.reveal()
            requestAnimationFrame(()=>{
              const heading=document.querySelector<HTMLElement>('#meeting-minutes h2')
              heading?.focus({preventScroll:true})
              heading?.scrollIntoView?.({block:'start'})
            })
          }:undefined}
          playback={playbackFor}>
          {({reviewing,review})=>draftsEnabled() && <ProcessingPanel key={id} reviewing={reviewing} review={review} id={id} caseId={caseId} en={en} audio={hasMedia && !item.written_record}
          edit={(row,hide)=>setCorrection({id,row,hide})}
          playback={playbackFor}/>}
        </TranscriptReview>}
        {canCorrect && correction?.id === id && <PassageEditor {...correction} caseId={caseId} en={en} close={() => setCorrection(undefined)}/>}
        {!item.written_record && (transcriptAvailable || recordingKnown) && <section className="wb-audio-section" aria-label={t('meeting.audio')}>
          {!transcriptAvailable && <h2>{t('meeting.audio')}</h2>}
          {hasMedia ? <>
            <audio ref={audio} controls preload="metadata" src={mediaUrl(id)} onError={() => setMediaError(true)} onLoadedMetadata={() => {
              setMediaError(false)
              if (pendingSeek !== null && audio.current) {
                try { audio.current.currentTime = pendingSeek / 1000 } catch { setNotice(t('meeting.seekUnavailable')) }
                setPendingSeek(null)
              }
            }}>{t('meeting.audioFallback')}</audio>
            {mediaError && <div className="wb-inline-error" role="alert"><p>{t(transcriptAvailable ? 'meeting.audioError' : 'meeting.audioOnlyError')}</p><button type="button" onClick={() => { setMediaError(false); audio.current?.load() }}>{t('meeting.retryAudio')}</button></div>}
          </> : <p className="wb-transcript-note">{t(!transcriptAvailable ? 'meeting.recordingUnavailable' : item.media_deleted_at ? 'meeting.audioDeleted' : 'meeting.audioMissing')}</p>}
          {(hasMedia || item.media_filename || item.media_deleted_at) && <ListeningChapters draft={chapterDraft} setDraft={setChapterDraft} caseId={caseId} meetingId={id} meetingTitle={item.title}
            attribution={item.caption_record?.attribution} sourceUrl={item.caption_record?.source_url}
            audio={audio} hasMedia={hasMedia} linkedMs={selectedSegment ? null : parseChapterTime(params.get('at'))}/>}
        </section>}
        {!transcriptAvailable ? <p className="wb-transcript-note">{t(`${readerCopy}.noTranscript`)}</p> : transcript.isPending ? <p role="status">{t(`${readerCopy}.loadingTranscript`)}</p> : transcript.isError ? <div className="wb-inline-error" role="alert"><p>{t(`${readerCopy}.transcriptError`)}</p><button className="wb-secondary" onClick={() => void transcript.refetch()}>{t('meeting.retry')}</button></div> : <>{selectedSegment && pageRows && !pageRows.some(row => row.id === selectedSegment) && <p role="status">{t('written.unavailablePassage')}</p>}
          <TranscriptPager {...pagerProps}/>
          {!transcript.changingPage && !!pageRows?.length && total >= 12 &&
            <TranscriptProgress id={id} rows={pageRows} offset={pageStart} total={total} en={en} filtered={!!query} source={discussing?.[0]?.id}/>}
          {transcript.changingPage ? <p role="status">{t(`${readerCopy}.loadingTranscript`)}</p> : pageRows?.length ? pageRows.map(segment => {
          const speaker = speakerName(segment.speaker, item.written_record && !segment.speaker ? '' : t('meeting.unknownSpeaker'))
          const time = item.caption_record ? captionTime(segment.start_ms) : sourcePosition(segment)
          // Keep the full locator for copying, citations and assistive technology.
          const prefix = item.title + ' · '
          const position = segment.locator && time.startsWith(prefix) ? time.slice(prefix.length) || time : time
          const playback = playbackFor(segment)
          const expanded = expandedPassage === segment.id
          const toolsId = `passage-tools-${segment.id}`
          return <article id={`transcript-${segment.id}`} tabIndex={-1}
            data-source-number={segment.sequence + 1}
            data-connected={discussing?.some(row => row.id === segment.id) || reading.match?.ids.includes(segment.id) || undefined}
            data-range-selected={selectedRange && segment.sequence + 1 >= selectedRange.first && segment.sequence + 1 <= selectedRange.last || undefined}
            className={`wb-utterance ${!discussing && selectedSegment === segment.id ? 'wb-utterance-selected' : ''}`} key={segment.id}>
            {selectedSegment === segment.id && citation?.id === segment.id &&
              <button type="button" className="wb-text-button minutes-return" onClick={() => {
                returning.current = citation
                pendingPageFocus.current = false
                const prior = new URLSearchParams(citation.search)
                locatedSource.current = prior.get('segment')
                setParams(prior, { replace: true, state: location.state })
                setPendingSeek(citation.at)
                setExpandedPassage(citation.expanded)
                setCitation(undefined)
              }}><ArrowLeft size={16} aria-hidden="true"/>{msg(en, 'MeetingDetailPage.backToMinutes')}</button>}
            <header className="wb-passage-heading">
              <PassageControl row={segment} en={en}/>
              <div className="wb-passage-origin">
                {speaker && <strong>{speaker}</strong>}
                {canCorrect && hints?.[segment.id] && <button type="button" className="wb-text-button voice-hint"
                  onClick={() => setPeople({ mid: id, anchor: segment.id })}>
                  {msg(en, 'MeetingDetailPage.possibly')}{hints[segment.id].name}
                </button>}
                {canCorrect && segment.overlap && <small>{msg(en, 'MeetingDetailPage.overlap')}</small>}
                {segment.locator && !item.caption_record
                  ? <button type="button" className="wb-transcript-time" onClick={() => seek(segment)} aria-label={t('written.move', { position: time })}>{keepDatesTogether(position)}</button>
                  : <TranscriptTiming segment={segment} caption={!!item.caption_record} playback={playback}/>}
                {segment.source_url && !item.caption_record && <a className="written-source" href={segment.source_url} target="_blank" rel="noreferrer">{t('written.sourceParagraph')}</a>}
              </div>
              <button type="button" id={toolsId + '-toggle'} className="wb-passage-toggle"
                aria-label={t('meeting.passageToolsFor', { number: segment.sequence + 1 })}
                aria-expanded={expanded} aria-controls={toolsId} onClick={() => setExpandedPassage(expanded ? null : segment.id)}>
                {t('meeting.passageTools')}<ChevronDown size={15} aria-hidden="true"/>
              </button>
            </header>
            {item.written_record ? <WrittenPassageText className="passage-content" text={segment.text}/> :
              <p className="passage-content" onClick={playback?.clickText}
                title={playback && t(playback.playing ? 'captions.pause' : 'captions.listen', { time })}>{segment.text}</p>}
            <div id={toolsId} hidden={!expanded} className="wb-passage-tools" onKeyDown={event => {
              if (event.key !== 'Escape' || event.defaultPrevented || (event.target as Element).closest('dialog')) return
              document.getElementById(toolsId + '-toggle')?.focus()
              setExpandedPassage(null)
            }}>
              <PassageControl row={segment} en={en} tools/>
              {canCorrect && <button type="button" className="wb-text-button" onClick={() => setCorrection({ id, row: segment })}>{msg(en, 'MeetingDetailPage.editPassage')}</button>}
              {canCorrect && <button type="button" className="wb-text-button" onClick={() => setPeople({ mid: id, anchor: segment.id })}>{msg(en, 'MeetingDetailPage.assignSpeaker')}</button>}
              {canCorrect && <button type="button" className="wb-text-button" onClick={()=>setCorrection({id,row:segment,hide:true})}>{msg(en, 'MeetingDetailPage.hidePassage')}</button>}
              <CopyPassage text={segment.text} meetingTitle={item.title} recordDate={recordDate} speaker={speaker} time={time} sourceUrl={segment.source_url} attribution={segment.attribution ?? item.caption_record?.attribution}/>
              {expanded && <PassageTasks caseId={caseId} source={{ id: segment.id, meeting_id: id, meeting_title: item.title, meeting_created_at: item.created_at, speaker, start_ms: segment.start_ms, locator: segment.locator, source_url: segment.source_url, attribution: segment.attribution ?? item.caption_record?.attribution, text: segment.text }}/>}
            </div>
          </article>
        }) : <div className="wb-empty"><h2>{t(query ? 'meeting.noSearchResults' : `${readerCopy}.noTranscript`)}</h2>{query && <><p>{t(`${readerCopy}.trySearch`)}</p><button className="wb-secondary" onClick={() => searchSegments('')}>{t('meeting.clearSearch')}</button></>}</div>}<TranscriptPager {...pagerProps} bottom/></>}
      </section>}
    <span className="sr-only" role="status" aria-live="polite">{notice}</span>
  </ReadingContext.Provider>
  if (!caseId) return content
  // A failed membership recheck must hide the record without destroying unsaved minutes.
  const blocked = meeting.isError || meeting.isPaused
  return <>
    {blocked && unavailable}
    <div className="wb-case-meeting" hidden={blocked} inert={blocked}>{content}</div>
  </>
}
