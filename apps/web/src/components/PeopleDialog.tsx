import { msg } from '../messages'
import { useTranslation } from 'react-i18next'
import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link } from 'react-router-dom'
import { caseQuery, mediaUrl, request } from '../api'
import { passagePath } from '../readingPlace'
import { captionTime } from './mediaTime'
import type { VoiceHint } from './useVoiceHints'
import './people.css'

type Person = { name: string; aliases: string[]; id: string; revision: number; remember: boolean }
type Report = { changed: number; samples?: number; warning?: string; overlap?: number }
type Passage = { id: string; text: string; start_ms: number | null; end_ms: number; overlap: boolean; mixed: boolean }
type Preview = {
  hint?: VoiceHint | null
  rows: Passage[]; version: string; person_id: string | null; media: boolean; captions: boolean
  undo: { id: string; speaker: string | null; count: number } | null; voice: boolean; diarization: boolean
}
type History = {
  more: boolean
  passages: { meeting_id: string; id: string; title: string; text: string; spoken: boolean }[]
  samples: { id: string; title: string | null; start_ms: number | null; model: string; dimension: number; preprocessing: string }[]
}
type Props = { en: boolean; close: () => void; mid?: string; anchor?: string; caseId?: string; hints?: Record<string, VoiceHint> }

function write<T>(path: string, data: unknown, method = 'POST') {
  return request<T>(path, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) })
}

function PersonForm({ en, person: initial, done, cancel }: {
  en: boolean; person?: Person; done: (id: string) => void; cancel: () => void
}) {
  const [person] = useState(initial)
  const [name, setName] = useState(person?.name ?? '')
  const [aliases, setAliases] = useState(person?.aliases.join('、') ?? '')
  const [remember, setRemember] = useState(person?.remember ?? false)
  const save = useMutation({
    mutationFn: async () => {
      const data = { name, aliases: aliases.split(/[,，、]/).map(a => a.trim()).filter(Boolean), remember }
      if (!person) return (await write<{ id: string }>('/people', data)).id
      await write('/people/' + person.id, { ...data, revision: person.revision }, 'PATCH')
      return person.id
    },
    onSuccess: done,
  })
  return <form onSubmit={e => { e.preventDefault(); save.mutate() }}>
    <label>{msg(en, 'PeopleDialog.name')}<input type="text" required maxLength={120} value={name} onChange={e => setName(e.target.value)}/></label>
    <label>{msg(en, 'PeopleDialog.aliasesSeparatedByCommas')}<input type="text" value={aliases} onChange={e => setAliases(e.target.value)}/></label>
    {!person?.remember && <label><input type="checkbox" checked={remember} onChange={e => setRemember(e.target.checked)}/>
      {msg(en, 'PeopleDialog.rememberThisVoiceOnThisDevice')}</label>}
    {remember && <p>{msg(en, 'PeopleDialog.whenALocalModelIsAvailableEligible')}</p>}
    {person && <p>{msg(en, 'PeopleDialog.nameChangesApplyAcrossMeetingsAssignmentsStay')}</p>}
    {save.isError && <p role="alert">{msg(en, 'PeopleDialog.couldNotSaveCheckTheNameAnd')}</p>}
    <div className="people-tools">
      <button className="wb-primary" disabled={save.isPending || !name.trim()}>{msg(en, 'PeopleDialog.savePerson')}</button>
      <button className="wb-text-button" type="button" disabled={save.isPending} onClick={cancel}>{msg(en, 'PeopleDialog.cancel')}</button>
    </div>
  </form>
}

