import { msg } from '../messages'
import { type Locale } from '../languages'
import { useId, useLayoutEffect, useRef, useState } from 'react'
import { meetingCaseId } from '../readingPlace'
import { useInRouterContext, useLocation } from 'react-router-dom'
import { ApiError } from '../api'
import { useTabChats } from './conversationMemory'
import { HistoryPicker } from './LocalReviewScope'
import { ReviewRelations } from './ReviewRelations'
import { available, previousRequest, reviewOptions, type ReviewComparison, type ReviewOptions, type ReviewTargets } from './localReviewApi'
import { excerpts, type Excerpt, type SourcePassage } from './sourcePassages'
import './local-review.css'

type Props = {
  id: string
  language: Locale
  sources: SourcePassage[]
  revision: number
  total: number
  focus?: string
  caseId?: string | null
}

type Choice = { scope: ReviewTargets; index?: number; queried: boolean }
type Choices = Map<string, Choice>
const tabs = new WeakMap<object, Choices>()

// Retain only the local picker state. A fingerprint separates exact selections
// without keeping the transcript, earlier quotes, or any AI approval in the map.
async function fingerprint(selection: string) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(selection))
  return String.fromCharCode(...new Uint8Array(bytes))
}

// A highlighted date or price needs its subject. Bound it to its sentence,
// never extending beyond an explicit selection in the original transcript.
type Candidates = { rows: Excerpt[]; choose?: 'multiple' | 'unmatched' }
function sentences(rows: Excerpt[], focus: string): Candidates {
  if (!focus) return { rows }
  const all: Excerpt[] = []
  for (const row of rows) {
    const { text } = row.quote
    let offset = row.start
    for (const sentence of text.split(/(?<=[。！？!?\r\n])|(?<=\.)(?=\s+[A-Z0-9])/u)) {
      const start = offset
      offset += [...sentence].length
      if (sentence.trim()) all.push({ ...row, quote: { ...row.quote, text: sentence }, start, end: offset })
    }
  }
  const matches = all.filter(row => row.quote.text.includes(focus))
  if (!matches.length) return { rows: all, choose: 'unmatched' }
  return { rows: matches, choose: matches.length > 1 ? 'multiple' : undefined }
}

export function PreviousEvidence(props: Props) {
  return useInRouterContext() ? <RoutedEvidence {...props}/> : <Selection {...props}/>
}

function RoutedEvidence(props: Props) {
  const pinned = meetingCaseId(useLocation()) ?? null
  const conflict = props.caseId != null && pinned !== null && props.caseId !== pinned
  return <Selection {...props} caseId={conflict ? '' : pinned ?? props.caseId}/>
}

function Selection(props: Props) {
  const { id, revision, total, sources, focus = '', caseId = null, language } = props
  const choices = useTabChats(tabs)
  const rows = excerpts(id, revision, total, sources)
  if (!rows) return null
  const selected = sentences(rows, focus.trim())
  const key = JSON.stringify([id, revision, total, caseId, language, focus.trim(),
    rows.map(({ quote, original, start, end }) => [quote.key, quote.number, original, start, end])])
  return <Lookup key={key} {...props} {...selected} selection={key} choices={choices}/>
}

