import { msg } from '../messages'
import { useEffect, useRef, useState } from 'react'
import { useMutation, useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { api, request } from '../api'
import { textOnly } from '../textMode'
import { forgetMeetingPlace } from '../readingPlace'
import type { MeetingListItem } from '../types'

export function DeleteMeetingDialog({ meeting, onCancel, onDeleted }: {
  meeting: MeetingListItem
  onCancel: () => void
  onDeleted: (cleanupPending: boolean) => void
}) {
  const { t, i18n } = useTranslation()
  const en = i18n.resolvedLanguage === 'en'
  const voice = useQuery({ queryKey: ['voice-count', meeting.id], enabled: textOnly, retry: false, gcTime: 0,
    queryFn: () => request<{count: number}>(`/meetings/${encodeURIComponent(meeting.id)}/voice-count`) })
  const [remove, setRemove] = useState(false)
  const count = voice.data?.count ?? 0
  const [deleteRelated, setDeleteRelated] = useState(false)
  const dialog = useRef<HTMLDialogElement>(null)
  const cancel = useRef<HTMLButtonElement>(null)
  const deletion = useMutation({
    mutationFn: () => api.deleteMeeting(meeting.id, deleteRelated, count, remove),
    onError: () => {
      setRemove(false)
      if (textOnly) void voice.refetch()
    },
    onSuccess: result => {
      forgetMeetingPlace(meeting.id)
      onDeleted(Boolean(result?.cleanup_pending))
    },
  })
  useEffect(() => {
    const element = dialog.current
    element?.showModal()
    cancel.current?.focus()
    return () => element?.close()
  }, [])
  return <dialog ref={dialog} className="wb-delete-meeting-dialog" aria-labelledby="delete-meeting-title"
    aria-describedby="delete-meeting-details" onCancel={event => {
      event.preventDefault()
      if (!deletion.isPending) onCancel()
    }}>
    <h2 id="delete-meeting-title">{t('workspace.deleteMeetingTitle', { title: meeting.title })}</h2>
    <p id="delete-meeting-details">{t('workspace.deleteMeetingDetails')}</p>
    <label className="wb-delete-related"><input type="checkbox" checked={deleteRelated} disabled={deletion.isPending}
      onChange={event => setDeleteRelated(event.target.checked)}/>{t('workspace.deleteRelated')}</label>
    {count > 0 && <fieldset disabled={deletion.isPending}>
      <legend>{msg(en, 'DeleteMeetingDialog.voiceSamplesFromThisMeeting', { count })}</legend>
      <label className="wb-delete-related"><input type="radio" checked={!remove} onChange={() => setRemove(false)}/>
        {msg(en, 'DeleteMeetingDialog.keepVoiceMemoryWithoutSourceLinks')}</label>
      <label className="wb-delete-related"><input type="radio" checked={remove} onChange={() => setRemove(true)}/>
        {msg(en, 'DeleteMeetingDialog.removeTheseSamplesToo')}</label>
    </fieldset>}
    {voice.isError && <button className="wb-text-button" onClick={() => void voice.refetch()}>{msg(en, 'DeleteMeetingDialog.checkVoiceSamplesAgain')}</button>}
    {deletion.isError && <p role="alert">{t('workspace.deleteMeetingError')}</p>}
    <footer>
      <button type="button" className="wb-secondary" ref={cancel} disabled={deletion.isPending} onClick={onCancel}>{t('workspace.cancel')}</button>
      <button type="button" className="wb-primary wb-permanent-delete" disabled={deletion.isPending || (textOnly && (!voice.data || voice.isFetching))} onClick={() => deletion.mutate()}>
        {t(deletion.isPending ? 'workspace.deletingMeeting' : 'workspace.confirmDeleteMeeting')}
      </button>
    </footer>
  </dialog>
}
