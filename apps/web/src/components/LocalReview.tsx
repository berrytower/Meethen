import { msg } from '../messages'
import { type Locale } from '../languages'
import { useLayoutEffect, useRef, useState } from 'react'
import { meetingCaseId } from '../readingPlace'
import { useLocation } from 'react-router-dom'
import { Columns2 } from 'lucide-react'
import { ApiError } from '../api'
import { LocalReviewAI } from './LocalReviewAI'
import { ReviewEvidence } from './LocalReviewItems'
import { LocalReviewScope } from './LocalReviewScope'
import { available, reviewOptions, reviewRequest, type LocalView,
  type ReviewOptions, type ReviewRange, type ReviewScope } from './localReviewApi'
import './local-review.css'

type Props = {
  id: string
  total: number
  active?: ReviewRange
  language: Locale
  note?: string | null
  editing: boolean
}

export function LocalReview(props: Props) {
  const pinned = meetingCaseId(useLocation()) ?? null
  return <ReviewPanel key={JSON.stringify([props.id, pinned])} {...props} pinned={pinned}/>
}

function ReviewPanel({ id, total, active, note, language, editing, pinned }: Props & { pinned: string | null }) {
  const en = language === 'en'
  const [open, expand] = useState(false)
  const toggle = useRef<HTMLButtonElement>(null)
  const [options, list] = useState<ReviewOptions>()
  const [reload, retry] = useState(0)
  const [failure, fail] = useState<import('../messages').MessageKey | ''>('')
  const [busy, wait] = useState<'preview'>()
  const [picked, select] = useState<ReviewScope>()
  const [view, show] = useState<LocalView>()
  const opening = useRef<AbortController | null>(null)
  const pending = useRef<AbortController | null>(null)
  const requested = useRef<((fresh: ReviewOptions) => void) | null>(null)
  const folded = useRef(false)
  const [visibility, check] = useState<'hidden' | 'checking'>()
  const panel = useRef<HTMLElement>(null)
  const scope = picked ?? { case_id: pinned, meeting_ids: [], first: active?.first ?? 1, last: active?.last ?? total }
  const valid = Number.isInteger(scope.first) && Number.isInteger(scope.last) &&
    scope.first >= 1 && scope.last >= scope.first && scope.last <= total && scope.last - scope.first < 1200
  const canUse = options && available(options, scope, pinned)
  const title = msg(en, 'LocalReview.localComparison')
  const unavailable = 'LocalReview.thisScopeIsNoLongerAvailableCheck'

  useLayoutEffect(() => {
    if (!open) { list(undefined); show(undefined); return }
    const tools = toggle.current?.closest<HTMLElement>('.meeting-tools')
    if (tools && getComputedStyle(tools).position === 'fixed') tools.scrollTop = 0
    list(undefined)
    fail('')
    show(undefined)
    wait(undefined)
    if (pinned === '') { fail(unavailable); return }
    const controller = new AbortController()
    opening.current = controller
    reviewOptions(id, pinned, controller.signal).then(result => {
      if (controller.signal.aborted) return
      opening.current = null
      const resume = requested.current
      requested.current = null
      if (pinned !== null && !result.cases.some(row => row.id === pinned)) { fail(unavailable); return }
      list(result)
      resume?.(result)
    }).catch(error => {
      if (controller.signal.aborted) return
      opening.current = null
      requested.current = null
      fail(error instanceof ApiError && error.status === 409 ? unavailable
        : 'LocalReview.couldNotLoadComparisonOptions')
    })
    return () => {
      controller.abort()
      if (opening.current === controller) opening.current = null
      pending.current?.abort()
      pending.current = null
    }
  }, [open, id, pinned, reload])

  function togglePanel() {
    requested.current = !open && folded.current && valid ? fresh => void run(scope, fresh) : null
    folded.current = !!(open && view && canUse && valid && !busy && !visibility && !failure)
    expand(!open)
  }

  // Only the saved note participates. Typing into either editor never sends or refreshes anything.
  const from = active?.first
  const to = active?.last
  useLayoutEffect(() => {
    if (!open) { check(undefined); return }
    const changed = () => {
      // Do not let a pre-hide picker response start a preview in the background.
      // Keep the one pending selection for the new, authorized list.
      if (opening.current) {
        opening.current.abort()
        if (!document.hidden) retry(value => value + 1)
        check(document.hidden ? 'hidden' : undefined)
      } else check(document.hidden ? 'hidden' : 'checking')
    }
    document.addEventListener('visibilitychange', changed)
    return () => document.removeEventListener('visibilitychange', changed)
  }, [open])
  useLayoutEffect(() => {
    if (!open || visibility !== 'checking' || busy) return
    if (!options || pinned === '') { check(undefined); return }
    const controller = new AbortController()
    const { signal } = controller
    const selected = picked ?? { case_id: pinned, meeting_ids: [], first: from ?? 1, last: to ?? total }
    async function recheck() {
      try {
        const fresh = await reviewOptions(id, pinned, signal)
        if (signal.aborted) return
        if (pinned !== null && !fresh.cases.some(row => row.id === pinned)) throw new ApiError(409, 'case_scope_changed')
        const current = view && available(fresh, selected, pinned)
          ? await reviewRequest(id, selected, language, signal)
          : undefined
        if (signal.aborted) return
        list(fresh)
        if (!current || current.digest !== view?.digest || JSON.stringify(current.issues) !== JSON.stringify(view?.issues)) show(current)
      } catch {
        if (signal.aborted) return
        show(undefined)
        list(undefined)
        fail(unavailable)
      } finally {
        if (!signal.aborted) check(undefined)
      }
    }
    void recheck()
    return () => controller.abort()
  }, [open, visibility, busy, options, pinned, picked, from, to, total, id, view, language])

  const previous = useRef({ note, total, from, to })
  useLayoutEffect(() => {
    const prior = previous.current
    previous.current = { note, total, from, to }
    const changed = note !== prior.note || total !== prior.total
    const moved = from !== undefined && (from !== prior.from || to !== prior.to) &&
      (from !== picked?.first || to !== picked?.last)
    if (!changed && !moved) return
    folded.current = false
    requested.current = null
    if (!open || (!view && !pending.current)) return
    pending.current?.abort()
    pending.current = null
    wait(undefined)
    show(undefined)
    fail(changed ? ('LocalReview.theSavedSourcesChangedCompareAgain')
      : ('LocalReview.theMinutesRangeChangedCheckTheLocal'))
  }, [note, total, from, to, picked, open, view])

  function choose(next: ReviewScope) {
    pending.current?.abort()
    pending.current = null
    wait(undefined)
    select(next)
    show(undefined)
    fail('')
  }

  function invalidate() {
    show(undefined)
    list(undefined)
    fail(unavailable)
  }

  async function run(next: ReviewScope, choices = options) {
    if (!choices || !available(choices, next, pinned)) { invalidate(); return }
    pending.current?.abort()
    const controller = new AbortController()
    pending.current = controller
    wait('preview')
    show(undefined)
    fail('')
    select(next)
    try {
      const result = await reviewRequest(id, next, language, controller.signal)
      if (!controller.signal.aborted) show(result)
    } catch (error) {
      if (controller.signal.aborted) return
      if (error instanceof ApiError && [404, 409].includes(error.status)) invalidate()
      else fail('LocalReview.couldNotCompareThesePassagesCheckThe')
    } finally {
      if (pending.current === controller) { pending.current = null; wait(undefined) }
    }
  }

  return <>
    <button ref={toggle} className="wb-text-button" type="button" aria-expanded={open} aria-controls="local-review"
      onClick={togglePanel}>
      <Columns2 size={16} aria-hidden="true"/>{title}
    </button>
    {visibility === 'checking' && <p role="status">{msg(en, 'LocalReview.checkingAccessToSources')}</p>}
    {open && <section ref={panel} className="local-review" id="local-review" aria-label={title} hidden={!!visibility}>
      <p className="minutes-note">{msg(en, 'LocalReview.localByDefaultOnlySelectedContentIs')}</p>
      <p>{editing ? (msg(en, 'LocalReview.onlySavedNotesAreIncludedUnsavedChanges'))
        : note?.trim() ? (msg(en, 'LocalReview.compareSavedHandwrittenNotesWithTheSelected'))
          : (msg(en, 'LocalReview.noSavedNotesYetYouCanStill'))}</p>
      {!options && !failure && <p role="status">{msg(en, 'LocalReview.loadingOptions')}</p>}
      {failure && <p role="alert">{msg(en, failure)}</p>}
      {(!options && failure || options && !canUse) && <>
        {options && !canUse && <p role="alert">{msg(en, unavailable)}</p>}
        <button type="button" className="wb-secondary" onClick={() => retry(reload + 1)}>{msg(en, 'LocalReview.reloadOptions')}</button>
      </>}
      {options && <>
        <fieldset className="local-controls">
          <LocalReviewScope scope={scope} options={options} active={active} pinned={pinned !== null} total={total} en={en} change={choose}/>
          {!valid && <p role="alert">{msg(en, 'LocalReview.checkTheFirstAndLastPassageNumbers')}</p>}
          <button className="wb-secondary" type="button" disabled={!valid || !canUse || !!busy} onClick={() => void run(scope)}>
            {view || failure ? (msg(en, 'LocalReview.compareAgain')) : (msg(en, 'LocalReview.compareNow'))}
          </button>
        </fieldset>
        {busy === 'preview' && <p role="status">{msg(en, 'LocalReview.comparingOnThisDevice')}</p>}
        {view && canUse && <div className="local-controls">
          <ReviewEvidence view={view} en={en}/>
          <LocalReviewAI key={view.digest} id={id} view={view} scope={scope} en={en} onSourcesChanged={invalidate}/>
        </div>}
      </>}
    </section>}
  </>
}