function PersonHistory({ person, en, caseId, refresh, close }: Props & { person: Person; refresh: () => void }) {
  const [page, setPage] = useState(0)
  const data = useQuery({
    queryKey: ['people', person.id, caseId, page], gcTime: 0,
    queryFn: () => request<History>(`/people/${person.id}?offset=${page * 100}` + caseQuery(caseId, '&')),
  })
  const forget = useMutation({
    mutationFn: (id: string) => request(`/people/${person.id}/voice?revision=${person.revision}` +
      (id ? '&sample_id=' + encodeURIComponent(id) : ''), { method: 'DELETE' }),
    onSuccess: refresh,
  })
  if (!data.data) return <p>{data.isError ? (msg(en, 'PeopleDialog.couldNotLoadPassages')) : '…'}</p>
  const { samples, passages, more } = data.data
  return <>
    {person.remember && !caseId && <details>
      <summary>{msg(en, 'PeopleDialog.voiceSamples')} · {samples.length}</summary>
      <p>{msg(en, 'PeopleDialog.forgettingRemovesVoiceFeaturesAndStopsNew')}</p>
      <button className="wb-secondary" disabled={forget.isPending} onClick={() => {
        if (window.confirm(msg(en, 'PeopleDialog.forgetAllVoiceSamplesForThisPerson'))) forget.mutate('')
      }}>{msg(en, 'PeopleDialog.forgetVoice')}</button>
      {samples.map(sample => <div className="people-tools" key={sample.id}>
        <span>{sample.title ? sample.title + ' · ' + captionTime(sample.start_ms) : msg(en, 'PeopleDialog.sourceMeetingDeleted')} · {sample.id.slice(0, 6)}</span>
        <small title={sample.model + ' ' + sample.preprocessing}>{sample.model.slice(0, 18)}… · {sample.dimension}</small>
        <button className="wb-text-button" disabled={forget.isPending} onClick={() => {
          if (window.confirm(msg(en, 'PeopleDialog.revokeThisSampleOtherSamplesRemainAnd'))) forget.mutate(sample.id)
        }}>{msg(en, 'PeopleDialog.revoke')}</button>
      </div>)}
      {forget.isError && <p role="alert">{msg(en, 'PeopleDialog.couldNotRevokeReopenAndCheck')}</p>}
    </details>}
    {[true, false].map(spoken => <section key={String(spoken)}>
      <h3>{spoken ? msg(en, 'PeopleDialog.confirmedStatements') : msg(en, 'PeopleDialog.nameOrAliasMentioned')}</h3>
      {passages.filter(p => p.spoken === spoken).map(p => <p key={p.id}>
        <Link to={passagePath(p, caseId)} onClick={close}>{p.title}</Link> · {p.text}
      </p>)}
      {!passages.some(p => p.spoken === spoken) && <p>{msg(en, 'PeopleDialog.noneOnThisPage')}</p>}
    </section>)}
    {(page > 0 || more) && <div className="people-tools">
      <button className="wb-secondary" disabled={!page} onClick={() => setPage(page - 1)}>{msg(en, 'PeopleDialog.previous')}</button>
      {page + 1}
      <button className="wb-secondary" disabled={!more} onClick={() => setPage(page + 1)}>{msg(en, 'PeopleDialog.next')}</button>
    </div>}
  </>
}

