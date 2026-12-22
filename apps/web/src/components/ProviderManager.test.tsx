import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, expect, test, vi } from 'vitest'
import { defaultPreferences } from '../preferences'
import { LocalModelSettings } from './LocalModels'
import { ProviderManager } from './ProviderManager'

function panel(path='/system#models') {
  const client=new QueryClient({defaultOptions:{queries:{retry:false}}})
  const view=render(<MemoryRouter initialEntries={[path]}><QueryClientProvider client={client}>
    <ProviderManager en/><LocalModelSettings en/>
  </QueryClientProvider></MemoryRouter>)
  return {client,view}
}

afterEach(() => {
  vi.unstubAllGlobals()
  document.querySelector('meta[name=meethen-preferences]')?.remove()
})

test('an offline desk can manage an unconfigured provider and see install controls', async () => {
  document.head.insertAdjacentHTML('beforeend','<meta name="meethen-preferences">')
  const requests:string[]=[]
  const providers:unknown[]=[]
  vi.stubGlobal('fetch',vi.fn(async (path:string,init:RequestInit) => {
    const operation=(init?.method??'GET')+' '+path
    requests.push(operation)
    switch(operation) {
      case 'GET /api/v1/workspace/providers': return Response.json(providers)
      case 'POST /api/v1/workspace/providers': {
        const data=JSON.parse(String(init.body))
        expect(data.key).toBeNull()
        providers.push({...data,id:'p',hasKey:false,discovered:{}})
        return Response.json(providers[0])
      }
      case 'GET /api/v1/workspace/models': return Response.json([
        {source:'managed',kind:'llm',name:'Small',repo:'Example/Small',id:'managed:Example/Small',available:false},
      ])
      case 'GET /api/v1/workspace/models/local': return Response.json({downloads:{},loaded:[],history:[],errors:{}})
      case 'GET /api/v1/workspace/preferences': return Response.json(defaultPreferences)
      case 'GET /api/v1/workspace/hardware': return Response.json({})
      default: throw Error(operation)
    }
  }))
  const {client,view}=panel('/system#providers')
  expect(requests).toEqual(['GET /api/v1/workspace/providers'])
  expect(screen.queryByText(/WSLC/)).toBeNull()
  fireEvent.click(screen.getByRole('button',{name:'Connect an existing service'}))
  expect(within(screen.getByLabelText('Provider')).getAllByRole('option').map(o=>o.textContent)).toEqual(['OpenAI compatible','vLLM'])
  expect(screen.getByLabelText(/Base URL/)).toBeRequired()
  fireEvent.click(screen.getByText('Cancel'))
  fireEvent.click(screen.getByRole('button',{name:'Other API connections'}))
  expect(within(screen.getByLabelText('Provider')).getAllByRole('option').map(o=>o.textContent)).toEqual(['OpenAI API','Anthropic Claude','Google Gemini'])
  expect(screen.queryByLabelText(/Base URL/)).toBeNull()
  fireEvent.change(screen.getByLabelText('Connection name'),{target:{value:'Test OpenAI'}})
  fireEvent.click(screen.getByRole('button',{name:'Save connection'}))
  await waitFor(()=>expect(screen.getByText('Test OpenAI')).toBeVisible())
  expect(screen.getByText(/No key/)).toBeVisible()
  expect(requests.every(r=>r.endsWith('/providers'))).toBe(true)
  fireEvent.click(screen.getByRole('button',{name:'Set up local models'}))
  expect(await screen.findByRole('button',{name:'Download'})).toBeEnabled()
  expect(screen.getByText('Refresh')).not.toBeVisible()
  fireEvent.click(screen.getByText('Hardware, resources & refresh'))
  expect(screen.getByText('Refresh')).toBeVisible()
  expect(requests.filter(x=>!x.startsWith('GET'))).toEqual(['POST /api/v1/workspace/providers'])
  view.unmount()
  client.clear()
})

