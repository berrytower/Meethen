import { useLayoutEffect, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ApiError, request } from '../api'
import { base, type Provider, type Text } from './serviceControls'

type Check = 'text' | 'structured'
type Sample = { content:string; text:string; structured:string; schema:object }
type Result = { status:'passed'|'unsupported'|'incomplete'; reason:string }

function outcome(t:Text, result?:Result) {
  if (!result) return t('ProviderTest.notTested')
  if (result.status==='passed') return t('ProviderTest.passed')
  const reasons:Record<string,string>={
    authorization:t('ProviderTest.checkTheKeyAndPermissions'),
    limit:t('ProviderTest.checkTheServiceQuota'),
    model:t('ProviderTest.modelOrPathNotFoundCheckThe'),
    timeout:t('ProviderTest.timedOutCheckTheServiceStatus'),
    connection:t('ProviderTest.cannotConnectCheckTheURLAndService'),
    stream:t('ProviderTest.incompleteStreamCheckTheStreamingFormat'),
    format:t('ProviderTest.checkTheSupportedRequestAndReplyFormats'),
    answer:t('ProviderTest.unexpectedAnswerCheckTheModel'),
    changed:t('ProviderTest.connectionOrModelChangedSelectItAgain'),
    cancelled:t('ProviderTest.cancelledRequestsAlreadySentMayIncurCharges'),
  }
  const label=result.status==='unsupported'?t('ProviderTest.unsupported'):t('ProviderTest.incomplete')
  return label+' · '+(reasons[result.reason]??t('ProviderTest.checkTheSettings'))
}

function TextTest({p,model,t}:{p:Provider;model:string;t:Text}) {
  const client=useQueryClient()
  const preview=useQuery({
    queryKey:['provider-test'], retry:false, refetchOnWindowFocus:false, gcTime:0,
    queryFn:({signal})=>request<Sample>('/workspace/provider-test',{signal,cache:'no-store'}),
  })
  const [results,show]=useState<Partial<Record<Check,Result>>>({})
  const [running,setRunning]=useState<Check>()
  const current=useRef<AbortController|null>(null)
  useLayoutEffect(()=>()=>current.current?.abort(),[])

  function cancel() {
    current.current?.abort()
    current.current=null
    if (running) show({[running]:{status:'incomplete',reason:'cancelled'}})
    setRunning(undefined)
  }
  async function run() {
    if (current.current || !preview.isSuccess) return
    const controller=new AbortController()
    current.current=controller
    show({})
    for (const check of ['text','structured'] as const) {
      setRunning(check)
      try {
        const result=await request<Result>(base+'/'+p.id+'/test',{
          method:'POST',signal:controller.signal,headers:{'Content-Type':'application/json'},
          body:JSON.stringify({model,generation:p.generation,kind:'llm',check,confirmed:true}),
        })
        if (controller.signal.aborted) return
        show(previous=>({...previous,[check]:result}))
        if (result.status!=='passed') break
      } catch (error) {
        if (controller.signal.aborted) return
        if (error instanceof ApiError && [404,409].includes(error.status)) {
          show({[check]:{status:'incomplete',reason:'changed'}})
          void client.invalidateQueries({queryKey:['providers']})
        } else {
          show(previous=>({...previous,[check]:{status:'incomplete',reason:'connection'}}))
        }
        break
      }
    }
    current.current=null
    setRunning(undefined)
  }

  const sample=preview.data
  const state=(check:Check)=>running===check?t('ProviderTest.testing'):outcome(t,results[check])
  return <>
    {preview.isPending && <p role="status">{t('ProviderTest.loadingExample')}</p>}
    {preview.isError && <p role="alert">{t('ProviderTest.couldNotLoadTheExample')} <button onClick={()=>void preview.refetch()}>{t('ProviderTest.retry')}</button></p>}
    {sample && <>
      <p>{t('ProviderTest.thisFictionalExampleWillBeSentTo')} <bdi>{p.name} · {p.url} · {model}</bdi></p>
      <div>
        <small>{sample.content}</small>
        <small>1. {sample.text}</small>
        <small>2. {sample.structured}</small>
        <details><summary>JSON Schema</summary><code>{JSON.stringify(sample.schema)}</code></details>
      </div>
      <p>{t('ProviderTest.aSuccessfulStreamIsFollowedByA')}</p>
    </>}
    <div role="status">
      <small>{t('ProviderTest.textStreaming')} · {state('text')}</small>
      <small>{t('ProviderTest.structuredOutput')} · {state('structured')}</small>
      <small>{t('ProviderTest.toolCalls')} · {outcome(t)}</small>
      {results.text?.status==='passed' && results.structured && results.structured.status!=='passed' &&
        <small>{t('ProviderTest.proofreadingOrMinutesMayBeLimited')}</small>}
    </div>
    {preview.isSuccess && <div className="pm-actions">
      {running?<button type="button" onClick={cancel}>{t('ProviderTest.cancelTest')}</button>:
        <button type="button" className="pm-primary" onClick={()=>void run()}>{t('ProviderTest.confirmAndTest')}</button>}
    </div>}
  </>
}

export function ProviderTest({p,t}:{p:Provider;t:Text}) {
  const models={...p.discovered,...p.models}
  const ids=Object.keys(models)
  const [selected,select]=useState(ids.find(id=>models[id]==='llm')??ids[0])
  return <div className="pm-editor">
    <label>{t('ProviderTest.modelToTest')}
      <select value={selected} onChange={event=>select(event.target.value)}>
        {ids.map(id=><option key={id} value={id}>{id} · {models[id]==='llm'?t('ProviderTest.text'):t('ProviderTest.speech')}</option>)}
      </select>
    </label>
    {models[selected]==='llm'?<TextTest key={selected} p={p} model={selected} t={t}/>:
      <small>{t('ProviderTest.speechTestingIsUnavailableYourRecordingsWill')}</small>}
  </div>
}
