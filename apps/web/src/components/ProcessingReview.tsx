import { chinese } from '../languages'
import { labelColumn } from '../languages'
import { msg } from '../messages'
import { useState } from 'react'
import { canListen, useModels } from '../preferences'

import { AudioRequest } from './Proofreading'
import type { TranscriptSegment } from '../types'
import { Citations, Context, Listen, type PlaybackFor } from './ReviewSources'
import { sourcePosition } from './mediaTime'
import { codexAvailable, codexMessages } from './meetingProcessing'
import type { Finding, State } from './meetingProcessing'
import type { TextEdit } from './useSaveEdits'

function correction(f: Finding): TextEdit | undefined {
  if (!f.before || f.revision === undefined || !f.replacement?.trim() || !f.quote?.trim()) return
  const at = f.before.indexOf(f.quote)
  if (at < 0 || at !== f.before.lastIndexOf(f.quote) || f.replacement === f.quote) return
  return { id:f.segment_id, before:f.before, revision:f.revision, text:f.before.replace(f.quote, () => f.replacement),
    finding_ids:f.id ? [f.id] : undefined }
}

function Difference({ before, after }: { before: string; after: string }) {
  const a = Array.from(before), b = Array.from(after)
  let start = 0, end = 0
  while (start < a.length && a[start] === b[start]) start++
  while (end < Math.min(a.length,b.length)-start && a.at(-1-end) === b.at(-1-end)) end++
  return <p>{a.slice(0,start)}<del>{a.slice(start,a.length-end)}</del><ins>{b.slice(start,b.length-end)}</ins>{a.slice(a.length-end)}</p>
}

function selectedEdits(findings:Finding[]) {
  const groups = new Map<string,Finding[]>()
  for (const finding of findings) groups.set(finding.segment_id,[...groups.get(finding.segment_id) ?? [],finding])
  const edits: TextEdit[] = []
  for (const group of groups.values()) {
    const edit = correction(group[0])
    if (!edit) return
    let text = edit.before, limit = text.length
    for (const f of group.sort((a,b) => edit.before.indexOf(b.quote)-edit.before.indexOf(a.quote))) {
      const at = edit.before.indexOf(f.quote)
      if (!correction(f) || f.before!==edit.before || f.revision!==edit.revision || at+f.quote.length>limit) return
      text = text.slice(0,at)+f.replacement+text.slice(at+f.quote.length)
      limit = at
    }
    edits.push({...edit,text,finding_ids:group.map(f=>f.id!)})
  }
  return edits
}

export type ReviewActions = {
  playback?: PlaybackFor
  edit?: (row: TranscriptSegment,hide?:boolean) => void
}
type Save = (args:{action:string;segment_id?:string;item_id?:string;keep_ids?:string[]})=>void
type Props = ReviewActions & {id:string;data:State; en:boolean; disabled:boolean; save:Save}

function sourceRow(f:Finding):TranscriptSegment {
  return {id:f.segment_id,sequence:(f.number ?? 1)-1,text:f.before ?? f.quote,start_ms:f.start_ms ?? null,
    end_ms:f.end_ms ?? null,avg_logprob:null,overlap:false,speaker:null}
}

function HideGroup({id,group,en,disabled,save,apply,playback,hear,audio}:{
  audio:boolean;
  hear?:(number:number)=>void; id:string; group:Finding[]; en:boolean; disabled:boolean; save:Save
  apply:(edits:TextEdit[])=>void; playback?: PlaybackFor
}) {
  const [skip,exclude]=useState<string[]>([])
  const selected=group.filter(f=>!skip.includes(f.segment_id))
  const blocked=disabled||!selected.length||selected.some(f=>!f.before||!f.id||f.revision===undefined)
  return <article className="processing-review">
    <strong>{group[0].before}</strong>
    <p>{group[0].reason}</p>
    {group.map(f=>{
      const row=sourceRow(f)
      const checked=!skip.includes(f.segment_id)
      return <div key={f.id} className="tr-links">
        <label><input type="checkbox" checked={checked} disabled={disabled} onChange={()=>
          exclude(checked?[...skip,row.id]:skip.filter(k=>k!==row.id))}/>
          {msg(en, 'ProcessingReview.passage', { number: f.number })}{row.end_ms!==null && row.end_ms>0 && ' · '+sourcePosition(row)}</label>
        <Listen row={row} en={en} playback={playback}/>
        {audio&&<small>{evidence(f.audio,en)}</small>}
        {hear && f.number && f.audio!=="changed" && <button type="button" className="wb-text-button" disabled={disabled} onClick={()=>hear(f.number!)}>{msg(en, 'ProcessingReview.checkAudio')}</button>}
        <Context id={id} row={row} en={en}/>
      </div>
    })}
    <div className="tr-links">
      <button type="button" className="wb-secondary" disabled={blocked} onClick={()=>apply(selected.map(f=>({
        id:f.segment_id,revision:f.revision!,before:f.before!,text:'',hide:true
      })))}>{msg(en, 'ProcessingReview.hideSelected')} ({selected.length})</button>
      <button type="button" className="wb-text-button" disabled={blocked}
        onClick={()=>save({action:'keep',keep_ids:selected.map(f=>f.id!)})}>{msg(en, 'ProcessingReview.keepSelected')}</button>
    </div>
  </article>
}

