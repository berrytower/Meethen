import { msg } from '../messages'
import { useEffect, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useLocation, useNavigate } from 'react-router-dom'
import { ChevronDown, ChevronRight, Cpu, Download, RefreshCw } from 'lucide-react'
import { request, ApiError } from '../api'
import { runtimeCommand, savePreferences, useModels, usePreferences, type Preferences } from '../preferences'
import { useControls, type Text } from './serviceControls'
import { WslControl } from './WslControl'
import './providers.css'

type Policy={gpu:number;precision:string;idle:number;context:number;mode:string;parallel:boolean}
type Hardware={gpu:string;free:number;total:number;ram:number;ramFree:number;diskFree:number;diskTotal:number;wslc:boolean;policy:Policy}
type State={loading:string;loaded:string[];loadIds?:Record<string,string>;waiting:number;errors:Record<string,string>;history:{model:string;event:string;at:number;ms?:number;free?:number}[];downloads:Record<string,{id:string;revision:string;state:string;total:number;done:number;error?:string}>}
const local='/workspace/models/local'
const gb=(bytes:number)=>(bytes/1073741824).toFixed(1)+' GiB'

function ModelLocations({t}:{t:Text}){
  const locations=useQuery({
    queryKey:['local-models','locations'],gcTime:0,retry:false,
    queryFn:({signal})=>request<{modelsDir:string;paths:Record<string,string>}>(local+'?locations=true',{cache:'no-store',signal}),
  })
  if(locations.isError) return <small role="alert">{t('LocalModels.modelFileLocationsAreUnavailable')}</small>
  if(!locations.data) return <small>{t('LocalModels.loading')}</small>
  return <>
    <small>{t('LocalModels.downloadFolder')} · <code>{locations.data.modelsDir}</code></small>
    {Object.entries(locations.data.paths).map(([repo,path])=><small key={repo}>{repo} · <code>{path}</code></small>)}
  </>
}

export function LocalModelSettings({en}:{en:boolean}) {
  const t:Text=key=>msg(en,key)
  const navigate=useNavigate()
  const {hash,key}=useLocation()
  const open=hash==='#models'
  const [visited,visit]=useState(open)
  useEffect(()=>{
    if(open) {
      visit(true)
      document.getElementById('models')?.scrollIntoView?.()
    }
  },[open,key])
  return <div className="pm">
    <section id="models">
      <h2><button className="pm-disclosure" type="button" aria-expanded={open}
        onClick={()=>navigate(open?'/system':'/system#models',{replace:true})}>
        {open?<ChevronDown size={20}/>:<ChevronRight size={20}/>}{t('LocalModels.advancedSettings')}
      </button></h2>
      {!open&&<small>{t('LocalModels.localModelsStartupPreloadingAndHardwareResources')}</small>}
      {(open||visited)&&<LocalModels t={t} active={open}/>}
    </section>
  </div>
}

function Preload({t}:{t:Text}) {
  const prefs=usePreferences()
  const client=useQueryClient()
  const save=useMutation({
    mutationFn:(value:Preferences)=>savePreferences(value),
    retry:false,
    onSuccess:async result=>{
      await client.cancelQueries({queryKey:['preferences']})
      client.setQueryData(['preferences'],result)
    },
    onError:()=>client.invalidateQueries({queryKey:['preferences']}),
  })
  const changed=save.error instanceof ApiError && save.error.status===409
  return <div>
    <label><input type="checkbox" checked={!!prefs.data?.preload}
      disabled={!prefs.isSuccess||save.isPending||prefs.isFetching}
      onChange={e=>{if(prefs.data) save.mutate({...prefs.data,preload:e.target.checked})}}/>
      {t('LocalModels.loadTheDefaultManagedChatModelOn')}</label>
    {(prefs.isError||save.isError)&&<small role="alert">{changed?t('LocalModels.preferencesChangedCheckTheLatestSelection'):
      t('LocalModels.couldNotVerifyStartupPreferencesRefreshAnd')}</small>}
  </div>
}

function pending(state?:State) {
  return !!(state?.loading || state?.waiting || Object.values(state?.downloads??{}).some(x=>x.state==='downloading'))
}