function SpeakerPanel({ en, anchor, mid, preview, person, people, select, refresh, caseId, hints }: Props & {
  preview: Preview; person?: Person; people: Person[]; select: (id: string) => void; refresh: () => void
}) {
  const { t } = useTranslation()
  const [selected, choose] = useState(anchor ? [anchor] : [])
  const [timing, confirm] = useState(false)
  const [listen, play] = useState<Passage>()
  const base = '/meetings/' + encodeURIComponent(mid!) + '/speakers'
  const { rows, undo, media, captions } = preview
  const available = media && (!captions || timing)
  const check = useMutation({
    mutationFn: () => write<{ person_id: string | null }>(base + '/suggest?anchor=' + encodeURIComponent(anchor!) +
      '&timing_confirmed=' + timing + caseQuery(caseId, '&'), {}),
  })
  const suggested = people.find(p => p.id === check.data?.person_id && p.remember)
  const hint = anchor && !preview.person_id && (hints ? hints[anchor] : preview.hint)
  const candidate = hint && people.find(p => p.id === hint.person_id && p.remember)
  const action = useMutation({
    mutationFn: (what: 'undo' | 'diarize' | 'assign' | 'accept' | 'unknown') => {
      if (what === 'diarize') return write<Report>(base + '/diarize?timing_confirmed=' + timing + caseQuery(caseId, '&'), {})
      if (what === 'undo') return write<Report>(base + '/undo' + caseQuery(caseId), { change_id: undo!.id, timing_confirmed: timing })
      if (what === 'accept' && candidate && hint) return write<Report>(base + caseQuery(caseId), {
        version: preview.version, ids: [anchor], anchor, person_id: candidate.id, revision: candidate.revision,
        timing_confirmed: timing, hint_token: hint.token,
      })
      if (what === 'unknown') return write<Report>(base + caseQuery(caseId), {
        version: preview.version, ids: [anchor], anchor, person_id: null, revision: null,
      })
      return write<Report>(base + caseQuery(caseId), { version: preview.version, ids: selected, anchor,
        timing_confirmed: timing, person_id: person?.id ?? null, revision: person?.revision ?? null })
    },
    onSuccess: (_, what) => {
      check.reset()
      if (anchor) choose([anchor])
      if (what === 'accept' && candidate) select(candidate.id)
      if (what === 'unknown') select('')
      refresh()
    },
    onError: refresh,
  })
  const pending = action.isPending || check.isPending
  const report = action.data
  return <>
    {media && captions && <label><input type="checkbox" checked={timing} onChange={e => confirm(e.target.checked)}/>
      {msg(en, 'PeopleDialog.iCheckedThatCaptionsMatchThisRecording')}</label>}
    {anchor && <>
      {rows.length > 1 && <div className="people-tools">
        <strong>{msg(en, 'PeopleDialog.sameSpeakerInThisAudioPart')}</strong>
        <button className="wb-text-button" onClick={() => choose(rows.map(r => r.id))}>{msg(en, 'PeopleDialog.selectAll')}</button>
        <button className="wb-text-button" onClick={() => choose([anchor])}>{msg(en, 'PeopleDialog.thisOneOnly')}</button>
      </div>}
      <div className="people-passages">
        {rows.map(r => <div key={r.id}>
          <label><input type="checkbox" checked={selected.includes(r.id)} onChange={e => choose(e.target.checked ?
            [...selected, r.id] : selected.filter(i => i !== r.id))}/>{r.text}</label>
          {(r.overlap || r.mixed) && <small>{msg(en, 'PeopleDialog.multipleVoices')}</small>}
          {media && r.start_ms !== null && <button className="wb-text-button" onClick={() => play(r)}>
            {msg(en, 'PeopleDialog.listen')} {captionTime(r.start_ms)}
          </button>}
        </div>)}
      </div>
      {listen && media && <audio controls autoPlay key={listen.id}
        src={mediaUrl(mid!) + '#t=' + listen.start_ms! / 1000 + ',' + listen.end_ms / 1000}/>}
      {candidate && media && <div className="people-tools">
        <strong>{msg(en, 'PeopleDialog.possibly')}{candidate.name} · {candidate.id.slice(0, 6)}</strong>
        <button className="wb-secondary" disabled={pending} onClick={() => action.mutate('accept')}>
          {msg(en, 'PeopleDialog.confirmThisPassage')}
        </button>
        <button className="wb-text-button" onClick={() => document.getElementById('people-picker')?.focus()}>
          {msg(en, 'PeopleDialog.chooseSomeoneElse')}</button>
        <button className="wb-text-button" disabled={pending} onClick={() => action.mutate('unknown')}>
          {msg(en, 'PeopleDialog.keepUnknown')}</button>
      </div>}
      {!candidate && available && preview.voice && !preview.person_id && <div className="people-tools">
        <button className="wb-text-button" disabled={pending} onClick={() => check.mutate()}>{msg(en, 'PeopleDialog.compareThisVoice')}</button>
        {suggested ? <button className="wb-secondary" onClick={() => { select(suggested.id); choose([anchor]) }}>
          {msg(en, 'PeopleDialog.possibly')}{suggested.name} · {suggested.id.slice(0, 6)}
        </button> : check.data && <span>{msg(en, 'PeopleDialog.noClearMatch')}</span>}
      </div>}
      {(!candidate || person) && <button className="wb-primary" disabled={pending || !selected.length} onClick={() => action.mutate('assign')}>
        {person ? (msg(en, 'PeopleDialog.assignTo')) + person.name : (msg(en, 'PeopleDialog.keepUnknown2'))} · {selected.length}
      </button>}
    </>}
    {!anchor && media && <div className="people-tools">
      <button className="wb-secondary" disabled={!available || !preview.diarization || pending} onClick={() => action.mutate('diarize')}>
        {msg(en, 'PeopleDialog.separateSpeakersLocally')}
      </button>
      <small>pyannote · {preview.diarization ? msg(en, 'PeopleDialog.configured') : msg(en, 'PeopleDialog.notConfigured')}</small>
      <small>{msg(en, 'PeopleDialog.voiceModel')} · {preview.voice ? msg(en, 'PeopleDialog.configured') : msg(en, 'PeopleDialog.notConfigured')}</small>
    </div>}
    {pending && <p role="status">{msg(en, 'PeopleDialog.processing')}</p>}
    {report && <p role="status">{msg(en, 'PeopleDialog.updatedPassages', { changed: report.changed })}
      {report.samples !== undefined && (msg(en, 'PeopleDialog.newSamples', { samples: report.samples }))}
      {report.overlap !== undefined && (msg(en, 'PeopleDialog.overlaps', { overlap: report.overlap }))}
      {report.warning && (msg(en, 'PeopleDialog.samplingUnavailable'))}</p>}
    {(action.isError || check.isError) && <p role="alert">{msg(en, 'PeopleDialog.couldNotCompleteCheckTheModelOr')}</p>}
    {undo && <button className="wb-text-button" disabled={pending} onClick={() => action.mutate('undo')}>
      {msg(en, 'PeopleDialog.undoLastAssignment')} · {undo.speaker ?? t('meeting.unknownSpeaker')} · {undo.count}
    </button>}
  </>
}

