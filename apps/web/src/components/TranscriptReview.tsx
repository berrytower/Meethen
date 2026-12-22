import { chinese } from '../languages'
import { labelColumn } from '../languages'
import { msg } from '../messages'
import { ListChecks, ChevronDown } from 'lucide-react'
import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { useSaveEdits, type TextEdit } from './useSaveEdits'
import { ApiError, caseQuery, request } from '../api'
import { draftsEnabled } from '../draftMode'
import type { TranscriptSegment } from '../types'
import { sourcePosition } from './mediaTime'
import { Proofreading } from './Proofreading'
import { Context, Listen, type PlaybackFor } from './ReviewSources'
import { useMeetingOptions, type ReviewPanel } from './meetingProcessing'
import './transcriptReview.css'

const reasons = {
  duplicate: ['跨段重複', 'Repeated passage', '跨段重复'], promotion: ['疑似無關口播或字幕', 'Possible unrelated promotion or credits', '疑似无关口播或字幕'],
  decision: ['決議', 'Decision', '决议'], negation: ['否定語意', 'Negation', '否定语意'], amount: ['金額或比例', 'Amount or rate', '金额或比例'],
  date: ['日期或期限', 'Date or deadline', '日期或期限'], owner: ['負責人', 'Owner', '负责人'], repeat: ['重複用詞', 'Repetition', '重复用词'],
  overlap: ['重疊發言', 'Overlapping speech', '重叠发言'], unclear: ['辨識不清', 'Unclear wording', '识别不清'],
}
type Passage = TranscriptSegment
type Finding = { hide?:boolean; reason: string; quote: string; replacement: string }
type LocalHint = Candidate & Pick<Finding,'quote'|'replacement'> & {
  count:number; alternatives:number; confidence:'history'|'context'|'ambiguous'
}
function localReason(item:LocalHint,en:boolean) {
  const counts = msg(en, 'TranscriptReview.previouslyCorrectedInPassages', { count: item.count })
  if (item.confidence === 'context') return counts + (msg(en, 'TranscriptReview.nearbyWordingSupportsThisSpelling'))
  if (item.confidence === 'ambiguous') return counts + (item.alternatives > 1
    ? msg(en, 'TranscriptReview.spellingsCheckTheMeaning', { alternatives: item.alternatives })
    : msg(en, 'TranscriptReview.repeatedTermCheckEachOccurrence'))
  return counts + (msg(en, 'TranscriptReview.historyOnlyVerifyInThisMeeting'))
}
type Candidate = { passage: Passage; reasons?: (keyof typeof reasons)[]; finding?: Finding; revision?: string | null }
type Queue = { revisions?:Record<string,string>; hidden?:number; version: string; scanned: number; total: number; items: Candidate[] }
type ReviewProps = {
  id: string; caseId?: string; en: boolean; audio: boolean; reveal?:{panel:NonNullable<ReviewPanel>}; total?:number; selection?:{first:number;last:number}|null
  returnToMinutes?:()=>void
  draft?:boolean
  playback?: PlaybackFor
  edit: (row: Passage, suggestion?: string,hide?:boolean) => void
}



function selectedEdits(items: Candidate[], selected: number[]) {
  const edits = new Map<string, TextEdit>()
  // Offsets refer to the original passage. Apply the rightmost change first.
  const targets = selected.map(i => items[i]).map(({ passage, revision, finding }) => ({
    passage, revision, finding, at: finding ? passage.text.indexOf(finding.quote) : -1,
  })).sort((a, b) => b.at - a.at)
  for (const { passage: { id, text }, revision, finding, at } of targets) {
    if (revision === undefined || !finding?.replacement || at < 0) continue
    const edit = edits.get(id) ?? { id, revision, before: text, text }
    edit.text = edit.text.slice(0, at) + finding.replacement + edit.text.slice(at + finding.quote.length)
    edits.set(id, edit)
  }
  return [...edits.values()]
}

