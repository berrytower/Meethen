import { chinese } from '../languages'
import { msg } from '../messages'
import { Fragment, type Ref, useImperativeHandle, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ReadingContext, references, revealItem } from './meetingReading'
import { ReadingOutline } from './ReadingOutline'
import { ArrowDown, Copy, Highlighter, MessageCircle, Pencil, Quote, Redo2, Search, Undo2 } from 'lucide-react'
import { ParagraphEditor, type ParagraphState } from './ParagraphEditor'
import { markings, topics, patch, type Patch, type Selection } from './minutesReading'
import { useDraftLeave } from '../useDraftLeave'
import { useSavedMinutesPlace } from './useReadingPlace'
import { Comparison, RevisionCompare } from './RevisionCompare'
import { RevisionChanges, RetainedChanges } from './RevisionChanges'
import { changedStructure, localChanges, restoreChange, type RevisionSeed } from './minutesRevisions'
import { revisionShortcut, useRevisionHistory } from './useRevisionHistory'
import type { Language } from './draftRequest'
import {
  canSave, groups, headings, includedItems, minutesCredit, minutesText, validText,
  type MinutesContent, type MinutesItem, type MinutesScope, type MinutesSource, type SavedMinutes,
} from './meetingMinutes'

export type ReviewBridge = {
  version: object
  revision: number
  content: MinutesContent
  apply: (content: MinutesContent) => boolean
}

type Props = {
  bridge?: Ref<ReviewBridge | null>
  chat?: (origin: HTMLElement, selected?: string, sources?: MinutesSource[]) => void
  reviseWithAI?: (seed: RevisionSeed) => void
  id: string
  visible: boolean
  pendingEdit: boolean
  lock: (value: ParagraphState) => void
  initial?: Patch
  seed?: RevisionSeed
  latestRevision?: number
  readOnly?: boolean
  rebase?: (result: SavedMinutes, seed: RevisionSeed) => void
  title: string
  language: Language
  scope: MinutesScope
  content: MinutesContent
  locate: (id: string, trigger: HTMLButtonElement) => void
  stale?: boolean
  edited?: boolean
  manual?: boolean
  editSaved?: (initial?: Patch) => void
  saving?: boolean
  save?: (value: MinutesContent) => void
  restart?: () => void
  discard?: () => void
}

function markedText(text: string, tags: string[], search: RegExp | null) {
  const hits = search
    ? [...text.matchAll(search)].map(m => ({ start: m.index, end: m.index + m[0].length, kind: 'match' }))
    : markings(text, tags, true)
  return <>{hits.map(({ start, end, kind }, i) => <Fragment key={start}>
    {text.slice(hits[i - 1]?.end ?? 0, start)}<mark data-kind={kind}>{text.slice(start, end)}</mark>
  </Fragment>)}{text.slice(hits.at(-1)?.end ?? 0)}</>
}

function selectionWithin(element: HTMLElement) {
  const s = window.getSelection()
  return s && !s.isCollapsed && element.contains(s.anchorNode) && element.contains(s.focusNode) ? s.toString().trim() : ''
}

