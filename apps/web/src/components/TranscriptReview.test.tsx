import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import * as api from '../api'
import { ProcessingPanel } from './Processing'
import { AudioRequest, Proofreading } from './Proofreading'
import { PassageEditor, TranscriptReview } from './TranscriptReview'

vi.mock('../draftMode', () => ({ draftsEnabled: () => true }))
const policy = vi.hoisted(() => ({ model: '', listen: false, local_only: false }))
vi.mock('./meetingProcessing', async original => {
  const actual = await original<typeof import('./meetingProcessing')>()
  return { ...actual, useMeetingOptions: () => policy,
    useStateQuery: policyQuery }
  function policyQuery(...args: Parameters<typeof actual.useStateQuery>) {
    return policy.listen ? actual.useStateQuery(...args) : {data:{options:policy,status:'idle'}}
  }
})
vi.mock('./DraftModelPicker',()=>({DraftModelPicker:()=>null,ModelDestination:()=>null}))
vi.mock('./useDraftModel', () => ({
  useDraftModel: () => ({ ready: true, canListen:policy.listen, service: 'Demo', name: 'Test', accountId: 'demo', model: policy.model || 'm1', option: { host: 'example.invalid' } }),
}))
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); policy.model=''; policy.listen=false })

const passage = {
  id: 'p', text: '我們同意這週五上線。', sequence: 0, start_ms: 763000, end_ms: 765000,
  avg_logprob: null, overlap: false, speaker: null,
}
const props = { id: 'meeting', caseId: 'folder', en: false }
function renderWithClient(element: React.ReactNode) {
  const cache = new QueryClient()
  cache.setQueryData(['processing',props.id,props.caseId], {options:policy, status:'idle', review:{}, suggestions:[]})
  return render(<QueryClientProvider client={cache}>{element}</QueryClientProvider>)
}

test('audio scope appears before sending and a failed comparison keeps text results', async () => {
  policy.model = 'gpt-6.3-astra'
  policy.listen = true
  const finding = {segment_id:passage.id,quote:'同意',replacement:'不同意',reason:'核對否定語意',before:passage.text,revision:'r1'}
  let checked = false
  const fetch = vi.fn(async (url:string, init?:RequestInit) => {
    if (url.includes('review-candidates')) return Response.json({version:'v1', total:0, scanned:1, items:[]})
    if (url.includes('/processing')) return Response.json({options:policy,job_id:'one',status:'idle',
      review:checked ? {audio:'unverified',findings:[finding]} : {},suggestions:[]})
    if (init?.method !== 'POST' || !url.endsWith('/proofread')) throw new Error(url)
    checked = true
    return Response.json([finding], {headers:{'X-Meethen-Audio':'unverified'}})
  })
  vi.stubGlobal('fetch',fetch)
  renderWithClient(<><TranscriptReview {...props} audio edit={vi.fn()}/><ProcessingPanel {...props} audio/></>)
  fireEvent.click(screen.getByText('逐字稿校對'))
  fireEvent.click(await screen.findByText('AI 校對…'))
  fireEvent.click(await screen.findByLabelText(/必要時複聽/))
  await screen.findByText(/自動分批核對/)
  expect(screen.getByText(/前後各最多 5 句文字/)).toBeVisible()
  fireEvent.change(screen.getByLabelText('複聽範圍'),{target:{value:'full'}})
  expect(screen.getByText(/用量較高/)).toBeVisible()
  expect(checked).toBe(false)
  fireEvent.click(screen.getByRole('button',{name:'開始校對'}))
  const card = await screen.findByText('AI 校對建議 · 1')
  const post = fetch.mock.calls.filter(([,init])=>init?.method==='POST')
  expect(post).toHaveLength(1)
  expect(JSON.parse(String(post[0][1]?.body))).toMatchObject({listen:true,full_audio:true,audio_context:true})
  await screen.findByText(/未能核對原音，保留文字校對結果。.*1 項建議/)
  fireEvent.click(card)
  expect(await screen.findByText('核對否定語意')).toBeVisible()
  expect(screen.getByRole('button',{name:'套用'})).toBeEnabled()
})

