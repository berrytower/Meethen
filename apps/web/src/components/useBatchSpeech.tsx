import { ScriptChoice } from '../TranscriptScript'
import { scriptFor, type TranscriptScript } from '../preferences'
import { msg } from '../messages'
import { useEffect, useState } from 'react'
import { ApiError } from '../api'
import { recordingVoice, useModels, usePreferences } from '../preferences'
import { serviceName } from '../serviceName'
import { availableFirst, unavailable as modelStatus } from '../modelStatus'
import { RecordingSetup } from './RecordingSetup'
import { findRecording, recordingUpload, speechEnabled, speechModelName } from './speechClient'

export function useBatchSpeech(en: boolean, localOnly: boolean, files: File[], preview?: object) {
  const prefs = usePreferences()
  const models = useModels({ refreshOnOpen: true })
  const voices = (models.data ?? []).filter(model => model.kind === 'speech').sort(availableFirst)
  const [voice, choose] = useState<string>()
  const [approval, approve] = useState<{ signature: string; preview: object; files: File[] }>()
  const id = voice ?? recordingVoice(voices, prefs.data?.voice ?? '')
  const model = voices.find(m => m.id === id)
  const [script, setScript] = useState<TranscriptScript>()
  const transcriptScript = script ?? scriptFor(prefs.data)
  const [spoken, setSpoken] = useState<string>()
  const language = spoken ?? prefs.data?.spoken ?? 'auto'
  const ready = speechEnabled() && prefs.isSuccess && models.isSuccess && model?.available && !!model.generation && !(localOnly && model.remote)
  const [pending, setPending] = useState(() => new Map<File, string>())
  const fresh = files.filter(file => !pending.has(file))
  const signature = JSON.stringify([id, model?.generation, language, transcriptScript, model?.host, model?.provider])
  const approved = !!ready && !!model?.remote && !!preview && approval?.preview === preview &&
    approval.signature === signature && approval.files.length === fresh.length && fresh.every((file, i) => approval.files[i] === file)
  useEffect(() => { if (approval && !approved) approve(undefined) }, [approval, approved])
  const unavailable = msg(en, 'useBatchSpeech.chooseAnAvailableTranscriptionModelOrPair')
  const unconfirmed = msg(en, 'useBatchSpeech.uploadNotConfirmedRetryToCheckThe')

  async function upload(row: { file: File; title: string }, processing: string) {
    const prior = pending.get(row.file)
    if (prior) {
      const result = await findRecording(prior).catch(() => { throw new Error(unconfirmed) })
      return { ...result, title: row.title, existing: true }
    }
    if (!ready || !model) throw new Error(unavailable)
    if (model.remote && (!approved || !approval.files.includes(row.file))) {
      throw new Error(msg(en, 'useBatchSpeech.confirmTheCurrentRecordingsForCloudTranscription'))
    }
    const data = new FormData()
    const key = crypto.randomUUID()
    data.set('request_id', key)
    data.set('media', row.file)
    data.set('title', row.title.trim())
    data.set('language', language)
    data.set('transcript_script', transcriptScript)
    data.set('model_id', model.id)
    data.set('generation', model.generation)
    data.set('confirmed', String(model.remote && approved))
    if (processing) data.set('processing', processing)
    try {
      const result = await recordingUpload(data, () => {})
      return { ...result, title: row.title, existing: false }
    } catch (error) {
      if (model.remote && (!(error instanceof ApiError) || !error.status || error.status === 408 || error.status >= 500)) {
        setPending(current => new Map(current).set(row.file, key))
        throw new Error(unconfirmed)
      }
      if (error instanceof ApiError && error.message === 'unsupported_speech_language') {
        throw new Error(msg(en, 'error.unsupported_speech_language'))
      }
      void models.refetch()
      throw error
    }
  }

  const controls = fresh.length > 0 && <div className="processing-controls">
    <label>{msg(en, 'useBatchSpeech.transcriptionModelForUnpairedRecordings')}
      <select value={id} onChange={e => { choose(e.target.value); approve(undefined) }}>
        <option value="">{msg(en, 'useBatchSpeech.chooseAModel')}</option>
        {!!id && !model && <option value={id} disabled>{id} · {modelStatus(undefined, en)}</option>}
        {voices.map(m => <option key={m.id} value={m.id} disabled={!m.available || (localOnly && m.remote)}>
          {m.provider} · {speechModelName(m)} · {m.remote ? m.host : msg(en, 'useBatchSpeech.local')}
          {!m.available && ' · ' + modelStatus(m, en)}
        </option>)}
      </select>
    </label>
    <label>{msg(en, 'RecordingDialog.spokenLanguage')}
      <select value={language} onChange={event => { setSpoken(event.target.value); approve(undefined) }}>
        <option value="auto">{msg(en, 'RecordingDialog.detectAutomatically')}</option>
        <option value="zh">{msg(en, 'RecordingDialog.chinese')}</option>
        <option value="en">{msg(en, 'RecordingDialog.english')}</option>
        <option value="ja">{msg(en, 'RecordingDialog.japanese')}</option>
      </select>
    </label>
    <ScriptChoice en={en} value={transcriptScript} spoken={language} change={value => { approve(undefined); setScript(value) }}/>
    {!ready && <><small>{unavailable}</small><RecordingSetup en={en}/></>}
    {ready && <div><strong>{msg(en, 'useBatchSpeech.transcription')}</strong> · {serviceName(model, en)} · <bdi>{speechModelName(model)}</bdi></div>}
    {ready && model.remote && preview && <>
      <p>{msg(en, 'useBatchSpeech.sendsEachFullAudioTrackInParts')}</p>
      <ul aria-label={msg(en, 'useBatchSpeech.recordingsToSend')}>
        {fresh.map((file, i) => <li key={i}><bdi>{file.name}</bdi> · {(file.size / 1048576).toFixed(1)} MB</li>)}
      </ul>
      <label><input type="checkbox" checked={approved}
        onChange={e => approve(e.target.checked ? { signature, files: fresh, preview } : undefined)}/>
        {msg(en, 'useBatchSpeech.sendTheseNewUnpairedRecordingsForTranscription')}</label>
    </>}
  </div>
  return { controls, upload, count: fresh.length, remote: !!model?.remote && fresh.length > 0,
    lookup: (file: File) => pending.has(file) }
}