function evidence(state:string|undefined,en:boolean){
  switch(state){
    case 'listened':return msg(en, 'ProcessingReview.audioReviewed')
    case 'updated':return msg(en, 'ProcessingReview.updatedTextAudioUnchecked')
    case 'changed':return msg(en, 'ProcessingReview.passageChangedRecheckTheText')
    case 'unclear':return msg(en, 'ProcessingReview.audioUnclear')
    case 'unverified':return msg(en, 'ProcessingReview.audioNotVerified')
    case 'deferred':return msg(en, 'ProcessingReview.awaitingAudioReview')
    case 'skipped':return msg(en, 'ProcessingReview.audioSkipped')
    default:return msg(en, 'ProcessingReview.textOnly')
  }
}

const problems:Record<string,[string,string,string]>={
  ...codexMessages,
  subscription:['ChatGPT 訂閱連線不接受錄音', 'ChatGPT subscription does not accept recordings', 'ChatGPT 订阅连接不接受录音'],
  unsupported:['模型不支援音訊', 'Audio not supported', '模型不支持音频'],
  no_recording:['找不到可用的錄音', 'No verified recording', '找不到可用的录音'],
  source_changed:['錄音或原句已變更', 'Recording or transcript changed', '录音或原句已变更'],
  timing:['時間不可靠、超出範圍或原句過長', 'Unreliable timing, overlapping scope or oversized text', '时间不可靠、超出范围或原句过长'],
  decode:['無法讀取或驗證錄音', 'Recording verification or decoding failed', '无法读取或验证录音'],
  rejected:['服務拒絕音訊格式', 'Audio request rejected', '服务拒绝音频格式'],
  auth:['請重新確認連線權限', 'Check connection access', '请重新确认连接权限'],
  quota:['服務暫時限流或額度不足', 'Rate or quota limit', '服务暂时限流或额度不足'],
  invalid_reply:['模型回覆無法對應原句', 'Invalid or ambiguous response', '模型回复无法对应原句'],
  timeout:['連線逾時', 'Timed out', '连接超时'],
  connection:['連線中斷', 'Connection interrupted', '连接中断'],
}

