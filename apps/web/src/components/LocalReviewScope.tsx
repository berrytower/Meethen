import { msg } from '../messages'
import { useState } from 'react'
import { rangeLabel, scopeName, type ReviewOptions, type ReviewRange, type ReviewScope, type ReviewTargets } from './localReviewApi'

export function LocalReviewScope({ scope, options, active, total, pinned, en, change }: {
  scope: ReviewScope
  options: ReviewOptions
  active?: ReviewRange
  total: number
  pinned: boolean
  en: boolean
  change: (value: ReviewScope) => void
}) {
  const { first, last } = scope
  const otherRange = active && (active.first !== first || active.last !== last)
  return <>
    <div className="minutes-range">
      <label>{msg(en, 'LocalReviewScope.compareFrom')}
        <input type="number" min={1} max={total} value={first || ''} onChange={e => change({ ...scope, first: Number(e.target.value) })}/>
      </label>
      <label>{msg(en, 'LocalReviewScope.compareThrough')}
        <input type="number" min={1} max={total} value={last || ''} onChange={e => change({ ...scope, last: Number(e.target.value) })}/>
      </label>
      {otherRange && <button type="button" className="wb-text-button" onClick={() => change({ ...scope, ...active })}>
        {msg(en, 'LocalReviewScope.useMinutesRange')}{rangeLabel(active, en)}
      </button>}
      {(first !== 1 || last !== total) && <button type="button" className="wb-text-button"
        onClick={() => change({ ...scope, first: 1, last: total })}>{msg(en, 'LocalReviewScope.useAllPassages')}</button>}
      <span>{msg(en, 'LocalReviewScope.passagesInAll', { total })}</span>
    </div>
    <HistoryPicker scope={scope} options={options} pinned={pinned} en={en}
      change={next => change({ first, last, ...next })}/>
  </>
}

export function HistoryPicker({ scope, options, pinned, en, previous = false, change }: {
  scope: ReviewTargets
  options: ReviewOptions
  pinned?: boolean
  en: boolean
  previous?: boolean
  change: (value: ReviewTargets) => void
}) {
  const [term, search] = useState('')
  const { case_id, meeting_ids } = scope
  const matches = options.meetings.filter(m => m.title.toLocaleLowerCase().includes(term.trim().toLocaleLowerCase()))
  return <>
    {!pinned && options.cases.length > 0 && <label className="local-case">{msg(en, 'LocalReviewScope.compareWith')}
      <select value={case_id ?? ''} onChange={event => change({ case_id: event.target.value || null, meeting_ids: [] })}>
        <option value="">{previous ? (msg(en, 'LocalReviewScope.choosePastMeetings')) : (msg(en, 'LocalReviewScope.thisMeetingOrHandPickedMeetings'))}</option>
        {options.cases.map(c => <option key={c.id} value={c.id}>{c.title}</option>)}
      </select>
    </label>}
    {case_id !== null ? <p>{pinned && <strong>{scopeName(options, scope, en)} · </strong>}
      {msg(en, 'LocalReviewScope.automaticallyCompareRelatedPassagesAndTheLatest')}</p>
      : !!options.meetings.length && <details className="local-meetings" open={previous || undefined}>
        <summary>{msg(en, 'LocalReviewScope.selectOtherMeetings')} · {meeting_ids.length
          ? (msg(en, 'LocalReviewScope.selected', { length: meeting_ids.length }))
          : previous ? (msg(en, 'LocalReviewScope.chooseAtLeastOne')) : (msg(en, 'LocalReviewScope.thisMeetingOnly'))}</summary>
        {options.meetings.length > 6 && <label>{msg(en, 'LocalReviewScope.filterByTitle')}
          <input type="search" value={term} onChange={event => search(event.target.value)}/>
        </label>}
        <div>{matches.map(row => {
          const checked = meeting_ids.includes(row.id)
          return <label key={row.id}><input type="checkbox" checked={checked}
            onChange={() => change({ case_id, meeting_ids: checked ? meeting_ids.filter(id => id !== row.id) : [...meeting_ids, row.id] })}/>
            {row.title}</label>
        })}</div>
        {!matches.length && <p>{msg(en, 'LocalReviewScope.noMatchingMeetingsTryADifferentTitle')}</p>}
      </details>}
  </>
}
