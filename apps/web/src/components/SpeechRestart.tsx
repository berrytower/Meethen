import { msg } from '../messages'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useModels } from '../preferences'
import { serviceName } from '../serviceName'
import { formatTimestamp } from './mediaTime'
import { RecordingSetup } from './RecordingSetup'
import { speechModelName, timingLabel, type RestartPlan, type SpeechJob } from './speechClient'

export function SpeechRestart({ job, plan, busy, onCancel, onConfirm }: {
  job: SpeechJob; plan: RestartPlan; busy: boolean; onCancel: () => void; onConfirm: (data: FormData) => void
}) {
  const { i18n, t } = useTranslation()
  const en = i18n.resolvedLanguage === 'en'
  const models = useModels({ refreshOnOpen: true })
  const [choice, choose] = useState('')
  const [approval, approve] = useState('')
  const [file, setFile] = useState<File>()
  const submitted = useRef(false)
  const options = (models.data ?? []).filter(m => m.kind === 'speech' && m.available && m.generation && !(plan.local_only && m.remote))
  const selected = options.find(model => model.id === choice)
  const signature = JSON.stringify([plan.revision, job.attempt, job.language, selected])
  useEffect(() => {
    if (approval && (!models.isSuccess || !selected?.remote || approval !== signature)) approve('')
  }, [approval, models.isSuccess, selected?.remote, signature])
  const canStart = !busy && models.isSuccess && !models.isFetching && selected &&
    (!selected.remote || approval === signature) && (!plan.needs_media || !!file?.size)
  const language = { auto: t('workspace.languageAuto'), zh: t('workspace.languageChinese'),
    en: t('workspace.languageEnglish'), ja: t('workspace.languageJapanese') }[job.language] ?? job.language
  const progress = job.elapsed_ms ? formatTimestamp(job.elapsed_ms) : ''
  return <div className="speech-confirm speech-upload">
    <form onSubmit={event => {
      event.preventDefault()
      if (!canStart || !selected || submitted.current) return
      submitted.current = true
      const data = new FormData()
      data.append('revision', plan.revision)
      data.append('confirmed_attempt', String(job.attempt))
      data.append('model_id', selected.id)
      data.append('generation', selected.generation)
      data.append('confirmed', 'true')
      if (selected.remote && approval === signature) data.append('allow_remote', 'true')
      if (plan.needs_media && file) data.append('media', file)
      onConfirm(data)
    }}>
      <h3>{msg(en, 'SpeechRestart.transcribeFromTheStart')} · {job.title}</h3>
      <p>{progress
        ? (msg(en, 'SpeechRestart.confirmingDiscardsTheDraftThroughYourNotes', { progress }))
        : (msg(en, 'SpeechRestart.yourNotesCasesAndTasksStayIn'))}</p>
      <p>{msg(en, 'SpeechRestart.recordingLanguageTranscriptionOnlyNoVocabularyHints', { language })}</p>
      {(job.options?.remote || !job.options) &&
        <p role="alert">{msg(en, 'SpeechRestart.checkThePreviousServiceFirstEarlierRequests')}</p>}
      <fieldset className="wb-upload-fields" disabled={busy}>
        {plan.needs_media && <label>
          {msg(en, 'SpeechRestart.theOriginalIsMissingSelectTheIdentical')}
          <input type="file" required onChange={event => { setFile(event.target.files?.[0]); approve('') }}/>
        </label>}
        {plan.local_only && <p>{msg(en, 'SpeechRestart.onlyLocalModelsAreAllowedForThis')}</p>}
        <label>{msg(en, 'SpeechRestart.transcriptionModel')}
          <select required value={selected?.id ?? ''} disabled={models.isFetching || !models.isSuccess}
            onChange={event => { choose(event.target.value); approve('') }}>
            <option value="" disabled>{msg(en, 'SpeechRestart.chooseAModel')}</option>
            {options.map(model => <option key={model.id} value={model.id}>
              {speechModelName(model)} · {serviceName(model, en)}
            </option>)}
          </select>
        </label>
        {!models.isFetching && (models.isError || !options.length) && <div role="alert">
          <p>{msg(en, 'SpeechRestart.noAvailableSpeechModels')}</p>
          <RecordingSetup en={en}/>
          <button className="wb-text-button" type="button" onClick={() => void models.refetch()}>{msg(en, 'SpeechRestart.refresh')}</button>
        </div>}
        {selected && <p>{timingLabel(selected, en)}</p>}
        {selected?.remote && <>
          <strong>{serviceName(selected, en)} · {speechModelName(selected)}</strong>
          <p>{msg(en, 'SpeechRestart.sendsTheEntireAudioTrackInParts')}</p>
          <label className="speech-check"><input type="checkbox" checked={approval === signature}
            onChange={event => approve(event.target.checked ? signature : '')}/>
            {msg(en, 'SpeechRestart.allowThisRecordingToBeSentTo')}
          </label>
        </>}
      </fieldset>
      <div className="speech-actions">
        <button type="button" className="wb-secondary" disabled={busy} onClick={onCancel}>{msg(en, 'SpeechRestart.cancel')}</button>
        <button type="submit" className="wb-primary" disabled={!canStart}>
          {busy ? (msg(en, 'SpeechRestart.checking')) : selected?.remote ? (msg(en, 'SpeechRestart.confirmAndSendAudio'))
            : (msg(en, 'SpeechRestart.confirmAndTranscribeAgain'))}
        </button>
      </div>
    </form>
  </div>
}