export function ProcessingReview({id,caseId,audio,data,en,playback,edit,disabled,refreshing,apply,save}: Props & {
  caseId?:string;audio:boolean
  refreshing:boolean
  apply:(edits:TextEdit[])=>void
}) {
  const [checked, select] = useState<string[]>([])
  const [request,open]=useState<{action:'single'|'retry'|'more';number?:number}>()
  const summary=data.review.recording
  const models=useModels({enabled:audio}).data
  const supported=(!data.options.local_only&&codexAvailable())||models?.some(m=>m.available&&canListen(m)&&(!data.options.local_only||!m.remote))
  const hear=audio&&supported?(number:number)=>open({action:'single',number}):undefined
  const [showHidden,show]=useState(false)
  const findings=data.review.findings ?? []
  const pending=findings.filter(f=>!f.hide)
  const groups=new Map<string,Finding[]>()
  for(const f of findings) if(f.hide){
    const key=f.before ?? f.segment_id
    if(!groups.has(key)) groups.set(key,[])
    groups.get(key)!.push(f)
  }
  const hiding=groups.size>0 && (showHidden || !pending.length)
  const chosen = pending.filter(f=>f.id && checked.includes(f.id))
  const edits = selectedEdits(chosen)
  const batch=pending.filter(f=>f.id&&correction(f)).length>1
  return <>
    <div className="tr-links review-summary" role="status">
      {data.coverage&&<small>{msg(en, 'ProcessingReview.textChecked')} {data.coverage.reviewed.length} / {data.coverage.available.length}</small>}
      {!!summary?.total && <small>{msg(en, 'ProcessingReview.audioClipsReviewed')} {summary.done} / {summary.total}
        {!!summary.unclear && (msg(en, 'ProcessingReview.unclear'))+summary.unclear}</small>}
      {!summary?.total && data.review.audio && <small>{data.review.model} · {evidence(data.review.audio,en)}</small>}
      {summary?.codex_models?.map(model=><small key={model}>Codex · {model}</small>)}
      {!!summary?.skipped && <small>{msg(en, 'ProcessingReview.skippedPassages')}{summary.skipped}{!en&&' 句'}</small>}
      {summary?.reasons.map(r=><small key={r}>{problems[r]?.[labelColumn(en)]}</small>)}
      {audio && !supported && models && !summary?.total && <small>{msg(en, 'ProcessingReview.noAudioCapableConnectionAvailable')}</small>}
    </div>
    {audio && supported && (!!summary?.failed || !!summary?.deferred) && <div className="tr-links review-actions">
      {!!summary?.failed && <button type="button" className="wb-secondary" disabled={disabled} onClick={()=>open({action:'retry'})}>
        {msg(en, 'ProcessingReview.retryFailedPassages')} · {summary.failed}{!en&&' 句'}…</button>}
      {!!summary?.deferred && <button type="button" className="wb-secondary" disabled={disabled} onClick={()=>open({action:'more'})}>
        {msg(en, 'ProcessingReview.reviewRemainingPassages')} · {summary.deferred}{!en&&' 句'}…</button>}
    </div>}
    {request&&audio&&<AudioRequest {...{id,en,caseId,...request}} close={()=>open(undefined)}/>}
    {!!groups.size && <div className="tr-switch">
      <button type="button" aria-pressed={!hiding} disabled={!pending.length} onClick={()=>show(false)}>{msg(en, 'ProcessingReview.corrections')} · {pending.length}</button>
      <button type="button" aria-pressed={hiding} onClick={()=>show(true)}>{msg(en, 'ProcessingReview.suggestedHides')} · {findings.length-pending.length}</button>
    </div>}
    {hiding && <>
      <p>{msg(en, 'ProcessingReview.skipThesePassagesInReadingSearchAnd')}{audio&&(msg(en, 'ProcessingReview.audioStaysIntact'))}</p>
      {Array.from(groups.values()).map(group=><HideGroup key={group[0].id} {...{id,group,en,playback,save,apply,hear,audio}} disabled={disabled||refreshing}/>)}
    </>}
    {!hiding && batch && <div className="tr-links tr-batch">
      {chosen.length ? <>
        <button type="button" disabled={disabled || !edits} className="wb-primary" onClick={()=>edits && apply(edits)}>
          {msg(en, 'ProcessingReview.applySelected')} · {chosen.length}</button>
        <button type="button" className="wb-text-button" onClick={()=>select([])}>{msg(en, 'ProcessingReview.clearSelection')}</button>
        {!edits && <span role="alert">{msg(en, 'ProcessingReview.overlappingEditsApplySeparately')}</span>}
      </> : <span>{msg(en, 'ProcessingReview.selectMultipleCorrectionsToApplyThemTogether')}</span>}
    </div>}
    {!hiding && pending.map((f,i) => {
      const change = correction(f)
      const row = sourceRow(f)
      const key=f.id
      return <article className="processing-review" key={key ?? i}>
        <div className="tr-links">
          {batch && change && key && <label><input type="checkbox" disabled={disabled} checked={checked.includes(key)}
            onChange={e=>select(e.target.checked ? [...checked,key] : checked.filter(k=>k!==key))}/>{msg(en, 'ProcessingReview.selectCorrection')}</label>}
          <small>{f.number && (msg(en, 'ProcessingReview.passage', { number: f.number }))}
            {row.start_ms!==null && !!row.end_ms && ' · '+sourcePosition(row)}
            {audio && ' · '+evidence(f.audio,en)}
            {(f.priority ?? 0)>=3 && (msg(en, 'ProcessingReview.highPriority'))}</small>
        </div>
        {change ? <Difference before={change.before} after={change.text}/> : <p>{row.text}</p>}
        <p>{!change && !f.replacement && f.quote!==row.text && <strong>「{f.quote}」 </strong>}
          {f.reason}{!change && f.replacement && ' · '+f.quote+' → '+f.replacement}</p>
        <div className="tr-links">
          {change && <button type="button" className="wb-text-button tr-accept" disabled={disabled} onClick={() => apply([change])}>{msg(en, 'ProcessingReview.apply')}</button>}
          {edit && f.before && <button type="button" className="wb-text-button" disabled={disabled} onClick={()=>edit(row,true)}>{msg(en, 'ProcessingReview.hidePassage')}</button>}
          {key && <button type="button" className="wb-text-button" disabled={disabled || refreshing} onClick={()=>save({action:'keep',segment_id:f.segment_id,item_id:key})}>{msg(en, 'ProcessingReview.keepOriginal')}</button>}
          {pending.some(other=>other!==f && other.segment_id===f.segment_id) &&
            <button type="button" className="wb-text-button" disabled={disabled || refreshing} onClick={() => save({action:'keep',segment_id:f.segment_id})}>{msg(en, 'ProcessingReview.keepThisPassage')}</button>}
          {edit && f.before && <button type="button" className="wb-text-button" onClick={()=>edit(row)}>{msg(en, 'ProcessingReview.edit')}</button>}
          <Listen row={row} en={en} playback={playback}/>
          {hear && f.number && f.audio!=="changed" && <button type="button" className="wb-text-button" disabled={disabled} onClick={()=>hear(f.number!)}>{msg(en, 'ProcessingReview.checkAudio')}</button>}
          <Context id={id} row={row} en={en}/>
        </div>
      </article>
    })}
  </>
}

