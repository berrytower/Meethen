import { msg } from '../messages'
import { ArrowUpRight, Search, X } from 'lucide-react'
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { useQuery } from '@tanstack/react-query'
import { Link } from 'react-router-dom'
import { api } from '../api'
import { DeskSearchResults } from './DeskSearchResults'
import '../pages/cases.css'
import './quick-find.css'

export function QuickFindButton({ open, compact }: { open: () => void; compact?: boolean }) {
  const { i18n } = useTranslation()
  const label = msg(i18n.resolvedLanguage === 'en', 'QuickFind.quickFind')
  const shortcut = /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘ K' : 'Ctrl K'
  return <button type="button" className={compact ? 'wb-icon-button quick-icon' : 'quick-open'}
    aria-label={label} aria-haspopup="dialog" aria-keyshortcuts="Control+k Meta+k"
    onMouseDown={event => {
      // Keep the original selection until click captures it. Tab/Enter still returns to this button.
      if (event.button === 0 && document.activeElement !== document.body) event.preventDefault()
    }} onClick={open}>
    <Search size={compact ? 21 : 18} aria-hidden="true"/>{!compact && <>{label}<kbd>{shortcut}</kbd></>}
  </button>
}

function MeetingMatches({ query }: { query: string }) {
  const { t } = useTranslation()
  const library = useQuery({ queryKey: ['meetings'], queryFn: api.meetings, enabled: false })
  if (!library.isSuccess) return null
  const term = query.toLocaleLowerCase()
  const matches = library.data.filter(row => row.title.toLocaleLowerCase().includes(term))
  if (!matches.length) return null
  return <section className="case-section desk-matches quick-meetings">
    <div className="case-section-heading">
      <h2>{t('shell.meetings')}</h2>
      {matches.length > 4 && <Link className="wb-text-button" target="_blank" rel="noopener noreferrer"
        to={'/meetings?' + new URLSearchParams({ q: query })}>{t('desk.moreMeetings')}<ArrowUpRight size={16} aria-hidden="true"/></Link>}
    </div>
    <ul className="case-list">{matches.slice(0, 4).map(row =>
      <li key={row.id}><Link className="case-row" target="_blank" rel="noopener noreferrer"
        to={'/meetings/' + encodeURIComponent(row.id) + (row.minutes_revision ? '?tab=minutes' : '')}>
        <strong>{row.title}</strong><ArrowUpRight size={16} aria-hidden="true"/>
      </Link></li>)}</ul>
  </section>
}

export function QuickFind({ place, close }: { place: { restore: () => void }; close: () => void }) {
  const { t, i18n } = useTranslation()
  const en = i18n.resolvedLanguage === 'en'
  const dialog = useRef<HTMLDialogElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const [value, setValue] = useState('')
  const [composing, setComposing] = useState(false)
  const [query, setQuery] = useState('')
  const term = value.trim()
  useLayoutEffect(() => {
    const node = dialog.current!
    if (node.showModal) node.showModal()
    else node.open = true
    input.current?.focus({ preventScroll: true })
    return () => node.close?.()
  }, [])
  useEffect(() => {
    if (!term || composing) return
    const timer = window.setTimeout(() => setQuery(term), 200)
    return () => clearTimeout(timer)
  }, [term, composing])

  function dismiss() {
    dialog.current?.close?.()
    close()
    place.restore()
  }
  function keys(event: KeyboardEvent<HTMLDialogElement>) {
    if (composing || event.nativeEvent.isComposing || event.keyCode === 229) {
      if (event.key === 'Escape') event.preventDefault()
      return
    }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
      event.preventDefault()
      input.current?.focus()
      return
    }
    if (event.key === 'Escape') {
      event.preventDefault()
      dismiss()
      return
    }
    if (event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return
    const inField = event.target === input.current
    if (inField && event.key === 'Enter') {
      event.preventDefault()
      if (term !== query) setQuery(term)
      else dialog.current?.querySelector<HTMLAnchorElement>('a.case-row')?.click()
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      const links = Array.from(event.currentTarget.querySelectorAll<HTMLAnchorElement>('a.case-row'))
      const index = links.findIndex(link => link === event.target)
      if (!inField && index < 0) return
      event.preventDefault()
      const next = event.key === 'ArrowDown' ? index + 1 : index - 1
      if (next < 0) input.current?.focus()
      else links[next]?.focus()
    }
  }
  return <dialog className="quick-find" ref={dialog} aria-labelledby="quick-title" aria-describedby="quick-hint"
    onCancel={event => { event.preventDefault(); if (!composing) dismiss() }} onKeyDown={keys}>
    <header>
      <h2 id="quick-title">{msg(en, 'QuickFind.quickFind')}</h2>
      <button className="wb-icon-button" type="button" onClick={dismiss} aria-label={msg(en, 'QuickFind.closeQuickFind')}><X size={20}/></button>
    </header>
    <div className="wb-search"><Search size={19} aria-hidden="true"/>
      <input type="search" ref={input} aria-label={t('deskSearch.label')} placeholder={msg(en, 'QuickFind.meetingTitleCaseOrChapter')}
        maxLength={200} autoComplete="off" value={value}
        onCompositionStart={() => setComposing(true)} onCompositionEnd={() => setComposing(false)}
        onChange={event => { setValue(event.target.value); setQuery('') }}/>
    </div>
    <p id="quick-hint">{msg(en, 'QuickFind.resultsOpenInANewTabEsc')}</p>
    {term && term === query && !composing && <div className="quick-results">
      <MeetingMatches query={query}/><DeskSearchResults query={query} newTab/>
    </div>}
  </dialog>
}
