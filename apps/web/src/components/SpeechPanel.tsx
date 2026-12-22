import { labelColumn } from '../languages'
import { msg } from '../messages'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useQueryClient } from '@tanstack/react-query'
import { Link } from 'react-router-dom'
import { Pause, Play, RotateCw } from 'lucide-react'
import { useSpeech, useSpeechJob, speechLabel, speechModelName, timingLabel, type SpeechJob } from './speechClient'
import { captionTime, formatTimestamp } from './mediaTime'
import { SpeechRestart } from './SpeechRestart'
import './speech.css'

const labels = {
  off: ['已關閉', 'Off', '已关闭'], starting: ['正在啟動', 'Starting', '正在启动'], ready: ['待命中', 'Ready', '待命中'],
  transcribing: ['轉錄中', 'Transcribing', '转写中'], error: ['啟動未完成', 'Could not start', '启动未完成'],
  unavailable: ['佇列無法使用', 'Queue unavailable', '队列无法使用'], stopping: ['正在關閉', 'Stopping', '正在关闭'],
}

export function SpeechControl() {
  const en = useTranslation().i18n.resolvedLanguage === 'en'
  const { status, control } = useSpeech(true)
  const [confirm, ask] = useState<SpeechJob[]>()
  const data = status.data
  const idle = data?.state === 'off' && !data.jobs.length && !status.isError && !control.isError
  const on = data && ['starting', 'ready', 'transcribing'].includes(data.state)
  const paused = data?.jobs.filter(job => job.stage === 'speech_paused')
  const active = data?.jobs.filter(job => job.stage !== 'speech_paused')
  const working = status.isError || control.isPending || data?.state === 'stopping' ||
    data?.jobs.some(job => job.stage === 'speech_finishing')
  function stop(jobs: SpeechJob[]) {
    control.mutate({ action: 'stop', jobs: jobs.map(job => job.id) })
    ask(undefined)
  }
  return <section className="wb-system-note speech-control" aria-labelledby="speech-heading">
    {!idle && <header><h2 id="speech-heading">{msg(en, 'SpeechPanel.transcriptionQueue')}</h2>
      {data && <span role="status">{labels[data.state][labelColumn(en)]}</span>}
    </header>}
    {!!data?.jobs.length && <ul>{data.jobs.map(job => <li key={job.id}>
      <Link to={'/meetings/' + encodeURIComponent(job.meeting_id)}>{job.title}</Link> · {speechLabel(job, en)} {job.options?.name}
    </li>)}</ul>}
    {status.isError && <p role="alert">{msg(en, 'SpeechPanel.speechServiceStatusUnavailable')}</p>}
    {control.isError && <p role="alert">{msg(en, 'SpeechPanel.couldNotConfirmThisChangeCheckThe')}</p>}
    {confirm && <div className="speech-confirm">
      <p>{msg(en, 'SpeechPanel.pauseTheseRecordingsAndStopTheQueue')}</p>
      <ul>{confirm.filter(job => job.stage !== 'speech_paused').map(job => <li key={job.id}>{job.title}</li>)}</ul>
      <button type="button" className="wb-secondary" onClick={() => ask(undefined)}>{msg(en, 'SpeechPanel.keepRunning')}</button>
      <button type="button" className="wb-primary" disabled={working} onClick={() => stop(confirm)}>{msg(en, 'SpeechPanel.pauseAndStop')}</button>
    </div>}
    <details className="wb-service-details" open={!idle}>
      <summary><span id={idle ? 'speech-heading' : undefined}>{msg(en, 'SpeechPanel.manageTranscriptionQueue')}</span>
        {idle && <small role="status">{msg(en, 'SpeechPanel.startsOnDemand')}</small>}
      </summary>
      <p>{msg(en, 'SpeechPanel.submittingARecordingStartsTheQueueIt')}</p>
      <div className="speech-actions">
        {data && !confirm && <>
          {(!on || !!paused?.length) && <button type="button" className="wb-secondary" disabled={working || data.state === 'unavailable'}
            onClick={() => control.mutate({ action: 'start' })}><Play size={16}/>
            {paused?.length ? (msg(en, 'SpeechPanel.resumeAllPausedJobs')) : (msg(en, 'SpeechPanel.startSpeechService'))}</button>}
          {on && <button type="button" className="wb-secondary" disabled={working}
            onClick={() => active?.length ? ask(data.jobs) : stop(data.jobs)}>
            <Pause size={16}/>{msg(en, 'SpeechPanel.stopSpeechService')}</button>}
        </>}
        <button type="button" className="wb-text-button" onClick={() => void status.refetch()} disabled={status.isFetching}>
          <RotateCw size={15}/>{msg(en, 'SpeechPanel.refreshStatus')}</button>
      </div>
    </details>
  </section>
}

