import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import * as api from '../api'
import { ProcessingPanel, Controls } from './Processing'
import { useProcessingTargets } from './useProcessingTargets'

vi.mock('../draftMode', () => ({ draftsEnabled: () => true }))
vi.mock('./useDraftModel', () => ({ useDraftModel: () => ({
  model:'browser', account:{connected:true,models:{data:[{id:'browser'},{id:'subscription',is_default:true}]}},
}) }))
afterEach(() => { cleanup(); vi.restoreAllMocks() })

const finding = {segment_id:'p',quote:'同意',replacement:'不同意',reason:'請核對',before:'我們同意。',revision:'r1'}
const state = {options:{model:'',listen:false,automatic:false,local_only:false},status:'complete',job_id:'old',
  review:{findings:[finding,{...finding,revision:undefined},{...finding,before:'同意或同意'},{...finding,replacement:''}]},suggestions:[]}
const key = ['processing','m','c']
function open() {
  HTMLDialogElement.prototype.showModal = function () { this.open = true }
  HTMLDialogElement.prototype.close = function () { this.open = false }
  const cache = new QueryClient()
  cache.setQueryData(key,state)
  render(<QueryClientProvider client={cache}><ProcessingPanel settingsOnly id="m" caseId="c" en={false} audio/><ProcessingPanel id="m" caseId="c" en={false} audio/></QueryClientProvider>)
  fireEvent.click(screen.getByText(/會議 AI 設定/))
  return cache
}

test('applies only a unique, versioned correction and preserves the source if it changed',async () => {
  const send = vi.spyOn(api,'request').mockRejectedValue(new api.ApiError(409,'transcript_conflict'))
  open()
  expect(screen.getByText('跟隨共用設定')).toBeVisible()
  fireEvent.click(screen.getByRole('button',{name:'關閉'}))
  fireEvent.click(screen.getByText('AI 校對建議 · 4'))
  fireEvent.click(screen.getByRole('button',{name:'套用'}))
  await screen.findByRole('alert')
  expect(send.mock.calls[0][0]).toBe('/meetings/m/transcript-edits?case_id=c')
  expect(JSON.parse(String(send.mock.calls[0][1]?.body)).edits).toEqual([{id:'p',before:finding.before,revision:'r1',text:'我們不同意。'}])
  expect(screen.getByRole('button',{name:'套用'})).toBeEnabled()
})

test('a refreshed job never silently authorizes an older draft',async () => {
  const latest = {...state,job_id:'new'}
  const read = vi.spyOn(api,'request').mockResolvedValue(latest)
  const cache = open()
  const toggle = screen.getByLabelText(/逐字稿修正後/)
  fireEvent.click(toggle)
  act(() => { cache.setQueryData(key,latest) })
  await screen.findByRole('alert')
  expect(toggle).toBeChecked()
  expect(screen.getByText('儲存設定')).toBeDisabled()
  expect(screen.queryByText('校對並整理')).toBeNull()
  expect(read).not.toHaveBeenCalled()
  fireEvent.click(screen.getByText('捨棄修改並重讀設定'))
  await waitFor(() => expect(toggle).not.toBeChecked())
  expect(screen.queryByText('校對並整理')).toBeNull()
})

test('a rejected save keeps the draft after another tab replaces the job',async () => {
  const read=vi.spyOn(api,'request').mockRejectedValueOnce(new api.ApiError(409,'preview_changed')).mockResolvedValue({...state,job_id:'new'})
  open()
  const toggle = screen.getByLabelText(/逐字稿修正後/)
  fireEvent.click(toggle)
  fireEvent.click(screen.getByText('儲存設定'))
  await screen.findByRole('alert')
  await waitFor(() => expect(screen.getByText('儲存設定')).toBeDisabled())
  expect(JSON.parse(String(read.mock.calls[0][1]?.body)).job_id).toBe('old')
  expect(toggle).toBeChecked()
})

