import { msg } from '../messages'
import { ArrowUpRight } from 'lucide-react'
import { draftCopy } from '../locales/draftAssistant'
import { passagePath } from '../readingPlace'
import type { TranscriptMatch } from '../types'
import type { Answer, Language } from './draftRequest'
import { sourcePosition } from './mediaTime'
import type { useDraftRequest } from './useDraftRequest'

function SourceName({ source }: { source: TranscriptMatch }) {
  const { meeting_title: title, meeting_date: date } = source
  return <><bdi>{title}</bdi>{date && !title.includes(date) && <> · <time dateTime={date}>{date}</time></>}
    {source.speaker && <> · <bdi>{source.speaker}</bdi></>}{(source.locator || source.start_ms !== null) && <> · {sourcePosition(source)}</>}</>
}

export function DraftQuotePicker({ sources, selected, ids, language, locked,
  over, choose }: ReturnType<typeof useDraftRequest>['quotes']) {
  const c = draftCopy[language]
  if (!sources.length) return <p role="status">{c.empty}</p>
  const all = selected.length === sources.length
  const meetingCount = new Set(selected.map(source => source.meeting_id)).size
  return <>
    <div className="da-row">
      <strong role="status">{c.count(selected.length, sources.length)}
        {meetingCount > 1 && <span className="da-multiple">{msg(language === 'en', 'DraftQuotes.acrossMeetings', { meetingCount })}</span>}
      </strong>
      <button type="button" className="wb-text-button" disabled={locked}
        onClick={() => choose(all ? [] : sources.map(s => s.id))}>{all ? c.none : c.all}</button>
    </div>
    <div className="da-sources">
      {sources.map(source => <label key={source.id}>
        <input type="checkbox" checked={ids.includes(source.id)} disabled={locked}
          onChange={e => choose(e.target.checked ? [...ids, source.id] : ids.filter(n => n !== source.id))}/>
        <span><small><SourceName source={source}/></small><span className="da-text" dir="auto">{source.text}</span></span>
      </label>)}
    </div>
    {over && <p role="alert">{c.limit}</p>}
    {!selected.length && <p role="status">{c.choose}</p>}
  </>
}

export function DraftCitations({ language, answer, selected, caseId }: {
  caseId?: string
  language: Language; answer: Answer; selected: TranscriptMatch[]
}) {
  const c = draftCopy[language]
  return <div className="da-evidence">
    <p className="da-muted">{c.inspect}</p>
    {answer.claims.map((claim, i) => <details className="da-claim" key={i}>
      <summary><strong className={'da-' + claim.kind}>{c[claim.kind]}</strong> {claim.text}</summary>
      {claim.citations.map(ref => {
        const source = selected.find(s => s.id === ref)!
        return <blockquote key={ref}>
          <a href={passagePath(source, caseId)} target="_blank" rel="noopener noreferrer" title={c.original}>
            <span><SourceName source={source}/></span><ArrowUpRight size={15} aria-hidden="true"/><span className="sr-only">{c.original}</span>
          </a>
          <p className="da-text" dir="auto">{source.text}</p>
        </blockquote>
      })}
    </details>)}
  </div>
}