export function MinutesReview({ chat, bridge, reviseWithAI, id, visible, pendingEdit, lock, initial, seed, latestRevision, readOnly, rebase, title, language, scope, content, locate, stale, edited, manual, editSaved, saving, save, restart, discard }: Props) {
  const [editing, edit] = useState(!!manual && !initial && !seed?.assistant)
  const history = useRevisionHistory(content, initial, seed)
  const { draft, omitted, paragraph: undo } = history.current
  const [listing, listChanges] = useState(!!seed?.assistant)
  const [active, select] = useState<Selection>()
  const reading = useContext(ReadingContext)
  const [filter, filterBy] = useState<string>('')
  const [topic, choose] = useState('')
  const [query, search] = useState<string>()
  const term = query?.trim() || ''
  const canInteract = !!(save || editSaved) && !stale && !saving && !rebase && !readOnly
  const canAsk = !!chat && canInteract
  const clearReferences = reading?.clearReferences
  // A floating selection or citation preview holds callbacks for one draft and permission set.
  useLayoutEffect(() => clearReferences, [clearReferences, draft, omitted, canInteract, canAsk, editing, visible])
  useLayoutEffect(() => {
    // While filtering, keep the source panel only if its paragraph is still visible.
    if ((reading?.layer?.kind === 'evidence' && !reading.layer.origin.isConnected) ||
        (reading?.menu && !reading.menu.source && !reading.menu.origin.isConnected)) reading.clearReferences()
  }, [filter, topic, term, reading])
  const matches = (item: MinutesItem) => !editing && (term || topic)
    ? item.text.toLowerCase().includes((term || topic).toLowerCase()) : true
  const literal = term ? new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi') : null
  const searchBox = useRef<HTMLInputElement>(null)
  const [marked, mark] = useState(true)
  const reader = useRef<HTMLDivElement>(null)
  useSavedMinutesPlace(reader, id, visible && !save && !manual && !stale &&
    (latestRevision ?? scope.revision) === scope.revision ? scope.revision : undefined)
  const [confirm, ask] = useState<'save' | 'discard' | 'redo'>()
  const [copied, copiedText] = useState<string>()
  const [fallback, fallbackText] = useState('')
  const editor = useRef<HTMLTextAreaElement>(null)
  const controls = useRef<HTMLDivElement>(null)
  const tags = useMemo(() => topics(draft, language), [draft, language])
  function returnTo(field: keyof MinutesContent, index: number, closing = false) {
    window.requestAnimationFrame(() => {
      const line = reader.current?.querySelector<HTMLElement>('[data-item="' + field + index + '"] .mr-text')
      if (!line) return
      const box = line.getBoundingClientRect()
      if (closing) {
        // The reader may have scrolled on while the editor stayed open.
        const tools = line.closest('.meeting-organize')?.querySelector<HTMLElement>('.meeting-tools')
        const fallback = tools && getComputedStyle(tools).position === 'fixed'
          ? tools.querySelector<HTMLElement>('[aria-controls="meeting-minutes"]')
          : reader.current?.querySelector<HTMLElement>('.mr-links [aria-pressed=true]')
        const target = box.top < innerHeight && box.bottom > 54 ? line : fallback ?? line
        target.focus({ preventScroll: true })
        return
      }
      line.focus({ preventScroll: true })
      if (box.top < 54 || box.bottom > innerHeight) line.scrollIntoView?.({ block: 'nearest' })
    })
  }
  useEffect(() => {
    if (initial) return returnTo(initial.field, initial.index)
    if (!manual || seed?.assistant) return
    editor.current?.focus({ preventScroll: true })
    editor.current?.scrollIntoView?.({ block: 'nearest' })
  }, [manual, initial, seed?.assistant])
  const en = language === 'en'
  const labels = headings[language]
  const publish = reading?.index
  useEffect(() => {
    if (!publish || stale || editing) return
    publish({ items: references(draft, language, omitted), go: key => {
      // A jump and a filter have different jobs. Keep the whole document in
      // view when coming back from a transcript reference.
      filterBy('')
      choose('')
      search(undefined)
      requestAnimationFrame(() => revealItem(reader.current, key))
    } })
    return () => publish(undefined)
  }, [draft, omitted, stale, editing, language, publish])
  const selected = includedItems(draft, omitted)
  const sources = new Map(scope.sources.map(source => [source.id, source]))
  const valid = canSave(selected, scope.sources)
  function dismiss() {
    if (pendingEdit && !window.confirm(msg(en, 'MinutesReview.discardThisParagraphEdit'))) return false
    select(undefined)
    return true
  }
  function toggleFilter(field: string, tag = '', value?: string) {
    if (!dismiss()) return
    filterBy(field)
    choose(tag)
    search(value)
    ask(undefined)
    window.requestAnimationFrame(() => {
      if (value !== undefined) searchBox.current?.focus({ preventScroll: true })
      if (reader.current && reader.current.getBoundingClientRect().top < 0)
        reader.current.scrollIntoView?.({ block: 'start' })
    })
  }
  const statusLabel = marked ? (msg(en, 'MinutesReview.hideHighlights')) : (msg(en, 'MinutesReview.showHighlights'))
  const searchLabel = msg(en, 'MinutesReview.searchMinutes')
  const filtered = !!(filter || topic || term)
  const copyLabel = filtered ? (msg(en, 'MinutesReview.copyVisibleParagraphs')) : (msg(en, 'MinutesReview.copyMinutes'))
  const editLabel = editSaved ? (msg(en, 'MinutesReview.editSavedMinutes')) :
    editing ? (msg(en, 'MinutesReview.finishEditing')) : (msg(en, 'MinutesReview.editDraft'))
  const excerpt = filtered ? new Set([
    ...(!filter && matches(selected.summary) ? [selected.summary] : []),
    ...groups.flatMap(k => !filter || filter === k ? selected[k].filter(matches) : []),
  ]) : undefined
  const matchesCount = excerpt?.size ?? 1 + groups.reduce((count, k) => count + selected[k].length, 0)
  const structural = changedStructure(content, draft)
  const changes = localChanges(content, history.current)
  const retained = seed?.retained ?? []
  const modified = changes.length > 0
  const unsaved = modified || retained.length > 0
  const locked = !!saving || pendingEdit || !!readOnly
  const canAccept = !!save && !locked && !rebase && valid && (!manual || modified)
  useDraftLeave(!!save && unsaved, msg(en, 'MinutesReview.leaveWithoutSavingChangesToTheseMinutes'))
  const { saved, credit, caution, staleNote } = minutesCredit(language, !!edited || modified, scope.revision)
  const status = manual ? (msg(en, 'MinutesReview.editedMinutesNotSaved'))
    : save ? (msg(en, 'MinutesReview.aIDraftNotSaved')) : saved
  const plain = minutesText(title, scope, selected, language, [status, credit, caution, stale && staleNote].filter(Boolean).join(' '), excerpt)

  // Use the actual immutable history entry as a version. A late tool result
  // must never replace a newer hand edit, a different revision or a closed draft.
  useImperativeHandle<ReviewBridge | null, ReviewBridge | null>(bridge, () => !visible || !valid || !canInteract || locked || active ? null : {
    version: history.current, revision: scope.revision, content: selected,
    apply(next) {
      if (!canSave(next, scope.sources) || groups.some(group => next[group].length > selected[group].length)) return false
      const current = { draft: next, omitted: new Set<MinutesItem>() }
      if (!save) {
        if (!reviseWithAI) return false
        reviseWithAI({ current, retained: [], assistant: true })
      } else {
        ask(undefined)
        history.record(current)
        listChanges(true)
      }
      return true
    },
  })

  const copy = async () => {
    try { await navigator.clipboard.writeText(plain); copiedText(plain); fallbackText('') }
    catch { fallbackText(plain) }
  }
  const confirmAction = (action: typeof confirm) => {
    ask(action)
    window.requestAnimationFrame(() => {
      const button = controls.current?.querySelector<HTMLButtonElement>(action ? '[data-confirm]' : '.wb-primary')
      button?.focus({ preventScroll: true })
      button?.scrollIntoView?.({ block: 'nearest' })
    })
  }
  function step(forward: boolean) {
    if (locked || !save) return
    toggleFilter('')
    history.step(forward)
  }
  function reviewSave() {
    if (!canAccept) return
    if (scope.revision) confirmAction('save')
    else save?.(selected)
  }
  function renderItem(field: keyof MinutesContent, item: MinutesItem, index: number) {
    const removed = omitted.has(item)
    const label = labels[field] + (field === 'summary' ? '' : ' ' + (index + 1))
    const opened = active?.field === field && active.index === index
    const interact = canInteract && !editing && !removed
    const itemHistory = scope.item_history?.[field + ':' + index]
    const priorSources = stale || itemHistory ? item.citations.flatMap(id => {
      const source = itemHistory?.[id] ?? scope.history?.[id]
      return source ? [{...source, id}] : []
    }) : []
    const key = field + index
    const ref = { key, label, ids: item.citations }
    const citations = () => scope.sources.filter(row => item.citations.includes(row.id))
    function openEdit(focus = '', editAt?: number) {
      if (!opened && !dismiss()) return
      reading?.close(false)
      reading?.mark(ref)
      ask(undefined)
      select({ field, index, focus, editAt })
    }
    function openChat(origin: HTMLElement, focus: string) {
      if (!chat || !dismiss()) return
      ask(undefined)
      if (focus) chat(origin, focus, citations())
      else chat(origin)
    }
    function activate(origin: HTMLElement, focus = '') {
      if (chat) openChat(origin, focus || item.text)
      else openEdit(focus)
    }
    function view(origin: HTMLElement, focus?: string) {
      if (!reading || stale || removed) return
      const refs = citations()
      const nearby = scope.sources.filter(row => !item.citations.includes(row.id) && refs.some(ref => Math.abs(ref.number - row.number) === 1))
      reading.mark(ref)
      reading.preview({
        kind: 'evidence', label, sentence: item.text, focus, origin, refs, nearby, revision: scope.revision,
        latestRevision, total: scope.total,
        ask: interact && chat ? () => openChat(origin, focus || item.text) : undefined,
        edit: interact ? () => openEdit(focus) : undefined,
      })
    }
    function pick(origin: HTMLElement) {
      const text = selectionWithin(origin)
      const selection = window.getSelection()
      if (!reading || !text || !selection?.rangeCount) return false
      const range = selection.getRangeAt(0)
      const rect = range.getBoundingClientRect?.() ?? origin.getBoundingClientRect()
      // Text can span several highlight marks. DOM ranges and textarea
      // offsets both count UTF-16 code units, including emoji.
      const prefix = range.cloneRange()
      prefix.selectNodeContents(origin)
      prefix.setEnd(range.startContainer, range.startOffset)
      const at = prefix.toString().length + range.toString().indexOf(text)
      reading.pick({ origin, text, rect, ask: interact && chat ? () => openChat(origin, text) : undefined,
        edit: interact ? () => openEdit(text, at) : undefined })
      return true
    }
    const close = () => { if (dismiss()) returnTo(field, index, true) }
    const apply = (text: string) => {
      if (!interact || !opened || !validText(text) || !item.citations.length || !item.citations.every(id => sources.has(id))) return
      const replacement = { field, index, text }
      if (editSaved) return editSaved(replacement)
      ask(undefined)
      history.record({ draft: patch(draft, replacement), omitted, paragraph: { field, index } })
      choose('')
      search(undefined)
      select(undefined)
      returnTo(field, index)
    }
    const update = (text: string) => {
      ask(undefined)
      history.record({ draft: patch(draft, { field, index, text }), omitted }, { field, index })
    }
    if (!matches(item)) return null
    return <li key={index} data-item={key} data-connected={reading?.match?.key === key || undefined} className={removed ? 'minutes-omitted' : undefined}>
      {!removed && (editing ? <textarea aria-label={label} value={item.text} rows={field === 'summary' ? 4 : 2}
        ref={field === 'summary' ? editor : undefined} aria-invalid={!validText(item.text)}
        disabled={saving} readOnly={readOnly} onBlur={history.endTyping} onChange={event => update(event.target.value)}/> : <p className="mr-text"
          role={interact ? 'button' : undefined} tabIndex={interact ? 0 : -1}
          aria-expanded={interact && !chat ? opened : undefined}
          aria-controls={interact && chat ? 'meeting-assistant' : undefined}
          title={!interact ? undefined : chat ? (msg(en, 'MinutesReview.askAboutThisParagraph')) : (msg(en, 'MinutesReview.editParagraph'))}
          onMouseUp={event => { pick(event.currentTarget) }}
          onKeyUp={event => { if (event.key === 'Shift' || event.shiftKey) pick(event.currentTarget) }}
          onClick={e => {
            if (pick(e.currentTarget) || (!window.getSelection()?.isCollapsed && reading)) return
            const tag = e.target instanceof HTMLElement && e.target.tagName === 'MARK' ? e.target : null
            if (reading && !stale && tag && ['number', 'condition', 'detail'].includes(tag.dataset.kind ?? '')) {
              view(e.currentTarget, tag.textContent ?? '')
              return
            }
            if (interact) activate(e.currentTarget, selectionWithin(e.currentTarget) || tag?.textContent || '')
          }}
          onKeyDown={interact ? e => {
            if (e.nativeEvent.isComposing || e.keyCode === 229) return
            if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); activate(e.currentTarget, selectionWithin(e.currentTarget)) }
          } : undefined}>{marked || literal ? markedText(item.text, tags, literal) : item.text}</p>)}
      {interact && chat && field === 'summary' && <button className="wb-text-button mr-trigger" aria-controls="meeting-assistant" type="button"
        onMouseDown={e => e.preventDefault()}
        onClick={e => openChat(e.currentTarget, selectionWithin(e.currentTarget.previousElementSibling as HTMLElement))}>
        <MessageCircle size={16} aria-hidden="true"/>{msg(en, 'MinutesReview.askAboutThisMeeting')}
        <span className="sr-only">{' · ' + label}</span>
      </button>}
      {interact && (chat || field === 'summary') && <button className="wb-text-button mr-edit-here" type="button" aria-expanded={opened}
        onClick={() => opened ? close() : openEdit()}>
        <Pencil size={16} aria-hidden="true"/>{opened ? (msg(en, 'MinutesReview.close')) : (msg(en, 'MinutesReview.editParagraph'))}
        <span className="sr-only">{' · ' + label}</span>
      </button>}
      {interact && undo?.field === field && undo.index === index && <button type="button"
        className="wb-text-button" disabled={pendingEdit} onClick={() => {
          step(false)
          returnTo(field, index)
        }}><Undo2 size={16} aria-hidden="true"/>{msg(en, 'MinutesReview.undoParagraphEdit')}</button>}
      {!removed && editing && !validText(item.text) && <p role="alert">{msg(en, 'MinutesReview.enter11200Characters')}</p>}
      {removed && <span>{msg(en, 'MinutesReview.removed', { label })}</span>}
      {!removed && !editing && scope.protected?.includes(field + ':' + index) &&
        <p className="minutes-note">{msg(en, 'MinutesReview.theSourceChangedOrStillNeedsReview')}</p>}
      {!removed && !!priorSources.length && <details>
        <summary>{priorSources.some(s => s.current !== s.original) ? msg(en, 'MinutesReview.compareChangedSources') : msg(en, 'MinutesReview.viewOriginalPassages')}</summary>
        {priorSources.map(s => <blockquote key={s.id}>
          <p>{s.original}</p>
          {s.original !== s.current && <p>{msg(en, 'MinutesReview.now')}{s.current}</p>}
          <button type="button" className="wb-text-button" onClick={e => locate(s.id, e.currentTarget)}>
            {msg(en, 'MinutesReview.goToPassage', { number: s.number })}
          </button>
        </blockquote>)}
      </details>}
      {!removed && !stale && <details className={field !== 'summary' && !editing ? 'mr-references' : undefined}>
        <summary title={msg(en, 'MinutesReview.viewSource')} aria-expanded={reading ? reading.layer?.kind === 'evidence' && reading.match?.key === key : undefined}
          onClick={reading ? event => {
            event.preventDefault()
            if (reading.layer?.kind === 'evidence' && reading.match?.key === key) reading.close()
            else view(event.currentTarget)
          } : undefined}><Quote size={16} aria-hidden="true"/>{msg(en, 'MinutesReview.viewSource')}<span className="sr-only">{' · ' + label}</span></summary>
        <div className="mr-quotes">{item.citations.map(id => {
          const source = sources.get(id)
          return source ? <blockquote key={id}>
            <p>{source.text}</p>
            <button className="wb-text-button" type="button" onClick={event => locate(id, event.currentTarget)}
              aria-label={msg(en, 'MinutesReview.goToPassage', { number: source.number })}>
              {msg(en, 'MinutesReview.no', { number: source.number })}
            </button>
          </blockquote> : <p key={id}>{msg(en, 'MinutesReview.sourceUnavailable')}</p>
        })}</div>
      </details>}
      {reading && !removed && !stale && !editing && (field === 'actions' || field === 'decisions') &&
        <button className="reading-verify" type="button" onClick={event => view(event.currentTarget)}>
          {field === 'actions' ? (msg(en, 'MinutesReview.checkOwnerAndDueDate')) : (msg(en, 'MinutesReview.checkApprovalAndScope'))}
        </button>}
      {(interact || pendingEdit) && opened && <ParagraphEditor readOnly={!interact} target={active}
        en={en} label={label} text={item.text} lock={lock} apply={apply} close={close}/>}
      {field !== 'summary' && (editing || removed) && <button className="wb-text-button" type="button" disabled={locked}
        aria-label={(removed ? (msg(en, 'MinutesReview.restore')) : (msg(en, 'MinutesReview.remove'))) + label}
        onClick={() => {
          ask(undefined)
          const next = new Set(omitted)
          if (removed) next.delete(item)
          else next.add(item)
          history.record({ draft, omitted: next })
        }}>{removed && <Undo2 size={16}/>}
        {removed ? (msg(en, 'MinutesReview.restore2')) : (msg(en, 'MinutesReview.remove2'))}
      </button>}
    </li>
  }

  return <div className="minutes-review" ref={reader} onKeyDown={event => {
    if (!save || !visible || locked) return
    const shortcut = revisionShortcut(event)
    if (!shortcut || !(shortcut === 'redo' ? history.canRedo : history.canUndo)) return
    event.preventDefault()
    step(shortcut === 'redo')
  }}>
    {visible && ((!save && (latestRevision ?? scope.revision) > 1) || rebase) &&
      <RevisionCompare key={JSON.stringify([id, scope.revision])} id={id} language={language} latestRevision={latestRevision ?? scope.revision}
        base={{ scope, content, stale }} disabled={locked}
        conflict={rebase && { local: history.current, rebase: (result, next) => rebase(result, {
          ...next, retained: [...retained, ...next.retained],
        }) }}/>}
    {!!retained.length && <RetainedChanges language={language} changes={retained}/>}
    {readOnly && <p role="alert">{msg(en, 'MinutesReview.thisMeetingIsNowReadOnlyCopy')}</p>}
    <div className="mr-toolbar">
      {!editing && <>
        <button type="button" title={searchLabel} aria-label={searchLabel} aria-expanded={query !== undefined}
          onClick={() => toggleFilter('', '', query === undefined ? '' : undefined)}>
          <Search size={18}/><span>{msg(en, 'MinutesReview.search')}</span>
        </button>
        <button type="button" title={statusLabel} aria-label={statusLabel} aria-pressed={marked} onClick={() => mark(!marked)}>
          <Highlighter size={18}/><span>{msg(en, 'MinutesReview.highlights')}</span>
        </button>
      </>}
      {(save || editSaved) && <button className="mr-edit" type="button" title={editLabel} aria-label={editLabel}
        disabled={locked} aria-pressed={save ? editing : undefined} onClick={() => {
          if (editSaved) return editSaved()
          toggleFilter('')
          edit(!editing)
          if (!editing) window.requestAnimationFrame(() => editor.current?.focus())
        }}><Pencil size={17}/>{editing ? (msg(en, 'MinutesReview.done')) : (msg(en, 'MinutesReview.edit'))}</button>}
      <button type="button" title={copyLabel} aria-label={copyLabel} disabled={!matchesCount} onClick={() => void copy()}>
        <Copy size={17}/>{filtered ? (msg(en, 'MinutesReview.filtered')) : <span>{msg(en, 'MinutesReview.copy')}</span>}
      </button>
      {copied === plain && <span role="status">
        {filtered ? (msg(en, 'MinutesReview.copiedVisibleParagraphsOnly')) : (msg(en, 'MinutesReview.copied'))}
      </span>}
      {save && (history.canUndo || history.canRedo) && <>
        <button type="button" aria-label={msg(en, 'MinutesReview.undoLastChange')} title="Ctrl+Z" aria-keyshortcuts="Control+Z"
          disabled={locked || !history.canUndo} onClick={() => step(false)}>
          <Undo2 size={17} aria-hidden="true"/><span>{msg(en, 'MinutesReview.undo')}</span>
        </button>
        <button type="button" aria-label={msg(en, 'MinutesReview.redoChange')} title="Ctrl+Y / Ctrl+Shift+Z" aria-keyshortcuts="Control+Y Control+Shift+Z"
          disabled={locked || !history.canRedo} onClick={() => step(true)}>
          <Redo2 size={17} aria-hidden="true"/><span>{msg(en, 'MinutesReview.redo')}</span>
        </button>
        {modified && <button type="button" aria-expanded={listing} onClick={() => listChanges(!listing)}>
          {msg(en, 'MinutesReview.changes')} · {changes.length}
        </button>}
      </>}
      {save && <button className="mr-jump" type="button" onClick={() => {
        controls.current?.focus({ preventScroll: true })
        controls.current?.scrollIntoView?.({ block: 'center' })
      }}><ArrowDown size={17}/>{msg(en, 'MinutesReview.goToSave')}</button>}
    </div>
    {listing && modified && structural && <section className="revision-list" aria-label={msg(en, 'MinutesReview.changesInThisDraft')}>
      <p className="minutes-note">{msg(en, 'MinutesReview.theOrderOrCitationsChangedUndoRestores')}</p>
      <Comparison positional language={language} left={{ scope, content }} right={{ scope, content: selected, local: true }}/>
    </section>}
    {listing && modified && !structural && <RevisionChanges changes={changes} language={language} disabled={locked}
      canSave={canAccept} save={() => confirmAction('save')} restore={change => {
        if (locked) return
        toggleFilter('')
        history.record(restoreChange(history.current, change))
      }}/>}
    {!editing && <div className="mr-links" role="group" aria-label={msg(en, 'MinutesReview.filterSections')}>
      <button type="button" aria-pressed={!filter && !topic && !term} onClick={() => toggleFilter('')}>{msg(en, 'MinutesReview.all')}</button>
      {groups.map(k => !!selected[k].length && <button key={k} type="button" aria-pressed={filter === k}
        onClick={() => toggleFilter(filter === k ? '' : k)}>{labels[k]}<span>{selected[k].length}</span></button>)}
      {visible && !filtered && (matchesCount >= 5 || plain.length >= 500) &&
        <ReadingOutline reader={reader} language={language} sections={['summary', ...groups.filter(key => selected[key].length)]}/>}
    </div>}
    {query !== undefined && <div className="mr-search">
      <input ref={searchBox} type="search" maxLength={120} placeholder={searchLabel} aria-label={searchLabel}
        value={query} onChange={e => { if (dismiss()) { search(e.target.value); ask(undefined) } }}
        onKeyDown={e => {
          if (e.key === 'Escape' && !e.nativeEvent.isComposing && e.keyCode !== 229) {
            e.preventDefault()
            toggleFilter('')
            reader.current?.querySelector<HTMLButtonElement>('.mr-toolbar button')?.focus()
          }
        }}/>
      <span role="status">{en ? matchesCount + ' paragraphs' : matchesCount ? matchesCount + ' 段符合' : chinese('沒有符合的段落', '没有符合的段落')}</span>
    </div>}
    {fallback === plain && <label>{msg(en, 'MinutesReview.copyManually')}<textarea readOnly rows={4} value={plain} onFocus={e => e.target.select()}/></label>}
    {stale && <p role="alert">{Object.keys(scope.history ?? {}).length ? msg(en, 'MinutesReview.theSourceHasChangedExpandACitation') : staleNote}</p>}
    {!filter && matches(draft.summary) && <section className="minutes-group" data-reading-section="summary">
      <h3 tabIndex={-1}>{labels.summary}</h3><ul>{renderItem('summary', draft.summary, 0)}</ul>
    </section>}
    {!editing && !filter && !term && tags.length > 0 && <div className="mr-tags" role="group" aria-label={msg(en, 'MinutesReview.filterTopics')}>
      {tags.map(tag => <button type="button" key={tag} aria-pressed={topic === tag}
        onClick={() => toggleFilter('', topic === tag ? '' : tag)}>#{tag}</button>)}
    </div>}
    {groups.map(field => {
      const list = draft[field]
      if (filter && filter !== field || !list.some(matches)) return null
      return list.length ? <section key={field} className="minutes-group" data-reading-section={field}>
        <h3 tabIndex={-1}>{labels[field]}</h3>
        <ul>{list.map((item, i) => renderItem(field, item, i))}</ul>
      </section> : null
    })}
    {!save && <p className="minutes-note">{msg(en, 'MinutesReview.sharedMinutes')}{credit}</p>}
    {!save && restart && <button className="wb-secondary" type="button" disabled={pendingEdit} onClick={restart}>{msg(en, 'MinutesReview.organizeAgain')}</button>}
    {save && <div className="minutes-actions minutes-final" ref={controls} tabIndex={-1} role="group" aria-label={msg(en, 'MinutesReview.saveMinutes')}>
      {confirm ? <>
        <p>{confirm === 'save'
          ? (en ? 'Save as shared revision ' + (scope.revision + 1) + '? Earlier revisions will still be available.'
            : chinese('儲存為本場共用的第 ', '保存为本场共用的第 ') + (scope.revision + 1) + chinese(' 版？可回看舊版。', ' 版？可回看旧版。'))
          : (msg(en, 'MinutesReview.discardThisDraftAndAnyEdits'))}</p>
        {!!retained.length && <p>{msg(en, 'MinutesReview.localEditsYouDidNotReapplyWill')}</p>}
        <button className="wb-primary" type="button" data-confirm disabled={saving || pendingEdit ||
          (confirm === 'save' && !canAccept) || (confirm === 'redo' && readOnly)}
          onClick={() => { ask(undefined); if (confirm === 'save') save(selected); else if (confirm === 'redo') restart?.(); else discard?.() }}>
          {confirm === 'save' ? (msg(en, 'MinutesReview.confirmNewRevision')) : (msg(en, 'MinutesReview.confirmDiscard'))}
        </button>
        <button className="wb-text-button" type="button" onClick={() => confirmAction(undefined)}>{msg(en, 'MinutesReview.cancel')}</button>
      </> : <>
        <span>{msg(en, 'MinutesReview.sharedWithThisMeeting')}</span>
        <button className="wb-primary" type="button" disabled={!canAccept} onClick={reviewSave}>
          {saving ? (msg(en, 'MinutesReview.saving')) : filtered ? (msg(en, 'MinutesReview.saveAllSections')) : manual ? (msg(en, 'MinutesReview.saveNewRevision')) : (msg(en, 'MinutesReview.acceptAndSave'))}
        </button>
        {restart && <button className="wb-secondary" type="button" disabled={locked}
          onClick={() => unsaved ? confirmAction('redo') : restart()}>{msg(en, 'MinutesReview.organizeAgain')}</button>}
        <button className="wb-text-button" type="button" disabled={saving || pendingEdit}
          onClick={() => unsaved ? confirmAction('discard') : discard?.()}>{manual ? (msg(en, 'MinutesReview.cancelEdits')) : (msg(en, 'MinutesReview.discardDraft'))}</button>
      </>}
    </div>}
  </div>
}