test.each([
  {status:'ready', owned:true, action:'load', label:'Load'},
  {status:'loaded', owned:true, action:'unload', label:'Unload'},
  {status:'runtime_missing', owned:true, action:'remove', label:'Delete'},
  {status:'runtime_missing', owned:false, action:'unregister', label:'Unregister'},
])('a $status managed speech model supports $action without downloading again', async ({status,owned,action,label}) => {
  document.head.insertAdjacentHTML('beforeend','<meta name="meethen-preferences">')
  const repo='openai/whisper-large-v3-turbo'
  const id='managed:'+repo
  const available=status!=='runtime_missing'
  const commands:unknown[]=[]
  const confirm=vi.fn(()=>true)
  vi.stubGlobal('confirm',confirm)
  vi.stubGlobal('fetch',vi.fn(async (path:string,init:RequestInit) => {
    if(path.endsWith('/providers')) return Response.json([])
    if(path.endsWith('/models')) return Response.json([
      {source:'managed',kind:'speech',name:repo,repo,id,available,owned,registered:!owned,status,revision:'stable',generation:'visible-model'},
    ])
    if(path.endsWith('/models/local')) {
      if(init?.method==='POST') commands.push(JSON.parse(String(init.body)))
      return Response.json({downloads:{},loaded:status==='loaded'?[id]:[],loadIds:{[id]:'current-load'},history:[],errors:{}})
    }
    return Response.json({})
  }))
  const {client,view}=panel()
  const button=await screen.findByRole('button',{name:label})
  expect(button).toBeVisible()
  expect(button).toBeEnabled()
  expect(screen.queryByRole('button',{name:'Download'})).toBeNull()
  expect(screen.queryByText(/Not installed/)).toBeNull()
  if(available) {
    expect(screen.getByRole('button',{name:'Benchmark'})).toBeEnabled()
    expect(screen.queryByText('./scripts/wslc.ps1 runtime')).toBeNull()
  } else {
    expect(screen.getByText('vLLM setup required')).toBeVisible()
    expect(screen.getByText('./scripts/wslc.ps1 runtime')).toBeVisible()
    expect(screen.queryByRole('button',{name:/Load|Benchmark/})).toBeNull()
    confirm.mockReturnValueOnce(false)
    fireEvent.click(button)
    expect(commands).toHaveLength(0)
  }
  fireEvent.click(button)
  const generation=action==='unload'?'current-load':action==='load'?undefined:'visible-model'
  await waitFor(()=>expect(commands).toEqual([{action,id,repo,revision:'stable',path:'',generation}]))
  view.unmount()
  client.clear()
})

test('locations are opt-in and only verified downloads can be removed for recovery', async () => {
  document.head.insertAdjacentHTML('beforeend','<meta name="meethen-preferences">')
  const rows=['damaged','protected'].map((name,index)=>({
    source:'managed',kind:'llm',name,repo:'example/'+name,id:'managed:example/'+name,
    available:false,owned:true,protected:index===1,revision:'main',status:'not_installed',generation:'damaged-installation',
  }))
  const confirm=vi.fn(()=>false)
  const actions:unknown[]=[]
  let views=0
  vi.stubGlobal('confirm',confirm)
  vi.stubGlobal('fetch',vi.fn(async (path:string,init:RequestInit) => {
    if(path.endsWith('/providers')) return Response.json([])
    if(path.endsWith('/models')) return Response.json(rows)
    if(path.endsWith('/models/local?locations=true')) {
      views++
      return Response.json({modelsDir:'/weights',paths:{'example/damaged':'/weights/demo'}})
    }
    if(path.endsWith('/models/local')) {
      if(init?.method==='POST') actions.push(JSON.parse(String(init.body)))
      return Response.json({downloads:{},loaded:[],history:[],errors:{}})
    }
    return Response.json({})
  }))
  const {client,view}=panel()
  const remove=await screen.findByRole('button',{name:'Delete'})
  expect(screen.getByText(/Delete the incomplete files/)).toBeVisible()
  expect(screen.getByText(/cannot safely delete/)).toBeVisible()
  expect(screen.queryByRole('button',{name:'Download'})).toBeNull()
  expect(views).toBe(0)
  const summary=screen.getByText('Model file locations')
  fireEvent.click(summary)
  expect(await screen.findByText('/weights/demo')).toBeVisible()
  expect(screen.getByText('/weights')).toBeVisible()
  fireEvent.click(summary)
  await waitFor(()=>expect(screen.queryByText('/weights')).toBeNull())
  fireEvent.click(remove)
  expect(confirm).toHaveBeenCalledWith(expect.stringContaining('every workspace sharing'))
  expect(actions).toHaveLength(0)
  confirm.mockReturnValue(true)
  fireEvent.click(remove)
  await waitFor(()=>expect(actions).toEqual([{action:'remove',repo:rows[0].repo,revision:'main',id:rows[0].id,path:'',generation:'damaged-installation'}]))
  view.unmount()
  client.clear()
})

