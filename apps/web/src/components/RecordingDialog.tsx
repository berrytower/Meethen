import { ScriptChoice } from '../TranscriptScript'
import { scriptFor, type TranscriptScript } from '../preferences'
import { msg } from '../messages'
import { useImportProcessing } from './useImportProcessing'
import { useRecordingPreview } from './useBatchPreview'
import { useEffect, useRef, useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useNavigate } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { AudioLines, X } from 'lucide-react'
import { ApiError } from '../api'
import { filingPath } from '../caseFolders'
import { preferencesEnabled, recordingVoice, runtimeCommand, useModels, usePreferences } from '../preferences'
import { serviceName } from '../serviceName'
import { availableFirst, unavailable as modelStatus } from '../modelStatus'
import { RecordingSetup } from './RecordingSetup'
import { findRecording, recordingUpload, speechModelName, timingLabel, useSpeech } from './speechClient'
import type { FilingCase } from './upload-context'
import { useDraftLeave } from '../useDraftLeave'
import './speech.css'

function uncertainResult(error: unknown) {
  return !(error instanceof ApiError) || !error.status || error.status === 408 || error.status >= 500
}

export function RecordingDialog({ file, filingCase, onClose, chooseFile, pairCaptions }: {
  file: File; filingCase?: FilingCase; onClose: () => void; chooseFile: () => void; pairCaptions?: () => void
}) {
  const processing = useImportProcessing(true, true, [file])
  const en = useTranslation().i18n.resolvedLanguage === 'en'
  const dialog = useRef<HTMLDialogElement>(null)
  const navigate = useNavigate()
  const client = useQueryClient()
  const { status } = useSpeech(true)
  const [tuning,tune]=useState(false)
  const [name, rename] = useState(() => file.name.replace(/\.[^.]+$/, '').slice(0, 240))
  const [progress, setProgress] = useState<number>()
  const catalog = preferencesEnabled()
  const prefs = usePreferences()
  const models = useModels({ refreshOnOpen: true })
  const [spoken, choose] = useState<string>()
  const [voice, select] = useState<string>()
  const [names, setNames] = useState<string[]>([])
  const [diarize, setDiarize] = useState(false)
  const [approval, approve] = useState('')
  const [script, setScript] = useState<TranscriptScript>()
  const transcriptScript = script ?? scriptFor(prefs.data)
  const language = spoken ?? prefs.data?.spoken ?? 'auto'
  const modelsList = models.data ?? []
  const selectedId = voice ?? recordingVoice(modelsList, prefs.data?.voice ?? '')
  const options = modelsList.filter(item => item.kind === 'speech').sort(availableFirst)
  const selected = options.find(item => item.id === selectedId)
  const available = selected?.available && !!selected.id && !!selected.generation
  const terms = prefs.data?.glossary.map(term => term.name) ?? []
  const hints = selected?.capabilities.includes('glossary')
  const glossary = hints ? terms.filter(term => names.includes(term)) : []
  const speakers = !!selected?.capabilities.includes('speakers') && diarize
  const remote = selected?.remote
  const signature = JSON.stringify([selected?.id, selected?.generation, selected?.host, language, transcriptScript, glossary, speakers])
  const requestId = useRef('')
  const submitted = useRef<FormData | null>(null)
  const [lookup, setLookup] = useState(false)
  const unavailable = status.isError || status.data?.state === 'unavailable' || !catalog || models.isError || prefs.isError
  const upload = useMutation({
    mutationFn: () => {
      setProgress(undefined)
      if (lookup) return findRecording(requestId.current)
      if (submitted.current) return recordingUpload(submitted.current, setProgress)
      if (!selected || !available) throw new ApiError(409, 'model_unavailable')
      const data = new FormData()
      requestId.current ||= crypto.randomUUID()
      data.append('request_id', requestId.current)
      data.append('title', name.trim())
      data.append('media', file)
      if (processing.encoded) data.append('processing', processing.encoded)
      data.append('language', language)
      data.set('transcript_script', transcriptScript)
      data.append('model_id', selected.id)
      data.append('generation', selected.generation)
      for (const name of glossary) data.append('glossary', name)
      data.append('speakers', String(speakers))
      data.append('confirmed', String(remote && approval === signature))
      submitted.current = data
      return recordingUpload(data, setProgress)
    },
    retry: false,
    onError: error => {
      if (lookup) return
      if (uncertainResult(error)) {
        if (submitted.current?.get('confirmed') === 'true') setLookup(true)
        return
      }
      // A rejected request must not retain consent or a destination from another tab.
      submitted.current = null
      requestId.current = ''
      approve('')
    },
    onSuccess: ({ id }) => {
      void client.invalidateQueries({ queryKey: ['meetings'] })
      void client.invalidateQueries({ queryKey: ['local-speech'] })
      onClose()
      navigate(filingCase ? filingPath([id], filingCase.id) : '/meetings/' + encodeURIComponent(id))
    },
  })
  const busy = upload.isPending
  // If the response was lost, the first copy may already be transcribing.
  // A retry must reuse its complete request.
  const failure = upload.error instanceof ApiError ? upload.error : undefined
  const uncertain = lookup || (upload.isError && uncertainResult(failure))
  const existing = useRecordingPreview(file, busy || uncertain)
  const unusable = failure?.status === 413 || failure?.status === 415 || failure?.message === 'empty_media'
  const conflict = failure?.message === 'speech_request_changed'
  const remoteBlocked = remote && processing.value.local_only
  useEffect(() => {
    if (approval && (approval !== signature || remoteBlocked || !available || !remote)) approve('')
  }, [approval, signature, remoteBlocked, available, remote])
  const ready = !remoteBlocked && prefs.isSuccess && models.isSuccess && available && (!remote || approval === signature)
  const missingRuntime = selected?.status === 'runtime_missing'
    || (!selectedId && options.some(item => item.source === 'managed' && item.status === 'runtime_missing'))
  const canSubmit = !existing && !!name.trim() && !busy && !unusable && !conflict &&
    (uncertain || !unavailable && ready && processing.canStart)
  useDraftLeave(busy, msg(en, 'RecordingDialog.theRecordingIsStillBeingCopiedLocally'))
  useEffect(() => {
    const element = dialog.current
    element?.showModal()
    return () => { element?.close() }
  }, [])
  return <dialog ref={dialog} className="wb-upload-dialog speech-upload" aria-labelledby="speech-title" onCancel={event => {
    event.preventDefault(); event.stopPropagation(); if (!busy) onClose()
  }}>
    <header><h2 id="speech-title">{msg(en, 'RecordingDialog.transcribeARecording')}</h2>
      <button type="button" className="wb-icon-button" aria-label={msg(en, 'RecordingDialog.close')} onClick={onClose} disabled={busy}><X size={20}/></button>
    </header>
    <p className="speech-file"><AudioLines size={18}/>{file.name} · {(file.size / 1048576).toFixed(1)} MB</p>
    {filingCase && <p>{msg(en, 'RecordingDialog.fileUnder')}「{filingCase.title}」</p>}
    {existing ? <>
      <p role="status">{msg(en, 'RecordingDialog.alreadyImportedOpenTheOriginalMeetingTo')}</p>
      <footer>
        {filingCase && <button type="button" className="wb-secondary" onClick={() => {
          onClose(); navigate(filingPath([existing.id], filingCase.id))
        }}>{msg(en, 'RecordingDialog.fileUnderThisCase')}</button>}
        <button type="button" className="wb-primary" onClick={() => {
          onClose(); navigate('/meetings/' + encodeURIComponent(existing.id))
        }}>{msg(en, 'RecordingDialog.openOriginalMeeting')} · {existing.title}</button>
      </footer>
    </> : <form onSubmit={event => { event.preventDefault(); if (canSubmit) upload.mutate() }}>
      <fieldset disabled={busy || uncertain || unusable || conflict} className="wb-upload-fields"
        onChange={() => { requestId.current = ''; submitted.current = null; if (upload.isError) upload.reset() }}>
        <label>{msg(en, 'RecordingDialog.meetingName')}
          <input required maxLength={240} value={name} onChange={e => rename(e.target.value)}/>
        </label>
        {catalog && selected && available && <button type="button" className="wb-text-button" title={msg(en, 'RecordingDialog.adjustTranscriptionSettings')} aria-expanded={tuning} onClick={()=>tune(!tuning)}>
          {msg(en, 'RecordingDialog.transcription')} · {serviceName(selected, en)} · {speechModelName(selected)} · {language==='auto'?(msg(en, 'RecordingDialog.auto')):language.toUpperCase()} · {tuning?(msg(en, 'RecordingDialog.collapse')):(msg(en, 'RecordingDialog.change'))}
        </button>}
        <div hidden={!!selected && available && !tuning}>
        {catalog && <>
          <label>{msg(en, 'RecordingDialog.transcriptionModelForThisMeeting')}
            <select value={selectedId} onChange={e => {
              tune(true); select(e.target.value); approve(''); setDiarize(false); setNames([])
            }}>
              <option value="" disabled>{msg(en, 'RecordingDialog.chooseAModel')}</option>
              {!!selectedId && !selected && <option value={selectedId} disabled>{selectedId} · {modelStatus(undefined, en)}</option>}
              {options.map(item => <option key={item.id} value={item.id} disabled={!item.available}>
                {serviceName(item, en)} · {speechModelName(item)}
                {!item.available && ' · ' + modelStatus(item, en)}
              </option>)}
            </select>
          </label>
          {selected && <p>{timingLabel(selected, en)} · {selected.capabilities.includes('speakers')
            ? (msg(en, 'RecordingDialog.optionalSpeakerLabels'))
            : (msg(en, 'RecordingDialog.noSpeakerLabels'))}</p>}
          {models.isSuccess && prefs.isSuccess && !available && <p role="alert">{missingRuntime ? <>
            {msg(en, 'RecordingDialog.modelFilesAreOnThisPCTo')}
            <code>{runtimeCommand}</code>
            {msg(en, 'RecordingDialog.noRecordingSaved')}
            <button type="button" className="wb-text-button" disabled={models.isFetching} onClick={() => void models.refetch()}>
              {msg(en, 'RecordingDialog.checkAgain')}</button>
          </> : <>
            {msg(en, 'RecordingDialog.chooseAnAvailableModelOrConfigureTranscription')}
          </>}</p>}
        </>}
        <label>{msg(en, 'RecordingDialog.spokenLanguage')}
          <select value={language} onChange={e => { approve(''); choose(e.target.value) }}>
            <option value="auto">{msg(en, 'RecordingDialog.detectAutomatically')}</option>
            <option value="zh">{msg(en, 'RecordingDialog.chinese')}</option><option value="en">{msg(en, 'RecordingDialog.english')}</option>
            <option value="ja">{msg(en, 'RecordingDialog.japanese')}</option>
          </select>
        </label>
        <ScriptChoice en={en} value={transcriptScript} spoken={language} change={value => { approve(''); setScript(value) }}/>
        </div>
        {(unavailable || models.isSuccess && prefs.isSuccess && !available) && <RecordingSetup en={en} pair={pairCaptions}/>}
        {available && selected?.capabilities.includes('speakers') && <label className="speech-check">
          <input type="checkbox" checked={speakers} onChange={e => { approve(''); setDiarize(e.target.checked) }}/>
          {msg(en, 'RecordingDialog.labelSpeakersWithinEachPartLabelsStart')}
        </label>}
        {available && !!terms.length && (hints ? <details className="speech-hints">
          <summary>{msg(en, 'RecordingDialog.vocabularyHints')} · {glossary.length} / {terms.length}</summary>
          <p>{msg(en, 'RecordingDialog.transcriptionUsesOnlySelectedNamesNotesAnd')}</p>
          <div>{terms.map(term => <label className="speech-check" key={term}>
            <input type="checkbox" checked={names.includes(term)} onChange={e => {
              approve(''); setNames(e.target.checked ? [...names, term] : names.filter(name => name !== term))
            }}/>{term}
          </label>)}</div>
        </details> : <p>{msg(en, 'RecordingDialog.thisModelDoesNotSupportVocabularyHints')}</p>)}
        <p>{msg(en, 'RecordingDialog.theWorkspaceKeepsACopyForPlayback')}</p>
        {remoteBlocked && <p role="alert">{msg(en, 'RecordingDialog.chooseLocalTranscriptionOrClearLocalAI')}</p>}
        {remote && !remoteBlocked && available && <div className="speech-confirm">
          <strong>{selected.provider} · {speechModelName(selected)} · {selected.host}</strong>
          <p>{msg(en, 'RecordingDialog.sendsTheFullAudioTrackInParts')}</p>
          {!!glossary.length && <p>{glossary.join('、')}</p>}
          <label className="speech-check"><input type="checkbox" checked={approval === signature}
            onChange={e => approve(e.target.checked ? signature : '')}/>
            {msg(en, 'RecordingDialog.allowThisRecordingToBeSentFor')}</label>
        </div>}
        {processing.controls}
      </fieldset>
      {!processing.value.automatic && !remote && available && <p>{msg(en, 'RecordingDialog.transcriptionStaysOnThisPCYouCan')}</p>}
      {unavailable && <p role="alert">{msg(en, 'RecordingDialog.speechIsUnavailableCheckTheServiceUnder')}</p>}
      {unavailable && <button type="button" className="wb-text-button" disabled={status.isFetching}
        onClick={() => { void status.refetch(); if (catalog) { void models.refetch(); void prefs.refetch() } }}>{msg(en, 'RecordingDialog.checkServiceAgain')}</button>}
      {busy && !lookup && <div role="status"><progress value={progress} max={1}/>
        {progress === undefined ? (msg(en, 'RecordingDialog.startingLocalImport'))
          : progress < 1 ? (msg(en, 'RecordingDialog.copyingLocally')) + Math.floor(progress * 100) + '%'
          : (msg(en, 'RecordingDialog.creatingTheMeeting'))}</div>}
      {upload.isError && <p role="alert">{lookup
        ? (msg(en, 'RecordingDialog.importNotConfirmedCheckThisJobOr'))
        : failure?.message === 'unsupported_speech_language' ? msg(en, 'error.unsupported_speech_language')
        : failure?.status === 413
        ? (msg(en, 'RecordingDialog.fileTooLargeChooseASmallerRecording'))
        : unusable ? (msg(en, 'RecordingDialog.chooseASupportedRecordingWithAnAudio'))
        : conflict ? (msg(en, 'RecordingDialog.theOriginalSubmissionHasDifferentSettingsCheck'))
        : failure?.status === 409 ? (msg(en, 'RecordingDialog.modelOrVocabularyChangedCheckSettingsAnd'))
        : uncertain ? (msg(en, 'RecordingDialog.importUnconfirmedRetryWithTheSameFile'))
        : (msg(en, 'RecordingDialog.importRejectedCheckTheNameLanguageAnd'))}</p>}
      <footer>
        <button type="button" className="wb-secondary" disabled={busy} onClick={onClose}>
          {uncertain || conflict ? (msg(en, 'RecordingDialog.closeWindow')) : (msg(en, 'RecordingDialog.cancel'))}</button>
        {unusable ? <button type="button" className="wb-primary" onClick={chooseFile}>{msg(en, 'RecordingDialog.chooseAnotherFile')}</button>
        : !conflict && <button type="submit" className="wb-primary" disabled={!canSubmit}>
          {lookup ? (busy ? (msg(en, 'RecordingDialog.checking')) : (msg(en, 'RecordingDialog.checkImport')))
            : busy ? (msg(en, 'RecordingDialog.importing')) : upload.isError ? (msg(en, 'RecordingDialog.retry'))
            : !available ? (msg(en, 'RecordingDialog.startTranscription'))
              : processing.value.automatic ? (msg(en, 'RecordingDialog.startTranscriptionAndAIProcessing'))
              : remote ? (msg(en, 'RecordingDialog.sendForTranscription')) : (msg(en, 'RecordingDialog.startLocalTranscription'))}
        </button>}
      </footer>
    </form>}
  </dialog>
}
