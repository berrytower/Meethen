import { msg } from '../messages'
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Link, useLocation, useNavigate } from 'react-router-dom'
import { Plus, Server, RefreshCw } from 'lucide-react'
import { request } from '../api'
import { ProviderTest } from './ProviderTest'
import { base, providers, useControls, type Provider, type Text } from './serviceControls'
import './providers.css'

const isCustom = (source:string)=>source==='compatible'||source==='vllm'

function ConnectionForm({p,t,close,send,busy,manual}:{p:Partial<Provider>;manual?:boolean;t:Text;close:()=>void;send:ReturnType<typeof useControls>['send'];busy:boolean}){
  const [source,select]=useState(p.source||'openai')
  const [rows,setRows]=useState(()=>{
    const existing=Object.entries(p.models??{}).map(([id,kind])=>({id,kind,name:p.aliases?.[id]||''}))
    if(manual) existing.push({id:'',kind:'llm',name:''})
    return existing
  })
  const custom=isCustom(source)
  const available=Object.entries(providers).filter(([id])=>isCustom(id)===custom)
  const first=useRef<HTMLFormElement>(null)
  useEffect(()=>{
    const form=first.current
    form?.querySelector<HTMLInputElement>(manual?'input[data-new-model]':'input[name=name]')?.focus()
    form?.scrollIntoView?.({block:'nearest'})
  },[manual])
  async function submit(e:FormEvent<HTMLFormElement>){
    e.preventDefault()
    const data=new FormData(e.currentTarget)
    const saved=await send(base+(p.id?'/'+p.id:''),p.id?'PUT':'POST',{
      source,generation:p.generation||'',name:data.get('name'),url:data.get('url')||'',key:data.get('key')||null,
      clearKey:data.has('clearKey'),enabled:data.has('enabled'),models:Object.fromEntries(rows.map(row=>[row.id.trim(),row.kind])),
      aliases:Object.fromEntries(rows.filter(row=>row.name.trim()).map(row=>[row.id.trim(),row.name.trim()]))
    })
    if(saved)close()
  }
  return <form ref={first} className="pm-editor" onSubmit={submit}>
    <div className="pm-grid">
      <label>{t('ProviderManager.connectionName')}<input required name="name" maxLength={100} defaultValue={p.name}/></label>
      <label>{t('ProviderManager.provider')}<select value={source} onChange={e=>select(e.target.value)} disabled={!!p.id}>{available.map(([id,title])=><option key={id} value={id}>{title}</option>)}</select></label>
      {custom&&<label>{t('ProviderManager.baseURLIncludingV1')}<input required type="url" name="url" defaultValue={p.url} placeholder="http://127.0.0.1:8002/v1"/></label>}
      <label>API Key<input name="key" type="password" maxLength={2000} autoComplete="new-password" placeholder={p.hasKey?t('ProviderManager.leaveBlankToKeep'):t('ProviderManager.canBeSetLater')}/></label>
    </div>
    <div className="pm-actions">
      <label><input type="checkbox" name="enabled" defaultChecked={p.enabled??true}/>{t('ProviderManager.enableConnection')}</label>
      {p.hasKey&&<label><input type="checkbox" name="clearKey"/>{t('ProviderManager.removeKey')}</label>}
    </div>
    {custom && <small>{t('ProviderManager.forExampleHttp127001')}</small>}
    {source==='vllm' && <small>{t('ProviderManager.refreshTheListToVerifySpeechSupport')}</small>}
    <small>{t('ProviderManager.keysStayInWindowsCredentialManagerRe')}</small>
    {rows.map((row,i)=><div key={i} className="pm-row">
      <input required placeholder="Model ID" aria-label="Model ID" data-new-model={manual&&i===rows.length-1?true:undefined} maxLength={111} value={row.id} onChange={e=>setRows(rows.map((r,j)=>i===j?{...r,id:e.target.value}:r))}/>
      <input placeholder={t('ProviderManager.alias')} aria-label={t('ProviderManager.alias')} maxLength={100} value={row.name} onChange={e=>setRows(rows.map((r,j)=>i===j?{...r,name:e.target.value}:r))}/>
      <select aria-label={t('ProviderManager.use')} value={row.kind} onChange={e=>setRows(rows.map((r,j)=>i===j?{...r,kind:e.target.value==='speech'?'speech':'llm'}:r))}><option value="llm">LLM</option>{source!=='anthropic'&&<option value="speech">{t('ProviderManager.speech')}</option>}</select>
      <button type="button" onClick={()=>setRows(rows.filter((_,j)=>j!==i))}>{t('ProviderManager.remove')}</button>
    </div>)}
    <div className="pm-actions"><button type="button" onClick={()=>setRows([...rows,{name:'',id:'',kind:'llm'}])}><Plus size={15}/>{t('ProviderManager.addModelID')}</button>
      <button type="button" disabled={busy} onClick={close}>{t('ProviderManager.cancel')}</button>
      <button disabled={busy} className="pm-primary">{t('ProviderManager.saveConnection')}</button></div>
  </form>
}