test('closing advanced settings suspends hardware, WSL and path reads without dropping edits or changing preload',async()=>{
  document.head.insertAdjacentHTML('beforeend','<meta name="meethen-preferences">')
  const requests:string[]=[]
  let prefs={...defaultPreferences,preload:true,voice:'example:asr',llm:'managed:chat',revision:6}
  vi.stubGlobal('fetch',vi.fn(async(path:string,init:RequestInit)=>{
    requests.push((init?.method||'GET')+' '+path)
    if(path.endsWith('/models')||path.endsWith('/providers')) return Response.json([])
    if(path.endsWith('/preferences')) {
      if(init.method==='PUT') {
        expect(JSON.parse(String(init.body))).toEqual({...prefs,preload:false})
        prefs={...prefs,preload:false,revision:7}
      }
      return Response.json(prefs)
    }
    if(path.endsWith('/hardware')) return Response.json({gpu:'Test GPU',total:20,free:10,diskTotal:20,diskFree:10,ram:20,ramFree:10,policy:{mode:'manual',gpu:.5,context:1024,precision:'auto',idle:50,parallel:false}})
    if(path.endsWith('/wsl')) return Response.json({state:'unsupported'})
    if(path.endsWith('?locations=true')) return Response.json({modelsDir:'/example',paths:{}})
    return Response.json({downloads:{},loaded:[],history:[],errors:{}})
  }))
  const {client,view}=panel()
  fireEvent.click(screen.getByText('Hardware, resources & refresh'))
  fireEvent.click(await screen.findByText('vLLM loading and VRAM'))
  fireEvent.change(screen.getByLabelText('Context length'),{target:{value:'2048'}})
  fireEvent.click(screen.getByText('Add model'))
  fireEvent.change(screen.getByLabelText('Hugging Face ID'),{target:{value:'demo/voice'}})
  fireEvent.click(screen.getByText('Model file locations'))
  expect(await screen.findByText('/example')).toBeVisible()
  const toggle=screen.getByText('Advanced settings')
  expect(screen.getByLabelText(/Load the default managed chat/)).toBeChecked()
  fireEvent.click(toggle)
  await waitFor(()=>expect(screen.queryByText('/example')).toBeNull())
  requests.length=0
  await act(async()=>{await client.invalidateQueries()})
  expect(requests).toEqual(['GET /api/v1/workspace/providers'])
  expect(screen.getByLabelText('Context length')).not.toBeVisible()
  fireEvent.click(toggle)
  expect(await screen.findByText('/example')).toBeVisible()
  expect(requests.some(r=>r.endsWith('/hardware/wsl'))).toBe(true)
  expect(requests.some(r=>r.endsWith('/models/local'))).toBe(true)
  expect(screen.getByLabelText('Hugging Face ID')).toHaveValue('demo/voice')
  expect(screen.getByLabelText('Context length')).toHaveValue(2048)
  const preload=screen.getByLabelText(/Load the default managed chat/)
  await waitFor(()=>expect(preload).toBeEnabled())
  fireEvent.click(preload)
  await waitFor(()=>expect(preload).not.toBeChecked())
  expect(prefs.revision).toBe(7)
  view.unmount()
  client.clear()
})

test('collapsed progress persists, failed downloads stay visible and cancellation uses the refreshed task',async()=>{
  document.head.insertAdjacentHTML('beforeend','<meta name="meethen-preferences">')
  const repo='demo/model'
  let task={state:'downloading',revision:'v1',id:'one',done:1,total:2}
  const commands:unknown[]=[]
  vi.stubGlobal('fetch',vi.fn(async(path:string,init:RequestInit)=>{
    if(path.endsWith('/models')) return Response.json([{id:'managed:'+repo,repo,name:repo,source:'managed',kind:'llm'}])
    if(path.endsWith('/providers')) return Response.json([])
    if(path.endsWith('/models/local')) {
      if(init.method==='POST') commands.push(JSON.parse(String(init.body)))
      return Response.json({downloads:{[repo]:task},loaded:[],history:[],errors:{}})
    }
    return Response.json({})
  }))
  const {client,view}=panel()
  expect(await screen.findByRole('button',{name:'Cancel'})).toBeEnabled()
  const toggle=screen.getByText('Advanced settings')
  fireEvent.click(toggle)
  expect(screen.getByText('Downloading '+repo)).toBeVisible()
  task={...task,state:'error'}
  await act(async()=>{await client.invalidateQueries({queryKey:['local-models']})})
  expect(await screen.findByRole('alert')).toHaveTextContent('Local models need attention')
  task={...task,id:'two',revision:'v2',state:'downloading'}
  fireEvent.click(screen.getByText('View local models'))
  expect(await screen.findByText(/v2/)).toBeVisible()
  fireEvent.click(screen.getByRole('button',{name:'Cancel'}))
  await waitFor(()=>expect(commands).toEqual([{action:'cancel',id:'two',repo,revision:'v2',path:''}]))
  view.unmount()
  client.clear()
})

