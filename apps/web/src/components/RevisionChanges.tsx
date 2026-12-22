import { msg } from '../messages'
import type { Language } from './draftRequest'
import { targetLabel, type LocalChange } from './minutesRevisions'
import { RevisionDiff } from './RevisionDiff'

type Props = {
  language: Language
  changes: LocalChange[]
  disabled: boolean
  canSave: boolean
  restore: (change: LocalChange) => void
  save: () => void
}

export function RevisionChanges({ language, changes, disabled, canSave, restore, save }: Props) {
  const en = language === 'en'
  return <section className="revision-list" aria-label={msg(en, 'RevisionChanges.changesInThisDraft')}>
    {changes.map(change => {
      const label = targetLabel(change, language)
      return <div className="revision-row" key={label}>
        <div className="minutes-actions">
          <strong>{label} · {change.removed ? (msg(en, 'RevisionChanges.removed')) : (msg(en, 'RevisionChanges.edited'))}</strong>
          <button type="button" className="wb-text-button" disabled={disabled} onClick={() => restore(change)}
            aria-label={(msg(en, 'RevisionChanges.restore')) + label}>{msg(en, 'RevisionChanges.restoreOriginal')}</button>
        </div>
        <RevisionDiff language={language} before={change.original.text} after={change.removed ? '' : change.current.text}
          afterLabel={change.removed ? (msg(en, 'RevisionChanges.removed2')) : (msg(en, 'RevisionChanges.thisDraft'))}/>
      </div>
    })}
    <button className="wb-secondary" type="button" disabled={!canSave} onClick={save}>
      {msg(en, 'RevisionChanges.reviewAndSave')}
    </button>
  </section>
}

export function RetainedChanges({ changes, language }: { changes: LocalChange[]; language: Language }) {
  const en = language === 'en'
  return <details className="revision-retained">
    <summary>{msg(en, 'RevisionChanges.localEditsNotReapplied')} · {changes.length}</summary>
    <p className="minutes-note">{msg(en, 'RevisionChanges.copyWhatYouNeedBeforeSavingOr')}</p>
    {changes.map((change, i) => <div key={i}>
      <strong>{targetLabel(change, language)}{change.removed && (msg(en, 'RevisionChanges.removed3'))}</strong>
      <p>{change.current.text}</p>
    </div>)}
  </details>
}