function Entries({ items, en, playback, edit, id, caseId, revisions }: ReviewProps & { items: Candidate[]; revisions?:Queue['revisions'] }) {
  const client=useQueryClient()
  const refresh=()=>client.invalidateQueries({queryKey:['review-candidates',id]})
  const confirm=useMutation({
    retry:false,
    mutationFn:(row:Passage)=>request('/meetings/'+encodeURIComponent(id)+'/review-candidates/confirm'+caseQuery(caseId),{
      method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({id:row.id,before:row.text,revision:revisions?.[row.id]??null}),
    }),
    onSuccess:refresh,
    onError:refresh,
  })
  const [selected, select] = useState<number[]>([])
  const save = useSaveEdits(id, caseId, () => select([]))
  return <>
    {confirm.isError && <p role="alert">{msg(en, 'TranscriptReview.couldNotConfirmCheckTheLatestPassage')}</p>}
    <ol>{items.map(({ passage, reasons: codes, finding, revision }, index) => {
    const suggestion = finding?.replacement && passage.text.replace(finding.quote, () => finding.replacement)
    return <li key={passage.id + ':' + (finding ? index : '')}>
      <div className="tr-links">
        <strong>{sourcePosition(passage)}</strong>
        <span>{finding?.reason || codes?.map(key => reasons[key][labelColumn(en)]).join(' · ')}</span>
      </div>
      <p>{passage.text}</p>
      {suggestion && finding && <p><del>{finding.quote}</del> → <ins>{finding.replacement}</ins></p>}
      <div className="tr-links">
        {suggestion && revision !== undefined && <label>
          <input type="checkbox" disabled={save.isPending} checked={selected.includes(index)} onChange={event => {
            select(event.target.checked ? [...selected, index] : selected.filter(i => i !== index))
          }}/> {msg(en, 'TranscriptReview.apply')}
        </label>}
        <Listen row={passage} en={en} playback={playback}/>
        {!finding && <button type="button" className="wb-text-button tr-accept" disabled={confirm.isPending && confirm.variables.id===passage.id}
          onClick={()=>confirm.mutate(passage)}>{msg(en, 'TranscriptReview.correctAsWritten')}</button>}
        <button type="button" className="wb-text-button" onClick={()=>edit(passage,undefined,true)}>{msg(en, 'TranscriptReview.hidePassage')}</button>
        <button type="button" className="wb-text-button" onClick={() => edit(passage, suggestion || undefined)}>
          {suggestion ? msg(en, 'TranscriptReview.reviewCorrection') : msg(en, 'TranscriptReview.editPassage')}
        </button>
        <Context id={id} row={passage} en={en}/>
      </div>
    </li>
  })}</ol>
    {!!selected.length && <button type="button" disabled={save.isPending} className="wb-primary" onClick={() => save.mutate(selectedEdits(items, selected))}>
      {msg(en, 'TranscriptReview.saveSelectedCorrections')} ({selected.length})
    </button>}
    {save.isError && <p role="alert">{msg(en, 'TranscriptReview.unableToSaveTheseCorrectionsCheckFor')}</p>}
  </>
}

function ReviewActions({ data, done, more, ...props }: ReviewProps & { data:Queue; done:()=>void; more:ReactNode }) {
  const policy = useMeetingOptions(props.id, props.caseId)
  const { en } = props
  const [tab, setTab] = useState<'local'|'terms'>('local')
  const open = tab === 'terms'
  const hints = useQuery({
    queryKey: ['learned-terms', props.id, props.caseId, data.version], enabled: open, retry: false, gcTime: 0,
    queryFn: ({ signal }) => request<LocalHint[]>(
      '/meetings/' + encodeURIComponent(props.id) + '/learned-terms' + caseQuery(props.caseId), { signal }),
  })
  return <>
    <div className="tr-switch" role="group" aria-label={msg(en, 'TranscriptReview.reviewList')}>
      <button type="button" aria-pressed={tab==='local'} onClick={()=>setTab('local')}>{msg(en, 'TranscriptReview.priorityPassages')} · {data.total}</button>
      <button type="button" aria-pressed={open} onClick={()=>setTab('terms')}>{msg(en, 'TranscriptReview.learnedTerms')}{hints.data ? ' · '+hints.data.length : ''}</button>
    </div>
    {policy && <Proofreading {...props} version={data.version} total={props.total||data.scanned} done={done}/>}
    {tab==='local' && <><Shortlist {...props} data={data}/>{more}</>}
    {open && (hints.isError ? <p role="alert">{msg(en, 'TranscriptReview.couldNotLoadTerms')}</p>
      : !hints.data ? <p role="status">{msg(en, 'TranscriptReview.loading')}</p>
      : hints.data.length === 0 ? <p role="status">{msg(en, 'TranscriptReview.noTermsNeedReview')}</p>
      : <><p>{msg(en, 'TranscriptReview.basedOnCorrectionsSavedOnThisDevice')}</p>
        <Entries key={data.version+':'+hints.dataUpdatedAt} {...props} items={hints.data.map(item => ({...item,
          finding: {quote: item.quote, replacement: item.replacement,reason: localReason(item,en)}
        }))}/></>)}
  </>
}

