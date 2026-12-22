import { msg } from '../messages'
import { SlidersHorizontal, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { codexAvailable, useStateQuery, url, type State, type Options, type ReviewPanel } from './meetingProcessing'
import { request, ApiError } from '../api'
import { OutputChoice, IncludedPreferences, ModelPicker } from './DraftModelPicker'
import { canListen, intakeWorkflows, supportedEfforts } from '../preferences'
import { serviceName } from '../serviceName'
import { unavailable } from '../modelStatus'
import { useProcessingTargets } from './useProcessingTargets'
import { ProcessingReview, MinutesChecks, type ReviewActions } from './ProcessingReview'
import { useSaveEdits } from './useSaveEdits'
import { AudioOption } from './AudioOption'
import { ReviewProgress } from './ReviewProgress'
import './processing.css'

type Targets = ReturnType<typeof useProcessingTargets>
export function Controls({ value, change, audio, en, targets }: Config & { targets: Targets }) {
  const mode = value.automatic ? value.workflow ?? 'both' : 'none'
  return <div className="processing-controls">
    <label>{msg(en, 'Processing.afterImport')}
      <select value={mode} onChange={e=>{
        const step = e.target.value as NonNullable<Options['workflow']> | 'none'
        change({...value, automatic:step!=='none', workflow:step==='none'?'both':step,
          listen:false,audio_context:undefined, codex_audio:undefined, sync:step==='minutes'||step==='both'})
      }}>
        {Object.entries(intakeWorkflows(en)).map(([value,label])=><option key={value} value={value}>{label}</option>)}
      </select>
    </label>
    {value.automatic && <Defaults {...{value,change,audio,en,targets}} intake/>}
    {!value.automatic && <LocalOnly {...{value,change,en}}/>}
  </div>
}

type Config = {value:Options;change:(v:Options)=>void;audio:boolean;en:boolean;intake?:boolean}
function LocalOnly({value,change,en}:Omit<Config,'audio'>){
  return <label><input type="checkbox" checked={value.local_only} onChange={e=>change({...value,local_only:e.target.checked,listen:false,audio_context:undefined,codex_audio:undefined})}/>
    {msg(en, 'Processing.localAIOnly')}</label>
}
function MeetingDefaults(props: Config) {
  const targets = useProcessingTargets(props.value, false, true)
  return <Defaults {...props} targets={targets}/>
}
function Defaults({ value,change,audio,en,intake,targets }:Config & { targets: Targets }) {
  const { draft, review, organize, models, key, minutes, target, separate, second, blocked, loading } = targets
  const options = value.local_only ? models.filter(m => m.remote === false) : models
  const native = canListen(target)
  const listen = !!intake && audio && review && (!value.local_only || target?.remote===false)
  const allow = listen && (value.codex_audio ? !value.local_only && codexAvailable() : native)
  useEffect(() => {
    if (intake && value.listen && (!allow || value.audio_model!==key || value.audio_generation!==draft.accountId))
      change({ ...value, listen:false,audio_context:undefined,codex_audio:undefined,full_audio:false,audio_model:undefined,audio_generation:undefined })
  }, [intake, value, allow, change,key,draft.accountId])
  function destination(label: string, id: string, model: typeof target) {
    const warning = model?.available || loading ? '' : unavailable(model && 'status' in model ? model : undefined, en)
    return <div>
      <strong>{label}</strong> · {model && <>{serviceName(model, en)} · </>}<bdi>{model?.name || id}</bdi>
      {warning && <span> {warning}</span>}
    </div>
  }
  const effort=value.effort??draft.effort??'auto'
  return <>
    <div className="processing-default">
      <span>{intake ? 'AI' : msg(en, 'Processing.defaultModel')}</span>
      <ModelPicker model={key} models={options} label={msg(en, 'Processing.aIModel')}
        choose={model=>change({...value,model,effort:null,listen:false,audio_context:undefined,codex_audio:undefined})}
        effort={supportedEfforts(target).includes(effort)?effort:'auto'}
        changeEffort={intake ? level=>change({...value,effort:level}) : undefined}/>
    </div>
    {!value.model && <small>{intake ? msg(en, 'Processing.usesSharedSettingsAtRunTime') : msg(en, 'Processing.followingSharedSettings')}</small>}
    {(value.model||value.effort) && <button type="button" className="wb-text-button" onClick={()=>change({...value,model:'',listen:false,audio_context:undefined,codex_audio:undefined,effort:null})}>
      {msg(en, 'Processing.restoreSharedSettings')}</button>}
    <div aria-live="polite">
      {review && organize && !separate
        ? destination(msg(en, 'Processing.proofreadingAndMinutes'), key, target)
        : <>
          {review && destination(msg(en, 'Processing.proofreading'), key, target)}
          {organize && destination(msg(en, 'Processing.minutes'), minutes, second)}
        </>}
    </div>
    {loading ? <small role="status">{msg(en, 'Processing.checkingAIDestinations')}</small>
      : blocked ? <small role="alert">{msg(en, 'Processing.chooseAnAvailableLocalModelBeforeRunning')}</small>
      : (!target?.available || !second?.available || draft.failed || intake && !targets.ready) &&
        <small role="alert">{msg(en, 'Processing.chooseAnAvailableAIModelBeforeRunning')}</small>}
    {review && <small>{msg(en, 'Processing.proofreadingUsesTheTranscript')}</small>}
    {organize && <small>{msg(en, 'Processing.minutesUseTheTranscriptSpeakerLabelsDates')}</small>}
    {organize && draft.settings && <>
      {intake && <OutputChoice saved={draft.settings.ai.language} value={value.output_language}
        en={en} change={output_language=>change({...value,output_language})}/>}
      <IncludedPreferences output={value.output_language} settings={draft.settings} en={en}/>
    </>}
    {listen && !native && !codexAvailable() && <small>{target?.source==='subscription'
      ? msg(en, 'Processing.thisChatGPTSubscriptionConnectionAcceptsTranscriptText')
      : msg(en, 'Processing.audioReviewIsOffNoClipsGo')}</small>}
    {listen && (native || codexAvailable()) && targets.ready && <AudioOption key={JSON.stringify([key,draft.accountId,value.local_only])} en={en} native={native}
      listen={value.listen} full={!!value.full_audio} codex={value.codex_audio} local={value.local_only}
      set={(enabled,full,via)=>change({...value, codex_audio:via, listen:enabled,audio_context:enabled||undefined,full_audio:full,
        audio_model:enabled?key:undefined,audio_generation:enabled?draft.accountId:undefined})}/>}
    {intake ? <details><summary>{msg(en, 'Processing.dataAndUpdates')}{value.local_only&&(msg(en, 'Processing.localOnly'))}</summary>
      <LocalOnly {...{value,change,en}}/>
      {value.workflow!=='review' && <Sync {...{value,change,en}}/>}
    </details> : <><LocalOnly {...{value,change,en}}/><Sync {...{value,change,en}}/></>}
  </>
}
function Sync({value,change,en}:Omit<Config,'audio'>) {
  return <><label><input type="checkbox" checked={value.sync??value.automatic} onChange={e=>change({...value,sync:e.target.checked})}/>
    {msg(en, 'Processing.updateSavedMinutesAfterTranscriptEdits')}</label>
    <small>{msg(en, 'Processing.keepManualEditsAndSuggestChangesFor')}</small></>
}

export function ProcessingPanel({ settingsOnly, id, caseId, en, audio, reviewing: controlled, review: toggle, ...actions }: ReviewActions & {
  settingsOnly?:boolean; reviewing?:ReviewPanel; review?:(active:ReviewPanel)=>void
  id: string; caseId?: string; en: boolean; audio: boolean
}) {
  const settings=useRef<HTMLDialogElement>(null)
  const [localReview,localToggle]=useState<ReviewPanel>(null)
  const reviewing=controlled ?? localReview
  const review=toggle ?? localToggle
  const result = useStateQuery(id, caseId)
  const cache = useQueryClient()
  const [draft, change] = useState<{ value:Options; job:string }>()
  const data = result.data
  const apply = useSaveEdits(id, caseId)
  const save = useMutation({
    mutationFn: ({ action, segment_id, item_id, keep_ids }: { action: string; segment_id?: string; item_id?:string; keep_ids?:string[] }) => request<State>(url(id, caseId), {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, segment_id, item_id, keep_ids, job_id: draft?.job ?? data?.job_id, options: draft?.value ?? data?.options }),
    }),
    onSuccess: (next, {action}) => {
      if (action === 'save' || action === 'start') { change(undefined); settings.current?.close() }
      cache.setQueryData(['processing', id, caseId], next)
      if (['keep','apply','retain','confirm'].includes(action)) void cache.invalidateQueries({ predicate:({queryKey})=>queryKey.includes(id) || ['meetings','search','workspace-search'].includes(String(queryKey[0])) })
    },
    onError: () => { void result.refetch() },
  })
  useEffect(() => {
    if (!settingsOnly && data?.status === 'complete') {
      void cache.invalidateQueries({ queryKey: ['meeting', id] })
      void cache.invalidateQueries({ queryKey: ['meetings'] })
    }
  }, [settingsOnly, cache, data?.job_id, data?.status, id])
  if (!data?.options) return null
  const busy = ['running','queued'].includes(data.status)
  const stale = !!draft && draft.job !== data.job_id
  const writing = save.isPending || apply.isPending
  const pending = data.review.findings ?? []
  const progress = data.progress
  const resuming = ['paused','failed'].includes(data.status)
  const status = data.status === 'failed' ? msg(en, 'Processing.processingInterrupted')
    : data.status === 'complete' && data.options.workflow==='review' ? msg(en, 'Processing.proofread')
    : data.status==='queued' ? msg(en, 'Processing.waitingToStart')
    : busy ? data.stage === 'minutes' ? msg(en, 'Processing.organizing') : msg(en, 'Processing.preparingTranscript')
    : data.status === 'paused' ? msg(en, 'Processing.paused') : ''
  const count=data.suggestions.length+(data.pending?.length??0)
  const ai=reviewing==='ai'
  const changePanel=(panel:ReviewPanel)=>{
    if (!save.isPending) save.reset()
    if (!apply.isPending) apply.reset()
    review(reviewing===panel?null:panel)
  }
  if(settingsOnly)return <>
    <button type="button" className="wb-text-button tr-settings" aria-haspopup="dialog" onClick={()=>settings.current?.showModal()}>
      <SlidersHorizontal size={16} aria-hidden="true"/>{msg(en, 'Processing.meetingAISettings')}</button>
    <dialog onClose={()=>{change(undefined);save.reset()}} aria-labelledby="meeting-ai-title" ref={settings} className="tr-edit tr-settings-dialog">
      <header><h2 id="meeting-ai-title">{msg(en, 'Processing.aISettingsForThisMeeting')}</h2>
        <button type="button" className="wb-text-button" aria-label={msg(en, 'Processing.close')} onClick={()=>settings.current?.close()}><X size={18}/></button>
      </header>
    <small>{msg(en, 'Processing.savingUpdatesThisMeetingInEveryFolder')}</small>
    <fieldset className="processing-controls" disabled={writing||busy} style={{border:0}}>
      <MeetingDefaults en={en} audio={audio} change={value => change({value,job:draft?.job ?? data.job_id})} value={draft?.value ?? data.options}/>
    </fieldset>
    <div className="tr-links">
      {busy && <small>{msg(en, 'Processing.pauseProcessingBeforeEditing')}</small>}
      {draft && !stale && <button type="button" className="wb-text-button" disabled={writing} onClick={()=>change(undefined)}>{msg(en, 'Processing.discardChanges')}</button>}
      <button type="button" disabled={!draft || busy || writing || stale} className="wb-primary" onClick={() => save.mutate({ action: 'save' })}>{msg(en, 'Processing.saveSettings')}</button>
    </div>
    {(save.isError || stale) && <p role="alert">{msg(en, 'Processing.theMeetingChangedCheckTheNewStatus')}
      <button type="button" disabled={writing || result.isFetching} className="wb-text-button" onClick={async () => {
        if ((await result.refetch()).isSuccess) { change(undefined); save.reset() }
      }}>{msg(en, 'Processing.discardChangesAndReloadSettings')}</button>
    </p>}
    </dialog></>
  return <div className="meeting-processing">
    {(!!pending.length||data.review.id||data.review.audio||ai) && <button type="button" className="wb-text-button tr-pending"
      aria-expanded={ai} onClick={()=>changePanel('ai')}>
      {msg(en, 'Processing.aISuggestions')} · {pending.length}
      {pending.some(f=>f.hide) && <small>{msg(en, 'Processing.suggestedHides')} {pending.filter(f=>f.hide).length}</small>}
    </button>}
    {(!!count||reviewing==='minutes') && <button type="button" className="wb-text-button tr-pending"
      aria-expanded={reviewing==='minutes'} onClick={()=>changePanel('minutes')}>
      {msg(en, 'Processing.checkMinutes')} · {count}
    </button>}
    {busy || resuming ? <ReviewProgress key={data.job_id} en={en}
      activity={busy ? data.activity : undefined} offline={busy && result.isRefetchError}
      start={busy && data.activity ? result.dataUpdatedAt - data.activity.elapsed_ms : undefined}
      status={busy && data.syncing ? msg(en, 'Processing.updatingMinutes') : status}
      progress={progress} action={busy?'pause':'resume'} disabled={writing}
      onAction={()=>save.mutate({action:busy?'pause':'start'})}/>
      : status && <span role="status" className="processing-status">{status}</span>}
    {save.isError && !reviewing && <p role="alert">{msg(en, 'Processing.couldNotUpdateCheckTheLatestStatus')}</p>}
    {reviewing && <section className="tr-results" aria-label={ai?msg(en, 'Processing.aISuggestions'):msg(en, 'Processing.checkMinutes')}>
      {save.isError && <p role="alert">{save.error instanceof ApiError && save.error.status===409
        ? msg(en, 'Processing.thisItemChangedTheListHasBeen')
        : msg(en, 'Processing.couldNotSaveTryAgain')}</p>}
      {ai ? <>
        {apply.isError && <p role="alert">{msg(en, 'Processing.unableToApplyThisCorrectionVerifyThe')}</p>}
        {pending.some(f=>!f.hide) && <p>{msg(en, 'Processing.applyACorrectionToUpdateTheTranscript')}</p>}
        {!pending.length && <p role="status">{msg(en, 'Processing.noPendingSuggestions')}</p>}
        <ProcessingReview audio={audio} caseId={caseId} {...actions} id={id} en={en} data={data}
          refreshing={result.isFetching && result.isStale} disabled={writing || busy&&!data.syncing} apply={edits=>apply.mutate(edits)} save={value=>save.mutate(value)}/>
      </> : <>
        {!count ? <p role="status">{msg(en, 'Processing.noPendingMinutesChecks')}</p> :
          <p>{busy ? msg(en, 'Processing.waitForTheCurrentUpdateToFinish') :
          msg(en, 'Processing.confirmingKeepsTheWordingAndTimestampsRemoves')}</p>}
        <MinutesChecks id={id} {...actions} en={en} data={data} disabled={writing || busy || result.isFetching && result.isStale} save={value=>save.mutate(value)}/>
      </>}
    </section>}
  </div>
}