function ModelSummary({ job, en }: { job: SpeechJob; en: boolean }) {
  const model = job.options
  if (!model) return null
  return <div className="speech-model">
    <span>{model.provider} · {speechModelName(model)} · {model.remote ? model.host : (msg(en, 'SpeechPanel.local'))} · {job.language}</span>
    <p>{timingLabel(model, en)} · {model.speakers
      ? (msg(en, 'SpeechPanel.speakerLabelsRestartInEachAudioPart'))
      : (msg(en, 'SpeechPanel.noSpeakerLabels'))}</p>
    {!!model.glossary.length && <details><summary>{msg(en, 'SpeechPanel.vocabularyHints')} · {model.glossary.length}</summary>
      <p>{model.glossary.join('、')}</p></details>}
  </div>
}

// A link can open after the transcript was committed but before the local
// draft checkpoint has been cleared. Keep watching even without a prior poll.
export function SpeechResult({ id }: { id: string }) {
  const en = useTranslation().i18n.resolvedLanguage === 'en'
  const client = useQueryClient()
  const { data, isFetchedAfterMount } = useSpeechJob(id)
  const complete = isFetchedAfterMount && data?.stage === 'speech_complete'
  useEffect(() => {
    if (complete) void client.invalidateQueries({ queryKey: ['meeting', id] })
  }, [complete, client, id])
  return data?.stage === 'speech_finishing'
    ? <p className="wb-meeting-notice" role="status">{speechLabel(data, en)}</p>
    : data?.options && complete ? <ModelSummary job={data} en={en}/> : null
}

