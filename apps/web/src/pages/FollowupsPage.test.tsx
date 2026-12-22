import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { api } from '../api'
import { caseFolders, type CaseDetail } from '../caseFolders'
import { ActionItems } from '../components/ActionItems'
import { SourceTaskButton } from '../components/SourceTaskButton'
import i18n from '../i18n'
import type { ActionItem, TranscriptMatch } from '../types'
import FollowupsPage from './FollowupsPage'

const source: TranscriptMatch = {
  id: 'quote', meeting_id: 'north', meeting_title: '北區會議', meeting_created_at: '2026-12-12',
  start_ms: null, locator: '§ 6', speaker: '阿銘', text: '請寄出報表，也要約法務。',
}
const folder: CaseDetail = {
  id: 'trial', title: '兩店試辦', return_note: '', version: 1, meeting_count: 1, updated_at: '',
  meetings: [{ id: 'north', title: '北區會議', created_at: '', updated_at: '', summary: null, status: 'ready',
    speaker_mode: 'written', duration_ms: null, language: 'zh' }],
}
const first: ActionItem = {
  id: 'report', meeting_id: 'north', task: '寄出報表', assignee: '阿銘', due_date: '2026-12-15',
  review_status: 'confirmed', workflow_status: 'open', evidence_segment_ids: ['quote'], created_at: '', updated_at: '2026-12-12T12:00:00Z',
}
const second: ActionItem = { ...first, id: 'legal', task: '約法務', due_date: null, assignee: null }
const message = '報表寄了，法務還沒約。'
const update = { report_id: 'reply', body: message, created_at: first.updated_at }
const sent: ActionItem = { ...first, followup: update }
const patch = vi.fn<typeof fetch>()
const post = vi.fn<typeof fetch>()
const reads: URL[] = []
let tasks: ActionItem[]

beforeEach(async () => {
  await i18n.changeLanguage('zh-TW')
  const storage = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  })
  Object.defineProperty(HTMLDialogElement.prototype, 'showModal', { configurable: true, value(this: HTMLDialogElement) { this.open = true } })
  Object.defineProperty(HTMLDialogElement.prototype, 'close', { configurable: true, value(this: HTMLDialogElement) { this.open = false } })
  vi.spyOn(caseFolders, 'list').mockResolvedValue([folder])
  vi.spyOn(caseFolders, 'detail').mockResolvedValue(folder)
  vi.spyOn(api, 'meetings').mockResolvedValue(folder.meetings)
  tasks = [first, second, { ...first, id: 'hidden', meeting_id: 'elsewhere', task: '其他案件' },
    { ...first, id: 'old', workflow_status: 'done', task: '舊版已完成' }, { ...first, id: 'idea', task: '草稿工作', review_status: 'draft' }]
  patch.mockReset().mockImplementation(async (input, init) => {
    const id = new URL(String(input), 'http://localhost').pathname.split('/').at(-1)
    tasks = tasks.map(item => item.id === id ? { ...item, ...JSON.parse(String(init?.body)) } : item)
    return Response.json(tasks.find(item => item.id === id))
  })
  post.mockReset()
  reads.length = 0
  vi.stubGlobal('fetch', vi.fn(async (path: string, init: RequestInit) => {
    if (init.method === 'POST') return post(path, init)
    if (init.method === 'PATCH') return patch(path, init)
    reads.push(new URL(path, 'http://localhost'))
    return Response.json(tasks)
  }))
})
afterEach(() => { sessionStorage.clear(); vi.restoreAllMocks(); vi.unstubAllGlobals() })

function start(ui = <FollowupsPage/>, path = '/followups?case=trial') {
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(<QueryClientProvider client={cache}><MemoryRouter initialEntries={[path]}>{ui}</MemoryRouter></QueryClientProvider>)
}

const button = (name: string) => screen.getByRole('button', { name })
const change = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } })
const payload = (index: number) => JSON.parse(post.mock.calls[index][1]!.body as string)

