import { failureMessage, msg } from '../messages'
import { useEffect, useRef, useState } from 'react'
import { ApiError } from '../api'
import { DraftModelPicker, ModelDestination } from './DraftModelPicker'
import { useDraftModel } from './useDraftModel'
import { AudioOption } from './AudioOption'
import { ReviewProgress } from './ReviewProgress'
import { codexAvailable, useAudioProbe, useStateQuery, useProofread, useRecordingChoice } from './meetingProcessing'

export function CheckError({error,en}:{error:unknown;en:boolean}){
  if(!error)return null
  if(error instanceof ApiError && error.message.startsWith('client_')) return <p role="alert">{failureMessage(en,error.message)}</p>
  return <p role="alert">{error instanceof ApiError && error.status===409
    ? msg(en, 'Proofreading.sourceOrModelChangedCheckTheCurrent')
    : error instanceof Error && error.name==='AbortError'
      ? msg(en, 'Proofreading.stopped')
      : msg(en, 'Proofreading.checkInterruptedRetryToContinue')}</p>
}
export function ManualProgress({en, check, query}:{
  en:boolean; check:ReturnType<typeof useProofread>; query:ReturnType<typeof useStateQuery>
}) {
  const current = query.dataUpdatedAt >= check.submittedAt
  return <ReviewProgress en={en} start={check.submittedAt} action="stop" onAction={check.cancel}
    activity={current ? query.data?.activity : undefined} offline={query.isRefetchError}/>
}

type AudioAction='single'|'retry'|'more'
export function AudioRequest({id,caseId,en,action,number,close}:{
  id:string;caseId?:string;en:boolean;action:AudioAction;number?:number;close:()=>void
}){
  const check=useProofread(id,caseId)
  const query=useStateQuery(id,caseId,check.isPending)
  const data=query.data
  const modal=useRef<HTMLDialogElement>(null)
  useEffect(()=>{modal.current?.showModal()},[])
  const choice=useDraftModel(true,false,{meetingModel:data?.review.model||data?.options.model,localOnly:data?.options.local_only})
  const [initial]=useState(data?.review.id)
  const target=JSON.stringify([id,caseId,action,number,data?.version,data?.review.id,choice.model,choice.accountId,!!data?.options.local_only])
  const recording=useRecordingChoice(target,choice.canListen)
  const codex=!data?.options.local_only?recording.codex:undefined
  const probing=useAudioProbe()
  const ready=!!initial&&initial===data?.review.id&&choice.ready&&recording.listen&&(choice.canListen||codex)&&(!data?.options.local_only||choice.option?.remote===false)
  const count=action==='single'?1:action==='retry'?data?.review.recording?.failed:data?.review.recording?.deferred
  const title=action==='single'?(msg(en, 'Proofreading.checkAudioForPassage', { number })):
    action==='retry'?(msg(en, 'Proofreading.retryUnfinishedAudio')):(msg(en, 'Proofreading.reviewAllRemainingClips'))
  return <dialog ref={modal} className="tr-edit" aria-label={title} onClose={close}><div className="review-setup">
    <strong>{title}</strong>
    <DraftModelPicker choice={choice} thinking writing={false} disabled={check.isPending}/>
    <ModelDestination choice={choice} en={en}/>
    {choice.ready&&(choice.canListen||!data?.options.local_only&&codexAvailable())&&<fieldset disabled={check.isPending}>
      <AudioOption key={target} en={en} native={choice.canListen} listen={recording.listen} local={data?.options.local_only} codex={codex} singleScope set={recording.set}/>
    </fieldset>}
    {initial!==data?.review.id ? <p role="alert">{msg(en, 'Proofreading.suggestionsHaveChangedReopenTheCurrentSelection')}</p> : ready?<small>
      {msg(en, 'Proofreading.eligiblePassages', { count })}</small>
      : <small>{msg(en, 'Proofreading.chooseAnAudioConnectionBeforeSending')}</small>}
    <CheckError error={check.error} en={en}/>
    {check.isPending ? <ManualProgress {...{en,check,query}}/> : <div className="tr-links">
      <button type="button" className="wb-secondary" onClick={close}>{msg(en, 'Proofreading.cancel')}</button>
      <button type="button" className="wb-primary" disabled={probing||!ready||!count||!data?.version||['queued','running'].includes(data?.status??'')}
        onClick={()=>data?.version&&check.mutate({choice,version:data.version,listen:true,codex_audio:codex,first:number,last:number,review_id:initial,audio_action:action},{onSuccess:close})}>
        {msg(en, 'Proofreading.checkAudio')}</button>
    </div>}
  </div></dialog>
}

type ReviewSetup = { id:string;caseId?:string;en:boolean;audio:boolean;version:string;total:number
  selection?:{first:number;last:number}|null;done:()=>void }
