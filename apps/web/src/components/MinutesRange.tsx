import { taskLanguage, type OutputLanguage, type Locale } from '../languages'
import { msg } from '../messages'
import { SlidersHorizontal, ChevronDown } from 'lucide-react'
import { ApiError } from '../api'
import { formatTimestamp } from './mediaTime'
import { CheckError, ManualProgress } from './Proofreading'
import { AudioOption } from './AudioOption'
import { useEffect, useRef, useState } from 'react'
import { preferencesEnabled, type Effort } from '../preferences'
import { useAudioProbe, useProofread, useStateQuery, useRecordingChoice } from './meetingProcessing'
import type { Language } from './draftRequest'
import { DraftModelPicker, IncludedPreferences, ModelDestination } from './DraftModelPicker'
import { useDraftModel } from './useDraftModel'
import { draftCopy } from '../locales/draftAssistant'
import { minutes, type MinutesPreview } from './meetingMinutes'
import './minutes-range.css'

export function MinutesRange({ audio, viewResults, id, caseId, language, first, last, total, change, preview, pending, failed, review, send }: {
  audio?:boolean
  viewResults?:()=>void
  id: string
  caseId?: string
  language: Language
  first: string
  last: string
  total: number
  change: (first: string, last: string) => void
  preview?: MinutesPreview
  pending: boolean
  failed: boolean
  review: (model?: string, reasoning?: Effort, output?: OutputLanguage, target?: Locale) => void
  send: (extend: boolean, reasoning: Effort, preview:MinutesPreview) => void
}) {
  const en = language === 'en'
  const [draft, setDraft] = useState<{first:string;last:string;extend:boolean}>()
  const [sourceOpen, showSources] = useState(false)
  const [extra, extend] = useState<boolean>()
  const [approved, approve] = useState<string>()
  const [precheck, enable] = useState(false)
  const [separate, split] = useState(false)
  const probing=useAudioProbe()
  const [force, redo] = useState(false)
  const [scope, setScope] = useState<'all'|'changed'>('all')
  const check = useProofread(id,caseId)
  const query = useStateQuery(preferencesEnabled() || viewResults ? id : '',caseId,check.isPending)
  const state = query.data
  const policy = state?.options
  const choice = useDraftModel(true,true,{meetingModel:policy?.model,localOnly:policy?.local_only,manualClient:true})
  const other = useDraftModel(true,false,{meetingModel:policy?.model,localOnly:policy?.local_only})
  const delegated = choice.delegated
  const proof = separate ? other : choice
  const checking = check.isPending
  const blocked = !!policy?.local_only && choice.option?.remote !== false
  const extension = !delegated && (extra ?? choice.settings?.extend ?? false)
  const effort = choice.workspace ? choice.effort : undefined
  const template=choice.settings?.ai.template
  const requested = useRef('')
  const from=Number(first), to=Number(last)
  const full=from===1 && to===total
  const validRange = (x:number,y:number)=>Number.isInteger(x)&&Number.isInteger(y)&&x>=1&&y<=total&&x<=y
  const inRange=(n:number)=>n>=from&&n<=to
  const coverage=state?.coverage
  const visible=coverage?.available.filter(inRange)
  const count=visible?.length??preview?.sources.length??to-from+1
  const reviewed=coverage?.reviewed.filter(inRange).length??0
  const changed=coverage?.changed.filter(inRange).length??0
  const pendingItems=state?.review.findings?.filter(f=>f.number&&inRange(f.number)).length??0
  const done=!!count&&count===reviewed&&!changed
  const runCheck=!delegated&&precheck&&(!done||force)
  const canListen=audio&&proof.canListen&&(!policy?.local_only||proof.option?.remote===false)
  const proofTarget=JSON.stringify([id,caseId,state?.version,state?.review.id,from,to,scope,force,runCheck,audio,proof.ready,proof.model,proof.accountId,!!policy?.local_only])
  const recording=useRecordingChoice(proofTarget)
  const codex=audio&&!policy?.local_only?recording.codex:undefined
  const hear=recording.listen&&(!!codex||!!canListen)
  const valid=validRange(from,to)&&visible?.length!==0
  const selected = choice.model || (choice.external ? choice.selected : undefined)
  const targetLanguage = taskLanguage(language, choice.output ?? choice.settings?.ai.language)
  const selectionKey = JSON.stringify([targetLanguage,first,last,choice.accountId,choice.model,choice.revision,effort,choice.output])
  const key = JSON.stringify([selectionKey,state?.version,state?.review.id])
  const custom=!!draft
  useEffect(()=>{
    if (blocked || checking || pending || choice.loading || !valid || failed || preview && requested.current===key) return
    const timer=window.setTimeout(()=>{ requested.current=key;review(selected,effort,choice.output,targetLanguage) },0)
    return ()=>window.clearTimeout(timer)
  },[blocked,checking,pending,choice.loading,valid,failed,key,review,selected,preview,effort,choice.output,targetLanguage])
  const snapshot=JSON.stringify([selectionKey,proof.model,proof.effort,proof.accountId])
  const stop=check.cancel
  useEffect(()=>()=>stop(),[snapshot,stop])
  useEffect(()=>{setDraft(undefined);showSources(false)},[first,last])
  const prepared=requested.current===key && !!preview && choice.matches(preview) && !!preview.sources.length
  const stale=!!preview&&requested.current===key&&choice.ready&&!prepared
  const disabled=!prepared||!valid||pending||checking||delegated&&approved!==preview?.token||!!(state&&['queued','running'].includes(state.status))||
    runCheck&&(probing||scope==='changed'&&!changed&&!force||!state?.version||!proof.ready||!!policy?.local_only&&proof.option?.remote!==false)
  const inputErr=!!draft&&!validRange(Number(draft.first),Number(draft.last))
  const empty=!!draft&&coverage&&!coverage.available.some(n=>n>=Number(draft.first)&&n<=Number(draft.last))
  const update=(x:string,y:string)=>{
    setDraft(undefined)
    if(x!==first||y!==last){requested.current='';change(x,y)}
  }
  function start(){
    if(!preview||disabled)return
    if(!runCheck||!state?.version){send(extension,choice.effort,preview);return}
    check.mutate({choice:proof,first:from,last:to,version:state.version,listen:hear,codex_audio:codex,full_audio:hear&&recording.full||undefined,reuse:!force,
      changed_only:scope==='changed'&&!force,
      after:async signal=>{
        // Rebind the generation ticket to the new review, never to a different transcript.
        const next=await minutes.preview(id,from,to,targetLanguage,signal,selected,effort,caseId,choice.output)
        signal.throwIfAborted()
        if(!choice.matches(next)||next.revision!==preview.revision||next.sources.length!==preview.sources.length||
          next.sources.some((p,i)=>p.id!==preview.sources[i].id||p.text!==preview.sources[i].text||
            p.speaker!==preview.sources[i].speaker||p.start_ms!==preview.sources[i].start_ms||p.end_ms!==preview.sources[i].end_ms))
          throw new ApiError(409,'preview_changed')
        send(extension,choice.effort,next)
      }})
  }
  const label=runCheck?(msg(en, 'MinutesRange.checkAndOrganize')):(msg(en, 'MinutesRange.startOrganizing'))
  return <div className="minutes-scope">
    <div className="minutes-setup">
      <span className={'scope-label'+(!full?' partial':'')}>{full?(msg(en, 'MinutesRange.entireMeeting')):(msg(en, 'MinutesRange.passages'))+first+'–'+last+(en?'':' 段')} · {count}{msg(en, 'MinutesRange.passages2')}</span>
      <DraftModelPicker choice={choice} thinking disabled={checking}/>
    </div>
    <ModelDestination choice={choice} en={en}/>
    {template && <small>{msg(en, 'MinutesRange.template')} · {template}</small>}
    {!full&&!custom&&<button type="button" className="wb-text-button" disabled={checking} onClick={()=>update('1',String(total))}>{msg(en, 'MinutesRange.useEntireMeeting')}</button>}
    {prepared&&!!preview.hidden?.length&&<p className="minutes-note">{msg(en, 'MinutesRange.hiddenPassagesSkipped')} · {preview.hidden.length}</p>}
    {prepared&&!!preview.batches&&preview.batches>1&&<small className="minutes-note">{msg(en, 'MinutesRange.sourceBatches')}{preview.batches}{en?'':' 批'}</small>}
    {delegated && <fieldset className="check-first" disabled={!prepared || pending}>
      <small>{msg(en, choice.option?.source === 'claude_code' ? 'MinutesClients.claudeUsage' : 'MinutesClients.googleUsage')}</small>
      <label><input type="checkbox" checked={!!preview && approved === preview.token}
        onChange={event=>approve(event.target.checked ? preview?.token : undefined)}/>
        <span>{msg(en, 'MinutesClients.approve', { provider: choice.service })} <bdi>{choice.option?.email}</bdi></span></label>
    </fieldset>}
    {!delegated && state?.version && <fieldset className="check-first" disabled={checking}>
      {done&&!force?<div className="tr-links"><span>{msg(en, 'MinutesRange.alreadyChecked')}</span>
        <button type="button" className="wb-text-button" onClick={()=>{redo(true);enable(true)}}>{msg(en, 'MinutesRange.recheck')}</button></div>:
        <label><input type="checkbox" checked={precheck} onChange={e=>{enable(e.target.checked);redo(false);recording.set(false,false)}}/>
          {force?msg(en, 'MinutesRange.recheckBeforeOrganizing'):msg(en, 'MinutesRange.checkBeforeOrganizing')}</label>}
      {!!pendingItems&&<small>{msg(en, 'MinutesRange.pendingSuggestions', { pendingItems })} · <button type="button" className="wb-text-button" onClick={()=>viewResults?.()}>{msg(en, 'MinutesRange.viewAISuggestions')}</button></small>}
      {!!changed&&<small>{msg(en, 'MinutesRange.passagesChanged', { changed })}</small>}
      {runCheck&&<>
        {(changed>0||scope==='changed')&&!force&&<label><input type="checkbox" checked={scope==='changed'} onChange={e=>setScope(e.target.checked?'changed':'all')}/>{msg(en, 'MinutesRange.onlyChangedPassages')}</label>}
        <label><input type="checkbox" checked={separate} onChange={e=>{split(e.target.checked);recording.set(false,false)}}/>{msg(en, 'MinutesRange.useAnotherProofreadingModel')}</label>
        {separate&&<><DraftModelPicker choice={other} thinking writing={false} disabled={checking}/><ModelDestination choice={other} en={en}/></>}
        {policy?.local_only&&proof.option?.remote!==false&&<p role="alert">{msg(en, 'MinutesRange.selectALocalProofreadingModel')}</p>}
        {audio&&proof.ready&&<AudioOption key={proofTarget} en={en} native={!!canListen} local={policy?.local_only} listen={hear} full={recording.full} count={count} codex={codex}
          set={recording.set}/>}
        <small>{msg(en, 'MinutesRange.unresolvedPassagesWillBeFlaggedInThe')}</small>
      </>}
    </fieldset>}
    {extension&&!custom&&<p className="minutes-note">{msg(en, 'MinutesRange.willCompareThisDraftWithOtherMeetings')}</p>}
    {blocked&&<p role="alert">{msg(en, 'MinutesRange.chooseALocalModel')}</p>}
    {!valid&&<p role="alert">{msg(en, 'MinutesRange.chooseARangeWithVisiblePassages')}</p>}
    {stale&&<p role="alert">{preview.subscription_error?msg(en, 'MinutesRange.modelUnavailableChooseAnotherOrRetry'):msg(en, 'MinutesRange.theAccountOrModelChangedRetry')}</p>}
    <CheckError error={check.error} en={en}/>
    {!custom&&!blocked&&(checking?<ManualProgress {...{en,check,query}}/>
      :failed||stale?<button className="wb-secondary" type="button" disabled={!valid||pending}
        onClick={()=>{requested.current=key;choice.reload();review(selected,effort,choice.output,targetLanguage)}}>{draftCopy[language].retry}</button>:
      <button className="wb-primary begin-minutes" type="button" disabled={disabled}
        onClick={start}>{label}{full||!valid?'':msg(en, 'MinutesRange.passages3', { count })}</button>)}
    <div className="minutes-range-source">
      <button className="wb-text-button more-options" type="button" aria-expanded={custom} disabled={checking}
        onClick={()=>{showSources(false);setDraft(custom?undefined:{first,last,extend:extension})}}>
        <SlidersHorizontal size={16}/>{msg(en, 'MinutesRange.options')}<ChevronDown size={15}/></button>
      {draft&&<div className="scope-edit" onKeyDown={e=>{if(e.key==='Escape'){e.stopPropagation();setDraft(undefined)}}}>
        {sourceOpen&&preview?<div className="minutes-sources">
          <button type="button" className="wb-text-button" onClick={()=>showSources(false)}>{msg(en, 'MinutesRange.backToOptions')}</button>
          <p className="minutes-note">{choice.service}{msg(en, 'MinutesRange.usesThesePassagesSpeakersDatesTimesAnd')}</p>
          {choice.settings&&<IncludedPreferences output={choice.output} settings={choice.settings} en={en}/>}
          <ol start={preview.first} tabIndex={0} aria-label={msg(en, 'MinutesRange.selectedPassages')}>
            {preview.sources.map(source=><li key={source.id} value={source.number}>
              <small>{[source.meeting_date,source.speaker,source.start_ms!=null?formatTimestamp(source.start_ms):null].filter(Boolean).join(' · ')}</small>
              <div>{source.text}</div></li>)}
          </ol>
        </div>:<>
          <div className="minutes-range">
            <label>{msg(en, 'MinutesRange.firstPassage')}<input type="number" min={1} max={total} value={draft.first} onChange={e=>setDraft({...draft,first:e.target.value})}/></label>
            <label>{msg(en, 'MinutesRange.lastPassage')}<input type="number" min={1} max={total} value={draft.last} onChange={e=>setDraft({...draft,last:e.target.value})}/></label>
          </div>
          {(inputErr||empty)&&<p role="alert">{msg(en, 'MinutesRange.checkTheRangeAndIncludeAVisible')}</p>}
          {choice.workspace&&!delegated&&<label className="minutes-extend"><input type="checkbox" checked={draft.extend} onChange={e=>setDraft({...draft,extend:e.target.checked})}/>
            {msg(en, 'MinutesRange.compareWithOtherMeetingsAfterOrganizing')}</label>}
          {preview&&draft.first===first&&draft.last===last&&<button type="button" className="wb-text-button" onClick={()=>showSources(true)}>{msg(en, 'MinutesRange.reviewSourceText')} · {preview.sources.length}{msg(en, 'MinutesRange.passages2')}</button>}
          <div className="scope-confirm"><button className="wb-text-button" type="button" onClick={()=>setDraft(undefined)}>{msg(en, 'MinutesRange.cancel')}</button>
          <button type="button" className="wb-secondary" disabled={!!inputErr||!!empty} onClick={()=>{extend(draft.extend);update(draft.first,draft.last)}}>{msg(en, 'MinutesRange.applyOptions')}</button></div>
        </>}
      </div>}
    </div>
  </div>
}
