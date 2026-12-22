import { copyKey } from '../languages'
import { useEffect, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ArrowDownToLine, BookmarkPlus, ChevronDown, Copy, Pencil, Play } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Link, useLocation } from 'react-router-dom'
import { ApiError } from '../api'
import { forgetMeetingPlace, readingPlace } from '../readingPlace'
import { chapterCopy, chapterIndex, chapterPath, chaptersApi, downloadChapterIndex, indexAccessNote, type ChapterDraft, type ListeningChapter } from '../listeningChapters'
import { captionTime } from './mediaTime'
import './listening-chapters.css'

type ChapterCopy = typeof chapterCopy.en
type Feedback = '' | 'seekError' | 'playError' | 'end' | 'saved' | 'removed' | 'unavailable' | 'already'

function ShareIndex({ content, c, hint, download }: { content: string; c: ChapterCopy; hint: string; download: () => void }) {
  const [state, setState] = useState<'ready' | 'copied' | 'manual'>('ready')
  const manual = useRef<HTMLTextAreaElement>(null)
  useEffect(() => {
    if (state === 'manual') { manual.current?.focus(); manual.current?.select() }
  }, [state])
  async function copy() {
    try { await navigator.clipboard.writeText(content); setState('copied') }
    catch { setState('manual') }
  }
  return <footer className="chapter-share">
    <button type="button" className="wb-secondary" onClick={copy}><Copy size={16}/>{c.copy}</button>
    <button type="button" className="wb-text-button" onClick={download}><ArrowDownToLine size={16}/>{c.download}</button>
    <small>{hint}</small>
    <span role="status">{state === 'copied' ? c.copied : state === 'manual' ? c.manual : ''}</span>
    {state === 'manual' && <textarea readOnly rows={6} aria-label={c.index} ref={manual} value={content}/>}
  </footer>
}

function playAt(audio: HTMLAudioElement, ms: number, feedback: (message: Feedback) => void) {
  if (Number.isFinite(audio.duration) && ms >= audio.duration * 1000) { feedback('seekError'); return }
  try {
    audio.currentTime = ms / 1000
    feedback('')
    void audio.play().catch((error: unknown) => {
      if (error instanceof DOMException && error.name === 'AbortError') return
      feedback(audio.error || (error instanceof DOMException && error.name === 'NotSupportedError') ? 'unavailable' : 'playError')
    })
  } catch { feedback('seekError') }
}

const editDraft = (chapter: ListeningChapter): ChapterDraft => ({
  start_ms: chapter.start_ms, title: chapter.title, note: chapter.note, expected_revision: chapter.revision,
})