function Lookup({ id, revision, total, language, caseId = null, rows, choose, selection, choices }:
  Props & Candidates & { selection: string; choices: Choices }) {
  const en = language === 'en'
  const panel = useId()
  const [open, expand] = useState(false)
  const [scope, select] = useState<ReviewTargets>({ case_id: caseId, meeting_ids: [] })
  const [options, list] = useState<ReviewOptions>()
  const [view, show] = useState<ReviewComparison>()
  const [busy, wait] = useState(false)
  const [error, report] = useState('')
  const [index, pickSentence] = useState<number>()
  const request = useRef<AbortController | null>(null)
  const key = useRef<Promise<string> | null>(null)
  const changed = msg(en, 'PreviousEvidence.theSourceOrScopeChangedCheckThe')
  const ready = (!choose || index !== undefined) && (!!scope.case_id || !!scope.meeting_ids.length)
  useLayoutEffect(() => () => request.current?.abort(), [])

  function clearPicker() {
    list(undefined)
    select({ case_id: caseId, meeting_ids: [] })
    pickSentence(undefined)
  }
  function reset(clear = false) {
    request.current?.abort()
    request.current = null
    wait(false)
    report('')
    show(undefined)
    if (clear) clearPicker()
  }
  async function change(next: ReviewTargets, sentence?: number) {
    reset()
    select(next)
    pickSentence(sentence)
    // Await the same fingerprint as load() so a rapid submit wins over a preceding edit.
    let token: string | null
    try { token = await key.current } catch { return }
    if (!token) return
    if (!next.case_id && !next.meeting_ids.length && sentence === undefined) choices.delete(token)
    else choices.set(token, { scope: next, index: sentence, queried: false })
  }
  async function load(resume = false) {
    reset(resume)
    if (caseId === '') { report(changed); return }
    const current = new AbortController()
    request.current = current
    const { signal } = current
    wait(true)
    let token: string | undefined
    try {
      let next: Choice = { scope, index, queried: true }
      if (caseId === null || choose) {
        key.current ??= fingerprint(selection)
        token = await key.current
        if (signal.aborted) return
      }
      if (resume) {
        const fresh = caseId === null ? await reviewOptions(id, null, signal) : undefined
        if (signal.aborted) return
        const prior = token ? choices.get(token) : undefined
        if (fresh) {
          list(fresh)
          if (!prior) return
          if (!available(fresh, prior.scope, null)) {
            if (token) choices.delete(token)
            report(changed)
            return
          }
        }
        if (prior) {
          next = prior
          select(next.scope)
          pickSentence(next.index)
          if (!next.queried) return
        }
      }
      if (choose && next.index === undefined) return
      const selected = next.index === undefined ? rows : [rows[next.index]]
      if (token) choices.set(token, next)
      const result = await previousRequest(id, next.scope, language, revision, total, selected, signal)
      if (!signal.aborted) show(result)
    } catch (reason) {
      if (signal.aborted) return
      const invalid = reason instanceof ApiError && [403, 404, 409, 422].includes(reason.status)
      if (invalid) {
        if (token) choices.delete(token)
        clearPicker()
      }
      report(invalid ? changed : (msg(en, 'PreviousEvidence.couldNotLookUpEarlierStatementsTry')))
    } finally {
      if (request.current === current) { wait(false); request.current = null }
    }
  }

  useLayoutEffect(() => {
    if (!open) return
    function changedTab() {
      if (document.hidden) reset(true)
      else void load(true)
    }
    document.addEventListener('visibilitychange', changedTab)
    return () => document.removeEventListener('visibilitychange', changedTab)
  })

  return <div className="local-previous">
    <button type="button" className="wb-text-button" aria-expanded={open} aria-controls={panel} onClick={() => {
      expand(!open)
      if (open) reset(true)
      else void load(true)
    }}>{open ? (msg(en, 'PreviousEvidence.closeEarlierStatements')) : (msg(en, 'PreviousEvidence.checkEarlierStatements'))}</button>
    {open && <div id={panel} className="local-review">
      {choose && <fieldset className="local-matches">
        <legend>{choose === 'multiple' ? (msg(en, 'PreviousEvidence.severalSentencesMatchChooseOneToCompare'))
          : (msg(en, 'PreviousEvidence.noExactMatchChooseASentenceFrom'))}</legend>
        <div>{rows.map((row, i) => <label key={i}>
          <input type="radio" name={panel} checked={index === i} disabled={busy && caseId === null && !options}
            onChange={() => void change(scope, i)}/>
          <span>{msg(en, 'PreviousEvidence.passage', { number: row.quote.number })} · {row.quote.text}</span>
        </label>)}</div>
      </fieldset>}
      {options && (options.cases.length || options.meetings.length ?
        <HistoryPicker en={en} previous scope={scope} options={options} change={next => void change(next, index)}/>
        : <p>{msg(en, 'PreviousEvidence.noPreviousMeetingsAreAvailable')}</p>)}
      {(options || (caseId && choose)) && <button className="wb-secondary" type="button" disabled={busy || !ready} onClick={() => void load()}>
        {msg(en, 'PreviousEvidence.lookUpEarlierStatements')}</button>}
      {busy && <p role="status">{msg(en, 'PreviousEvidence.checkingLocalRecords')}</p>}
      {error && <p role="alert">{error}</p>}
      {!busy && !options && caseId === null && <button className="wb-secondary" type="button" onClick={() => void load(true)}>
        {msg(en, 'PreviousEvidence.reloadOptions')}</button>}
      {error && caseId && !choose && <button className="wb-secondary" type="button" onClick={() => void load()}>
        {msg(en, 'PreviousEvidence.retryLookup')}</button>}
      {view && <>
        {view.relations?.length ? <ReviewRelations view={view} en={en}/>
          : <p role="status">{msg(en, 'PreviousEvidence.noRelatedEarlierStatementFoundInThis')}</p>}
        {view.limited && <p className="minutes-note">{msg(en, 'PreviousEvidence.onlySomeExcerptsAreShown')}</p>}
      </>}
    </div>}
  </div>
}