function Shortlist({data,...props}:ReviewProps & {data:Queue}) {
  return <>
    <p>{!data.total ? msg(props.en, 'TranscriptReview.noPriorityPassagesLeft')
      : props.en ? `Scanned ${data.scanned} passages. Showing ${data.items.length} priority checks from the local scan.`
      : chinese('本機掃描 ', '本地扫描 ') + data.scanned + ' 句' + (data.total > data.items.length ? chinese('，顯示前 ', '，显示前 ') + data.items.length + ' 句' : '') + '。'}</p>
    <Entries {...props} items={data.items} revisions={data.revisions}/>
  </>
}

export function TranscriptReview({children,...props}: ReviewProps & {children?:(props:{reviewing:ReviewPanel;review:(active:ReviewPanel)=>void})=>ReactNode}) {
  const { id, en } = props
  const [mode,setMode]=useState<"local"|"hidden"|ReviewPanel>(null)
  const reveal=props.reveal
  const root=useRef<HTMLDivElement>(null)
  useEffect(()=>{
    if(!reveal)return
    setMode(reveal.panel)
    const frame=requestAnimationFrame(()=>{
      root.current?.scrollIntoView?.({block:'start'})
      root.current?.querySelector<HTMLElement>('.tr-pending[aria-expanded=true]')?.focus({preventScroll:true})
    })
    return ()=>cancelAnimationFrame(frame)
  },[reveal])
  const opened=mode==="local"
  const [mounted, mount] = useState(false)
  const panel=useId()
  const [limit,show]=useState(20)
  const queue = useQuery<Queue>({
    queryKey: ['review-candidates', id, props.caseId,limit], placeholderData:(old,query)=>query?.queryKey[1]===id && query.queryKey[2]===props.caseId ? old:undefined, staleTime: 60_000, retry: false,
    queryFn: ({ signal }) => request<Queue>(`/meetings/${encodeURIComponent(id)}/review-candidates` + caseQuery(props.caseId) + (limit>20?(props.caseId?'&':'?')+'limit='+limit:''), { signal }),
  })
  const data = queue.data
  const more=opened && data && data.items.length<data.total && <button type="button" className="wb-text-button" disabled={queue.isFetching}
        onClick={()=>show(n=>n+20)}>{msg(en, 'TranscriptReview.loadMorePriorityChecks')} · {data.items.length} / {data.total}</button>
  return <div className="tr-review" ref={root}>
    <div className="tr-bar">
      <button className="wb-text-button tr-main" type="button" aria-expanded={opened} aria-controls={panel}
        onClick={()=>{setMode(opened?null:"local");mount(true)}}>
        <ListChecks size={18} aria-hidden="true"/>{msg(en, 'TranscriptReview.checkTranscript')}
        {!opened && data && data.total>0 && <span>{msg(en, 'TranscriptReview.priority')}{data.total}</span>}
        <ChevronDown size={15} aria-hidden="true"/>
      </button>
      {!!data?.hidden && <button type="button" className="wb-text-button" aria-expanded={mode==='hidden'} onClick={()=>setMode(mode==='hidden'?null:'hidden')}>
          {msg(en, 'TranscriptReview.hidden')} · {data.hidden}</button>}
      {(mode==='ai'||mode==='minutes') && props.returnToMinutes && <button type="button" className="wb-text-button"
        onClick={props.returnToMinutes}>{msg(en, 'TranscriptReview.backToMinutes')}</button>}
      {(mode==='ai'||mode==='minutes') && props.draft && <small className="tr-draft-note">
        {msg(en, 'TranscriptReview.saveYourDraftFirstTranscriptChangesCan')}
      </small>}
      {children?.({reviewing:mode==='ai'||mode==='minutes'?mode:null,review:setMode})}
    </div>
    {mode==='hidden' && !!data?.hidden && <HiddenPassages id={id} caseId={props.caseId} en={en}/>}
    <section id={panel} className="tr-list" hidden={!opened}>
      {queue.isError ? <button type="button" className="wb-text-button" onClick={() => void queue.refetch()}>{msg(en, 'TranscriptReview.retry')}</button>
        : data ? mounted && (draftsEnabled()?<ReviewActions {...props} data={data} more={more} done={()=>setMode("ai")}/>:<><Shortlist data={data} {...props}/>{more}</>)
        : <p>{msg(en, 'TranscriptReview.scanning')}</p>}

    </section>
  </div>
}