export function SpeechProgress({ id, reason, hasMedia, write, editing }: {
  id: string; reason: string | null; hasMedia: boolean; write: () => void; editing: boolean
}) {
  const en = useTranslation().i18n.resolvedLanguage === 'en'
  const { status, control } = useSpeech()
  const result = useSpeechJob(id)
  const client = useQueryClient()
  const job = result.data
  const [confirm, ask] = useState(false)
  const [retry, askRetry] = useState<number>()
  const [restart, askRestart] = useState<string>()
  const review = job?.options && (job.options.remote || job.reason === 'speech_unknown')
  const local = job?.options?.source === 'managed' && !job.options.remote
  const last = job?.stage
  useEffect(() => {
    if (!last) return
    void client.invalidateQueries({ queryKey: ['meeting', id] })
    void client.invalidateQueries({ queryKey: ['meetings'] })
  }, [last, client, id])
  const running = last === 'speech_wait' || last === 'speech_decode'
  const paused = last === 'speech_paused'
  const start = status.data?.state === 'starting' && running
  return <section className="speech-progress" aria-label={msg(en, 'SpeechPanel.transcription')}>
    <header><h2 role="status">{start ? labels.starting[labelColumn(en)] : job ? speechLabel(job, en)
      : (msg(en, 'SpeechPanel.checkingTheTranscription'))}</h2>
      {!editing && <button type="button" className="wb-text-button" onClick={write}>{msg(en, 'SpeechPanel.writeNotes')}</button>}
    </header>
    {job && <ModelSummary job={job} en={en}/>}
    {job && (running || paused) && <>
      {job.total_ms && job.progress > 0 ? <progress value={job.progress} max={1}/> : running && <progress/>}
      <p>{running ? (msg(en, 'SpeechPanel.youCanWorkOnOtherMeetingsThe'))
        : (msg(en, 'SpeechPanel.theRecordingAndCompletedPassagesAreRetained'))}</p>
      {job.rows?.length ? <div className="speech-partial">
        <h3>{msg(en, 'SpeechPanel.inProgressNotYetAvailableForAI')}</h3>
        <ol tabIndex={0}>{job.rows.map((row, i) => <li key={i}>
          <time>{row.estimated ? '≈ ' : ''}{captionTime(row.start_ms)}</time><span>{row.speaker && <strong>{row.speaker} </strong>}{row.text}</span>
        </li>)}</ol>
      </div> : null}
    </>}
    {job?.reason === 'local_model_required'
      ? <p role="alert">{msg(en, 'SpeechPanel.localAIOnlyChooseLocalTranscription')}</p>
      : job?.reason === 'speech_model_changed'
      ? <p role="alert">{msg(en, 'SpeechPanel.theOriginalTranscriptionModelIsNoLonger')}</p>
      : job?.reason === 'model_unavailable' && job.options?.source === 'managed' && job.can_retry
      ? <p role="alert">{msg(en, 'SpeechPanel.vLLMCouldNotLoadTheModelCheck')}</p>
      : local && job?.reason === 'speech_unknown'
      ? <p role="alert">{msg(en, 'SpeechPanel.theLastPartDidNotFinishOn')}</p>
      : reason && !running && !paused && <p>{reason}</p>}
    {local && job?.can_retry && job.stage === 'speech_failed' && !!job.elapsed_ms && <p>
      {msg(en, 'SpeechPanel.savedThroughRetryToContinueFromThere', { value: formatTimestamp(job.elapsed_ms) })}
    </p>}
    {(result.isError || control.isError) && <p role="alert">{control.error?.message === 'recording_changed'
      ? (msg(en, 'SpeechPanel.theRecordingDoesNotMatchTheOriginal'))
      : control.error?.message === 'storage_error'
      ? (msg(en, 'SpeechPanel.checkAccessToTheRecordingAndAvailable'))
      : control.error?.message === 'speech_job_changed'
      ? (msg(en, 'SpeechPanel.thisJobChangedReviewTheCurrentRecording'))
      : ['speech_model_changed', 'model_unavailable'].includes(control.error?.message ?? '')
      ? (msg(en, 'SpeechPanel.theOriginalModelSettingsChangedOrThe'))
      : (msg(en, 'SpeechPanel.couldNotConfirmTheStatusReloadBefore'))}
      <button className="wb-text-button" type="button" onClick={() => { control.reset(); void result.refetch() }}>{msg(en, 'SpeechPanel.reload')}</button></p>}
    {job?.restart && restart === job.restart.revision && !result.isError
    ? <SpeechRestart job={job} plan={job.restart} onCancel={() => askRestart(undefined)}
        busy={control.isPending} onConfirm={data => {
          control.mutate({ action: 'restart', key: job.id, data }, { onSettled: () => {
            askRestart(undefined)
            void client.invalidateQueries({queryKey:['workspace-models']})
          } })
        }}/>
    : job && <div className="speech-actions">
      {hasMedia && job.can_retry && (review && retry === job.attempt && job.options ? <div className="speech-confirm">
        <p>{local ? (msg(en, 'SpeechPanel.continueWithTheSameModelOnThis'))
          : msg(en, 'SpeechPanel.checkThePreviousRequestFirstRetryingSends')}</p>
        <strong>{job.options.provider} · {job.options.host} · {speechModelName(job.options)} · {job.language}</strong>
        <p>{job.options.glossary.join('、') || (msg(en, 'SpeechPanel.noVocabularyHints'))}</p>
        <button type="button" className="wb-secondary" onClick={() => askRetry(undefined)}>{msg(en, 'SpeechPanel.goBack')}</button>
        <button type="button" className="wb-primary" disabled={control.isPending} onClick={() => {
          askRetry(undefined)
          control.mutate({ action: 'retry', key: job.id, confirm: { confirmed_attempt: job.attempt, generation: job.options!.generation } })
        }}>{local ? (msg(en, 'SpeechPanel.continueLocally')) : (msg(en, 'SpeechPanel.confirmAndSendAgain'))}</button>
      </div> : <button className={job.reason === 'speech_model_changed' ? 'wb-secondary' : 'wb-primary'} disabled={control.isPending} type="button"
        onClick={() => review ? askRetry(job.attempt) : control.mutate({ action: 'retry', key: job.id })}>{msg(en, 'SpeechPanel.retryTranscription')}</button>)}
      {job.restart && !result.isError && retry !== job.attempt && <button type="button" disabled={control.isPending || result.isFetching}
        className={job.can_retry && job.reason !== 'speech_model_changed' ? 'wb-secondary' : 'wb-primary'} onClick={() => {
          control.reset()
          askRestart(job.restart?.revision)
        }}>{msg(en, 'SpeechPanel.chooseAModelAndTranscribeFromThe')}</button>}
      {paused && <button type="button" disabled={control.isPending} className="wb-secondary"
        onClick={() => control.mutate({ action: 'start' })}>{msg(en, 'SpeechPanel.resumeAllPausedJobs')}</button>}
      {(running || paused) && !confirm && <button type="button" className="wb-text-button" onClick={() => ask(true)}>{msg(en, 'SpeechPanel.cancelTranscription')}</button>}
      {(running || paused) && confirm && <div className="speech-confirm">
        <p>{msg(en, 'SpeechPanel.discardThisPartialTranscriptYourRecordingAnd')}</p>
        {job.options?.remote && <p>{msg(en, 'SpeechPanel.alreadySentAudioCannotBeRecalledAnd')}</p>}
        <button type="button" className="wb-secondary" onClick={() => ask(false)}>{msg(en, 'SpeechPanel.goBack')}</button>
        <button type="button" className="wb-secondary" disabled={control.isPending}
          onClick={() => { ask(false); control.mutate({ action: 'cancel', key: job.id }) }}>{msg(en, 'SpeechPanel.confirmCancellation')}</button>
      </div>}
      <Link to="/system">{msg(en, 'SpeechPanel.manageSpeechService')}</Link>
    </div>}
  </section>
}