export function PeopleDialog(props: Props) {
  const { en, close, mid, anchor, caseId } = props
  const modal = useRef<HTMLDialogElement>(null)
  const cache = useQueryClient()
  const [id, select] = useState<string>()
  const [filter,setFilter] = useState('')
  const [edit, setEdit] = useState<'new' | 'edit'>()
  const directory = useQuery({ queryKey: ['people'], queryFn: () => request<Person[]>('/people'), gcTime: 0 })
  const preview = useQuery({ queryKey: ['speakers', mid, anchor, caseId], enabled: !!mid, gcTime: 0, refetchOnWindowFocus: false,
    queryFn: () => request<Preview>('/meetings/' + encodeURIComponent(mid!) + '/speakers?' +
      new URLSearchParams({ ...(anchor && { anchor }), ...(caseId && { case_id: caseId }) })) })
  const people = directory.data ?? []
  const picked = id ?? preview.data?.person_id ?? ''
  const person = people.find(p => p.id === picked)
  const needle = filter.trim().toLocaleLowerCase()
  const matches = people.filter(p => [p.name, ...p.aliases].some(name => name.toLocaleLowerCase().includes(needle)))
  const options = person && !matches.includes(person) ? [person, ...matches] : matches
  const refresh = () => void cache.invalidateQueries({ predicate: ({ queryKey }) =>
    ['people', 'speakers', 'voice-hints', 'transcript', 'transcript-window', 'meeting', 'meetings', 'workspace-search', 'search'].includes(String(queryKey[0])) ||
    (!!mid && queryKey.includes(mid)) })
  useEffect(() => {
    const dialog = modal.current!
    dialog.showModal()
    return () => dialog.close()
  }, [])
  return createPortal(<dialog className="people-dialog" ref={modal} aria-labelledby="people-title" onCancel={close}>
    <div className="people-tools">
      <h2 id="people-title">{anchor ? msg(en, 'PeopleDialog.assignSpeaker') : msg(en, 'PeopleDialog.people')}</h2>
      <button className="wb-text-button" onClick={close}>{msg(en, 'PeopleDialog.close')}</button>
    </div>
    {directory.isError || preview.isError ? <p role="alert">{msg(en, 'PeopleDialog.couldNotLoadSpeakers')}</p>
      : directory.isPending || (mid && preview.isPending) ? <p>…</p>
      : edit ? <PersonForm en={en} person={edit === 'edit' ? person : undefined} cancel={() => setEdit(undefined)}
          done={key => { select(key); setFilter(''); setEdit(undefined); refresh() }}/>
      : <>
        {!!people.length && <div className="people-tools">
          <input type="search" aria-label={msg(en, 'PeopleDialog.searchPeople')} placeholder={msg(en, 'PeopleDialog.nameOrAlias')}
            value={filter} onChange={e=>setFilter(e.target.value)}/>
          {needle && <small role="status">{msg(en, 'PeopleDialog.matchesChooseBelow', { length: matches.length })}</small>}
        </div>}
        <div className="people-tools">
          <select id="people-picker" aria-label={msg(en, 'PeopleDialog.person')} value={picked} onChange={e => select(e.target.value)}>
            <option value="">{anchor ? msg(en, 'PeopleDialog.unknown') : msg(en, 'PeopleDialog.chooseAPerson')}</option>
            {options.map(p => <option value={p.id} key={p.id}>{[p.name, ...p.aliases, p.id.slice(0, 6)].join(' · ')}</option>)}
          </select>
          <button className="wb-text-button" onClick={() => setEdit('new')}>{msg(en, 'PeopleDialog.addPerson')}</button>
          {person && <button className="wb-text-button" onClick={() => setEdit('edit')}>{msg(en, 'PeopleDialog.editPerson')}</button>}
        </div>
        {preview.data && (!picked || person) && <SpeakerPanel {...props} preview={preview.data} people={people} person={person} select={select} refresh={refresh}/>}
        {person && !anchor && <PersonHistory key={person.id} {...props} person={person} refresh={refresh}/>}
      </>}
  </dialog>, document.body)
}