test('local suggestions show support and ambiguous spellings cannot be applied', async () => {
  const read = vi.spyOn(api, 'request').mockResolvedValueOnce({
    version:'v1', total:0, scanned:2, items:[],
  }).mockResolvedValueOnce([
    {passage,revision:null,quote:'同意',replacement:'',count:3,alternatives:2,confidence:'ambiguous'},
    {passage:{...passage,id:'other'},revision:null,quote:'上線',replacement:'上限',count:2,alternatives:1,confidence:'context'},
  ])
  renderWithClient(<TranscriptReview {...props} audio edit={vi.fn()}/>)
  fireEvent.click(screen.getByText('逐字稿校對'))
  fireEvent.click(await screen.findByText('用詞建議'))
  await screen.findByText(/本機校正過 3 句。有 2 種寫法/)
  expect(screen.getByText(/鄰近原句也有這個寫法/)).toBeVisible()
  expect(screen.getAllByRole('checkbox')).toHaveLength(1)
  expect(read.mock.calls[1][0]).toContain('learned-terms?case_id=folder')
})

test('local checks never dispatch AI, then a user can inspect the suggestion and play the original', async () => {
  const read = vi.spyOn(api, 'request').mockResolvedValue({options:policy, status:'idle', review:{},suggestions:[]}).mockResolvedValueOnce({
    version: 'v1', total: 1, scanned: 76, items: [{ passage, reasons: ['decision', 'date'] }],
  }).mockResolvedValueOnce([{ passage, finding: { reason: '核對決議', quote: '同意', replacement: '不同意' } }])
  const edit = vi.fn(), locate = vi.fn()
  renderWithClient(<TranscriptReview {...props} audio edit={edit} playback={row=>({playing:false,toggle:()=>locate(row)})}/>)
  const summary = screen.getByText('逐字稿校對')
  fireEvent.click(summary)
  fireEvent.click(await screen.findByRole('button', { name: '回聽' }))
  expect(locate).toHaveBeenCalledWith(passage)
  expect(read).toHaveBeenCalledTimes(1)
  expect(read.mock.calls[0][0]).toContain('review-candidates?case_id=folder')
  fireEvent.click(await screen.findByText('AI 校對…'))
  expect(read).toHaveBeenCalledTimes(1)
  fireEvent.change(screen.getByLabelText('校對範圍'),{target:{value:'range'}})
  fireEvent.change(screen.getByLabelText('起始段落'),{target:{value:'42'}})
  fireEvent.click(screen.getByText('開始校對'))
  await waitFor(()=>expect(read.mock.calls.filter(([,init])=>init?.method==='POST')).toHaveLength(1))
  expect(read.mock.calls[1][0]).toBe('/workspace/ai/proofread')
  expect(JSON.parse(String(read.mock.calls[1][1]?.body))).toMatchObject({
    meeting_id:'meeting',case_id:'folder',version:'v1',model:'m1',account_id:'demo',first:42,last:76,reuse:true,
  })
})

test('multiple corrections use original offsets and retry the same batch after a lost response', async () => {
  const read = vi.spyOn(api, 'request').mockResolvedValueOnce({
    version: 'v1', total: 0, scanned: 2, items: [],
  }).mockResolvedValueOnce(['同意', '週五', '上線'].map((quote, index) => ({
    passage, revision: 'old', quote, replacement: ['不同意', '週三', '發布'][index],count:3,alternatives:1,confidence:'context',
  }))).mockRejectedValueOnce(new Error('connection lost')).mockImplementation(async path=>String(path).includes('learned-terms')?[]:{ version: 'v2', total: 0, scanned: 2, items: [] })
  renderWithClient(<TranscriptReview {...props} audio={false} edit={vi.fn()}/>)
  fireEvent.click(screen.getByText('逐字稿校對'))
  fireEvent.click(await screen.findByRole('button', { name: '用詞建議' }))
  const picks = await screen.findAllByRole('checkbox')
  fireEvent.click(picks[1])
  fireEvent.click(picks[0])
  const save = screen.getByText('儲存勾選的修正 (2)')
  fireEvent.click(save)
  await screen.findByRole('alert')
  fireEvent.click(save)
  await waitFor(() => expect(read.mock.calls.length).toBeGreaterThanOrEqual(4))
  expect(read.mock.calls[2][1]?.body).toEqual(read.mock.calls[3][1]?.body)
  expect(JSON.parse(String(read.mock.calls[2][1]?.body)).edits).toEqual([{
    id: 'p', before: passage.text, revision: 'old', text: '我們不同意這週三上線。',
  }])
})

