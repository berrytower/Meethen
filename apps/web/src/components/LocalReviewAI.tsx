import { taskLanguage } from '../languages'
import { msg } from '../messages'
import { chinese, uiLanguage } from '../languages'
import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { MessageCircle, Trash2 } from 'lucide-react'
import { ApiError } from '../api'
import { draftsEnabled } from '../draftMode'
import { draftCopy } from '../locales/draftAssistant'
import { useDraftLeave } from '../useDraftLeave'
import { AiMarkdown } from './AiMarkdown'
import { DraftModelPicker, ModelDestination } from './DraftModelPicker'
import { sourceName } from './localReviewApi'
import { approveComparison, askComparison, checkComparison, type ComparisonQuestion, type ComparisonTurn } from './comparisonRequest'
import { draftFailure } from './draftRequest'
import type { LocalView, ReviewScope } from './localReviewApi'
import { useDraftModel } from './useDraftModel'
import { useStateQuery } from './meetingProcessing'
import { preferencesEnabled } from '../preferences'
import { useConversation } from './useConversation'
import { useChat, useQuestions, useTabChats } from './conversationMemory'
import { ConversationUpdate, HeldQuestions, PendingReply } from './ConversationUpdates'
import './comparison-dialogue.css'

type Props = {
  id: string
  view: LocalView
  scope: ReviewScope
  en: boolean
  onSourcesChanged?: (code: 'case_scope_changed' | 'local_sources_changed') => void
}
type Comparisons = Map<string, ComparisonTurn[]>
const tabs = new WeakMap<object, Comparisons>()

export function LocalReviewAI(props: Props) {
  const [open, expand] = useState(false)
  const chats = useTabChats(tabs)
  if (!draftsEnabled() || !props.view.quotes.length) return null
  return <>
    <button type="button" className="wb-secondary" aria-expanded={open} onClick={() => expand(!open)}>
      <MessageCircle size={16} aria-hidden="true"/>
      {open ? (msg(props.en, 'LocalReviewAI.closeAIComparison')) : (msg(props.en, 'LocalReviewAI.compareWithAI'))}
    </button>
    {open && <Dialogue {...props} chats={chats}/>}
  </>
}

