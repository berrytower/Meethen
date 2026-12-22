import { chinese } from '../languages'
import { msg } from '../messages'
import { Fragment, useMemo, useState } from 'react'
import type { Language } from './draftRequest'
import { changesInText, sensitiveChanges } from './revisionText'
import './revision.css'

type Props = {
  before: string
  after: string
  language: Language
  beforeLabel?: string
  afterLabel?: string
  disabled?: boolean
  onChoose?: (text: string) => void
}

const risks = {
  'zh-TW': { number: '數字', date: '日期', negation: '否定', commitment: '承諾或確定程度' },
  'zh-CN': { number: '数字', date: '日期', negation: '否定', commitment: '承诺或确定程度' },
  en: { number: 'numbers', date: 'dates', negation: 'negation', commitment: 'commitment or certainty' },
}

export function RevisionDiff(props: Props) {
  // A selection belongs to one exact proposal. Never reuse its offset in a new one.
  return <DiffBody key={JSON.stringify([props.before, props.after])} {...props}/>
}

function DiffBody({ before, after, language, beforeLabel, afterLabel, disabled, onChoose }: Props) {
  const en = language === 'en'
  const parts = useMemo(() => changesInText(before, after), [before, after])
  const [skipped, skip] = useState<Set<number>>(() => new Set())
  const changes = parts.map((p, index) => ({ ...p, index })).filter(p => p.before !== p.after)
  const risksChanged = sensitiveChanges(before, after).map(key => risks[language][key])
  function choose(index: number) {
    if (!onChoose || disabled) return
    const next = new Set(skipped)
    if (next.has(index)) next.delete(index)
    else next.add(index)
    skip(next)
    onChoose(parts.map((p, i) => next.has(i) ? p.before : p.after).join(''))
  }
  function side(which: 'before' | 'after') {
    return parts.map((part, i) => {
      if (!part[which]) return null
      if (part.before === part.after) return <Fragment key={i}>{part[which]}</Fragment>
      const Tag = which === 'before' ? 'del' : 'ins'
      return <Tag key={i} data-skipped={skipped.has(i) || undefined}>{part[which]}</Tag>
    })
  }
  return <div className="revision-diff">
    <div className="revision-columns">
      <div><strong>{beforeLabel ?? (msg(en, 'RevisionDiff.original'))}</strong><p>{before ? side('before') : '—'}</p></div>
      <div><strong>{afterLabel ?? (msg(en, 'RevisionDiff.proposed'))}</strong><p>{after ? side('after') : '—'}</p></div>
    </div>
    {!!risksChanged.length && <p className="revision-caution">
      {en ? 'Check changes to ' + risksChanged.join(', ') + '.' : chinese('請核對', '请核对') + risksChanged.join('、') + chinese('的變動。', '的变动。')}
    </p>}
    {onChoose && !!changes.length && <fieldset disabled={disabled}>
      <legend>{msg(en, 'RevisionDiff.chooseChangesForTheEditor')}</legend>
      {changes.map(({ before, after, index }, n) => <label key={index}>
        <input type="checkbox" checked={!skipped.has(index)} onChange={() => choose(index)}/>
        <span>{n + 1}. {before ? <del>{before}</del> : (msg(en, 'RevisionDiff.insert'))}
          {' → '}{after ? <ins>{after}</ins> : (msg(en, 'RevisionDiff.remove'))}</span>
      </label>)}
    </fieldset>}
  </div>
}