type Hidden = {id:string;number:number;text:string;revision:string}
function HiddenPassages({id,caseId,en}:Pick<ReviewProps,'id'|'caseId'|'en'>) {
  const hidden = useQuery({
    queryKey:['hidden-passages',id,caseId],retry:false,gcTime:0,
    queryFn:({signal})=>request<Hidden[]>('/meetings/'+encodeURIComponent(id)+'/hidden-passages'+caseQuery(caseId),{signal}),
  })
  const save=useSaveEdits(id,caseId)
  return <section className="tr-list">
    <p>{msg(en, 'TranscriptReview.thesePassagesAreExcludedFromReadingSearch')}</p>
    {(hidden.isError||save.isError) && <p role="alert">{msg(en, 'TranscriptReview.checkForANewerRevision')}</p>}
    <ol>{hidden.data?.map(row=><li key={row.id}>
      <span>{msg(en, 'TranscriptReview.passage', { number: row.number })}</span>
      <p>{row.text}</p>
      <button className="wb-text-button" type="button" disabled={save.isPending||hidden.isFetching}
        onClick={()=>save.mutate([{id:row.id,before:'',text:row.text,revision:row.revision}])}>{msg(en, 'TranscriptReview.restorePassage')}</button>
    </li>)}</ol>
  </section>
}

type EditState = { text: string; revision: string | null; history: string[] }

export function PassageEditor({ id, caseId, en, row, suggestion, hide, close }: {
  hide?:boolean
  id: string; caseId?: string; en: boolean; row: Passage; suggestion?: string; close: () => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [value, setValue] = useState(suggestion ?? row.text)
  const base = `/meetings/${encodeURIComponent(id)}/transcript-edits`
  const original = useQuery({
    queryKey: ['transcript-edits', id, row.id, caseId], retry: false, gcTime: 0, refetchOnWindowFocus: false,
    queryFn: ({ signal }) => request<EditState>(base + '/' + encodeURIComponent(row.id) + caseQuery(caseId), { signal }),
  })
  useEffect(() => {
    const modal = dialog.current!
    modal.showModal()
    return () => modal.close()
  }, [])
  const save = useSaveEdits(id, caseId, close)
  const conflict = original.data && original.data.text !== row.text || save.error instanceof ApiError && save.error.status === 409
  return <dialog className="tr-edit" ref={dialog} aria-labelledby="tr-title" onCancel={event => { event.preventDefault(); if (!save.isPending) close() }}>
    <h2 id="tr-title">{hide? msg(en, 'TranscriptReview.hidePassage'): msg(en, 'TranscriptReview.editPassage')} · {sourcePosition(row)}</h2>
    <p>{row.text}</p>
    {hide?<p>{msg(en, 'TranscriptReview.skipThisPassageWhenReadingSearchingOr')}</p>:<>
    <textarea aria-label={msg(en, 'TranscriptReview.correctedText')} rows={5} value={value} disabled={save.isPending} onChange={event => setValue(event.target.value)}/>
    {!!original.data?.history.length && <details><summary>{msg(en, 'TranscriptReview.earlierVersions')}</summary>
      {original.data.history.filter(Boolean).map((text, index) => <div key={index}><p>{text}</p>
        <button type="button" className="wb-text-button" disabled={save.isPending} onClick={() => setValue(text)}>{msg(en, 'TranscriptReview.restoreThisText')}</button>
      </div>)}
    </details>}
    </>}
    {conflict ? <p role="alert">{msg(en, 'TranscriptReview.sourceChangedCopyYourEditBeforeReloading')}</p>
      : (save.isError || original.isError) && <p role="alert">{msg(en, 'TranscriptReview.unableToVerifyOrSaveThisEdit')}</p>}
    <div className="tr-links">
      <button className="wb-primary" type="button" disabled={!original.data || conflict || (!hide && (!value.trim() || value === row.text)) || save.isPending} onClick={() => {
        if (original.data) save.mutate([{ id: row.id, revision: original.data.revision, before: row.text, ...(hide?{hide:true,text:""}:{text:value}) }])
      }}>{hide ? msg(en, 'TranscriptReview.hidePassage2'): msg(en, 'TranscriptReview.saveCorrection')}</button>
      <button className="wb-secondary" type="button" disabled={save.isPending} onClick={close}>{msg(en, 'TranscriptReview.cancel')}</button>
    </div>
  </dialog>
}
