import { chinese, taskLanguage } from '../languages'
import { msg } from '../messages'
import { useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import { ArrowUp, Square, X } from 'lucide-react'
import { AiMarkdown } from './AiMarkdown'
import { ActivityLog, ApprovalDetails, TokenUse } from './AssistantActivity'
import { ConversationUpdate, HeldQuestions, PendingReply } from './ConversationUpdates'
import { DraftModelPicker, ModelDestination } from './DraftModelPicker'
import { RevisionDiff } from './RevisionDiff'
import { useAssistantTask } from './useAssistantTask'
import { revealPanelInput } from './useConversation'
import { useDraftModel } from './useDraftModel'
import { useMeetingOptions } from './meetingProcessing'
import { preferencesEnabled } from '../preferences'
import { reminderScope, type Intent, type Task } from './assistantRequest'
import type { Language } from './draftRequest'
import type { MinutesPreview, MinutesSource } from './meetingMinutes'
import type { ReviewBridge } from './MinutesReview'
import './meetingAssistant.css'

export type ChatFocus = { text: string; sources: MinutesSource[]; original: boolean }
type Props = {
  id: string; caseId?: string; language: Language; close: () => void; canEdit: boolean; revision: number
  note?: string | null; editing: boolean; writeNote?: (text: string) => void
  bridge: RefObject<ReviewBridge | null>; extension?: MinutesPreview
  selection?: ChatFocus; unselect: () => void; prepare: RefObject<(() => boolean) | null>; children?: ReactNode
}

export function MeetingAssistant({ id, caseId, language, close, canEdit, revision, note, editing, writeNote, bridge,
  extension, selection, unselect, prepare, children }: Props) {
  const en = language === 'en'
  const [scope, broaden] = useState<{ caseId?: string; all: boolean }>()
  const crossMeeting = scope && scope.caseId === caseId ? scope.all : undefined
  const policy = useMeetingOptions(preferencesEnabled() ? id : '', caseId)
  const choice = useDraftModel(true, false, { model:extension?.subscription?.model, output:extension?.output_language ?? undefined,
    reasoning:extension?.reasoning, meetingModel:crossMeeting ? undefined : policy?.model })
  const blocked = policy?.local_only && choice.option?.remote !== false
  const task = useAssistantTask({ id, caseId, language, choice, bridge, disclosed:!!policy })
  const { active, locked, grant, phase, result, turns, current, questions, conversation, start, stop, fail } = task
  const { thread, input, sendButton, preview, checking, onScroll, paused, resume, unread, jump } = conversation
  const [intent, choose] = useState<Intent>('ask')
  const workspace = crossMeeting ?? (!policy?.model && choice.option?.remote === false)
  const [direct, allowCreation] = useState(false)
  const [notes, includeNotes] = useState(false)
  const [history, includeHistory] = useState(true)
  const [draft, includeDraft] = useState(canEdit && !selection)
  const focus = selection?.text ?? ''
  const longSelection = [...focus].length > 12000
  const [before, snapshot] = useState(note)
  const [showSettings, settings] = useState(false)
  const approval = useRef<HTMLDivElement>(null)
  const pane = useRef<HTMLElement>(null)
  const extended = useRef(false)
  const hasArchive = turns.some(turn => !turn.reset)
  const hasContext = !!turns.length && !turns.at(-1)?.reset
  const question = questions.text.trim()
  const tooLong = [...question].length > 12000
  const attach = canEdit && (draft || intent === 'edit')
  const enabled = !blocked && !locked && choice.ready && task.archive.isSuccess && !task.archive.isFetching
  const canSend = enabled && !!question && !tooLong && !longSelection && (intent !== 'edit' || attach)
  const stopLabel = msg(en, 'MeetingAssistant.stop')
  const modeNames = en
    ? { chat:'Ask about this meeting', extend:'Additional analysis', index:'Update index', index_all:'Rebuild index' }
    : { chat:chinese('詢問這場會議', '询问这场会议'), extend:'延伸分析', index:'更新索引', index_all:'重建整份索引' }

  function send(mode: Task['mode'] = 'chat', meeting = id) {
    const chat = mode === 'chat'
    if (!enabled || (chat && !canSend) || questions.composing.current) return
    const withDraft = chat ? attach : mode === 'extend'
    const content = withDraft ? bridge.current?.content : undefined
    if (withDraft && !content) {
      fail(msg(en, 'MeetingAssistant.finishTheParagraphEditOrReopenThe'))
      return
    }
    snapshot(note)
    allowCreation(false)
    settings(false)
    start({
      meeting_id:meeting, case_id:caseId, model:choice.model, reasoning:choice.effort, language:mode === 'extend' && extension?.language || taskLanguage(language, choice.output ?? choice.settings?.ai.language), output_language:choice.output, mode,
      intent:chat ? intent : 'ask', question:chat ? question : '', focus:chat ? focus : '',
      focus_refs:chat && selection?.sources.length ? selection.sources.map(row => row.id) : undefined,
      scope:mode === 'extend' || (chat && workspace) ? 'workspace' : 'meeting',
      notes:chat && (notes || intent === 'note'), history:chat && history && hasContext,
      draft_revision:content ? bridge.current?.revision : undefined,
      remind:chat && intent === 'reminder', direct_reminder:(chat && intent === 'reminder' && direct) || undefined, draft:content,
    })
  }
  useImperativeHandle(prepare, () => () => {
    // Replacing a selection invalidates the preview. A running request retains its original scope.
    if ((phase && phase !== 'preview') || grant?.decision || questions.composing.current) return false
    if (grant || phase) stop()
    choose('ask')
    includeDraft(false)
    includeNotes(false)
    allowCreation(false)
    settings(false)
    return true
  })
  useLayoutEffect(() => {
    if (extension || !pane.current) return
    if (window.matchMedia?.('(pointer: fine)').matches) input.current?.focus({ preventScroll:true })
    return revealPanelInput(pane.current, pane.current)
  }, [input, extension, selection])
  useEffect(() => {
    if (!extension || extended.current || !enabled || !canEdit) return
    extended.current = true
    if (!choice.matches(extension)) {
      fail(msg(en, 'MeetingAssistant.theMinutesModelChangedReviewTheDestination'))
      return
    }
    send('extend')
  })
  useLayoutEffect(() => {
    if (!grant || document.hidden) return
    if (pane.current) pane.current.scrollTop = 0
    if (document.activeElement === document.body && grant.task.mode !== 'extend')
      approval.current?.focus({ preventScroll:true })
  }, [grant])
  const scopeLabel = [
    workspace ? (caseId ? (msg(en, 'MeetingAssistant.thisCase')) : (msg(en, 'MeetingAssistant.allMeetings'))) : (msg(en, 'MeetingAssistant.thisMeeting')),
    attach && (msg(en, 'MeetingAssistant.draft')),
    (notes || intent === 'note') && (msg(en, 'MeetingAssistant.notes')),
    history && hasContext && (msg(en, 'MeetingAssistant.history')),
    intent === 'reminder' && (msg(en, 'MeetingAssistant.reminders')),
  ].filter(Boolean).join(' · ')
  const context = result?.context ?? grant?.data.context ?? choice.currentModel?.context
  const nearLimit = !!context && (result?.used ?? 0) >= context * .85
  const tools = grant?.data.tools ?? choice.currentModel?.tools
  const noteChanged = editing || before !== note
  const noteText = current?.intent === 'note' && result?.note
  const proposal = current?.intent === 'reminder' && result?.reminder_proposal
  const closing = () => { stop(); close() }
  return <section ref={pane} className="mr-panel meeting-assistant" aria-label={msg(en, 'MeetingAssistant.meetingChat')} id="meeting-assistant"
    onKeyDown={event => {
      if (event.key !== 'Escape' || event.nativeEvent.isComposing || event.keyCode === 229 || questions.composing.current) return
      event.stopPropagation()
      if (grant?.decision) task.proceed('stop')
      else if (active || grant) stop()
      else if (!locked) closing()
    }}>
    <div className="mr-heading">
      <strong>{msg(en, 'MeetingAssistant.privateChat')}</strong>
      {hasContext && <button className="wb-text-button" type="button" disabled={locked} onClick={() => task.reset()}
        title={msg(en, 'MeetingAssistant.startFreshWhileKeepingHistory')}>{msg(en, 'MeetingAssistant.resetContext')}</button>}
      <button className="wb-text-button" type="button" aria-label={msg(en, 'MeetingAssistant.closeChat')} onClick={closing}
        disabled={phase === 'dismiss' || phase === 'reset' || phase === 'reminder'}><X size={18}/></button>
    </div>
    {task.archive.isPending && <p role="status">{msg(en, 'MeetingAssistant.openingHistory')}</p>}
    {task.archive.isError && <p role="alert">{msg(en, 'MeetingAssistant.couldNotOpenHistory')}
      <button type="button" className="wb-text-button" onClick={() => void task.archive.refetch()}>{msg(en, 'MeetingAssistant.retry')}</button></p>}
    {grant && !grant.decision ? null : turns.length > 0 || active || grant?.decision ? <div role="log" className="mr-thread conversation-log"
      ref={thread} tabIndex={0} onScroll={onScroll} aria-label={msg(en, 'MeetingAssistant.privateHistory')} aria-relevant="additions">
      {turns.map((turn,index) => turn.reset
        ? <p key={index} className="assistant-reset">{msg(en, 'MeetingAssistant.newContext')}</p>
        : <div key={index} className="mr-turn">
          <p className="mr-question">{turn.question || modeNames.extend}</p>
          <div className="mr-message">
            <span className="mr-author">AI · <time dateTime={turn.created_at}>{new Date(turn.created_at).toLocaleString(language)}</time></span>
            <AiMarkdown en={en} answer copyCode>{turn.answer}</AiMarkdown>
            <ActivityLog items={turn.activities} en={en}/>
          </div>
        </div>)}
      {(active || grant?.decision) && current && <div className="mr-turn">
        <p className="mr-question" data-sending>{current.question || modeNames[current.mode]}</p>
        <div className="mr-message">
          <ActivityLog items={task.activity} en={en} active={active}/>
          {active && <PendingReply en={en} preview={preview} checking={checking} waiting={phase === 'run'}/>}
        </div>
      </div>}
    </div> : selection ? null : <div className="assistant-empty">
      <p>{msg(en, 'MeetingAssistant.askAboutTheTranscriptOrSavedMinutes')}</p>
      {!grant && <button type="button" className="wb-text-button" onClick={() => {
        questions.type(questions.text || (msg(en, 'MeetingAssistant.whatDidWeDecideAndWhatIs')))
        input.current?.focus()
      }}>{msg(en, 'MeetingAssistant.decisionsAndOpenQuestions')}</button>}
    </div>}
    {!grant && task.stale.length > 0 && <details className="assistant-extra">
      <summary>{msg(en, 'MeetingAssistant.outdatedIndexes')} · {task.stale.length}</summary>
      {task.stale.map(item => <div key={item.id}>
        <strong>{item.title}</strong>
        <div className="mr-actions">
          <button className="wb-text-button" type="button" disabled={!enabled} onClick={() => send('index',item.id)}>{modeNames.index}</button>
          <button className="wb-text-button" type="button" disabled={!enabled} onClick={() => send('index_all',item.id)}>{modeNames.index_all}</button>
          <button className="wb-text-button" type="button" disabled={locked} onClick={() => task.dismiss(item)}>{msg(en, 'MeetingAssistant.skipRevision')}</button>
        </div>
      </div>)}
    </details>}
    {noteText && <details className="assistant-extra" open>
      <summary>{msg(en, 'MeetingAssistant.suggestedNotesUnsaved')}</summary>
      <RevisionDiff language={language} before={before ?? ''} after={noteText}/>
      {noteChanged || !writeNote || noteText.length > 20000
        ? <p>{msg(en, 'MeetingAssistant.copyTheWordingYouNeedYourCurrent')}</p>
        : <button type="button" className="wb-secondary" onClick={() => { writeNote(noteText); close() }}>
          {msg(en, 'MeetingAssistant.reviewInNotesEditor')}</button>}
    </details>}
    {proposal && <div className="assistant-extra">
      <strong>{proposal.revision
        ? (proposal.state === 'cancelled' ? (msg(en, 'MeetingAssistant.cancelReminder'))
          : proposal.state === 'done' ? (msg(en, 'MeetingAssistant.markAsDone')) : (msg(en, 'MeetingAssistant.updateReminder')))
        : (msg(en, 'MeetingAssistant.createReminder'))}</strong>
      <p>{proposal.text} · <time dateTime={proposal.due_at}>{new Date(proposal.due_at).toLocaleString(language)}</time></p>
      <button type="button" className="wb-secondary" disabled={locked} onClick={task.confirmReminder}>
        {msg(en, 'MeetingAssistant.confirmReminder')}</button>
    </div>}
    {result?.reminder && <p role="status">{msg(en, 'MeetingAssistant.privateReminderUpdated')} · {result.reminder.text}
      {' · '}{new Date(result.reminder.due_at).toLocaleString(language)}</p>}
    {task.notice && (grant?.decision
      ? <AiMarkdown en={en} preview>{task.notice}</AiMarkdown>
      : <p role="status">{task.notice}</p>)}
    {task.coverage && <p role="status">{msg(en, 'MeetingAssistant.searchedMeetingsSkipped', { meetings: task.coverage.meetings, excluded: task.coverage.excluded })}</p>}
    {blocked && <p role="alert">{msg(en, 'MeetingAssistant.chooseALocalModel')}</p>}
    {task.error && <p role="alert">{task.error}</p>}
    {grant && !grant.decision && <>
      <div ref={approval} className="assistant-consent" tabIndex={-1}>
        <ApprovalDetails task={grant.task} data={grant.data} en={en}/>
      </div>
      <div className="mr-actions">
        <button type="button" className="wb-primary" onClick={() => task.proceed()}>{msg(en, 'MeetingAssistant.confirmAndSend')}</button>
        <button type="button" className="wb-text-button" onClick={() => {
          stop()
          requestAnimationFrame(() => { if (document.activeElement === document.body) input.current?.focus({ preventScroll:true }) })
        }}>{msg(en, 'MeetingAssistant.goBack')}</button>
      </div>
    </>}
    {grant?.decision && <div className="mr-actions">
      <p>{msg(en, 'MeetingAssistant.theTaskNeedsMoreStepsContinueWith')}</p>
      <button type="button" className="wb-primary" onClick={() => task.proceed('continue')}>{msg(en, 'MeetingAssistant.continue')}</button>
      <button type="button" className="wb-text-button" onClick={() => task.proceed('answer')}>{msg(en, 'MeetingAssistant.answerNow')}</button>
      <button type="button" className="wb-text-button" onClick={() => task.proceed('stop')}>{stopLabel}</button>
    </div>}
    {!grant && <>
      {selection && <div className="assistant-focus">
        <div className="mr-actions">
          <strong>{selection.original ? (msg(en, 'MeetingAssistant.transcript')) : (msg(en, 'MeetingAssistant.minutes'))}</strong>
          <button type="button" className="wb-text-button" disabled={locked} onClick={unselect}>
            {msg(en, 'MeetingAssistant.removeSelection')}</button>
        </div>
        <blockquote className="mr-selection" tabIndex={0}>{focus}</blockquote>
        {longSelection ? <p role="alert">{msg(en, 'MeetingAssistant.selectAShorterExcerptUpTo12')}</p>
          : <p className="minutes-note">{msg(en, 'MeetingAssistant.chatCanAlsoReadThisMeetingS')}</p>}
        {children}
      </div>}
      <div className="mr-options">
        <select className="assistant-intent" aria-label={msg(en, 'MeetingAssistant.task')} value={intent} disabled={locked}
          onChange={event => { allowCreation(false); choose(event.target.value as Intent) }}>
          <option value="ask">{msg(en, 'MeetingAssistant.ask')}</option>
          <option value="edit" disabled={!canEdit}>{msg(en, 'MeetingAssistant.editDraft')}</option>
          <option value="note">{msg(en, 'MeetingAssistant.draftNotes')}</option>
          <option value="reminder">{msg(en, 'MeetingAssistant.privateReminder')}</option>
        </select>
        <details className="mr-context" open={showSettings} onToggle={event => settings(event.currentTarget.open)}>
          <summary>{msg(en, 'MeetingAssistant.scope')} · {scopeLabel}</summary>
          <label><input type="checkbox" disabled={locked} checked={workspace} onChange={event => broaden({ caseId, all:event.target.checked })}/>
            {caseId ? (msg(en, 'MeetingAssistant.searchOtherMeetingsInThisCase'))
              : (msg(en, 'MeetingAssistant.searchAcrossAvailableMeetings'))}</label>
          {canEdit && <label><input type="checkbox" disabled={locked || intent === 'edit'} checked={attach}
            onChange={event => includeDraft(event.target.checked)}/>{msg(en, 'MeetingAssistant.includeOpenMinutesWithUnsavedEdits')}</label>}
          <label><input type="checkbox" disabled={locked || intent === 'note'} checked={notes || intent === 'note'}
            onChange={event => includeNotes(event.target.checked)}/>{msg(en, 'MeetingAssistant.includeSavedNotesInScope')}</label>
          {hasContext && <label><input type="checkbox" disabled={locked} checked={history}
            onChange={event => includeHistory(event.target.checked)}/>{msg(en, 'MeetingAssistant.includeHistorySendRecentExchangesInScope')}</label>}
          <div className="assistant-info">
            {context && !nearLimit && <TokenUse en={en} context={context} used={result?.used}/>}
            {tools != null && <span>{tools ? (msg(en, 'MeetingAssistant.tools')) : (msg(en, 'MeetingAssistant.basicModel'))}</span>}
            <span>{msg(en, 'MeetingAssistant.enterToSendShiftEnterForA')}</span>
          </div>
          <div className="mr-actions">
            {canEdit && <button type="button" disabled={!enabled} className="wb-text-button"
              onClick={() => send('extend')}>{msg(en, 'MeetingAssistant.compareMeetingsUsingThisDraft')}</button>}
            {revision > 0 && <button type="button" disabled={!enabled} className="wb-text-button"
              onClick={() => send('index_all')}>{modeNames.index_all}</button>}
            {hasArchive && <button type="button" disabled={locked} className="wb-text-button"
              onClick={() => task.reset(true)}>{msg(en, 'MeetingAssistant.deleteHistory')}</button>}
          </div>
        </details>
      </div>
      {nearLimit && <p role="status">{msg(en, 'MeetingAssistant.nearContextLimit')} · <TokenUse en={en} context={context} used={result?.used}/></p>}
      {choice.ready && <div className="assistant-info">
        <ModelDestination choice={choice} en={en}/>
        {policy && <span>{msg(en, 'MeetingAssistant.transcriptMinutesAndModelPreferences')}</span>}
      </div>}
      {intent === 'reminder' && <div className="mr-context">
        <p className="minutes-note">{reminderScope(en, workspace, caseId)} {msg(en, 'MeetingAssistant.includeDateTimeAndTimeZone')}</p>
        <label><input type="checkbox" disabled={locked} checked={direct} onChange={e => allowCreation(e.target.checked)}/>
          {msg(en, 'MeetingAssistant.createThisReminderWithoutASecondConfirmation')}</label>
      </div>}
      {intent === 'edit' && <p className="minutes-note">{msg(en, 'MeetingAssistant.editsGoStraightIntoYourDraftSave')}</p>}
      {unread && <ConversationUpdate en={en} action={jump}/>}
      {tooLong && <p role="alert">{msg(en, 'MeetingAssistant.useUpTo12000Characters')}</p>}
      <HeldQuestions questions={questions} input={input} en={en}/>
      <div className="mr-composer">
        <textarea rows={2} aria-label={msg(en, 'MeetingAssistant.askAboutThisMeeting')}
          placeholder={active ? (msg(en, 'MeetingAssistant.draftYourNextQuestion')) : (msg(en, 'MeetingAssistant.askOrDescribeAChange'))}
          value={questions.text} ref={input} readOnly={phase === 'preview'} onChange={event => questions.type(event.target.value)}
          onCompositionStart={() => { questions.composing.current = true }} onCompositionEnd={() => { questions.composing.current = false }}
          onKeyDown={event => {
            if (event.key !== 'Enter' || event.shiftKey || event.ctrlKey || event.altKey || event.metaKey ||
              questions.composing.current || event.nativeEvent.isComposing || event.keyCode === 229 || active) return
            event.preventDefault()
            if (!event.repeat) send()
          }}/>
        <DraftModelPicker choice={choice} disabled={locked} thinking/>
        <button type="button" ref={sendButton} className="wb-primary" disabled={!canSend && !active} onClick={() => active ? stop() : send()}>
          {active ? <><Square size={15} aria-hidden="true"/>{stopLabel}</> : <><ArrowUp size={17} aria-hidden="true"/>{msg(en, 'MeetingAssistant.send')}</>}
        </button>
      </div>
      <div className="mr-chat-foot">
        {paused && <button type="button" className="wb-text-button" onClick={resume}>{msg(en, 'MeetingAssistant.backToLatest')}</button>}
      </div>
    </>}
  </section>
}