function ConnectionSummary({p,t}:{p:Provider;t:Text}) {
  const models={...p.discovered,...p.models}
  const uses=Object.values(models)
  const status=!p.enabled?t('ProviderManager.disabled'):
    p.hasKey?t('ProviderManager.enabledKeyStored'):
    isCustom(p.source)?t('ProviderManager.enabledWithoutAKey'):t('ProviderManager.noKeySet')
  return <div>
    <strong>{p.name}</strong>
    <small>{providers[p.source]} · <bdi>{p.url}</bdi></small>
    <small>{[status,uses.includes('llm') && t('ProviderManager.text'),uses.includes('speech') && t('ProviderManager.speech'),
      uses.length+' '+t('ProviderManager.listedOrRegisteredModels')].filter(Boolean).join(' · ')}</small>
  </div>
}

export function ProviderManager({en,subscription}:{en:boolean;subscription?:ReactNode}){
  const t:Text=key=>msg(en,key)
  const [editing,edit]=useState<{provider:Partial<Provider>;manual?:boolean}>()
  const [testing,test]=useState<string>()
  const list=useQuery({queryKey:['providers'],queryFn:({signal})=>request<Provider[]>(base,{signal})})
  const {busy,send,status,failed}=useControls(t)
  const {hash,key}=useLocation()
  const navigate=useNavigate()
  useEffect(()=>{
    if(hash==='#providers') document.getElementById('providers')?.scrollIntoView?.()
  },[hash,key])
  const form=editing && <ConnectionForm key={editing.provider.id||'new'} p={editing.provider} manual={editing.manual}
    t={t} close={()=>edit(undefined)} send={send} busy={busy}/>
  const result=status&&<div role={failed?'alert':'status'}>{status}</div>
  const adding=editing&&!editing.provider.id
  return <div className="pm">
    <section id="providers">
      <h2><Server size={21}/>{t('ProviderManager.aIServices')}</h2>
      <div className="pm-line">
        <div><h3>{t('ProviderManager.localProcessing')}</h3>
          <small>{t('ProviderManager.setUpTextAndSpeechSeparately')}</small></div>
        <div className="pm-actions">
          <button disabled={busy||!!editing} type="button" onClick={()=>edit({provider:{source:'compatible'}})}>{t('ProviderManager.connectAnExistingService')}</button>
          <button type="button" onClick={()=>navigate('/system#models')}>{t('ProviderManager.setUpLocalModels')}</button>
        </div>
      </div>
      {adding&&editing.provider.source==='compatible'&&<>{form}{result}</>}
      {subscription}
      <div className="pm-line pm-item">
        <small>{t('ProviderManager.openAIAPIAnthropicAndGeminiUseSeparate')}</small>
        <button disabled={busy||!!editing} type="button" onClick={()=>edit({provider:{source:'openai'}})}><Plus size={16}/>{t('ProviderManager.otherAPIConnections')}</button>
      </div>
      {adding&&editing.provider.source==='openai'&&<>{form}{result}</>}
      {list.isError&&<p role="alert">{t('ProviderManager.cannotLoadConnections')} <button onClick={()=>void list.refetch()}>{t('ProviderManager.retry')}</button></p>}
      {!!list.data?.length&&<h3>{t('ProviderManager.serviceConnections')}</h3>}
      {list.data?.map(p=><div className="pm-item" key={p.id}>
        <div className="pm-line">
          <ConnectionSummary p={p} t={t}/>
          <div className="pm-actions">
            <button disabled={busy||!!editing||!p.enabled} onClick={()=>{test(undefined);void send(base+'/'+p.id+'/refresh','POST')}}><RefreshCw size={15}/>{t('ProviderManager.refreshModelList')}</button>
            {isCustom(p.source)&&<button disabled={busy||!!editing||!p.enabled||!Object.keys({...p.discovered,...p.models}).length}
              aria-expanded={testing===p.id&&!editing} onClick={()=>test(testing===p.id?undefined:p.id)}>
              {testing===p.id&&!editing?t('ProviderManager.closeTest'):t('ProviderManager.testModel')}
            </button>}
            <button disabled={busy||!!editing} onClick={()=>edit({provider:p,manual:true})}>{t('ProviderManager.addModelID')}</button>
            <button disabled={busy||!!editing} onClick={()=>edit({provider:p})}>{t('ProviderManager.edit')}</button>
            <button disabled={busy||!!editing} onClick={()=>{if(confirm(t('ProviderManager.removeConnectionAndKey')+p.name))void send(base+'/'+p.id,'DELETE')}}>{t('ProviderManager.remove')}</button>
          </div>
        </div>
        {!editing&&!busy&&testing===p.id&&p.enabled&&isCustom(p.source)&&
          <ProviderTest key={p.generation+JSON.stringify({...p.discovered,...p.models})} p={p} t={t}/>}
        {editing?.provider.id===p.id&&<>{form}{result}</>}
      </div>)}
      {editing?.provider.id&&!list.data?.some(p=>p.id===editing.provider.id)&&<>{form}{result}</>}
      {!editing&&result}
      <Link to="/preferences">{t('ProviderManager.chooseDefaultModelsInPreferences')} →</Link>
    </section>
  </div>
}