test('batch edits keep original offsets and proposals use only the server token',async()=>{
  const send=vi.spyOn(api,'request').mockResolvedValue(state)
  const cache=open()
  const before='我們同意週五上線。'
  act(()=>{cache.setQueryData(key,{...state,review:{findings:[
    {...finding,id:'first',before},{...finding,id:'second',before,quote:'週五',replacement:'週三'}
  ]},suggestions:[{id:'server',location:'summary:0',previous:'原稿',text:'新稿',citations:['p']}]})})
  fireEvent.click(screen.getByRole('button',{name:'關閉'}))
  fireEvent.click(await screen.findByText('AI 校對建議 · 2'))
  const checkboxes=await screen.findAllByLabelText('選取修正')
  checkboxes.forEach(box=>fireEvent.click(box))
  fireEvent.click(screen.getByText('套用所選修正 · 2'))
  await waitFor(()=>expect(send).toHaveBeenCalled())
  expect(JSON.parse(String(send.mock.calls[0][1]?.body)).edits).toEqual([
    {id:'p',revision:'r1',before,text:'我們不同意週三上線。',finding_ids:['second','first']},
  ])
  cleanup()
  send.mockClear()
  const next=open()
  act(()=>{next.setQueryData(key,{...state,suggestions:[{id:'server',location:'summary:0',previous:'原稿',text:'新稿',citations:['p']}]})})
  fireEvent.click(screen.getByRole('button',{name:'關閉'}))
  fireEvent.click(await screen.findByText('整理稿待確認 · 1'))
  fireEvent.click(await screen.findByText('採用建議'))
  await waitFor(()=>expect(send).toHaveBeenCalled())
  const payload=JSON.parse(String(send.mock.calls[0][1]?.body))
  expect(payload).toMatchObject({job_id:'old',action:'apply',item_id:'server'})
  expect(payload).not.toHaveProperty('text')
})

test('import workflows select independent review, minutes and synchronization',()=>{
  const change=vi.fn()
  const { result } = renderHook(() => useProcessingTargets(state.options, true, false))
  render(<Controls en={false} audio value={state.options} change={change} targets={result.current}/>)
  const steps=screen.getByLabelText('取得逐字稿後')
  for(const workflow of ['review','minutes','both','none']){
    fireEvent.change(steps,{target:{value:workflow}})
    expect(change).toHaveBeenLastCalledWith(expect.objectContaining({
      workflow:workflow==='none'?'both':workflow,automatic:workflow!=='none',listen:false,
      sync:workflow==='minutes'||workflow==='both'
    }))
  }
})

test('shows measured background review progress and separates status from pause and resume', async()=>{
  const cache=open()
  const running={...state,status:'running',stage:'review',progress:{text:18,audio:0,minutes:0}}
  const activity={phase:'receiving',done:0,total:143,first:1,last:143,elapsed_ms:65000,received:216}
  act(()=>cache.setQueryData(key,{...running,activity}))
  fireEvent.click(screen.getByRole('button',{name:'關閉'}))
  const step=await screen.findByText('正在接收 AI 回覆')
  expect(step).toHaveAttribute('role','status')
  expect(step).not.toContainElement(screen.getByRole('button',{name:'暫停'}))
  expect(screen.getByRole('timer')).toHaveTextContent('01:05')
  expect(screen.getByRole('progressbar')).not.toHaveAttribute('aria-valuenow')
  expect(screen.getByText('已接收 216 字元')).toBeVisible()
  expect(screen.queryByText(/文字批次|整理批次/)).toBeNull()
  act(()=>cache.setQueryData(key,{...running,activity:{...activity,phase:'audio',done:7,total:17,first:52,last:52}}))
  await screen.findByText('正在複聽原音')
  expect(screen.getByText('第 52 句')).toBeVisible()
  expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow','7')
  expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuemax','17')
  expect(screen.queryByText(/已接收/)).toBeNull()
  act(()=>cache.setQueryData(key,{...running,status:'paused'}))
  await screen.findByRole('button',{name:'繼續處理'})
  expect(screen.getByText('已儲存文字 18 批')).toBeVisible()
  expect(screen.queryByRole('timer')).toBeNull()
  expect(screen.queryByRole('progressbar')).toBeNull()
})

