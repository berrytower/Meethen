import { useImportProcessing } from './useImportProcessing'
import { useEffect, useRef, useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { ChevronDown, X } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { useNavigate } from 'react-router-dom'
import { request } from '../api'
import { failureMessage } from '../messages'
import { filingPath } from '../caseFolders'
import { ImportFilePicker } from './ImportFilePicker'
import { mediaFileTypes } from './meetingFiles'
import type { FilingCase } from './upload-context'

export function CaptionImportDialog({ onClose, initialFile, initialMedia, filingCase }: { onClose: () => void; initialFile?: File; initialMedia?: File; filingCase?: FilingCase }) {
  const { t, i18n } = useTranslation()
  const navigate = useNavigate()
  const cache = useQueryClient()
  const dialog = useRef<HTMLDialogElement>(null)
  const [title, setTitle] = useState(() => initialFile?.name.replace(/\.[^.]+$/, '') ?? '')
  const [file, setFile] = useState(initialFile)
  const [media, setMedia] = useState(initialMedia)
  const processing = useImportProcessing(!!media, true, [file,media])
  const [invalid, setInvalid] = useState(false)
  const save = useMutation({
    mutationFn: (form: FormData) => request<{ id: string }>('/caption-records', { method: 'POST', headers: processing.headers, body: form }),
    onSuccess: async record => {
      await Promise.all(['meetings', 'transcript-search'].map(key => cache.invalidateQueries({ queryKey: [key] })))
      onClose()
      navigate(filingCase ? filingPath([record.id], filingCase.id) : '/meetings/' + encodeURIComponent(record.id) + '?tab=transcript')
    },
  })
  useEffect(() => {
    const element = dialog.current
    const trigger = document.activeElement
    element?.showModal()
    return () => { element?.close(); if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus() }
  }, [])

  return <dialog ref={dialog} className="wb-upload-dialog caption-dialog" aria-labelledby="caption-import-title" onCancel={event => {
    event.preventDefault()
    if (!save.isPending) onClose()
  }}>
    <header><h2 id="caption-import-title">{t('captions.heading')}</h2><button className="wb-icon-button" type="button" disabled={save.isPending} aria-label={t('captions.close')} onClick={onClose}><X size={20}/></button></header>
    <p className="wb-upload-intro">{t('captions.intro')}</p>
    <form onSubmit={event => {
      event.preventDefault()
      if (!file || save.isPending || !processing.canStart) return
      const form = new FormData(event.currentTarget)
      form.set('captions', file)
      if (media) form.set('media', media)
      for (const [key, value] of [...form.entries()]) {
        if (value instanceof File ? !value.name : !value.trim()) form.delete(key)
      }
      save.mutate(form)
    }}>
      {processing.controls}
      <fieldset disabled={save.isPending} className="wb-upload-fields written-fields">
        <ImportFilePicker label={t('captions.file')} fileName={file?.name} accept=".vtt,.srt" onChoose={([chosen]) => {
          const bad = !/\.(vtt|srt)$/i.test(chosen.name) || !chosen.size || chosen.size > 4 * 1024 * 1024
          setInvalid(bad)
          setFile(bad ? undefined : chosen)
          if (!bad) setTitle(current => current || chosen.name.replace(/\.[^.]+$/, ''))
          save.reset()
        }}/>
        {invalid && <p className="wb-upload-error" role="alert">{t('captions.invalid')}</p>}
        <ImportFilePicker label={t('captions.recording')} fileName={media?.name} accept={mediaFileTypes}
          onChoose={([chosen]) => setMedia(chosen)}/>
        {media && <button type="button" className="wb-text-button" onClick={() => setMedia(undefined)}>
          {t('intake.removeRecording')}
        </button>}
        <label className="wb-title-field">{t('written.title')}<input name="title" maxLength={240} required value={title} onChange={event => setTitle(event.target.value)}/></label>
        <details className="wb-upload-options"><summary>{t('written.optional')}<ChevronDown size={16}/></summary><div className="wb-upload-option-fields">
          <label className="wb-title-field">{t('written.date')}<input name="meeting_date" type="date"/></label>
          <label className="wb-title-field">{t('captions.source')}<input name="source_url" type="url" placeholder="https://" maxLength={2083}/></label>
          <label className="wb-title-field">{t('captions.attribution')}<input name="attribution" maxLength={1000}/></label>
        </div></details>
      </fieldset>
      {save.isError && <p className="wb-upload-error" role="alert">{failureMessage(i18n.resolvedLanguage === 'en', save.error.message, t('captions.error'))}</p>}
      <footer><button className="wb-secondary" type="button" disabled={save.isPending} onClick={onClose}>{t('workspace.cancel')}</button><button className="wb-primary" disabled={save.isPending || !file || !title.trim() || !processing.canStart}>{t(save.isPending ? 'captions.busy' : 'captions.import')}</button></footer>
    </form>
  </dialog>
}