test('hides the single-option scope but keeps the current case when the directory is empty',async()=>{
  vi.mocked(caseFolders.list).mockResolvedValue([])
  const all = start(<FollowupsPage/>, '/followups')
  await screen.findByText(first.task)
  expect(screen.queryByLabelText('案件範圍')).toBeNull()
  all.unmount()
  start()
  await screen.findByText(first.task)
  expect(screen.getByRole('combobox',{name:'案件範圍'})).toHaveValue('trial')
})

test('creates a confirmed task from a chosen passage, preserving unassigned fields and a lost-response retry', async () => {
  post.mockRejectedValueOnce(new TypeError('offline')).mockResolvedValueOnce(Response.json(second))
  start(<SourceTaskButton source={source} caseId="trial"/>, '/workspace?case=trial')
  fireEvent.click(button('建立待辦'))
  expect(screen.getByText(source.text)).toBeVisible()
  expect(screen.getByText(/其他收錄同一場會議的案件看不到/)).toBeVisible()
  expect(button('確認建立正式待辦')).toBeDisabled()
  change('待辦內容', '約法務')
  fireEvent.click(button('關閉'))
  expect(post).not.toHaveBeenCalled()
  fireEvent.click(button('建立待辦'))
  expect(screen.getByLabelText('待辦內容')).toHaveValue('約法務')
  fireEvent.click(button('確認建立正式待辦'))
  expect(await screen.findByRole('alert')).toHaveTextContent('還不能確認儲存結果')
  fireEvent.click(button('重試'))
  expect(await screen.findByRole('link', { name: '查看進度' })).toHaveAttribute('href', '/followups?action=legal&case=trial')
  expect(post.mock.calls[0][0]).toBe('/api/v1/action-items/from-passage')
  expect(payload(0)).toEqual({
    request_id: expect.any(String), confirmed: true, case_id: 'trial', segment_id: 'quote',
    task: '約法務', assignee: null, due_date: null,
  })
  expect(payload(1)).toEqual(payload(0))
})

test('shows the wider visibility before creating a meeting-wide task', () => {
  start(<SourceTaskButton source={source}/>, '/workspace')
  fireEvent.click(button('建立待辦'))
  expect(screen.getByText(/收錄這場會議的案件都看得到/)).toBeVisible()
})

test('blocks unscoped fallback when the requested case is unavailable', async () => {
  vi.mocked(caseFolders.detail).mockRejectedValue(new Error('missing'))
  start()
  await screen.findByText(/無法開啟這個案件/)
  expect(api.meetings).not.toHaveBeenCalled()
  expect(reads).toHaveLength(0)
})

test('keeps updates readable in history and permits direct completion on a reported task', async () => {
  await i18n.changeLanguage('en')
  vi.spyOn(api, 'actionHistory').mockResolvedValue([{ id: 'r', action: 'report', created_at: first.updated_at,
    sources: [], before: {}, after: {}, report_id: update.report_id, report_body: message }])
  vi.spyOn(api, 'transcriptSegments').mockResolvedValue([])
  start(<ActionItems items={[sent]}/>)
  expect(screen.getByRole('checkbox')).toBeEnabled()
  expect(screen.getByRole('link', { name: /View progress/ })).toHaveAttribute('href', '/followups?action=report')
  fireEvent.click(screen.getByText('Sources and changes'))
  await waitFor(() => expect(screen.getByText(message)).toBeVisible())
  expect(screen.getByText('Restore as unchecked')).toBeEnabled()
  fireEvent.click(screen.getByRole('checkbox'))
  await waitFor(() => expect(patch).toHaveBeenCalledOnce())
  expect(JSON.parse(String(patch.mock.calls[0][1]?.body))).toEqual({ workflow_status: 'done' })
  expect(post).not.toHaveBeenCalled()
})