test('restore is staged until save and a conflict preserves the text', async () => {
  HTMLDialogElement.prototype.showModal = function () { this.open = true }
  HTMLDialogElement.prototype.close = function () { this.open = false }
  const read = vi.spyOn(api, 'request').mockResolvedValueOnce({
    text: passage.text, revision: 'previous', history: ['上一版'],
  }).mockRejectedValueOnce(new api.ApiError(409, 'transcript_conflict'))
  const close = vi.fn()
  renderWithClient(<PassageEditor {...props} row={passage} close={close}/>)
  fireEvent.click(await screen.findByText('歷次原文'))
  fireEvent.click(screen.getByText('還原這版文字'))
  expect(read).toHaveBeenCalledTimes(1)
  fireEvent.click(screen.getByText('儲存校正'))
  await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument())
  expect(screen.getByDisplayValue('上一版')).toBeInTheDocument()
  expect(close).not.toHaveBeenCalled()
  expect(read.mock.calls[1][0]).toContain('transcript-edits?case_id=folder')
  expect(JSON.parse(String(read.mock.calls[1][1]?.body)).edits[0]).toEqual({
    before: passage.text, revision: 'previous', text: '上一版', id: 'p',
  })
})

test('confirming a priority passage dismisses it without editing its text or running AI',async()=>{
  const read=vi.spyOn(api,'request').mockResolvedValueOnce({
    version:'v1',scanned:1,total:1,items:[{passage,reasons:['decision']}],revisions:{p:'first'},
  }).mockResolvedValueOnce({confirmed:true}).mockResolvedValue({version:'v1',scanned:1,total:0,items:[]})
  const edit=vi.fn()
  renderWithClient(<TranscriptReview {...props} audio={false} edit={edit}/>)
  fireEvent.click(screen.getByText('逐字稿校對'))
  fireEvent.click(await screen.findByRole('button',{name:'原句正確'}))
  await screen.findByText('目前沒有需要優先核對的段落。')
  expect(read.mock.calls[1][0]).toBe('/meetings/meeting/review-candidates/confirm?case_id=folder')
  expect(JSON.parse(String(read.mock.calls[1][1]?.body))).toEqual({id:'p',before:passage.text,revision:'first'})
  expect(edit).not.toHaveBeenCalled()
  expect(read.mock.calls.map(([path])=>path)).not.toContain('/workspace/ai/proofread')
})

test.each(['single','retry','more'] as const)('audio %s is confirmed against the displayed review', async action=>{
  HTMLDialogElement.prototype.showModal=function(){this.open=true}
  policy.listen=true
  const cache=new QueryClient()
  const model={options:policy,status:'complete',version:'v',review:{id:'review',recording:{failed:2,deferred:4}},suggestions:[]}
  cache.setQueryData(['processing',props.id,props.caseId],model)
  const calls=vi.spyOn(api,'request').mockResolvedValueOnce({count:0,audio:'listened'}).mockResolvedValue(model)
  const close=vi.fn()
  render(<QueryClientProvider client={cache}><AudioRequest {...props} action={action} number={action==='single'?5:undefined} close={close}/></QueryClientProvider>)
  expect(calls).not.toHaveBeenCalled()
  expect(screen.getByText(/前後各最多 5 句文字/)).toBeVisible()
  fireEvent.click(screen.getByRole('button',{name:'開始核對原音'}))
  await waitFor(()=>expect(close).toHaveBeenCalledOnce())
  const body=JSON.parse(String(calls.mock.calls[0][1]?.body))
  expect(body).toMatchObject({listen:true,audio_context:true,audio_action:action,version:'v',review_id:'review'})
  expect(body.first).toBe(action==='single'?5:undefined)
  expect(body.last).toBe(body.first)
})


