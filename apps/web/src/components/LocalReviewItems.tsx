import { msg } from '../messages'
import { sourceName, type LocalView, type ReviewQuote } from './localReviewApi'
import { ReviewRelations } from './ReviewRelations'


function Quotes({ rows, en }: { rows: ReviewQuote[]; en: boolean }) {
  return <ul className="local-quotes" tabIndex={0}>
    {rows.map(source => <li key={source.key}>
      <span className="minutes-note">{sourceName(source, en)}</span>
      <blockquote>{source.text}</blockquote>
    </li>)}
  </ul>
}

export function ReviewEvidence({ view, en }: {
  view: LocalView
  en: boolean
}) {
  const paired = new Set(view.relations?.flatMap(row => [row.current, row.prior]))
  const extra = view.quotes.filter(row => !paired.has(row.key))
  return <>
    <ReviewRelations view={view} en={en}/>
    {extra.length > 0 && <>
      <h3>{msg(en, 'LocalReviewItems.passagesToCompare')}</h3>
      <Quotes rows={extra} en={en}/>
    </>}
    {!view.quotes.length && <p>{msg(en, 'LocalReviewItems.noMatchingPassagesInThisScope')}</p>}
    {view.limited && <p role="status">{msg(en, 'LocalReviewItems.onlySomePassagesAreShownNarrowThe')}</p>}
    {view.issues.map((issue, index) => <details key={index} className="local-issue">
      <summary>{issue.question}</summary>
      <Quotes rows={view.quotes.filter(row => issue.refs.includes(row.key))} en={en}/>
    </details>)}
    {!view.issues.length && !paired.size && !!view.quotes.length && <p className="minutes-note">
      {msg(en, 'LocalReviewItems.noDifferencesNeedingReviewDetected')}</p>}
  </>
}
