import { copyKey } from '../languages'
import { useEffect, useId, useRef, type ReactNode } from 'react'
import { X } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { followupCopy } from '../locales/followups'
import '../pages/followups.css'

interface Props {
  title: string
  busy: boolean
  close: () => void
  children: ReactNode
}

export function FollowupDialog({ title, busy, close, children }: Props) {
  useTranslation()
  const heading = useId()
  const dialog = useRef<HTMLDialogElement>(null)
  const c = followupCopy[copyKey()]
  useEffect(() => {
    const element = dialog.current
    const trigger = document.activeElement
    element?.showModal()
    element?.querySelector('h2')?.focus()
    return () => {
      element?.close()
      if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus({ preventScroll: true })
    }
  }, [])
  return <dialog ref={dialog} aria-labelledby={heading} className="wb-upload-dialog followup-dialog"
    onCancel={event => { event.preventDefault(); if (!busy) close() }}>
    <header><h2 id={heading} tabIndex={-1}>{title}</h2>
      <button type="button" className="wb-icon-button" aria-label={c.close} disabled={busy} onClick={close}><X size={18}/></button>
    </header>
    {children}
  </dialog>
}