function installCodex() {
  const meta=document.createElement('meta')
  meta.name='meethen-codex-audio'
  meta.content='installed'
  document.head.append(meta)
  return meta
}

test('changing the range or switching away and back clears the Codex selection',async()=>{
  const meta=installCodex()
  try {
    vi.spyOn(api,'request').mockResolvedValue({status:'ready',models:[{model:'voice',generation:'a'.repeat(64)}],email:'demo@example.test'})
    const cache=new QueryClient()
    function form(last:number){
      return <QueryClientProvider client={cache}><Proofreading {...props} en audio version="v" total={8}
        selection={{first:1,last}} done={vi.fn()}/></QueryClientProvider>
    }
    const page=render(form(1))
    fireEvent.click(screen.getByText('AI proofreading…'))
    for(const change of ['range','model']){
      fireEvent.click(screen.getByText('Use Codex for audio review…'))
      await screen.findByText(/demo@example.test/)
      if(change==='range') page.rerender(form(8))
      else {policy.model='m2';page.rerender(form(1));policy.model='m1'}
      page.rerender(form(1))
      expect(screen.queryByRole('checkbox',{name:'Review audio with Codex'})).toBeNull()
      expect(screen.getByText('Use Codex for audio review…')).toBeEnabled()
    }
  } finally {meta.remove()}
})

test('a failed Codex probe never switches the recording to the text service',async()=>{
  const meta=installCodex()
  try {
    HTMLDialogElement.prototype.showModal=function(){this.open=true}
    policy.listen=true
    const cache=new QueryClient()
    const model={options:policy,status:'complete',version:'v',review:{id:'review',recording:{failed:2}},suggestions:[]}
    cache.setQueryData(['processing',props.id,props.caseId],model)
    const calls=vi.spyOn(api,'request').mockResolvedValueOnce({status:'codex_missing',models:[]})
    render(<QueryClientProvider client={cache}><AudioRequest {...props} en action="retry" close={vi.fn()}/></QueryClientProvider>)
    fireEvent.click(screen.getByText('Use Codex for audio review…'))
    await screen.findByText(/Codex not found/)
    expect(screen.getByText('Check audio')).toBeDisabled()
    expect(calls).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByLabelText('Use the selected connection for audio'))
    expect(screen.getByText('Check audio')).toBeEnabled()
  } finally {meta.remove()}
})

test('Codex needs an explicit choice and never includes account details in the request',async()=>{
  const meta=installCodex()
  try {
    const target={model:'voice',generation:'a'.repeat(64)}
    const calls=vi.spyOn(api,'request').mockImplementation(async (path:string)=>{
      if(path.includes('/review-candidates')) return {version:'v',total:0,scanned:1,items:[]}
      if(path.endsWith('/codex-audio')) return {status:'ready',models:[target],email:'demo@example.test'}
      if(path.endsWith('/proofread')) return {count:0,audio:'listened'}
      throw new Error(path)
    })
    renderWithClient(<TranscriptReview {...props} audio edit={vi.fn()}/>)
    fireEvent.click(screen.getByText('逐字稿校對'))
    fireEvent.click(await screen.findByText('AI 校對…'))
    expect(calls.mock.calls).toHaveLength(1)
    fireEvent.click(screen.getByText('使用 Codex 核對原音…'))
    expect(await screen.findByText(/demo@example.test/)).toBeVisible()
    expect(calls.mock.calls[1][1]?.body).toBe('{}')
    fireEvent.click(screen.getByText('開始校對'))
    await waitFor(()=>expect(calls.mock.calls[2]?.[0]).toBe('/workspace/ai/proofread'))
    const payload=JSON.parse(String(calls.mock.calls[2][1]?.body))
    expect(payload).toMatchObject({listen:true,audio_context:true,codex_audio:target,model:'m1'})
    expect(JSON.stringify(payload)).not.toContain('@')
  } finally {meta.remove()}
})