test('retains the original request id and version after the server wrote progress but the response was lost', async () => {
  tasks = [first]
  const refreshed = { ...sent, updated_at: '2026-12-15T15:00:00Z' }
  post.mockImplementationOnce(async () => {
    tasks = [refreshed]
    throw new TypeError('offline')
  }).mockResolvedValueOnce(Response.json(refreshed))
  const view = start()
  fireEvent.click(await screen.findByText('記錄進度', { selector: 'summary' }))
  change('記錄進度', message)
  fireEvent.click(button('儲存進度'))
  await screen.findByText(/還不能確認儲存結果/)
  expect(post.mock.calls[0][0]).toBe('/api/v1/action-items/report/progress')
  expect(payload(0)).toEqual({ request_id: expect.any(String), confirmed: true, case_id: 'trial', expected_updated_at: first.updated_at, body: message })
  view.unmount()
  start()
  fireEvent.click(await screen.findByText(/記錄進度/, { selector: 'summary' }))
  expect(screen.getByLabelText('記錄進度')).toHaveValue(message)
  fireEvent.click(button('重試'))
  await screen.findByText('已儲存進度。')
  expect(payload(1)).toEqual(payload(0))
})

test('a private task has no meeting, can be completed and reopened, and retains history', async () => {
  tasks = []
  const manual = { ...first, meeting_id: null, task: '準備茶點', evidence_segment_ids: [] }
  const history = vi.spyOn(api, 'actionHistory').mockResolvedValue([])
  post.mockImplementationOnce(async () => { tasks = [manual]; return Response.json(manual) })
  start(<FollowupsPage/>, '/followups')
  fireEvent.click(await screen.findByRole('button', { name: '建立待辦' }))
  expect(screen.getByText(/沒有會議來源的私人待辦/)).toBeVisible()
  change('待辦內容', manual.task)
  fireEvent.click(button('確認建立正式待辦'))
  await screen.findByText(/已建立正式待辦/)
  expect(post.mock.calls[0][0]).toBe('/api/v1/action-items')
  expect(payload(0)).toEqual({ request_id: expect.any(String), confirmed: true, task: manual.task, assignee: null, due_date: null })
  fireEvent.click(button('關閉'))
  const article = (await screen.findByRole('heading', { name: manual.task })).closest('article')!
  fireEvent.click(within(article).getByText('原始交辦與歷程'))
  await waitFor(() => expect(history).toHaveBeenCalledOnce())
  fireEvent.click(within(article).getByRole('button', { name: '標為完成' }))
  fireEvent.click(await screen.findByText('已完成 · 1'))
  fireEvent.click(button('重開這筆'))
  await screen.findByRole('button', { name: '標為完成' })
  expect(patch.mock.calls.map(([url]) => url)).toEqual(['/api/v1/action-items/report', '/api/v1/action-items/report'])
})

test('both the initial assignment and later changes link back into the current case', async () => {
  tasks = [first]
  vi.spyOn(api, 'transcriptSegments').mockResolvedValue([{ ...source, sequence: 1, speaker: null, end_ms: null, overlap: false, avg_logprob: null }])
  const history = vi.spyOn(api, 'actionHistory').mockResolvedValue([{ id: 'reassigned', action: 'update',
    created_at: first.updated_at, before: {}, after: {}, sources: [{ ...source, segment_id: 'other', meeting_id: 'north', end_ms: 1000 }] }])
  start()
  fireEvent.click(await screen.findByText('原始交辦與歷程'))
  await waitFor(() => expect(history).toHaveBeenCalledWith(first.id, expect.anything(), 'trial'))
  await waitFor(() => expect(document.querySelectorAll('.wb-source a[href$="&case=trial"]')).toHaveLength(2))
  fireEvent.click(button('標為完成'))
  await waitFor(() => expect(patch.mock.calls[0][0]).toBe('/api/v1/action-items/report?case_id=trial'))
})

test('retained tasks with a former case remain editable globally after deleting a meeting', async () => {
  tasks = [{ ...first, case_id: 'trial', meeting_id: null, evidence_segment_ids: [] }]
  const history = vi.spyOn(api, 'actionHistory').mockResolvedValue([])
  start(<FollowupsPage/>, '/followups')
  fireEvent.click(await screen.findByText('原始交辦與歷程'))
  await waitFor(() => expect(history).toHaveBeenCalledWith(first.id, expect.anything(), ''))
  fireEvent.click(button('標為完成'))
  await waitFor(() => expect(patch.mock.calls[0][0]).toBe('/api/v1/action-items/report'))
})
