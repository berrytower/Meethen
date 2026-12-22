import { msg } from '../messages'
import { uiLanguage } from '../languages'
import { useEffect, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Bell, Plus } from 'lucide-react'
import { Link } from 'react-router-dom'
import { ApiError } from '../api'
import { useDraftLeave } from '../useDraftLeave'
import { reminders, type Reminder } from './reminders'
import './privateReminders.css'

function localMinute(time: string) {
  const date = new Date(time)
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0,16)
}

export function PrivateReminders({ en }: { en: boolean }) {
  const client = useQueryClient()
  const list = useQuery({ queryKey:reminders.key, queryFn:({signal}) => reminders.list(signal), retry:false,
    refetchOnWindowFocus:'always', refetchInterval:60_000 })
  const [now, tick] = useState(Date.now)
  const [opened, show] = useState(false)
  const [editor, edit] = useState<Reminder>()
  const [history, expand] = useState(false)
  const [notice, report] = useState('')
  const [when, schedule] = useState('')
  const entries = list.data ?? []
  const pending = entries.filter(entry => entry.state === 'pending')
  const due = pending.filter(entry => Date.parse(entry.due_at) <= now)
  const conflict = editor?.revision && entries.find(entry => entry.id === editor.id)?.revision !== editor.revision
  const change = useMutation({
    mutationFn:(entry: Reminder) => reminders.save(entry),
    onSuccess:async entry => {
      edit(undefined)
      report(entry.state === 'cancelled' ? (msg(en, 'PrivateReminders.reminderCancelled'))
        : entry.state === 'done' ? (msg(en, 'PrivateReminders.markedDone')) : (msg(en, 'PrivateReminders.reminderSaved')))
      await client.invalidateQueries({ queryKey:reminders.key })
    },
    onError:error => {
      if (error instanceof ApiError && error.status === 409) void list.refetch()
    },
  })
  useDraftLeave(!!editor?.text.trim(), msg(en, 'PrivateReminders.leaveWithoutSavingTheReminder'))
  useEffect(() => {
    const update = () => tick(Date.now())
    const timer = window.setInterval(update, 15_000)
    document.addEventListener('visibilitychange', update)
    return () => { window.clearInterval(timer); document.removeEventListener('visibilitychange', update) }
  }, [])
  function begin(entry?: Reminder) {
    change.reset()
    report('')
    show(true)
    const value = entry ?? { id:crypto.randomUUID(), revision:0, state:'pending', text:'', due_at:'', meeting_id:null }
    schedule(value.due_at ? localMinute(value.due_at) : '')
    edit(value)
  }
  const fmt = new Intl.DateTimeFormat(uiLanguage(en), { dateStyle:'medium', timeStyle:'short' })
  const locked = !!editor || change.isPending
  return <section className="private-reminders" aria-label={msg(en, 'PrivateReminders.privateReminders')}>
    <div className="reminder-tools">
      <button type="button" className="wb-text-button" aria-expanded={opened} disabled={!!editor} onClick={() => show(!opened)}>
        <Bell size={17} aria-hidden="true"/>{msg(en, 'PrivateReminders.privateReminders')}{pending.length > 0 && ' · ' + pending.length}
      </button>
      <span role="status">{due.length > 0 && <strong>{msg(en, 'PrivateReminders.due', { length: due.length })}</strong>} {notice}</span>
      <button type="button" className="wb-text-button" disabled={locked} onClick={() => begin()}>
        <Plus size={16} aria-hidden="true"/>{msg(en, 'PrivateReminders.newReminder')}
      </button>
    </div>
    {list.isError && <p role="alert">{msg(en, 'PrivateReminders.couldNotLoadReminders')}
      <button type="button" className="wb-text-button" onClick={() => void list.refetch()}>{msg(en, 'PrivateReminders.retry')}</button></p>}
    {editor && <form onSubmit={event => {
      event.preventDefault()
      if (change.isPending || conflict || !editor.text.trim() || !when) return
      change.mutate({ ...editor, text:editor.text.trim(), due_at:new Date(when).toISOString() })
    }}>
      <label>{msg(en, 'PrivateReminders.reminder')}<input required maxLength={1000} value={editor.text} disabled={change.isPending}
        onChange={event => edit({ ...editor, text:event.target.value })}/></label>
      <label>{msg(en, 'PrivateReminders.localDateAndTime')}<input required type="datetime-local" value={when}
        disabled={change.isPending} onChange={event => schedule(event.target.value)}/></label>
      <button type="submit" className="wb-primary" disabled={!!conflict || change.isPending || !editor.text.trim() || !when}>
        {msg(en, 'PrivateReminders.saveReminder')}</button>
      <button type="button" className="wb-text-button" disabled={change.isPending} onClick={() => { edit(undefined); change.reset() }}>
        {msg(en, 'PrivateReminders.cancel')}</button>
    </form>}
    {!!conflict || change.isError ? <p role="alert">{conflict || (change.error instanceof ApiError && change.error.status === 409)
      ? (msg(en, 'PrivateReminders.thisReminderChangedCopyYourEditsAnd'))
      : (msg(en, 'PrivateReminders.couldNotConfirmTheChangeCheckThe'))}</p> : null}
    {opened && <p className="minutes-note">{msg(en, 'PrivateReminders.oneTimeOnlyDueRemindersAppearHere')}</p>}
    {(opened ? (history ? entries : pending) : due).map(entry => <div className="reminder-row" key={entry.id}>
      <div>
        <time dateTime={entry.due_at}>{fmt.format(new Date(entry.due_at))}</time>
        {entry.meeting_id && <Link to={'/meetings/' + encodeURIComponent(entry.meeting_id)}>{msg(en, 'PrivateReminders.meeting')}</Link>}
        <p>{entry.text}</p>
      </div>
      {entry.state === 'pending' ? <>
        <button type="button" className="wb-text-button" disabled={locked} onClick={() => change.mutate({ ...entry, state:'done' })}>{msg(en, 'PrivateReminders.done')}</button>
        <button type="button" className="wb-text-button" disabled={locked} onClick={() => begin(entry)}>{msg(en, 'PrivateReminders.edit')}</button>
        <button type="button" className="wb-text-button" disabled={locked} onClick={() => change.mutate({ ...entry, state:'cancelled' })}>{msg(en, 'PrivateReminders.cancelReminder')}</button>
      </> : entry.state === 'done' ? (msg(en, 'PrivateReminders.done2')) : (msg(en, 'PrivateReminders.cancelled'))}
    </div>)}
    {opened && entries.length > pending.length && <button type="button" className="wb-text-button" aria-expanded={history}
      onClick={() => expand(!history)}>{history ? (msg(en, 'PrivateReminders.pendingOnly')) : (msg(en, 'PrivateReminders.showCompletedAndCancelled'))}</button>}
  </section>
}