function Dialogue({ id, view, scope, en, chats, onSourcesChanged }: Props & { chats: Comparisons }) {
  const language = uiLanguage(en)
  const t = draftCopy[language]
  const [keys, allow] = useState<string[]>([])
  const [carry, continueChat] = useState(true)
  const [busy, wait] = useState<'preview' | 'generate' | 'check'>()
  const [error, report] = useState('')
  const [copied, mark] = useState('')
  const operation = useRef<AbortController | null>(null)
  const selected = view.quotes.filter(q => keys.includes(q.key))
  const meetings = new Set(selected.map(row => row.meeting_id))
  const single = meetings.size === 1 ? selected[0].meeting_id : !selected.length ? id : ''
  const policy = useStateQuery(preferencesEnabled() ? single : '', scope.case_id ?? undefined)
  const choice = useDraftModel(!policy.isLoading, false, { meetingModel: policy.data?.options.model, localOnly:policy.data?.options.local_only, manualClient:true })
  const manifest = useMemo(() => JSON.stringify([
    id, scope.case_id, scope.meeting_ids, scope.first, scope.last, view.digest, view.remote_digest,
    view.visible_meeting_ids, view.quotes,
  ]), [id, scope, view])
  const session = choice.accountId && choice.model ? manifest + JSON.stringify([choice.accountId, choice.model, choice.revision]) : manifest
  // Reopening never grants consent. The reader must check the same excerpts
  // again before any prior turns from this exact comparison become visible.
  const selection = JSON.stringify(selected.map(row => row.key))
  const previous = useRef({ session, selection })
  const key = session + selection
  const [stored, chat] = useChat(chats, key)
  const turns = stored ?? []
  const latest = turns.at(-1)
  const sending = busy === 'preview' || busy === 'generate'
  const questions = useQuestions(chats, key, sending, manifest + selection, choice.accountId)
  const { text: question, composing } = questions
  const { thread, input, sendButton, begin, preview: partial, checking, onScroll, paused, resume, unread, jump } =
    useConversation(sending, latest?.reply, key)
  // Keep prior replies visible. Only include turns approved with the same language settings.
  const target = taskLanguage(language, choice.output ?? choice.settings?.ai.language)
  const compatible = latest?.sent.language === target && latest.sent.output_language === choice.output
  const history = carry && compatible ? turns.slice(-2).filter(({sent}) =>
    sent.language === target && sent.output_language === choice.output).map(({ sent, reply }) => ({
    token: sent.token, question: sent.question, answer: reply.answer, clarification: reply.question, suggestion: reply.suggestion,
  })) : []
  const defaultQuestion = msg(en, 'LocalReviewAI.combineTheSupportedPointsAskAboutA')
  const prompt = question.trim() || (latest ? '' : defaultQuestion)
  const tooLong = [...prompt].length > 500
  const canAsk = choice.ready && !!prompt && !tooLong && !!selected.length
  useDraftLeave(questions.unsent || !!busy, msg(en, 'LocalReviewAI.leaveThisUnfinishedQuestion'))
  useLayoutEffect(() => {
    wait(undefined)
    mark('')
    continueChat(true)
    report('')
    return () => { operation.current?.abort(); operation.current = null }
  }, [session])
  useLayoutEffect(() => {
    if (policy.isLoading) return
    // An account or model change revokes the old selection. Selecting quotes
    // from another meeting may itself change the default model.
    if (previous.current.session !== session && previous.current.selection === selection) allow([])
    previous.current = { session, selection }
  }, [session, selection, policy.isLoading])
  useLayoutEffect(() => allow([]), [manifest])
  function stop() {
    operation.current?.abort()
    operation.current = null
    wait(undefined)
    report(busy === 'generate' ? t.cancelled : '')
  }
  function resetActions() {
    mark('')
    continueChat(true)
    report('')
  }
  async function run(action: 'send' | 'question' | 'answer' | 'suggestion', code?: string) {
    if (operation.current || !choice.ready || !choice.model || composing.current) return
    if (action === 'send' ? !canAsk : !latest) return
    const task = new AbortController()
    const { signal } = task
    operation.current = task
    report('')
    try {
      if (action === 'send') {
        questions.begin(question.trim() ? question : prompt)
        const onPreview = begin(signal)
        wait('preview')
        const { first, last, case_id, meeting_ids } = scope
        const request: ComparisonQuestion = {
          first, last, case_id, meeting_ids, language:target, meeting_id: id,
          digest: view.digest, remote_digest: view.remote_digest, selected: selected.map(row => row.key), model: choice.model,
          allow_notes: selected.some(q => q.kind === 'note'), allow_past: selected.some(q => q.meeting_id !== id),
          question: prompt, history, output_language: choice.output, reasoning: choice.workspace ? choice.effort : undefined,
        }
        const preview = await approveComparison(request, selected, signal)
        if (signal.aborted) return
        if (!choice.matches(preview)) throw new ApiError(409, preview.subscription_error ?? 'subscription_changed')
        wait('generate')
        const turn = await askComparison({ ...request, token: preview.token }, signal, onPreview)
        if (signal.aborted) return
        if (!choice.matches(preview)) throw new ApiError(409, 'subscription_changed')
        chat([...(carry ? turns : []), turn])
        mark('')
        continueChat(true)
        questions.complete()
      } else if (latest) {
        wait('check')
        await checkComparison(latest, signal)
        if (signal.aborted) return
        try {
          await navigator.clipboard.writeText(code ?? latest.reply[action])
          if (signal.aborted) return
          mark(code === undefined ? action : '')
          return true
        } catch { if (!signal.aborted) report(t.manual) }
      }
    } catch (reason) {
      if (signal.aborted) return
      if (onSourcesChanged && reason instanceof ApiError && reason.status === 409 &&
        (reason.message === 'case_scope_changed' || reason.message === 'local_sources_changed')) {
        onSourcesChanged(reason.message)
      } else report(t[draftFailure(reason)])
    } finally {
      if (operation.current === task) { operation.current = null; wait(undefined) }
    }
  }
  function replyButton(action: 'question' | 'answer' | 'suggestion', label: string) {
    return <button type="button" className="wb-text-button" disabled={!!busy || !choice.ready}
      onClick={() => void run(action)}>{copied === action ? (msg(en, 'LocalReviewAI.copied')) : label}</button>
  }
  function replyOptions(turn: ComparisonTurn) {
    return { en, disabled: !!busy || !choice.ready, copyCode: turn === latest ? (code: string) => run('answer', code) : undefined }
  }
  return <div className="comparison-ai" role="region" aria-label={msg(en, 'LocalReviewAI.aIComparison')}>
    <p>{msg(en, 'LocalReviewAI.chooseExcerptsSelectThemAgainToResume')}</p>
    <ul className="local-quotes">
      {view.quotes.map(q => <li key={q.key}><label>
        <input type="checkbox" checked={keys.includes(q.key)} disabled={!!busy || !choice.ready} onChange={e => {
          if (!keys.length && e.target.checked) questions.attachToFirstSelection(session + JSON.stringify([q.key]))
          resetActions()
          allow(e.target.checked ? [...keys, q.key] : keys.filter(k => k !== q.key))
        }}/>
        <span><span className="minutes-note">{sourceName(q, en)}</span><span>{q.text}</span></span>
      </label></li>)}
    </ul>
    {(latest || sending) && <div className="conversation-log" ref={thread} tabIndex={0} onScroll={onScroll}
      role="log" aria-relevant="additions" aria-label={msg(en, 'LocalReviewAI.comparisonConversation')}>
      {(sending ? [...turns, null] : turns).map((turn, i) => <div className="comparison-turn" key={i}>
        <p className="minutes-note" data-sending={turn ? undefined : true}>{msg(en, 'LocalReviewAI.you')} · {turn?.sent.question ?? questions.sent?.trim()}</p>
        {turn ? <>
          <span className="mr-author">AI</span>
          <AiMarkdown {...replyOptions(turn)} answer>{turn.reply.answer}</AiMarkdown>
          <details key={turn.sent.token}>
            <summary>{msg(en, 'LocalReviewAI.checkCitations')} · {turn.reply.citations.length}</summary>
            {selected.filter(row => turn.reply.citations.includes(row.key)).map(row =>
              <blockquote key={row.key}><span className="minutes-note">{sourceName(row, en)}</span>{row.text}</blockquote>)}
          </details>
          {turn.reply.question && <div><strong>{msg(en, 'LocalReviewAI.toClarify')}</strong>
            <AiMarkdown {...replyOptions(turn)}>{turn.reply.question}</AiMarkdown>
          </div>}
          {turn.reply.suggestion && <div><strong>{msg(en, 'LocalReviewAI.suggestedWording')}</strong>
            <AiMarkdown {...replyOptions(turn)}>{turn.reply.suggestion}</AiMarkdown>
          </div>}
          {turn === latest && <div className="minutes-actions">
            {replyButton('answer', msg(en, 'LocalReviewAI.copyAnswer'))}
            {turn.reply.question && replyButton('question', msg(en, 'LocalReviewAI.copyQuestion'))}
            {turn.reply.suggestion && replyButton('suggestion', msg(en, 'LocalReviewAI.copySuggestion'))}
          </div>}
        </> : <PendingReply en={en} preview={partial} checking={checking} waiting={busy === 'generate'}/>}
      </div>)}
    </div>}
    {(latest || sending) && <div className="minutes-actions comparison-history">
      {latest && <>
        <label><input type="checkbox" disabled={!!busy} checked={carry} onChange={e => continueChat(e.target.checked)}/>
          {en ? 'Include recent exchanges and suggestions' : '附上最近 ' + Math.min(2, turns.length) + chinese(' 輪問答與建議', ' 轮问答与建议')}</label>
        <button type="button" className="wb-text-button comparison-clear" disabled={!!busy}
          onClick={() => { chat(undefined); resetActions(); input.current?.focus({ preventScroll: true }) }}
          aria-label={msg(en, 'LocalReviewAI.clearChat')} title={msg(en, 'LocalReviewAI.clearChat')}>
          <Trash2 size={16} aria-hidden="true"/><span>{msg(en, 'LocalReviewAI.clearChat')}</span>
        </button>
      </>}
      {paused && <button type="button" className="wb-text-button" onClick={resume}>{msg(en, 'LocalReviewAI.backToLatest')}</button>}
    </div>}
    {unread && <ConversationUpdate en={en} comparison action={jump}/>}
    <HeldQuestions questions={questions} input={input} en={en}/>
    <label>{sending ? (msg(en, 'LocalReviewAI.nextQuestionWonTSendAutomatically'))
      : latest ? (msg(en, 'LocalReviewAI.askAFollowUp')) : (msg(en, 'LocalReviewAI.questionForAI'))}
      <textarea ref={input} rows={2} value={question} placeholder={sending ? '' : latest ? (msg(en, 'LocalReviewAI.clarifyOrRequestAnEdit')) : defaultQuestion}
        aria-invalid={tooLong} onChange={e => { questions.type(e.target.value); report('') }}
        onCompositionStart={() => { composing.current = true }} onCompositionEnd={() => { composing.current = false }}
        onKeyDown={e => {
          if (busy || e.key !== 'Enter' || e.nativeEvent.isComposing || e.keyCode === 229 || composing.current ||
            e.shiftKey || e.ctrlKey || e.altKey || e.metaKey) return
          e.preventDefault()
          if (!e.repeat) void run('send')
        }}/>
    </label>
    <details className="minutes-note">
      <summary><ModelDestination choice={choice} en={en}/> {msg(en, 'LocalReviewAI.whatWillBeSent')}</summary>
      <p>{msg(en, 'LocalReviewAI.sendsYourQuestionSelectedTextSourceTypes')}</p>
      {choice.workspace && <p>{msg(en, 'AssistantActivity.mayIncludeWritingPreferencesTemplateAndGlossary')}</p>}
    </details>
    {tooLong && <p role="alert">{t.questionLimit}</p>}
    {error && <p role="alert">{error}</p>}
    <div className="minutes-actions">
      <DraftModelPicker choice={choice} disabled={!!busy} thinking/>
      <button type="button" ref={sendButton} className={busy ? 'wb-secondary' : 'wb-primary'}
        disabled={!busy && !canAsk} onClick={() => busy ? stop() : void run('send')}>
        {busy ? (msg(en, 'LocalReviewAI.stop')) : msg(en, 'LocalReviewAI.sendExcerpts', { length: selected.length })}
      </button>
      {busy === 'check' && <span role="status">{msg(en, 'LocalReviewAI.checkingCitationsAndWording')}</span>}
    </div>
  </div>
}
