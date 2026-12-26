import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest'
import { MemoryRouter } from 'react-router-dom'
import { api } from '../api'
import i18n from '../i18n'
import { SystemPage } from './SystemPage'

vi.mock('../textMode', () => ({ textOnly: true }))

beforeEach(async () => {
  vi.stubGlobal('localStorage', sessionStorage)
  await i18n.changeLanguage('zh-TW')
  vi.spyOn(api, 'chatgptAccount').mockResolvedValue({ status: 'disconnected' })
  vi.spyOn(api, 'chatgptModels').mockResolvedValue([])
  vi.spyOn(api, 'systemModels').mockResolvedValue({})
})
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals() })

function open(mode?: string) {
  if (mode) {
    const marker = document.createElement('meta')
    marker.name = 'meethen-drafts'
    marker.content = mode
    document.head.append(marker)
    onTestFinished(() => marker.remove())
  }
  const client = new QueryClient()
  render(<MemoryRouter><QueryClientProvider client={client}><SystemPage/></QueryClientProvider></MemoryRouter>)
}

test.each([undefined, 'legacy'])('a text workspace with mode %s never reads account status or models', mode => {
  open(mode)
  expect(screen.queryByRole('heading', { name: 'ChatGPT 訂閱' })).toBeNull()
  expect(screen.queryByRole('button', { name: '連接我的 ChatGPT' })).toBeNull()
  expect(api.chatgptAccount).not.toHaveBeenCalled()
  expect(api.chatgptModels).not.toHaveBeenCalled()
  expect(api.systemModels).not.toHaveBeenCalled()
})

test('an idle queue offers on-demand controls and backup guidance without starting a service', async () => {
  const marker = document.createElement('meta')
  marker.name = 'meethen-speech'
  marker.content = 'local'
  document.head.append(marker)
  onTestFinished(()=>marker.remove())
  const fetch = vi.fn(async () => Response.json({ state:'off', jobs:[] }))
  vi.stubGlobal('fetch',fetch)
  open()
  expect(await screen.findByText('按需啟動')).toBeVisible()
  expect(screen.getByText('啟動語音服務')).not.toBeVisible()
  fireEvent.click(screen.getByText('管理轉錄佇列'))
  expect(screen.getByText('啟動語音服務')).toBeVisible()
  fireEvent.click(screen.getByText('備份與還原'))
  expect(screen.getByText(/備份未加密/)).toBeVisible()
  expect(fetch).toHaveBeenCalledTimes(1)
})

test('offering ChatGPT sign-in does not start login or request models', async () => {
  const change = vi.spyOn(api, 'changeChatGPTAccount')
  open('subscription')
  expect(screen.getByRole('heading', { name: 'ChatGPT 訂閱' })).toBeVisible()
  expect(await screen.findByRole('button', { name: '連接我的 ChatGPT' })).toBeVisible()
  expect(change).not.toHaveBeenCalled()
  expect(api.chatgptModels).not.toHaveBeenCalled()
  expect(api.systemModels).not.toHaveBeenCalled()
})

test('the subscription workspace remembers the model per account without probing local models', async () => {
  vi.mocked(api.chatgptModels).mockResolvedValue([
    { id: 'first', name: 'First', is_default: true }, { id: 'second', name: 'Second', is_default: false },
  ])
  const change = vi.spyOn(api, 'changeChatGPTAccount')
    .mockResolvedValueOnce({ status: 'connected', account_id: 'profile', email: 'writer@example.org' })
    .mockResolvedValueOnce({ status: 'disconnected' })
  open('subscription')
  fireEvent.click(await screen.findByRole('button', { name: '連接我的 ChatGPT' }))
  expect(await screen.findByText(/writer@example.org/)).toBeVisible()
  const select = await screen.findByRole('combobox', { name: '預設模型' })
  fireEvent.change(select, { target: { value: 'second' } })
  expect(localStorage.getItem('meethen.chatgpt.model.profile')).toBe('second')
  localStorage.removeItem('meethen.chatgpt.model.profile')
  fireEvent.click(screen.getByRole('button', { name: '登出 ChatGPT' }))
  expect(await screen.findByText('尚未連接 ChatGPT')).toBeVisible()
  expect(change.mock.calls.map(([action]) => action)).toEqual(['login', 'logout'])
  expect(api.chatgptModels).toHaveBeenCalled()
  expect(api.systemModels).not.toHaveBeenCalled()
})

test('the workspace offers local options beside ChatGPT without starting an engine or changing the default',async()=>{
  const marker=document.createElement('meta')
  marker.name='meethen-preferences'
  document.head.append(marker)
  onTestFinished(()=>marker.remove())
  const requests:string[]=[]
  vi.stubGlobal('fetch',vi.fn(async(path:string)=>{
    requests.push(path)
    return Response.json([])
  }))
  const login=vi.spyOn(api,'changeChatGPTAccount').mockResolvedValue({status:'connected',account_id:'profile'})
  vi.mocked(api.chatgptModels).mockResolvedValue([{id:'demo',name:'Demo model',is_default:true}])
  open('subscription')
  expect(screen.getByText('連接已有服務')).toBeVisible()
  expect(screen.getByText('設定本機模型')).toBeVisible()
  expect(screen.getByText('其他 API 連線')).toBeVisible()
  const connect=await screen.findByRole('button',{name:'連接 ChatGPT 訂閱'})
  expect(login).not.toHaveBeenCalled()
  fireEvent.click(connect)
  expect(await screen.findByText('Demo model')).toBeVisible()
  expect(screen.getByText('管理 ChatGPT 模型')).toHaveAttribute('href','/preferences')
  expect(screen.getByText(/均未以真實訂閱實測/)).toBeVisible()
  expect(screen.getByText('Claude Code')).toBeVisible()
  expect(screen.getByText('Gemini · Google Antigravity')).toBeVisible()
  expect(requests.sort()).toEqual(['/api/v1/workspace/minutes-clients','/api/v1/workspace/providers'])
})
