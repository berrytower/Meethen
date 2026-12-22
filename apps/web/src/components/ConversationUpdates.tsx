import { msg } from '../messages'
import { ArrowDown, X } from 'lucide-react'
import type { RefObject } from 'react'
import { createPortal } from 'react-dom'
import { AiMarkdown } from './AiMarkdown'
import type { useQuestions } from './conversationMemory'

export function PendingReply({ en, preview, checking, waiting }: {
  en: boolean; preview: string; checking?: boolean; waiting: boolean
}) {
  return <>
    <span className="conversation-wait" role="status">
      {(!preview || checking) && <span className="meethen-pulse" aria-hidden="true"/>}
      {checking ? (msg(en, 'ConversationUpdates.checkingCitations'))
        : preview ? (msg(en, 'ConversationUpdates.writingNotVerifiedYet'))
        : waiting ? (msg(en, 'ConversationUpdates.waitingForAReply'))
        : (msg(en, 'ConversationUpdates.checkingSourcesAndAccount'))}
    </span>
    {preview && <AiMarkdown en={en} preview writing={!checking}>{preview}</AiMarkdown>}
  </>
}

export function HeldQuestions({ questions, input, en }: {
  questions: ReturnType<typeof useQuestions>; input: RefObject<HTMLTextAreaElement | null>; en: boolean
}) {
  if (!questions.held.length) return null
  return <div className="conversation-held">
    <span className="minutes-note">{msg(en, 'ConversationUpdates.unansweredSwitchQuestionsWithoutSending')}</span>
    {questions.held.map((question, i) => <div key={i}>
      <button type="button" className="wb-text-button" onClick={() => {
        if (questions.composing.current) return
        questions.take(i)
        input.current?.focus()
      }}>{msg(en, 'ConversationUpdates.restoreQuestion')}{question}</button>
      <button type="button" className="wb-text-button" aria-label={(msg(en, 'ConversationUpdates.removeQuestion')) + question}
        onClick={() => questions.remove(i)}><X size={15} aria-hidden="true"/></button>
    </div>)}
  </div>
}

export function ConversationUpdate({ en, action, edit = false, comparison = false }: {
  en: boolean; action: () => void; edit?: boolean; comparison?: boolean
}) {
  // A transformed or scrollable rail can otherwise clip its own jump action.
  const workbench = document.querySelector('.workbench-app')
  const notice = <div className="conversation-update" role="status" data-comparison={comparison || undefined}>
    <button type="button" className="wb-secondary" onClick={action}>
      <ArrowDown size={16} aria-hidden="true"/>
      {edit ? (msg(en, 'ConversationUpdates.reviewCheckedEdit')) : (msg(en, 'ConversationUpdates.viewNewReply'))}
    </button>
  </div>
  return workbench ? createPortal(notice, workbench) : notice
}
