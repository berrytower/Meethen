import { msg } from '../messages'
import { useLayoutEffect, useRef, useState } from 'react'
import type { Language } from './draftRequest'
import { headings, includedItems, minutes, rangeOf, type MinutesContent, type MinutesItem, type MinutesScope, type SavedMinutes } from './meetingMinutes'
import { compareRows, prepareRebase, targetLabel, type RevisionSeed, type RevisionSnapshot } from './minutesRevisions'
import { RevisionDiff } from './RevisionDiff'

type Side = { scope: MinutesScope; content: MinutesContent; stale?: boolean; local?: boolean }
type Props = {
  id: string
  language: Language
  latestRevision: number
  base: Side
  disabled: boolean
  conflict?: {
    local: RevisionSnapshot
    rebase: (result: SavedMinutes, seed: RevisionSeed) => void
  }
}
const kinds = {
  'zh-TW': { added: '新增', changed: '修改', removed: '移除', same: '相同' },
  'zh-CN': { added: '添加', changed: '修改', removed: '移除', same: '相同' },
  en: { added: 'Added', changed: 'Changed', removed: 'Removed', same: 'Unchanged' },
}

function description({ scope, local }: Side, en: boolean) {
  if (local) return msg(en, 'RevisionCompare.thisTabNotSaved')
  return msg(en, 'RevisionCompare.revision', { revision: scope.revision })
}

function References({ side, item, en }: { side: Side; item?: MinutesItem; en: boolean }) {
  if (!item) return <div/>
  if (side.stale) return <span className="minutes-note">{msg(en, 'RevisionCompare.sourceChanged')}</span>
  return <div>{item.citations.map(id => {
    const source = side.scope.sources.find(value => value.id === id)
    return source ? <details key={id}>
      <summary>{msg(en, 'RevisionCompare.passage', { number: source.number })}</summary>
      <blockquote>{source.text}</blockquote>
    </details> : <span key={id}>{msg(en, 'RevisionCompare.sourceUnavailable')}</span>
  })}</div>
}

export function Comparison({ left, right, language, positional }: { left: Side; right: Side; language: Language; positional?: boolean }) {
  const [showAll, show] = useState(false)
  const en = language === 'en'
  const rows = compareRows(left.content, right.content, positional)
  const changed = rows.filter(row => row.kind !== 'same')
  return <>
    <div className="revision-columns">{[left, right].map((side, i) => <div key={i}>
      <strong>{description(side, en)}</strong>
      <p>{rangeOf(side.scope, en)}</p>
      {side.stale && <p className="minutes-note">{msg(en, 'RevisionCompare.sourceChangedOriginalQuotesUnavailable')}</p>}
    </div>)}</div>
    <div className="minutes-actions">
      <span>{(['added', 'changed', 'removed'] as const).map(kind =>
        kinds[language][kind] + ' ' + changed.filter(row => row.kind === kind).length).join(' · ')}</span>
      {changed.length < rows.length && <button className="wb-text-button" type="button" aria-pressed={showAll}
        onClick={() => show(!showAll)}>{showAll ? (msg(en, 'RevisionCompare.showDifferencesOnly')) : (msg(en, 'RevisionCompare.showUnchangedParagraphs'))}</button>}
    </div>
    {!positional && <p className="minutes-note">{msg(en, 'RevisionCompare.comparesWordingAndCitationsChangesInOrder')}</p>}
    {(showAll ? rows : changed).map(({ field, before, after, kind }, i) => <div className="revision-row" key={i}>
      <strong>{headings[language][field]} · {kinds[language][kind]}</strong>
      <RevisionDiff language={language} before={before?.text ?? ''} after={after?.text ?? ''}
        beforeLabel={description(left, en)} afterLabel={description(right, en)}/>
      <div className="revision-columns revision-quotes">
        <References side={left} item={before} en={en}/>
        <References side={right} item={after} en={en}/>
      </div>
    </div>)}
  </>
}

function Reapply({ language, plan, disabled, apply }: {
  language: Language; plan: ReturnType<typeof prepareRebase>; disabled: boolean; apply: (seed: RevisionSeed) => void
}) {
  const en = language === 'en'
  const [checked, check] = useState<Set<number>>(() => new Set())
  if (!plan.compatible) return <p>{msg(en, 'RevisionCompare.theSourceOrRangeChangedCopyYour')}</p>
  if (!plan.changes.length) return <p>{msg(en, 'RevisionCompare.noLocalEditsToReapply')}</p>
  return <div className="revision-reapply">
    <strong>{msg(en, 'RevisionCompare.reapplyLocalEdits')}</strong>
    <p className="minutes-note">{msg(en, 'RevisionCompare.chooseEditsWhoseOriginalWordingAndCitations')}</p>
    {plan.changes.map((change, i) => {
      const title = targetLabel(change, language)
      const text = change.removed ? (msg(en, 'RevisionCompare.remove')) + change.original.text : change.current.text
      return plan.targets[i] ? <label key={i}>
        <input type="checkbox" checked={checked.has(i)} disabled={disabled} onChange={() => {
          const next = new Set(checked)
          if (next.has(i)) next.delete(i)
          else next.add(i)
          check(next)
        }}/>
        <span>{title} · {text}</span>
      </label> : <p key={i}>{title} · {text}
        <span className="minutes-note">{msg(en, 'RevisionCompare.checkManually')}</span>
      </p>
    })}
    <button className="wb-secondary" type="button" disabled={disabled || !checked.size}
      onClick={() => apply(plan.select(checked))}>{msg(en, 'RevisionCompare.applyToNewDraft')}</button>
  </div>
}

