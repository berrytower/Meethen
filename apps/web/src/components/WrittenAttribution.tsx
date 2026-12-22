import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { ApiError } from '../api'
import { caseFolders } from '../caseFolders'
import { writtenAttribution } from '../writtenAttribution'
import './written-attribution.css'

function CaseCredits({ meetingId, disabled, onUse }: { meetingId: string; disabled: boolean; onUse: (text: string) => void }) {
  const { t } = useTranslation()
  const [chosenCase, setCase] = useState('')
  const [chosenMeeting, setMeeting] = useState('')
  const related = useQuery({ queryKey: ['related-work', meetingId], queryFn: ({ signal }) => caseFolders.related(meetingId, signal) })
  const cases = related.data ?? []
  const caseId = chosenCase || cases[0]?.id || ''
  const sources = useQuery({
    queryKey: ['case-written-sources', caseId], enabled: Boolean(caseId),
    queryFn: ({ signal }) => caseFolders.writtenSources(caseId, signal),
  })
  const credits = sources.data?.filter(source => source.meeting_id !== meetingId && source.attribution)
  const selected = credits?.find(source => source.meeting_id === chosenMeeting)
  if (related.isError) return <p>{t('written.creditSourceFailure')}</p>
  if (!caseId || (cases.length === 1 && !credits?.length && !sources.isError)) return null
  return <div className="written-credit-copy">
    {cases.length > 1 && <label>{t('written.creditCase')}
      <select value={caseId} disabled={disabled} onChange={event => { setCase(event.target.value); setMeeting('') }}>
        {cases.map(item => <option key={item.id} value={item.id}>{item.title}</option>)}
      </select>
    </label>}
    {sources.isError && <p>{t('written.creditSourceFailure')}</p>}
    {Boolean(credits?.length) && <><label>{t('written.creditDonor')}
      <select value={chosenMeeting} disabled={disabled} onChange={event => setMeeting(event.target.value)}>
        <option value="">{t('written.chooseTemplate')}</option>
        {credits?.map(source => <option key={source.meeting_id} value={source.meeting_id}>{source.title}</option>)}
      </select>
    </label>
    <button type="button" className="wb-secondary" disabled={disabled || !selected} onClick={() => {
      if (selected?.attribution) onUse(selected.attribution)
    }}>{t('written.creditCopy')}</button></>}
  </div>
}

export function WrittenAttribution({ meetingId }: { meetingId: string }) {
  const { t } = useTranslation()
  const client = useQueryClient()
  const key = ['written-attribution', meetingId]
  const [open, setOpen] = useState(false)
  const [edit, setEdit] = useState<{ version: number; text: string } | null>(null)
  const [saved, setSaved] = useState(false)
  const query = useQuery({ queryKey: key, queryFn: ({ signal }) => writtenAttribution.get(meetingId, signal), enabled: open })
  const update = useMutation({
    mutationFn: (draft: NonNullable<typeof edit>) => writtenAttribution.update(meetingId, draft.version, draft.text.trim() || null),
    onSuccess: async state => {
      await client.cancelQueries({ queryKey: key })
      client.setQueryData(key, state)
      setEdit(null)
      setSaved(true)
      // Meeting, transcript, work previews and case import templates can all display this credit.
      void client.invalidateQueries({ predicate: query => query.queryKey[0] !== 'written-attribution' })
    },
    onError: error => { if (error instanceof ApiError && error.status === 409) void query.refetch() },
  })
  const state = query.data
  const conflict = Boolean(edit && state && edit.version !== state.version)
  const conflictedSave = update.error instanceof ApiError && update.error.status === 409
  function replaceDraft(text: string) {
    setEdit(current => current && { ...current, text })
  }
  return <details className="wb-source written-credit" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>{t('written.creditHeading')}</summary>
    {open && <div className="written-credit-content">
      {query.isPending && <p role="status">{t('desk.loading')}</p>}
      {query.isError && <p role="alert">{t('written.creditLoadError')} <button type="button" className="wb-text-button" onClick={() => void query.refetch()}>{t('desk.retry')}</button></p>}
      {state && <>
        {!edit && <><p className="written-credit-text">{state.attribution || t('written.creditEmpty')}</p>
          <button className="wb-secondary" type="button" onClick={() => {
            setEdit({ version: state.version, text: state.attribution ?? '' }); setSaved(false); update.reset()
          }}>{t('written.creditEdit')}</button></>}
        {saved && <p role="status">{t('written.creditSaved')}</p>}
        {(state.version > 0 || edit) && <details>
          <summary>{t('written.creditOriginal')}</summary>
          <p className="written-credit-text">{state.original_attribution || t('written.creditEmpty')}</p>
        </details>}
        {edit && <form onSubmit={event => { event.preventDefault(); if (!conflict && !conflictedSave) update.mutate(edit) }}>
          <label>{t('written.creditField')}
            <textarea rows={7} maxLength={4000} disabled={update.isPending} value={edit.text} onChange={event => replaceDraft(event.target.value)}/>
          </label>
          <p>{t('written.creditScope')}</p>
          <CaseCredits meetingId={meetingId} disabled={update.isPending} onUse={replaceDraft}/>
          {state.original_attribution !== state.attribution && <button type="button" className="wb-text-button" disabled={update.isPending}
            onClick={() => replaceDraft(state.original_attribution ?? '')}>{t('written.creditRestore')}</button>}
          {(conflict || conflictedSave) && <div role="alert"><p>{t('written.creditConflict')}</p>
            <p className="written-credit-text">{state.attribution || t('written.creditEmpty')}</p>
            <button type="button" className="wb-secondary" disabled={!conflict} onClick={() => {
              setEdit({ ...edit, version: state.version }); update.reset()
            }}>{t('written.creditKeepDraft')}</button>
          </div>}
          {update.isError && !conflictedSave && <p role="alert">{t('written.creditSaveError')}</p>}
          <div className="written-credit-actions">
            <button type="button" className="wb-secondary" disabled={update.isPending} onClick={() => { setEdit(null); update.reset() }}>{t('meeting.cancel')}</button>
            <button className="wb-primary" type="submit" disabled={update.isPending || conflict || conflictedSave || edit.text.trim() === (state.attribution ?? '')}>{t('written.creditSave')}</button>
          </div>
        </form>}
      </>}
    </div>}
  </details>
}
