import { taskLanguage } from '../languages'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { draftFailure, draftRequest, type Answer, type DraftTurn, type Language, type Mode, type Preview, type Prompt } from './draftRequest'
import { useDraftModel } from './useDraftModel'
import { useStateQuery } from './meetingProcessing'
import { preferencesEnabled } from '../preferences'
import type { LivePreview } from './livePreview'

export type DraftOptions = {
  question: string
  caseId?: string
  meetingIds: string[]
  segmentIds: string[]
  defaultOpen?: boolean
}
type Action = 'preview' | 'generate' | 'follow' | 'copy'
type Review = { preview: Preview; prompt: Prompt }
type History = DraftTurn & { edit?: string; model?: string }
type Failure = ReturnType<typeof draftFailure> | 'manual'

type Notice = 'copied' | 'cancelled'
export type SessionOptions = DraftOptions & { language: Language; onQuestion: (value?: string) => void; preserve: (value: string) => void }

// Each search selection owns its preview, permission and local edits.
export function useDraftRequest({ language, question: initial, preserve, onQuestion,
  defaultOpen = false, caseId, meetingIds, segmentIds }: SessionOptions) {
  const [open, setOpen] = useState(defaultOpen)
  const single = open && preferencesEnabled() && meetingIds.length === 1 ? meetingIds[0] : ''
  const policy = useStateQuery(single, caseId)
  const choice = useDraftModel(open && !policy.isLoading, false, { meetingModel: policy.data?.options.model, localOnly:policy.data?.options.local_only, manualClient:true })
  const [mode, setMode] = useState<Mode>('reply')
  const [question, setQuestion] = useState(initial)
  const [reviewed, setReviewed] = useState<Review>()
  const preview = reviewed?.preview
  const [history, setHistory] = useState<History[]>([])
  const [next, setNext] = useState('')
  const [ids, setIds] = useState<string[]>()
  const [answer, setAnswer] = useState<Answer>()
  const [partialAnswer, show] = useState<LivePreview>()
  const [text, setText] = useState('')
  const [confirm, setConfirm] = useState(false)
  const [busy, setBusy] = useState<Action>()
  const [error, setError] = useState<Failure>()
  const [consumed, setConsumed] = useState(false)
  const [notice, setNotice] = useState<Notice>()
  const pending = useRef<AbortController | null>(null)
  const target = taskLanguage(language, choice.output ?? choice.settings?.ai.language)
  const body: Prompt = { question: question.trim(), mode, case_id: caseId ?? null, meeting_ids: meetingIds,
    segment_ids: segmentIds, language: target, model: choice.ready ? choice.model : choice.external ? choice.selected : undefined,
    output_language: choice.output, reasoning: choice.workspace && choice.ready ? choice.effort : undefined }
  const tooLong = [...body.question].length > 500
  const valid = !!body.question && !tooLong
  const sources = preview?.sources ?? []
  const selected = sources.filter(s => ids?.includes(s.id))
  const size = selected.reduce((n, s) => n + [...s.text].length, 0)
  const over = size > 16000 || selected.length > 12
  const stale = error === 'stale' || error === 'invalid' || error === 'expired' || error === 'accountChanged' || (consumed && !answer)
  const locked = !!busy
  const nextTooLong = [...next.trim()].length > 500
  const canFollow = !locked && !stale && !!answer && choice.ready && !nextTooLong &&
    !!next.trim() && preview?.subscription?.account_id === choice.accountId
  const asking = busy === 'generate' || busy === 'follow'

  const dirty = asking || !!answer || !!next.trim()

  function clear() { setNotice(undefined); setError(undefined); setConfirm(false) }

  function editPrompt() {
    clear()
    setIds(undefined)
    setReviewed(undefined)
    setConsumed(false)
    setAutoPreview(false)
  }

  function cancel() {
    pending.current?.abort()
    pending.current = null
    show(undefined)
    setBusy(undefined)
    if (asking) setNotice('cancelled')
  }

  // Another tab can change the account or model between local review and
  // dispatch. Never send a previous turn to a different login.
  const identity = JSON.stringify([choice.accountId, choice.model])
  const lastIdentity = useRef({ identity, revision: choice.revision, effort: choice.effort, output: choice.output, target })
  useLayoutEffect(() => {
    if (!open) return
    const sameDestination = identity === lastIdentity.current.identity
    const effortChanged = choice.effort !== lastIdentity.current.effort || choice.output !== lastIdentity.current.output || target !== lastIdentity.current.target
    if (sameDestination && choice.revision === lastIdentity.current.revision && !effortChanged) return
    lastIdentity.current = { identity, revision: choice.revision, effort: choice.effort, output: choice.output, target }
    // Copying still checks the original ticket. Only the next
    // outbound turn needs a fresh preview of the current writing preferences.
    if (sameDestination && (answer || busy === 'generate' || busy === 'follow')) return
    if (pending.current) {
      pending.current.abort()
      pending.current = null
      show(undefined)
      setBusy(undefined)
      if (busy === 'preview' && !answer) setAutoPreview(true)
    }
    if (!preview?.subscription) return
    setConfirm(false)
    if (!answer && !stale && choice.workspace && choice.ready && (effortChanged || !choice.matches(preview))) {
      setReviewed(undefined)
      setAutoPreview(true)
    } else if (preview.subscription.account_id !== choice.accountId || !answer && preview.subscription.revision !== choice.revision) {
      if (answer) setError('accountChanged')
      else setReviewed(value => value && { ...value, preview: { ...value.preview, subscription: null } })
    } else if (!answer && !stale && choice.ready && reviewed?.prompt.model !== choice.model) {
      setReviewed(undefined)
      setAutoPreview(true)
    }
  }, [identity, target, choice, preview, answer, busy, open, reviewed, stale])

  async function run(action: Action, code?: string) {
    if (pending.current || !valid) return
    if (action !== 'preview' && (!preview || !selected.length || over || stale)) return
    if (action === 'generate' && (!preview || !choice.matches(preview))) return
    if (action === 'follow' && !canFollow) return
    const controller = new AbortController()
    const { signal } = controller
    pending.current = controller
    clear()
    show(undefined)
    setBusy(action)
    const selectedIds = selected.map(s => s.id)
    try {
      if (action === 'preview') {
        setReviewed(undefined)
        const result = await draftRequest.preview(body, signal)
        if (signal.aborted) return
        if (result.sources.length && result.subscription && !result.token) { setError('invalid'); return }
        setReviewed({ prompt: body, preview: result })
        setConsumed(false)
        // A second preview must not silently re-select passages the user excluded.
        setIds(result.sources.map(s => s.id).filter(ref => !ids || ids.includes(ref)))
        return
      }
      if (!reviewed) return
      if (action === 'generate' || action === 'follow') {
        let request = reviewed
        if (action === 'follow') {
          if (!answer) return
          const prompt = {
            ...body, question: next.trim(), segment_ids: selectedIds,
            previous: { question: reviewed.prompt.question, draft: answer.draft },
          }
          request = await draftRequest.follow(prompt, selected, choice.matches, signal)
          if (signal.aborted) return
        } else {
          // Consent is single-use even if the connection drops before the reply arrives.
          setConsumed(true)
        }
        const approval = { token: request.preview.token, selected: selectedIds }
        const result = await draftRequest.generate(request.prompt, approval, signal, choice.workspace ? show : undefined)
        if (signal.aborted) return
        if (action === 'follow' && answer) {
          setHistory(old => [...old, {
            question: reviewed.prompt.question, draft: answer.draft, model: reviewed.preview.subscription?.model_name || reviewed.preview.subscription?.model,
            edit: text !== answer.draft ? text : undefined,
          }])
          setNext('')
          setReviewed(request)
        }
        setAnswer(result)
        onQuestion()
        setText(result.draft)
      } else if (answer && (code !== undefined || text.trim())) {
        await draftRequest.check(reviewed.prompt, { token: reviewed.preview.token, selected: selectedIds }, signal)
        if (signal.aborted) return
        try {
          await navigator.clipboard.writeText(code ?? text)
          if (signal.aborted) return
          if (code === undefined) setNotice('copied')
          return true
        } catch { if (!signal.aborted) setError('manual') }
      }
    } catch (err) {
      if (signal.aborted) return
      const failure = draftFailure(err)
      setError(failure)
      if (failure === 'accountChanged' || failure === 'modelsUnavailable') {
        choice.reload()
      }
    } finally {
      if (pending.current === controller) { pending.current = null; setBusy(undefined); show(undefined) }
    }
  }

  useLayoutEffect(() => () => { pending.current?.abort(); pending.current = null }, [])
  // Delay only the initial local preview so StrictMode remounts cannot issue it twice.
  const [autoPreview, setAutoPreview] = useState(defaultOpen && !!initial.trim())
  useEffect(() => {
    if (!autoPreview || choice.loading || policy.isLoading) return
    const timer = window.setTimeout(() => {
      setAutoPreview(false)
      void run('preview')
    }, 0)
    return () => window.clearTimeout(timer)
  })

  function toggle() {
    if (open) { setAutoPreview(false); cancel(); setConfirm(false) }
    else if (valid && !preview && !answer) setAutoPreview(true)
    setOpen(!open)
  }

  function restart() {
    if (answer && (text !== answer.draft || next.trim() || history.some(entry => entry.edit)) && !confirm) {
      setConfirm(true)
      return
    }
    setAnswer(undefined)
    setNext('')
    setHistory([])
    preserve('')
    onQuestion()
    clear()
    void run('preview')
  }

  function editAnswer(value: string) {
    setText(value)
    preserve(value === answer?.draft ? '' : value)
    setConfirm(false)
    setNotice(undefined)
    if (!stale) setError(undefined)
  }

  return {
    open, toggle, dirty, question, mode, preview, answer, text, editAnswer, busy, error, notice, confirm,
    choice, partialAnswer: asking ? partialAnswer : undefined, history, next, nextTooLong, canFollow,
    setNext: (value: string) => { setNext(value); onQuestion(value || undefined) },
    follow: () => void run('follow'),
    latestQuestion: reviewed?.prompt.question,
    locked, stale, tooLong, valid, cancel, restart,
    keep: () => setConfirm(false), review: () => setAutoPreview(true), send: () => void run('generate'),
    copy: () => void run('copy'),
    copyCode: (code: string) => run('copy', code),
    editQuestion: (value: string) => { editPrompt(); setQuestion(value); onQuestion(value) },
    editMode: (value: Mode) => { editPrompt(); setMode(value) },
    quotes: {
      sources, selected, ids: ids ?? [], over, language,
      locked: locked || stale,
      choose: (next: string[]) => { clear(); setIds(next) },
    },
  }
}
