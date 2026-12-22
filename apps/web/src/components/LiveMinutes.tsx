import { msg } from '../messages'
import { useId } from 'react'
import type { Language } from './draftRequest'
import type { LivePreview } from './livePreview'
import { groups, headings } from './meetingMinutes'
import './liveMinutes.css'

const fields = ['summary', ...groups] as const

export function LiveMinutes({ value, language, height, cancel, label }: {
  value?: LivePreview; language: Language; height: number; cancel: () => void; label: string
}) {
  const en = language === 'en'
  const key = useId()
  const last = fields.filter(k => value?.[k]?.length).at(-1)
  return <div className="meethen-live" style={{ minHeight: height }}>
    <div className="minutes-actions meethen-live-state">
      <p role="status"><span className="meethen-pulse" aria-hidden="true"/>
        {value?.checking ? (msg(en, 'LiveMinutes.checkingCitations'))
          : last ? (msg(en, 'LiveMinutes.writingNotVerifiedYet'))
          : (msg(en, 'LiveMinutes.waitingForTheFirstSectionYouCan'))}</p>
      <button type="button" className="wb-secondary" onClick={cancel}>{label}</button>
    </div>
    <nav className="meethen-live-sections" aria-label={msg(en, 'LiveMinutes.jumpToASection')}>
      {fields.map(k => <button type="button" key={k} disabled={!value?.[k]?.length}
        aria-controls={value?.[k]?.length ? key + k : undefined}
        onClick={() => {
          const heading = document.getElementById(key + k)
          heading?.focus({ preventScroll: true })
          heading?.scrollIntoView?.({ block: 'start' })
        }}>{headings[language][k]}</button>)}
    </nav>
    {last && <div className="minutes-review" aria-live="off" aria-busy="true">
      {fields.map(field => {
        const rows = field === 'summary' ? (value?.summary ? [value.summary] : []) : value?.[field]
        return rows?.length ? <section key={field} className="minutes-group">
          <h3 tabIndex={-1} id={key + field}>{headings[language][field]}</h3>
          <ul>{rows.map((text, i) => <li key={i}>
            <p className="mr-text" data-live-item={field + i}>{text}
              {!value?.checking && last === field && i === rows.length - 1 && <span aria-hidden="true" className="meethen-caret"/>}
            </p>
          </li>)}</ul>
        </section> : null
      })}
    </div>}
  </div>
}