function LocalModels({t,active}:{t:Text;active:boolean}){
  const {send,busy,status,failed:commandFailed}=useControls(t)
  const hw=useQuery({queryKey:['hardware'],enabled:active,retry:false,queryFn:({signal})=>request<Hardware>('/workspace/hardware',{signal})})
  const models=useModels({enabled:active,refreshOnOpen:true})
  const client=useQueryClient()
  const state=useQuery<State>({queryKey:['local-models'],retry:false,
    enabled:q=>active||busy||pending(q.state.data),queryFn:async({signal})=>{
    const next=await request<State>(local,{signal})
    const old=client.getQueryData<State>(['local-models'])
    if(old&&Object.keys({...old.downloads,...next.downloads}).some(k=>
      old.downloads[k]?.id!==next.downloads[k]?.id || old.downloads[k]?.state!==next.downloads[k]?.state
    )) {
      void client.invalidateQueries({queryKey:['workspace-models']})
      void client.invalidateQueries({queryKey:['local-models','locations']})
    }
    return next
  },refetchInterval:q=>busy||pending(q.state.data)?1400:active?10000:false})
  // Active downloads keep polling when collapsed. Recheck them on return too.
  const {refetch}=state
  useEffect(()=>{
    if(active) void refetch({cancelRefetch:false})
  },[active,refetch])
  const h=hw.data, s=state.data
  const [policy,set]=useState<Policy>()
  const p=policy??h?.policy
  const [filter,search]=useState('')
  const [custom,setCustom]=useState(false)
  const [showLocations,setShowLocations]=useState(false)
  const runtimeMissing=models.data?.some(m=>m.source==='managed' && m.status==='runtime_missing')
  const errors=Object.entries(s?.errors??{})
  const command=(action:string,repo:string,revision='main',id='',path='',generation?:string)=>send(local,'POST',{action,repo,revision,id,path,generation},action==='cancel')
  const downloads=Object.entries(s?.downloads??{})
  const problem=commandFailed||errors.length||downloads.some(([,task])=>task.state==='error')||
    hw.isError||state.isError||models.isError
  const working=busy||pending(s)
  return <>
    {!active&&(working||problem)&&<div className="pm-line" role={problem?'alert':'status'}>
      <span>{[problem&&t('LocalModels.localModelsNeedAttention'),
        s?.loading&&t('LocalModels.loading2')+s.loading,
        !!s?.waiting&&t('LocalModels.waitingForResources')+s.waiting,
        ...downloads.filter(([,task])=>task.state==='downloading').map(([repo])=>t('LocalModels.downloading')+repo),
        (busy||commandFailed)&&status].filter(Boolean).join(' · ')}</span>
      <Link to="/system#models">{t('LocalModels.viewLocalModels')}</Link>
    </div>}
    <div hidden={!active}>
    <div className="pm-local">
      <div className="pm-line"><h3><Cpu size={18}/> {t('LocalModels.manageLocalModels')}</h3><button onClick={()=>setCustom(!custom)}>{custom?t('LocalModels.close'):t('LocalModels.addModel')}</button></div>
      <small>{t('LocalModels.workspaceManagedVLLMRequiresAnNVIDIAGPU')} <code>docs/zh-TW/operations/recording.md</code></small>
      <Link to="/preferences">{t('LocalModels.selectInstalledModelsInPreferences')} →</Link>
      {active&&<Preload t={t}/>}
      {hw.isError&&<p role="alert">{t('LocalModels.hardwareUnavailable')}</p>}
      {state.isError&&<p role="alert">{t('LocalModels.localModelStatusUnavailableRefreshAndRetry')}</p>}
      {errors.map(([m,error])=><small role="alert" key={m}>{m} · {error}</small>)}
      <details className="pm-group" open={hw.isError || state.isError || models.isError || !!runtimeMissing || !!errors.length}>
        <summary>{t('LocalModels.hardwareResourcesRefresh')}</summary>
        <button disabled={hw.isFetching} onClick={()=>{void client.invalidateQueries({queryKey:['hardware']});void client.invalidateQueries({queryKey:['local-models']});void models.refetch()}}><RefreshCw size={16}/>{t('LocalModels.refresh')}</button>
        {h&&p&&<>
          <p>{h.gpu||t('LocalModels.noNVIDIAGPU')} · WSLC {h.wslc?t('LocalModels.installed'):t('LocalModels.missing')}</p>
          <div className="pm-stats">{[[t('LocalModels.vRAM'),h.free*1048576,h.total*1048576],[t('LocalModels.rAM'),h.ramFree,h.ram],[t('LocalModels.disk'),h.diskFree,h.diskTotal]].map(([title,free,total])=>
            <div key={title}>{title} <small>{gb(Number(free))} / {gb(Number(total))} {t('LocalModels.free')}</small><progress max={Number(total)||1} value={Number(total)-Number(free)} aria-label={String(title)}/></div>)}</div>
          {active&&<WslControl t={t} busy={busy}/>}
          <details><summary>{t('LocalModels.vLLMLoadingAndVRAM')}</summary>
            <form className="pm-editor" onSubmit={e=>{e.preventDefault();void send('/workspace/hardware','PUT',p).then(ok=>{if(ok)set(undefined)})}}>
              <div className="pm-grid">
                <label>{t('LocalModels.loading3')}<select value={p.mode} onChange={e=>set({...p,mode:e.target.value})}><option value="manual">{t('LocalModels.manual')}</option><option value="demand">{t('LocalModels.onDemand')}</option><option value="resident">{t('LocalModels.keepLoaded')}</option></select></label>
                <label>{t('LocalModels.precision')}<select value={p.precision} onChange={e=>set({...p,precision:e.target.value})}>{['auto','float16','bfloat16'].map(x=><option key={x}>{x}</option>)}</select></label>
                <label>{t('LocalModels.vRAMFraction')}<input type="number" required min=".1" max=".95" step=".01" value={p.gpu} onChange={e=>set({...p,gpu:Number(e.target.value)})}/></label>
                <label>{t('LocalModels.contextLength')}<input type="number" required min={512} max={131072} value={p.context} onChange={e=>set({...p,context:Number(e.target.value)})}/></label>
                <label>{t('LocalModels.idleTimeoutS')}<input type="number" required min={10} max={3600} value={p.idle} onChange={e=>set({...p,idle:Number(e.target.value)})}/></label>
                <label><input type="checkbox" checked={p.parallel} onChange={e=>set({...p,parallel:e.target.checked})}/>{t('LocalModels.allowConcurrentModels')}</label>
              </div>
              <button disabled={busy||!policy}>{t('LocalModels.saveForNextLoad')}</button>
            </form>
          </details>
        </>}
        <details><summary>{t('LocalModels.resourceHistory')}</summary>
          {[...(s?.history??[])].reverse().map((x,i)=><small key={i}>{new Date(x.at*1000).toLocaleTimeString()} · {x.model} · {x.event} {x.ms?x.ms+' ms':''} {x.free?x.free+' MiB':''}</small>)}
        </details>
      </details>
      <details onToggle={event=>setShowLocations(event.currentTarget.open)}>
        <summary>{t('LocalModels.modelFileLocations')}</summary>
        <small>{t('LocalModels.downloadsUseHuggingFaceSafetensorsOnlyDesk')}</small>
        {active&&showLocations&&<ModelLocations t={t}/>}
      </details>
      {runtimeMissing &&
        <p role="status">{t('LocalModels.modelFilesAreAlreadyOnThisPC')}
          <code>{runtimeCommand}</code>{t('LocalModels.andClickRefreshToCheckVLLM')}</p>}
      {custom&&<form className="pm-editor" onSubmit={e=>{
        e.preventDefault()
        const data=new FormData(e.currentTarget),path=String(data.get('path')).trim()
        void command(path?'register':'download',String(data.get('repo')).trim(),String(data.get('revision')).trim()||'main','',path)
      }}>
        <label>Hugging Face ID<input name="repo" placeholder="Qwen/Qwen3-0.6B" required maxLength={110}/></label>
        <label>{t('LocalModels.revision')}<input name="revision" defaultValue="main"/></label>
        <label>{t('LocalModels.existingLocalFolderBlankToDownload')}<input name="path"/></label>
        <button disabled={busy}>{t('LocalModels.registerFolderOrDownload')}</button>
      </form>}
      <input type="search" value={filter} onChange={e=>search(e.target.value)} placeholder={t('LocalModels.searchModels')} aria-label={t('LocalModels.searchModels')}/>
      {s?.loading&&<p role="status"><progress aria-label={t('LocalModels.loading4')}/> {t('LocalModels.loading4')} {s.loading}</p>}
      {!!s?.waiting&&<small>{t('LocalModels.waitingForResources2')} · {s.waiting}</small>}
      {status&&<p role={commandFailed?'alert':'status'}>{status}</p>}
      {models.isError&&<p role="alert">{t('LocalModels.modelListUnavailable')}</p>}
      {models.data?.filter(m=>m.source==='managed').map(item=>{
        const m=item as typeof item & {bytes?:number;owned:boolean;registered:boolean;protected?:boolean;alsoManaged?:boolean;revision:string;repo:string;quantization?:string}
        const task=s?.downloads[m.repo],loaded=s?.loaded.includes(m.id)
        const downloading=task?.state==='downloading'
        const failed=task?.state==='error'
        if(!downloading && !failed && !m.name.toLowerCase().includes(filter.toLowerCase())) return null
        const act=(action:string)=>{
          const generation=action==='unload'?s?.loadIds?.[m.id]:action==='remove'||action==='unregister'?m.generation:undefined
          return command(action,m.repo,m.revision,m.id,'',generation)
        }
        const missingRuntime=m.status==='runtime_missing'
        const installed=m.available || missingRuntime
        const damaged=m.owned && !installed && !m.protected
        const size=m.bytes?gb(m.bytes):installed?t('LocalModels.installed2'):damaged?t('LocalModels.incompleteFiles'):m.protected?t('LocalModels.unverifiedFiles'):t('LocalModels.notInstalled')
        return <div className="pm-item pm-line" key={m.id}>
          <div><strong>{m.name}</strong><small>{m.kind==='speech'?t('LocalModels.speech'):'LLM'} · {downloading?t('LocalModels.downloading2'):size} {m.quantization} {loaded?t('LocalModels.loaded'):''} · {downloading?task.revision:m.revision}</small>
            {!downloading && missingRuntime && <small>{t('LocalModels.vLLMSetupRequired')}</small>}
            {m.alsoManaged&&<small>{t('LocalModels.thisWorkspaceUsesTheRegisteredFolderUnregister')}</small>}
            {m.protected&&<small>{t('LocalModels.checkModelFileLocationsTheWorkspaceCannot')}</small>}
            {damaged&&<small>{t('LocalModels.deleteTheIncompleteFilesToDownloadAgain')}</small>}
            {downloading&&<progress value={task.done} max={task.total||1} aria-label={m.name}/>}
            {failed&&<small>{task.state} · {task.error}</small>}</div>
          <div className="pm-actions">
            {downloading ?
              <button disabled={busy||state.isError||state.isFetching||!task.id} onClick={()=>void command('cancel',m.repo,task.revision,task.id)}>{t('LocalModels.cancel')}</button>
              : <>
                {(m.available || loaded) && <button disabled={busy} onClick={()=>void act(loaded?'unload':'load')}>{loaded?t('LocalModels.unload'):t('LocalModels.load')}</button>}
                {m.available && <button disabled={busy} onClick={()=>void act('benchmark')}>{t('LocalModels.benchmark')}</button>}
                {m.owned && !m.protected && <button disabled={busy||loaded} onClick={()=>{
                  const prompt=t('LocalModels.permanentlyDeleteTheseFilesThisAffectsEvery')
                  if(confirm(prompt+'\n'+m.name+' · '+m.revision)) void act('remove')
                }}>{t('LocalModels.delete')}</button>}
                {m.registered && <button disabled={busy||loaded} onClick={()=>{
                  if(confirm(t('LocalModels.unregisterFolder')+m.name)) void act('unregister')
                }}>{installed?t('LocalModels.unregister'):t('LocalModels.unregisterUnavailableFolder')}</button>}
                {!installed && !m.owned && !m.protected && !m.registered && <button disabled={busy||loaded} onClick={()=>void act('download')}><Download size={16}/>{failed?t('LocalModels.retry'):t('LocalModels.download')}</button>}
              </>}
          </div>
        </div>
      })}
    </div>
    </div>
  </>
}
