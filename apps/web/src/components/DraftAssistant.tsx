import { msg } from '../messages'
import { chinese, uiLanguage } from '../languages'
import { useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ChevronDown, Copy, LoaderCircle } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { draftCopy } from '../locales/draftAssistant'
import { useDraftLeave } from '../useDraftLeave'
import { AiMarkdown } from './AiMarkdown'
import { DraftConsent } from './DraftConsent'
import { DraftModelPicker, ModelDestination } from './DraftModelPicker'
import { DraftCitations, DraftQuotePicker } from './DraftQuotes'
import type { Mode } from './draftRequest'
import { useDraftRequest, type DraftOptions, type SessionOptions } from './useDraftRequest'
import './draft-assistant.css'

type Props = DraftOptions & { scopeLabel: string }

export function DraftAssistant(props: Props) {
  useTranslation()
  const language = uiLanguage()
  // Only the user's question follows a changed selection. Evidence and approval belong to the new session.
  const [pending, remember] = useState<{ caseId?: string; text: string }>()
  const question = pending && pending.caseId === props.caseId ? pending.text : undefined
  const scope = JSON.stringify([props.question, props.caseId, props.meetingIds, props.segmentIds])
  const session = useMemo(() => Symbol(scope), [scope])
  const [lastEdit, keep] = useState<{ session: symbol; caseId?: string; text: string }>()
  const saved = lastEdit && lastEdit.caseId === props.caseId && lastEdit.session !== session ? lastEdit : null
  const [sessionDirty, setSessionDirty] = useState(false)
  useDraftLeave(sessionDirty || !!saved || question !== undefined, msg(language === 'en', 'DraftAssistant.leaveThisDraftUnsentQuestionsSuggestionsAnd'))
  return <>
    {saved && <details className="draft-rescue">
      <summary>{msg(language === 'en', 'DraftAssistant.recoverEditedTextFromThePreviousSelection')}</summary>
      <p>{msg(language === 'en', 'DraftAssistant.textOnlyReviewTheEvidenceAgainBefore')}</p>
      <textarea readOnly rows={4} aria-label={msg(language === 'en', 'DraftAssistant.previousEdit')} value={saved.text}/>
      <button type="button" className="wb-text-button" onClick={() => keep(undefined)}>{msg(language === 'en', 'DraftAssistant.discardPreviousEdit')}</button>
    </details>}
    {props.meetingIds.length > 0 && <DraftSession key={scope} {...props} question={question ?? props.question}
      defaultOpen={props.defaultOpen || question !== undefined}
      onQuestion={text => remember(text === undefined || text === props.question ? undefined : { caseId:props.caseId, text })}
      reportDirty={setSessionDirty} language={language} preserve={text => {
      if (text) keep({ session, caseId: props.caseId, text })
      else keep(old => old?.session === session ? undefined : old)
    }}/>}
  </>
}

function DraftText({ language, original, text, editAnswer, locked, copyCode }: {
  language: SessionOptions['language']; original: string; text: string; editAnswer: (text: string) => void
  locked: boolean; copyCode?: (code: string) => Promise<boolean | void>
}) {
  const [editing, setEditing] = useState(false)
  const en = language === 'en'
  const label = draftCopy[language].draft
  return <div>
    <div className="da-row">
      <strong>{label}</strong>
      <button type="button" className="wb-text-button" disabled={locked} onClick={() => setEditing(!editing)}>
        {editing ? (msg(en, 'DraftAssistant.doneEditing')) : (msg(en, 'DraftAssistant.editDraft'))}
      </button>
    </div>
    {editing ? <textarea className="da-draft" rows={5} aria-label={label} autoFocus disabled={locked} value={text}
      onChange={e => editAnswer(e.target.value)}/>
      : text === original ? <AiMarkdown en={en} copyCode={copyCode} disabled={locked}>{original}</AiMarkdown>
      : <p className="da-text" dir="auto">{text}</p>}
  </div>
}

