import { taskLanguage } from '../languages'
import { failureMessage, msg } from '../messages'
import { useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ApiError } from '../api'
import { useDraftLeave } from '../useDraftLeave'
import { draftCopy } from '../locales/draftAssistant'
import { assistant, type Approval, type Decision, type MeetingRef, type Result, type Task, type Turn } from './assistantRequest'
import { draftFailure, type Language } from './draftRequest'
import type { Activity } from './livePreview'
import type { ReviewBridge } from './MinutesReview'
import { reminders } from './reminders'
import { useQuestions, useTabChats } from './conversationMemory'
import { useConversation } from './useConversation'
import type { useDraftModel } from './useDraftModel'

const tabs = new WeakMap<object, Map<string, never>>()
type Grant = { task: Task; data: Approval; version?: object; token: string; decision?: boolean }
type Phase = 'preview' | 'run' | 'reset' | 'dismiss' | 'reminder'
type Props = {
  disclosed: boolean
  onReset: () => void
  id: string; caseId?: string; language: Language; choice: ReturnType<typeof useDraftModel>; bridge: RefObject<ReviewBridge | null>
}

export function useAssistantTask({ id, caseId, language, choice, bridge, disclosed, onReset }: Props) {
  const client = useQueryClient()
  const en = language === 'en'
  const meeting = ['assistant-history', id]
  const key = [...meeting, caseId ?? null]
  const archive = useQuery({ queryKey:key, queryFn:({ signal }) => assistant.history(id,signal,caseId),
    retry:false, gcTime:0, refetchOnWindowFocus:false })
  const [phase, wait] = useState<Phase>()
  const [grant, approve] = useState<Grant>()
  const [current, show] = useState<Task>()
  const [result, receive] = useState<Result>()
  const [stale, update] = useState<MeetingRef[]>([])
  const [activity, log] = useState<Activity[]>([])
  const [notice, report] = useState('')
  const [coverage, setCoverage] = useState<{ meetings: number; excluded: number }>()
  const [error, fail] = useState('')
  const controller = useRef<AbortController | null>(null)
  const scope = JSON.stringify(key)
  const session = choice.accountId && choice.model ? JSON.stringify([scope,choice.accountId,choice.model]) : scope
  const active = phase === 'run' || phase === 'preview'
  const memory = useTabChats(tabs)
  const questions = useQuestions(memory, session, active || !!grant?.decision, scope, choice.accountId)
  const turns = archive.isSuccess ? archive.data.turns : []
  const conversation = useConversation(active, turns.at(-1), session)
  const locked = !!phase || !!grant
  useDraftLeave(questions.unsent || locked, msg(en, 'useAssistantTask.leaveThisUnfinishedRequest'), true)
  useLayoutEffect(() => {
    setCoverage(undefined)
    wait(undefined)
    approve(undefined)
    receive(undefined)
    update([])
    report('')
    fail('')
    return () => {
      controller.current?.abort()
      controller.current = null
    }
  }, [session, choice.ready, choice.revision, choice.effort])
  const target = taskLanguage(language, choice.output ?? choice.settings?.ai.language)
  const previousLanguage = useRef({ target, output: choice.output })
  useLayoutEffect(() => {
    const previous = previousLanguage.current
    previousLanguage.current = { target, output: choice.output }
    if (previous.target === target && previous.output === choice.output) return
    // Revoke a pending preview only. Dispatched tasks and their continuations own a snapshot.
    if (phase === 'preview' || (grant && !grant.decision)) {
      controller.current?.abort()
      controller.current = null
      wait(undefined)
      approve(undefined)
      setCoverage(undefined)
    }
  }, [target, choice.output, grant, phase])
  function stop() {
    controller.current?.abort()
    controller.current = null
    approve(undefined)
    wait(undefined)
    fail('')
    report(phase === 'run' ? draftCopy[language].cancelled : '')
  }
  function refreshOtherScopes() {
    // A case view can reveal only some turns of the same meeting.
    void client.invalidateQueries({ queryKey:meeting, predicate:query => query.queryKey[2] !== key[2] })
  }
  function append(turn: Turn) {
    client.setQueryData<{ turns:Turn[] }>(key, previous => ({ turns:[...(previous?.turns ?? []),turn] }))
    refreshOtherScopes()
  }
  async function run(phase: Phase, operation: (signal: AbortSignal) => Promise<void>) {
    if (controller.current) return
    const task = new AbortController()
    controller.current = task
    wait(phase)
    fail('')
    report('')
    try {
      await operation(task.signal)
    } catch (cause) {
      if (task.signal.aborted) return
      if (cause instanceof ApiError && cause.message.startsWith('client_')) {
        fail(failureMessage(en, cause.message))
        return
      }
      const type = draftFailure(cause)
      fail(type === 'stale' || type === 'accountChanged'
        ? (msg(en, 'useAssistantTask.aSourceModelOrConversationChangedReview'))
        : type === 'limit' || type === 'tooLarge' ? (msg(en, 'useAssistantTask.shortenYourRequestOrReduceItsScope'))
        : draftCopy[language][type])
      if (type === 'stale') void archive.refetch()
    } finally {
      if (controller.current === task) { controller.current = null; wait(undefined) }
    }
  }
  async function generate(grant: Grant, signal: AbortSignal, decision?: Decision, confirmWorkspace?: boolean) {
    const { data, task, token, version } = grant
    if (!choice.matches(data)) throw new ApiError(409, 'subscription_changed')
    if (decision !== 'stop' && version && version !== bridge.current?.version) throw new ApiError(409, 'preview_changed')
    if (task.mode === 'chat' && !decision) questions.begin(task.question)
    wait('run')
    const preview = conversation.begin(signal)
    const value = await assistant.run(token, signal, partial => {
      if (signal.aborted || document.hidden) return
      if (partial.activities) log(partial.activities)
      preview(partial)
    }, decision, confirmWorkspace)
    if (signal.aborted) return
    if (decision === 'stop') { report(draftCopy[language].cancelled); return }
    if (value.continuation) {
      approve({ ...grant, token:value.continuation, decision:true })
      log(value.activities)
      report(value.answer)
      return
    }
    if (task.mode === 'chat') questions.complete()
    if (task.mode === 'chat' || task.mode === 'extend') {
      append({ question:task.question, answer:value.answer, created_at:new Date().toISOString(), activities:value.activities, reset:false })
    } else report(value.answer || (msg(en, 'useAssistantTask.indexUpdated')))
    const indexing = task.mode.startsWith('index')
    update(previous => indexing ? previous.filter(item => item.id !== task.meeting_id)
      : data.sources.filter(item => value.stale.includes(item.id)))
    if (value.reminder) void client.invalidateQueries({ queryKey:reminders.key })
    receive(value)
    if (value.draft && task.draft && task.intent === 'edit') {
      const current = bridge.current
      if (!current || current.version !== version || !current.apply(value.draft)) {
        fail(msg(en, 'useAssistantTask.theDraftChangedTheReplyDidNot'))
      } else {
        report(msg(en, 'useAssistantTask.updatedTheDraftReviewChangesOrUndo'))
      }
    }
  }
  function start(task: Task, searchAndSend = false) {
    if (locked || !choice.ready || questions.composing.current) return
    const version = task.draft ? bridge.current?.version : undefined
    if (task.draft && !version) {
      fail(msg(en, 'useAssistantTask.openACurrentEditableDraftFirst'))
      return
    }
    show(task)
    setCoverage(undefined)
    log([])
    receive(undefined)
    void run('preview', async signal => {
      const data = await assistant.preview(task,signal)
      if (signal.aborted) return
      if (!choice.matches(data)) throw new ApiError(409, 'subscription_changed')
      const next = { task, data, version, token:data.token }
      if (task.scope === 'workspace') setCoverage({ meetings:data.meetings, excluded:data.excluded ?? 0 })
      const verifiedLocal = data.subscription?.remote === false && choice.option?.remote === false
      // Only the explicit cross-meeting send action may confirm this fresh, verified preview.
      if (searchAndSend && choice.delegated && task.mode === 'chat' && task.intent === 'ask' && task.scope === 'workspace') {
        await generate(next, signal, undefined, true)
      } else if (!choice.delegated && (verifiedLocal || (disclosed && task.mode !== 'extend'))) await generate(next, signal)
      else approve(next)
    })
  }
  function proceed(decision?: Decision, confirmWorkspace?: boolean) {
    if (!grant || !!grant.decision !== !!decision || phase) return
    if (choice.delegated && grant.task.scope === 'workspace' && !confirmWorkspace) return
    approve(undefined)
    void run('run', signal => generate(grant, signal, decision, confirmWorkspace))
  }
  function reset(remove = false) {
    const prompt = caseId
      ? (msg(en, 'useAssistantTask.permanentlyDeleteThisMeetingSPrivateHistory'))
      : (msg(en, 'useAssistantTask.permanentlyDeleteThisMeetingSPrivateConversation'))
    if (locked || (remove && !window.confirm(prompt))) return
    void run('reset', async signal => {
      if (remove) await assistant.remove(id,signal,caseId)
      else await assistant.reset(id,signal,caseId)
      if (signal.aborted) return
      onReset()
      receive(undefined)
      if (remove) {
        client.setQueryData(key,{ turns:[] })
        refreshOtherScopes()
        report(caseId ? (msg(en, 'useAssistantTask.deletedHistoryVisibleInThisCase'))
          : (msg(en, 'useAssistantTask.historyDeleted')))
      } else {
        append({ question:'', answer:'', activities:[], created_at:new Date().toISOString(), reset:true })
        report(msg(en, 'useAssistantTask.startedANewContextEarlierMessagesAre'))
      }
    })
  }
  function confirmReminder() {
    const proposal = result?.reminder_proposal
    if (!proposal || locked || current?.intent !== 'reminder') return
    void run('reminder', async signal => {
      const reminder = await reminders.save(proposal, caseId)
      void client.invalidateQueries({ queryKey:reminders.key })
      if (!signal.aborted) receive({ ...result, reminder_proposal:null, reminder })
    })
  }
  function dismiss(ref: MeetingRef) {
    if (locked) return
    void run('dismiss', async signal => {
      await assistant.dismiss(ref, signal, caseId)
      if (!signal.aborted) update(rows => rows.filter(row => row.id !== ref.id))
    })
  }
  return { archive, turns, questions, conversation, active, locked, phase, grant, current, activity, result, stale,
    error, notice, coverage, start, stop, proceed, reset, dismiss, confirmReminder, fail }
}