test('background minutes sync leaves the next transcript correction and local tools available', async()=>{
  const send=vi.spyOn(api,'request').mockResolvedValue(state)
  const cache=open()
  const row={...finding, id:'suggestion',number:1,start_ms:3000,end_ms:4500}
  const running={...state,status:'running',syncing:true,stage:'minutes',review:{findings:[row]}}
  act(()=>cache.setQueryData(key,running))
  fireEvent.click(screen.getByRole('button',{name:'關閉'}))
  fireEvent.click(await screen.findByText('AI 校對建議 · 1'))
  expect(screen.getByText('套用')).toBeEnabled()
  expect(screen.getByText('查看前後文')).toBeEnabled()
  expect(screen.queryByRole('checkbox',{name:'選取修正'})).toBeNull()
  expect(screen.queryByText(/稍後確認/)).toBeNull()
  fireEvent.click(screen.getByText('保留原文'))
  await waitFor(()=>expect(send).toHaveBeenCalled())
  expect(JSON.parse(String(send.mock.calls[0][1]?.body))).toMatchObject({action:'keep',segment_id:'p',item_id:'suggestion'})
})

test('minutes checks use independent actions and stale suggestions cannot replace a newer passage',async()=>{
  const send=vi.spyOn(api,'request').mockResolvedValue(state)
  const cache=open()
  const marked={id:'minutes',location:'highlights:0',text:'【待確認】04:50｜試辦',citations:['p'],unresolved:['p']}
  act(()=>cache.setQueryData(key,{...state,pending:[marked],suggestions:[
    {...marked,id:'old',location:'actions:0',previous:'原稿',text:'過期的建議',stale:true}
  ]}))
  fireEvent.click(screen.getByRole('button',{name:'關閉'}))
  fireEvent.click(await screen.findByText('整理稿待確認 · 2'))
  expect(screen.queryByText('採用建議')).toBeNull()
  expect(screen.getByText('確認保留現稿')).toBeEnabled()
  expect(screen.queryByText('套用')).toBeNull()
  fireEvent.click(screen.getByText('確認現稿並移除待確認'))
  await waitFor(()=>expect(send).toHaveBeenCalled())
  expect(JSON.parse(String(send.mock.calls[0][1]?.body))).toMatchObject({action:'confirm',item_id:'minutes'})
})

test('hiding repeated suggestions submits only selected, versioned passages',async()=>{
  const send=vi.spyOn(api,'request').mockResolvedValue(state)
  const cache=open()
  const before='歡迎按讚訂閱測試頻道'
  act(()=>{cache.setQueryData(key,{...state,review:{findings:[finding,...[1,2].map(number=>({
    ...finding,number,id:'hide'+number,segment_id:'p'+number,before,quote:before,replacement:'',hide:true
  }))]}})})
  fireEvent.click(screen.getByRole('button',{name:'關閉'}))
  fireEvent.click(screen.getByRole('button',{name:/AI 校對建議/}))
  fireEvent.click(screen.getByRole('button',{name:'建議隱藏 · 2'}))
  expect(screen.getAllByText(before)).toHaveLength(1)
  fireEvent.click(screen.getByRole('checkbox',{name:/第 2 句/}))
  expect(send).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button',{name:'隱藏所選 (1)'}))
  await waitFor(()=>expect(send).toHaveBeenCalled())
  expect(JSON.parse(String(send.mock.calls[0][1]?.body)).edits).toEqual([{id:'p1',before,revision:'r1',text:'',hide:true}])
})