function service(check:(init:RequestInit)=>Promise<Response>){
  const provider={
    id:'p',name:'Desk',source:'compatible',enabled:true,url:'https://example.invalid/v1',generation:'one',
    discovered:{chat:'llm',other:'llm',voice:'speech'},models:{},aliases:{},hasKey:false,
  }
  const requests:string[]=[]
  vi.stubGlobal('fetch',vi.fn(async(path:string,init:RequestInit)=>{
    const action=(init.method??'GET')+' '+path.replace('/api/v1/workspace/','')
    requests.push(action)
    switch(action){
      case 'GET providers':return Response.json([provider])
      case 'POST providers/p/refresh':return Response.json(provider)
      case 'GET provider-test':return Response.json({content:'Fixed example.',text:'Reply.',structured:'Send JSON.',schema:{}})
      case 'POST providers/p/test':return check(init)
      default: throw Error(action)
    }
  }))
  return {...panel('/system#providers'),requests,provider}
}

test('listing models is separate from confirming a fixed example and testing two distinct capabilities',async()=>{
  const bodies:unknown[]=[]
  const {view,client,requests}=service(async init=>{
    bodies.push(JSON.parse(String(init.body)))
    return Response.json(bodies.length===1?{status:'passed'}:{status:'unsupported',reason:'format'})
  })
  fireEvent.click(await screen.findByText('Refresh model list'))
  expect(await screen.findByText(/Names only/)).toBeVisible()
  expect(requests.filter(r=>r.startsWith('POST'))).toEqual(['POST providers/p/refresh'])
  fireEvent.click(screen.getByText('Test model'))
  expect(await screen.findByText('Fixed example.')).toBeVisible()
  expect(screen.getByText('Desk · https://example.invalid/v1 · chat')).toBeVisible()
  expect(screen.getByText(/may incur charges/)).toBeVisible()
  expect(bodies).toHaveLength(0)
  fireEvent.click(screen.getByText('Confirm and test'))
  expect(await screen.findByText(/Structured output · Unsupported/)).toBeVisible()
  expect(screen.getByText('Text streaming · Passed')).toBeVisible()
  expect(screen.getByText('Tool calls · Not tested')).toBeVisible()
  expect(screen.getByText(/Proofreading or minutes may be limited/)).toBeVisible()
  expect(bodies).toEqual(['text','structured'].map(check=>({model:'chat',generation:'one',kind:'llm',confirmed:true,check})))
  fireEvent.change(screen.getByLabelText('Model to test'),{target:{value:'voice'}})
  expect(screen.getByText(/Speech testing is unavailable/)).toBeVisible()
  expect(screen.queryByText('Confirm and test')).toBeNull()
  expect(screen.queryByText(/Passed/)).toBeNull()
  expect(bodies).toHaveLength(2)
  view.unmount()
  client.clear()
})

test.each(['cancel','model','provider'])('a %s change discards the pending result without another request',async change=>{
  let finish!:(response:Response)=>void
  let signal:AbortSignal|null|undefined
  const {client,view,provider,requests}=service(init=>{
    signal=init.signal
    return new Promise(resolve=>{finish=resolve})
  })
  fireEvent.click(await screen.findByText('Test model'))
  fireEvent.click(await screen.findByText('Confirm and test'))
  expect(signal?.aborted).toBe(false)
  if(change==='cancel'){
    fireEvent.click(screen.getByText('Cancel test'))
    expect(screen.getByText(/Incomplete · Cancelled/)).toBeVisible()
  } else if(change==='model'){
    fireEvent.change(screen.getByLabelText('Model to test'),{target:{value:'other'}})
  } else {
    provider.generation='two'
    await act(async()=>{await client.invalidateQueries({queryKey:['providers']})})
  }
  await waitFor(()=>expect(signal?.aborted).toBe(true))
  await act(async()=>finish(Response.json({status:'passed'})))
  expect(screen.queryByText(/Passed/)).toBeNull()
  expect(requests.filter(r=>r.startsWith('POST'))).toEqual(['POST providers/p/test'])
  view.unmount()
  client.clear()
})

test('a failed stream stops before schema testing and suggests a next step',async()=>{
  const {client,view,requests}=service(async()=>Response.json({status:'incomplete',reason:'limit'}))
  fireEvent.click(await screen.findByText('Test model'))
  fireEvent.click(await screen.findByText('Confirm and test'))
  expect(await screen.findByText(/Text streaming · Incomplete · Check the service quota/)).toBeVisible()
  expect(screen.getByText('Structured output · Not tested')).toBeVisible()
  expect(requests.filter(r=>r.startsWith('POST'))).toEqual(['POST providers/p/test'])
  view.unmount()
  client.clear()
})