function DraftSession(props: Props & SessionOptions & { reportDirty: (dirty: boolean) => void }) {
  const { language, scopeLabel, reportDirty } = props
  const { open, toggle, dirty, question, mode, preview, answer, text, editAnswer, busy, error, notice,
    confirm, locked, stale, tooLong, valid, cancel, restart, keep,
    choice, partialAnswer, history, next, setNext, nextTooLong, follow, canFollow, latestQuestion,
    review, send, copy, copyCode, editQuestion, editMode, quotes } = useDraftRequest(props)
  const { selected, sources, over } = quotes
  const c = draftCopy[language]
  const en = language === 'en'
  const id = useId()
  const status = busy === 'preview' ? c.loading : partialAnswer?.checking ? c.checking : busy === 'generate' || busy === 'follow' ? c.waiting : c.checking
  const resultStart = useRef<HTMLParagraphElement>(null)
  const failure = useRef<HTMLParagraphElement>(null)
  const retry = useRef<HTMLButtonElement>(null)
  const confirmation = useRef<HTMLButtonElement>(null)
  const progress = <div className="da-row">
    <span role="status"><LoaderCircle aria-hidden="true" size={16}/>{status}</span>
    <button type="button" className="wb-secondary" onClick={cancel}>{c.cancel}</button>
  </div>

  useLayoutEffect(() => { reportDirty(dirty) }, [dirty, reportDirty])
  useLayoutEffect(() => () => reportDirty(false), [reportDirty])

  // After sending from the bottom of the preview, the new answer may start above the viewport.
  // Do not steal focus or scroll if the user has moved on.
  useLayoutEffect(() => {
    const start = resultStart.current
    if (!answer || !start || document.hidden || document.activeElement !== document.body || !start.getClientRects().length) return
    if (start.closest('.draft-assistant')!.getBoundingClientRect().bottom <= 0 || start.getBoundingClientRect().top > innerHeight) return
    start.focus({ preventScroll: true })
    if (start.getBoundingClientRect().top < 76) start.scrollIntoView({ block: 'start' })
  }, [answer])

  useLayoutEffect(() => {
    if (busy || document.hidden || document.activeElement !== document.body) return
    const next = error ? failure.current : notice === 'cancelled' ? retry.current : null
    if (next && !next.closest('[hidden]')) {
      next.focus({ preventScroll: true })
      next.scrollIntoView?.({ block: 'nearest' })
    }
  }, [error, busy, notice])

  useLayoutEffect(() => {
    const button = confirmation.current
    if (!confirm || !button || document.hidden || button.closest('[hidden]')) return
    button.focus({ preventScroll: true })
    button.scrollIntoView?.({ block: 'nearest' })
  }, [confirm])

  return <section className="draft-assistant" aria-labelledby={id + '-name'}>
    <button className="da-toggle" type="button" aria-expanded={open} aria-controls={id} aria-labelledby={id + '-name'} onClick={toggle}>
      <span className="da-ai" aria-hidden="true">AI</span>
      <span><strong id={id + '-name'}>{c.title[mode]}</strong></span>
      <ChevronDown size={18} aria-hidden="true"/>
    </button>
    <div id={id} hidden={!open}>
      {open && <div className="da-body">
        <p className="da-muted">{scopeLabel}</p>
        {preview?.meetings !== undefined && (preview.excluded || preview.meetings > 1) ? <p role="status">
          {language === 'en' ? `Searched ${preview.meetings} meetings · Skipped ${preview.excluded ?? 0}`
            : chinese(`查閱 ${preview.meetings} 場 · 略過 ${preview.excluded ?? 0} 場`, `查阅 ${preview.meetings} 场 · 略过 ${preview.excluded ?? 0} 场`)}</p> : null}
        {!answer ? <>
          <div className="da-prompt">
            <label>{c.question}<textarea className="da-question" rows={2} value={question} disabled={locked}
              onChange={e => editQuestion(e.target.value)}/></label>
            <label>{c.type}<select value={mode} disabled={locked}
              onChange={e => editMode(e.target.value as Mode)}>
              {(Object.keys(c.mode) as Mode[]).map(key => <option key={key} value={key}>{c.mode[key]}</option>)}
            </select></label>
          </div>
          {tooLong && <p role="alert">{c.questionLimit}</p>}
          {preview && <DraftQuotePicker {...quotes}/>}
        </> : <>
          {history.length > 0 && <details className="da-history">
            <summary>{c.history} ({history.length})</summary>
            {history.map((turn, index) => <div key={index}>
              <p className="da-result da-text" dir="auto">{turn.question}</p>
              <small>{turn.model}</small>
              <AiMarkdown en={en}>{turn.draft}</AiMarkdown>
              {turn.edit && <><small>{c.local}</small><p className="da-text" dir="auto">{turn.edit}</p></>}
            </div>)}
          </details>}
          <p ref={resultStart} className="da-result da-text" tabIndex={-1} dir="auto">{latestQuestion}</p>
          <DraftText key={history.length} language={language} text={text} original={answer.draft}
            editAnswer={editAnswer} locked={locked} copyCode={stale || confirm ? undefined : copyCode}/>
          {answer.follow_up && <div><strong>{c.follow}</strong>
            <AiMarkdown en={en} copyCode={stale || confirm ? undefined : copyCode} disabled={locked}>{answer.follow_up}</AiMarkdown>
          </div>}
          <details className="da-proof" key={preview?.token}>
            <summary>{c.basis} ({answer.claims.length})</summary>
            <DraftCitations caseId={props.caseId} language={language} selected={selected} answer={answer}/>
          </details>
        </>}
        {error && <p className="da-error" ref={failure} tabIndex={-1} role="alert">{c[error]}{error === 'expired' && <> <a href="/system" target="_blank" rel="noreferrer">
          {msg(language === 'en', 'DraftAssistant.manageAccountNewTab')}</a></>}</p>}
        {partialAnswer?.answer && <AiMarkdown en={en} preview>{partialAnswer.answer}</AiMarkdown>}
        {!answer && (!busy || busy==='preview') ?
          <DraftConsent destination={!busy && sources.length && !stale ? preview : undefined} choice={choice}
            ready={!!selected.length && !over} review={review} send={send}>
            {busy ? progress : <button type="button" className="wb-secondary" ref={retry} disabled={!valid}
              onClick={review}>{stale ? c.review : error ? c.retry : c.preview}</button>}
          </DraftConsent> : busy ? progress :
          <div className="da-actions">
            {confirm ? <>
              <button ref={confirmation} type="button" className="wb-secondary" onClick={restart}>{c.discard}</button>
              <button type="button" className="wb-secondary" onClick={keep}>{c.keep}</button>
            </> : <>
              {!stale && <button type="button" className="wb-secondary" disabled={!text.trim()} onClick={copy}>
                <Copy size={16} aria-hidden="true"/>{c.copy}</button>}
              <button type="button" className="wb-text-button" onClick={restart}>
                {stale ? c.review : history.length ? c.restartChat : c.restart}
              </button>
            </>}
          </div>}
        {!busy && notice && <p role="status">{c[notice]}</p>}
        {answer && !confirm && stale && next && <label>{c.ask}
          <textarea rows={2} value={next} onChange={event => setNext(event.target.value)}/>
        </label>}
        {answer && !confirm && !stale && <div className="da-follow">
          <textarea aria-label={c.ask} aria-describedby={id + '-context'} rows={2} value={next}
            disabled={locked} placeholder={c.placeholder} onChange={event => setNext(event.target.value)}
            onKeyDown={event => {
              if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing || event.keyCode === 229) return
              event.preventDefault()
              if (canFollow) follow()
            }}/>
          {nextTooLong && <p role="alert">{c.questionLimit}</p>}
          <details className="da-muted">
            <summary id={id + '-context'}>{c.context(selected.length)}</summary>
            {choice.workspace && <p>{msg(language === 'en', 'AssistantActivity.mayIncludeWritingPreferencesTemplateAndGlossary')}</p>}
            <p className="da-text" dir="auto">{latestQuestion}</p>
            <p className="da-text" dir="auto">{answer.draft}</p>
            {selected.map(row => <blockquote key={row.id} dir="auto">{row.text}</blockquote>)}
          </details>
          {text !== answer.draft && <small>{c.edits}</small>}
          <ModelDestination choice={choice} en={language==='en'}/>
          <div className="da-actions">
            <DraftModelPicker choice={choice} disabled={locked} thinking/>
            <button type="button" className="wb-primary" onClick={follow} disabled={!canFollow}>{c.send}</button>
          </div>
        </div>}
      </div>}
    </div>
  </section>
}
