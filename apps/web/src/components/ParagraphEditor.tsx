import { msg } from '../messages'
import { useLayoutEffect, useRef, useState } from 'react'
import { ChevronDown, X } from 'lucide-react'
import { useDraftLeave } from '../useDraftLeave'
import { validText } from './meetingMinutes'
import type { Selection } from './minutesReading'
import { revealPanelInput } from './useConversation'

export type ParagraphState = 'open' | 'dirty' | undefined
type Props = {
  en: boolean
  label: string
  text: string
  target: Selection
  readOnly: boolean
  lock: (state: ParagraphState) => void
  apply: (text: string) => void
  close: () => void
}

export function ParagraphEditor({ en, label, text, target, readOnly, lock, apply, close }: Props) {
  const [replacement, write] = useState(text)
  const root = useRef<HTMLDivElement>(null)
  const editor = useRef<HTMLTextAreaElement>(null)
  const { focus } = target
  const dirty = replacement.trim() !== text.trim()
  const valid = validText(replacement)
  useDraftLeave(dirty, msg(en, 'ParagraphEditor.leaveWithoutApplyingYourParagraphEdit'))
  useLayoutEffect(() => {
    lock(dirty ? 'dirty' : 'open')
    return () => lock(undefined)
  }, [dirty, lock])
  useLayoutEffect(() => {
    const field = editor.current
    const panel = root.current
    if (!field || !panel) return
    field.focus({ preventScroll: true })
    const { focus, editAt } = target
    const at = editAt ?? text.indexOf(focus)
    const precise = editAt !== undefined || at === text.lastIndexOf(focus)
    // Reselect the exact occurrence, unless the reader has already rewritten it.
    if (field.value === text && focus && at >= 0 && precise && text.startsWith(focus, at)) {
      field.setSelectionRange(at, at + focus.length)
    } else field.setSelectionRange(field.selectionEnd, field.selectionEnd)
    panel.scrollTop = 0
    return revealPanelInput(panel, panel)
  }, [target, text])
  return <div className="mr-panel" ref={root} role="region" aria-label={label}
    onKeyDown={event => {
      if (event.key !== 'Escape' || event.nativeEvent.isComposing || event.keyCode === 229) return
      event.stopPropagation()
      close()
    }}>
    <div className="mr-heading">
      <strong>{msg(en, 'ParagraphEditor.editParagraph')} · {label}</strong>
      <button type="button" className="wb-text-button" aria-label={msg(en, 'ParagraphEditor.closeParagraphTools')} onClick={close}><X size={18}/></button>
    </div>
    {focus && (focus.length > 48 || focus.includes('\n')
      ? <details className="mr-quote mr-selection" key={focus}>
          <summary><span>「{focus}」</span><ChevronDown size={16} aria-hidden="true"/></summary>
        </details>
      : <p className="mr-selection">「{focus}」</p>)}
    {readOnly && <p role="alert">{msg(en, 'ParagraphEditor.thisVersionChangedCopyYourTextBefore')}</p>}
    <label>{msg(en, 'ParagraphEditor.newWording')}
      <textarea rows={3} ref={editor} value={replacement} readOnly={readOnly}
        onChange={event => write(event.target.value)} aria-invalid={!valid}/>
    </label>
    <p className="minutes-note">{msg(en, 'ParagraphEditor.onlyThisParagraphChangesItsOriginalCitations')}</p>
    {!valid && <p role="alert">{msg(en, 'ParagraphEditor.use11200Characters')}</p>}
    <div className="mr-actions">
      <button type="button" className="wb-primary" disabled={readOnly || !dirty || !valid} onClick={() => apply(replacement.trim())}>
        {msg(en, 'ParagraphEditor.applyToDraft')}
      </button>
      <button type="button" className="wb-text-button" onClick={close}>{msg(en, 'ParagraphEditor.cancelEdit')}</button>
    </div>
  </div>
}