export function MinutesChecks({id,data,en,playback,disabled,save}:Props){
  const labels:Record<string,string> = en ? {summary:'Summary',highlights:'Highlight',decisions:'Decision',actions:'Action',questions:'Question'}
    : {summary:'摘要',highlights:chinese('重點', '重点'),decisions:chinese('決議', '决议'),actions:chinese('待辦', '待办'),questions:chinese('問題', '问题')}
  const entries: (State['suggestions'][number] | NonNullable<State['pending']>[number])[] = [...data.suggestions,...(data.pending??[])]
  return <>
    {entries.map(item=>{
      const [section,index] = item.location.split(':')
      const suggestion='previous' in item ? item : undefined
      const previous=suggestion?.previous ?? item.text
      const changed=suggestion && !suggestion.stale && suggestion.text && suggestion.text!==previous
      const marked=previous.includes('【待確認】')
      return <article key={item.id} className="processing-review">
        <strong>{labels[section]}{section!=='summary' && ' '+(Number(index)+1)}</strong>
        {changed && suggestion ? <Difference before={previous} after={suggestion.text}/> : <p>{previous}</p>}
        {suggestion?.stale ? <small>{msg(en, 'ProcessingReview.sourcesChangedAgainCheckTheCurrentSources')}</small> :
          changed ? <small>{msg(en, 'ProcessingReview.theTranscriptChangedCompareTheProposedEdit')}</small> :
          <small>{msg(en, 'ProcessingReview.doesThisPassageStillMatchTheTranscript')}</small>}
        {!!item.unresolved?.length && <p>{msg(en, 'ProcessingReview.transcriptSuggestionsRemainSeparate')}</p>}
        <Citations id={id} refs={item.citations} en={en} playback={playback}/>
        <div className="tr-links">
          {changed && <button className="wb-text-button tr-accept" type="button" disabled={disabled} onClick={()=>save({action:'apply',item_id:item.id})}>{msg(en, 'ProcessingReview.acceptSuggestion')}</button>}
          <button className="wb-text-button tr-accept" type="button" disabled={disabled}
            onClick={()=>save({action:suggestion?'retain':'confirm',item_id:item.id})}>
            {marked ? msg(en, 'ProcessingReview.confirmAndRemoveFlag') : msg(en, 'ProcessingReview.confirmCurrentText')}
          </button>
        </div>
      </article>
    })}
  </>
}