export function RevisionCompare({ id, language, latestRevision, base, disabled, conflict }: Props) {
  const en = language === 'en'
  const current = base.scope.revision
  const [version, choose] = useState(String(current > 1 ? current - 1 : latestRevision))
  const [opened, open] = useState(false)
  const [other, display] = useState<SavedMinutes>()
  const [requested, request] = useState(false)
  const [failed, fail] = useState(false)
  const controller = useRef<AbortController | null>(null)
  const valid = Number.isInteger(+version) && +version >= 1 && +version <= latestRevision && +version !== current
  useLayoutEffect(() => () => controller.current?.abort(), [id, base.scope])
  async function read() {
    if (disabled || (!conflict && !valid)) return
    controller.current?.abort()
    const task = new AbortController()
    controller.current = task
    open(true)
    request(true)
    fail(false)
    display(undefined)
    try {
      const result = await minutes.read(id, task.signal, conflict ? undefined : +version)
      if (task.signal.aborted) return
      if (!result || (conflict ? result.revision <= current || result.revision < latestRevision : result.revision !== +version)) fail(true)
      else display(result)
    } catch {
      if (!task.signal.aborted) fail(true)
    }
  }
  const remote = other && { scope: other, content: other.content, stale: other.stale }
  const local = conflict ? { ...base, local: true, content: includedItems(conflict.local.draft, conflict.local.omitted) } : base
  const older = !conflict && other && other.revision < current
  const outdated = conflict && other && other.revision < latestRevision
  const plan = conflict && other && !outdated && prepareRebase(base.scope, base.content, conflict.local, other)
  const label = conflict ? (msg(en, 'RevisionCompare.latestChanges')) : (msg(en, 'RevisionCompare.revisionDifferences'))
  return <div className="revision-compare">
    <div className="minutes-actions">
      <button type="button" className="wb-text-button" aria-expanded={opened} disabled={disabled && !opened}
        onClick={() => {
          if (!opened) {
            if (conflict || valid) void read()
            else open(true)
            return
          }
          controller.current?.abort()
          open(false)
          display(undefined)
        }}>{opened ? (msg(en, 'RevisionCompare.closeComparison')) : conflict ? (msg(en, 'RevisionCompare.compareLatestRevision')) : (msg(en, 'RevisionCompare.compareRevisions'))}</button>
      {opened && !conflict && latestRevision > 2 && <>
        <label>{msg(en, 'RevisionCompare.compareWithRevision')}
          <input type="number" min={1} max={latestRevision} value={version} aria-invalid={!valid}
            onChange={e => {
              controller.current?.abort()
              request(false)
              display(undefined)
              fail(false)
              choose(e.target.value)
            }}/>
        </label>
        <button type="button" className="wb-text-button" disabled={!valid || disabled} onClick={() => void read()}>
          {msg(en, 'RevisionCompare.loadRevision')}
        </button>
      </>}
    </div>
    {opened && (!conflict && !valid ? <p role="status">{msg(en, 'RevisionCompare.chooseADifferentRevisionBetween1And', { latestRevision })}</p>
      : !requested ? null : failed || outdated ? <div className="minutes-actions">
      <p role="alert">{outdated
        ? (msg(en, 'RevisionCompare.aNewerRevisionIsAvailableRefreshThe'))
        : (msg(en, 'RevisionCompare.couldNotOpenThatRevisionYourWork'))}</p>
      <button type="button" className="wb-text-button" disabled={disabled} onClick={() => void read()}>{msg(en, 'RevisionCompare.retry')}</button>
    </div> : other && remote ? <section aria-label={label}>
      <Comparison language={language} left={older ? remote : local} right={older ? local : remote}/>
      {plan && conflict && <Reapply key={JSON.stringify(plan.changes)} language={language} plan={plan}
        disabled={disabled} apply={seed => conflict.rebase(other, seed)}/>}
    </section> : <p role="status">{msg(en, 'RevisionCompare.openingRevision')}</p>)}
  </div>
}