export function ListeningChapters({ draft, setDraft, caseId, meetingId, meetingTitle, attribution, sourceUrl, audio, hasMedia, linkedMs }: {
  draft: ChapterDraft | null; setDraft: Dispatch<SetStateAction<ChapterDraft | null>>; caseId?: string
  meetingId: string; meetingTitle: string; attribution?: string | null; sourceUrl?: string | null
  audio: RefObject<HTMLAudioElement | null>; hasMedia: boolean; linkedMs: number | null
}) {
  useTranslation()
  const locale = copyKey()
  const c = chapterCopy[locale]
  const { state } = useLocation()
  const resume = linkedMs !== null && state?.resumeAudio === linkedMs
  const [expanded, setExpanded] = useState(!!draft || (linkedMs !== null && !resume))
  const [ready, setReady] = useState(false)
  const [feedback, setFeedback] = useState<Feedback>('')
  const [confirmRemove, setConfirmRemove] = useState(false)
  const titleField = useRef<HTMLInputElement>(null)
  const marker = useRef<HTMLButtonElement>(null)
  const heading = useRef<HTMLButtonElement>(null)
  const lastPlayedLink = useRef<number | null>(null)
  const focusedLink = useRef<number | null>(null)
  const client = useQueryClient()
  const queryKey = ['listening-chapters', meetingId]
  const chapters = useQuery({
    queryKey, queryFn: ({ signal }) => chaptersApi.list(meetingId, signal), enabled: expanded, retry: false,
  })
  const rows = chapters.data ?? []
  const original = rows.find(row => row.start_ms === draft?.start_ms)
  const finish = (message: Feedback, submitted = draft) => {
    // A slow save can resolve after the reader switches tabs and starts a different edit.
    setDraft(current => current === submitted ? null : current)
    setConfirmRemove(false); setFeedback(message)
    window.requestAnimationFrame(() => (marker.current?.disabled === false ? marker.current : heading.current)?.focus())
  }
  const save = useMutation({
    mutationFn: (entry: ChapterDraft) => chaptersApi.save(meetingId, entry),
    onSuccess: async (saved, submitted) => {
      await client.cancelQueries({ queryKey })
      client.setQueryData<ListeningChapter[]>(queryKey, current => [
        ...(current ?? []).filter(row => row.start_ms !== saved.start_ms), saved,
      ].sort((a, b) => a.start_ms - b.start_ms))
      finish('saved', submitted)
      void client.invalidateQueries({ queryKey })
    },
    onError: error => {
      void chapters.refetch()
      if (error instanceof ApiError && error.message === 'recording_unavailable') {
        void client.invalidateQueries({ queryKey: ['meeting', meetingId] })
      }
    },
  })
  const remove = useMutation({
    mutationFn: (chapter: ChapterDraft) => chaptersApi.remove(meetingId, { ...chapter, revision: chapter.expected_revision! }),
    onSuccess: async (_, chapter) => {
      await client.cancelQueries({ queryKey })
      client.setQueryData<ListeningChapter[]>(queryKey, current => current?.filter(row => row.start_ms !== chapter.start_ms))
      finish('removed', chapter)
      void client.invalidateQueries({ queryKey })
    },
    onError: () => { void chapters.refetch() },
  })
  const busy = save.isPending || remove.isPending
  const conflict = [save.error, remove.error].some(error => error instanceof ApiError && error.message === 'chapter_changed')
  const lostAudio = draft?.expected_revision === null && (!hasMedia || (save.error instanceof ApiError && save.error.message === 'recording_unavailable'))

  useEffect(() => {
    const player = audio.current
    if (!hasMedia || !player) { setReady(false); return }
    const update = () => setReady(player.readyState >= 1 && !player.error)
    const reset = () => { lastPlayedLink.current = null; setReady(false) }
    const clearPlaybackNotice = () => setFeedback(current => current === 'playError' ? '' : current)
    update()
    player.addEventListener('loadedmetadata', update)
    player.addEventListener('error', reset)
    player.addEventListener('emptied', reset)
    player.addEventListener('play', clearPlaybackNotice)
    return () => {
      player.removeEventListener('loadedmetadata', update)
      player.removeEventListener('error', reset)
      player.removeEventListener('emptied', reset)
      player.removeEventListener('play', clearPlaybackNotice)
    }
  }, [audio, hasMedia])
  useEffect(() => {
    if (linkedMs === null) {
      if (lastPlayedLink.current !== null || focusedLink.current !== null) {
        setFeedback(current => current === 'playError' || current === 'seekError' || current === 'unavailable' ? '' : current)
      }
      lastPlayedLink.current = null; focusedLink.current = null; return
    }
    if (hasMedia && linkedMs === lastPlayedLink.current) return
    // A plain meeting entry only restores the playhead. A chapter or the
    // explicit "Continue listening" action still requests playback.
    if (resume) {
      if (!ready || !audio.current) return
      const player = audio.current
      lastPlayedLink.current = linkedMs
      if (Number.isFinite(player.duration) && linkedMs >= player.duration * 1000) {
        const place = readingPlace(meetingId)
        if (place?.kind === 'audio' && place.ms === linkedMs) forgetMeetingPlace(meetingId, 'audio')
        return
      }
      try {
        player.currentTime = linkedMs / 1000
        player.focus()
      } catch { setFeedback('seekError') }
      return
    }
    setExpanded(true)
    if (linkedMs !== focusedLink.current) {
      focusedLink.current = linkedMs
      heading.current?.focus()
    }
    if (!hasMedia) { setFeedback('unavailable'); return }
    if (ready && audio.current) {
      lastPlayedLink.current = linkedMs
      playAt(audio.current, linkedMs, setFeedback)
    }
  }, [linkedMs, ready, hasMedia, audio, meetingId, resume])
  const editingMs = draft?.start_ms
  useEffect(() => { if (editingMs !== undefined) titleField.current?.focus() }, [editingMs])

  function begin(entry: ChapterDraft, message: Feedback = '') {
    save.reset(); remove.reset(); setExpanded(true); setConfirmRemove(false); setFeedback(message); setDraft(entry)
  }
  function mark() {
    const player = audio.current
    if (!ready || !player || busy || draft) return
    const ms = Math.round(player.currentTime * 1000)
    if (player.ended || !Number.isSafeInteger(ms) || ms < 0 || (Number.isFinite(player.duration) && ms >= player.duration * 1000)) {
      setFeedback('end'); return
    }
    const existing = rows.find(row => row.start_ms === ms)
    begin(existing ? editDraft(existing) : { start_ms: ms, title: '', note: '', expected_revision: null }, existing ? 'already' : '')
  }
  const source = { meeting: meetingId, title: meetingTitle, attribution, sourceUrl, hasMedia }
  const share = expanded && !draft && rows.length > 0 ? chapterIndex(source, rows, window.location.origin, locale) : ''
  return <section className="listening-chapters" aria-label={c.heading}>
    <header>
      <h2><button type="button" ref={heading} aria-expanded={expanded} aria-controls="listening-chapter-index"
        disabled={Boolean(draft)} onClick={() => setExpanded(value => !value)}>
        <ChevronDown size={18} aria-hidden="true"/>{c.heading}
      </button></h2>
      {hasMedia && <button type="button" ref={marker} className="wb-secondary" onClick={mark} disabled={!ready || Boolean(draft)}>
        <BookmarkPlus size={16} aria-hidden="true"/>{c.mark}
      </button>}
    </header>
    <div id="listening-chapter-index" hidden={!expanded}>
      {chapters.isPending && <p role="status">{c.loading}</p>}
      {chapters.isError && <p role="alert">{c.loadError} <button type="button" className="wb-text-button" onClick={() => void chapters.refetch()}>{c.retry}</button></p>}
      {chapters.isSuccess && rows.length === 0 && !draft && <p>{hasMedia ? c.empty : c.emptyRemoved}</p>}
      {rows.length > 0 && <ol>{rows.map(row => <li key={row.start_ms}>
        <div className="chapter-line">
          {hasMedia ? <Link to={chapterPath(meetingId, row.start_ms, caseId)} aria-label={c.listen(captionTime(row.start_ms)) + ' · ' + row.title}
            onClick={event => {
              if (event.button !== 0 || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey || !ready || !audio.current) return
              lastPlayedLink.current = row.start_ms
              playAt(audio.current, row.start_ms, setFeedback)
            }}><Play size={14} aria-hidden="true"/><time dateTime={'PT' + row.start_ms / 1000 + 'S'}>{captionTime(row.start_ms)}</time><strong>{row.title}</strong></Link>
            : <span><time dateTime={'PT' + row.start_ms / 1000 + 'S'}>{captionTime(row.start_ms)}</time><strong>{row.title}</strong></span>}
          <button type="button" className="wb-icon-button" disabled={Boolean(draft)} aria-label={c.edit + ' · ' + row.title}
            onClick={() => begin(editDraft(row))}><Pencil size={15}/></button>
        </div>
        {row.note && <p>{row.note}</p>}
      </li>)}</ol>}
      {draft && <form className="chapter-form" onSubmit={event => {
        event.preventDefault()
        if (draft.title.trim() && !busy && !conflict && !lostAudio) save.mutate(draft)
      }}>
        <strong>{c.marked(captionTime(draft.start_ms))}</strong>
        <label>{c.title}<input ref={titleField} maxLength={160} required disabled={busy} value={draft.title}
          onChange={event => setDraft({ ...draft, title: event.target.value })}/></label>
        <label>{c.note}<textarea maxLength={2000} rows={2} disabled={busy} value={draft.note}
          onChange={event => setDraft({ ...draft, note: event.target.value })}/></label>
        {conflict ? <div role="alert"><p>{c.changed}</p>
          <button type="button" className="wb-secondary" disabled={chapters.isFetching || chapters.isError}
            onClick={() => begin({ ...draft, expected_revision: original?.revision ?? null })}>{c.review}</button></div>
          : lostAudio ? <p role="alert">{c.lostAudio}</p>
          : (save.isError || remove.isError) && <p role="alert">{save.isError ? c.saveError : c.removeError}</p>}
        <div className="chapter-actions">
          <button type="submit" className="wb-primary" disabled={busy || !draft.title.trim() || conflict || lostAudio}>{c.save}</button>
          <button type="button" className="wb-secondary" disabled={busy} onClick={() => finish('')}>{c.cancel}</button>
          {draft.expected_revision && <button type="button" className="wb-text-button" disabled={busy || conflict}
            onClick={() => confirmRemove ? remove.mutate(draft) : setConfirmRemove(true)}>
            {confirmRemove ? c.confirmRemove : c.remove}
          </button>}
        </div>
      </form>}
      {share && <ShareIndex key={share} content={share} c={c} hint={indexAccessNote(hasMedia, window.location.origin, locale)}
        download={() => downloadChapterIndex(source, rows, locale)}/>}
    </div>
    {feedback && <p role="status" className="chapter-status">{c[feedback]}</p>}
    {feedback === 'playError' && linkedMs !== null && ready && <button type="button" className="wb-secondary"
      onClick={() => audio.current && playAt(audio.current, linkedMs, setFeedback)}>
      <Play size={15}/>{c.listen(captionTime(linkedMs))}
    </button>}
  </section>
}