export function Proofreading({id,caseId,en,audio,version,total,selection,done}:ReviewSetup){
  const check=useProofread(id,caseId)
  const query=useStateQuery(id,caseId,check.isPending)
  const state=query.data
  const [editing,edit]=useState(false)
  const choice=useDraftModel(true,false,{meetingModel:state?.options.model,localOnly:state?.options.local_only,manualClient:editing})
  const [method,methodOf]=useState('all')
  const [from,setFrom]=useState('1'),[to,setTo]=useState(String(total))
  const probing=useAudioProbe()
  const [redo,force]=useState(false)
  const canListen=audio&&choice.canListen&&(!state?.options.local_only||choice.option?.remote===false)
  const blocked=state?.options.local_only&&choice.option?.remote!==false
  const coverage=state?.coverage
  const first=method==='selected'?selection?.first:method==='range'?Number(from):1
  const last=method==='selected'?selection?.last:method==='range'?Number(to):total
  const changed=method==='changed'
  const destination=JSON.stringify([id,caseId,version,state?.review?.id,method,first,last,redo,audio,choice.ready,choice.model,choice.accountId,!!state?.options.local_only])
  const recording=useRecordingChoice(destination)
  const codex=audio&&!choice.delegated&&!state?.options.local_only?recording.codex:undefined
  const wantsAudio=!choice.delegated&&recording.listen&&(!!codex||!!canListen)
  const bad=(!!first&&first<1)||!first||!last||!Number.isInteger(first)||!Number.isInteger(last)||first>last||last>total||
    (changed&&!coverage?.changed.length)||coverage&&!coverage.available.some(n=>n>=first&&n<=last)
  const busy=check.isPending
  if(!editing)return <div className="tr-links tr-model">
    <button type="button" className="wb-secondary" onClick={()=>{
      methodOf(selection?'selected':'all');force(false);recording.set(false,false);edit(true);check.reset()
    }}>{msg(en, 'Proofreading.aIProofreading')}</button>
    {check.data && <span role="status">{check.data.audio==='unverified'?(msg(en, 'Proofreading.audioUnavailableTextChecked')):
      msg(en, 'Proofreading.checked')} · {msg(en, 'Proofreading.findings', { count: check.data.count })}</span>}
  </div>
  return <div className="review-setup">
    <strong>{msg(en, 'Proofreading.proofreadTranscript')}</strong>
    <DraftModelPicker choice={choice} thinking writing={false} disabled={busy}/>
    <ModelDestination choice={choice} en={en}/>
    <fieldset disabled={busy}>
      <label>{msg(en, 'Proofreading.passages')}
        <select value={method} onChange={e=>methodOf(e.target.value)}>
          <option value="all">{msg(en, 'Proofreading.fullTranscript')} · {total}</option>
          {selection && <option value="selected">{msg(en, 'Proofreading.selection')} · {selection.first}–{selection.last}</option>}
          <option value="range">{msg(en, 'Proofreading.customRange')}</option>
          {!!coverage?.changed.length&&<option value="changed">{msg(en, 'Proofreading.changedSinceLastReview')} · {coverage.changed.length}</option>}
        </select>
      </label>
      {method==='range'&&<div className="minutes-range">
        <label>{msg(en, 'Proofreading.first')}<input type="number" min="1" max={total} value={from} onChange={e=>setFrom(e.target.value)}/></label>
        <label>{msg(en, 'Proofreading.last')}<input type="number" min="1" max={total} value={to} onChange={e=>setTo(e.target.value)}/></label>
      </div>}
      {audio&&!choice.delegated&&choice.ready&&state ? <AudioOption key={destination} en={en} listen={wantsAudio} full={recording.full} native={canListen} local={state.options.local_only} codex={codex}
        count={changed?coverage?.changed.length:first&&last?last-first+1:undefined} set={recording.set}/>:
        <small>{msg(en, 'Proofreading.textOnly')}</small>}
      {!changed&&!!coverage?.reviewed.length&&<label><input type="checkbox" checked={redo} onChange={e=>force(e.target.checked)}/>
        {msg(en, 'Proofreading.recheckReviewedPassages')}</label>}
    </fieldset>
    <small>{msg(en, 'Proofreading.suggestionsOnlyNoChangesToTheTranscript')}</small>
    {choice.delegated && <small>{msg(en, 'MinutesClients.proofread')}</small>}
    {bad&&<p role="alert">{msg(en, 'Proofreading.selectAValidVisibleRange')}</p>}
    {blocked&&<p role="alert">{msg(en, 'Proofreading.chooseALocalModel')}</p>}
    <CheckError error={check.error} en={en}/>
    {busy ? <ManualProgress {...{en,check,query}}/> : <div className="tr-links">
      <button type="button" className="wb-secondary" onClick={()=>edit(false)}>{msg(en, 'Proofreading.cancel')}</button>
      <button type="button" className="wb-primary" disabled={probing||!!bad||!!blocked||!choice.ready||!state||['queued','running'].includes(state.status)}
        onClick={()=>check.mutate({choice,version,listen:wantsAudio,codex_audio:codex,full_audio:wantsAudio&&recording.full||undefined,first,last,changed_only:changed,reuse:changed||!redo},
          {onSuccess:()=>{edit(false);done()}})}>{msg(en, 'Proofreading.startProofreading')}</button>
    </div>}
  </div>
}
