import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { DraftNavigation } from './components/DraftNavigation'
import { createMemoryRouter, MemoryRouter, RouterProvider } from 'react-router-dom'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import fixture from '../qa/fixture.json'
import { App } from './App'
import { api, ApiError } from './api'
import { chaptersApi, type ListeningChapter } from './listeningChapters'
import { minutes } from './components/meetingMinutes'
import i18n from './i18n'
import type { ChatGPTAccount, MeetingDetail } from './types'

const mode = vi.hoisted(() => ({ textOnly: false }))
vi.mock('./textMode', () => mode)

let meeting: MeetingDetail
let otherMeeting: MeetingDetail | undefined
let account: ChatGPTAccount
let failure: string | null
let staleSummary: boolean
let deleted: boolean
let requests: Array<{ method: string; path: string; body?: unknown }>
let clients: QueryClient[] = []
// Loading a lazy page may also compile its dependencies on a cold test run.
const routeLoad = { timeout: 4500 }

beforeEach(async () => {
  mode.textOnly = false
  const preferences = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => preferences.get(key) ?? null,
    setItem: (key: string, value: string) => preferences.set(key, value),
  })
  meeting = structuredClone(fixture.meeting) as MeetingDetail
  otherMeeting = undefined
  account = { status: 'connected', account_id: 'test-client', email: 'owner@example.test', plan: 'plus' }
  failure = null
  staleSummary = false
  deleted = false
  requests = []
  await i18n.changeLanguage('zh-TW')
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() })))
  vi.stubGlobal('scrollTo', vi.fn())
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() })
  Object.defineProperty(HTMLDialogElement.prototype, 'showModal', { configurable: true, value: function (this: HTMLDialogElement) { this.open = true } })
  Object.defineProperty(HTMLDialogElement.prototype, 'close', { configurable: true, value: function (this: HTMLDialogElement) { this.open = false } })
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, options?: RequestInit) => {
    const url = new URL(String(input), 'http://localhost')
    const path = url.pathname.replace('/api/v1', '')
    const method = options?.method ?? 'GET'
    const body = typeof options?.body === 'string' ? JSON.parse(options.body) : options?.body
    requests.push({ method, path, body })
    const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } })
    if (failure === `${method} ${path}`) return json({ detail: 'QA service unavailable' }, 503)
    if (path === '/cases') return json([])
    if (path === '/meetings') return json(method === 'POST' ? meeting : [
      ...(deleted ? [] : [meeting]), ...(otherMeeting ? [otherMeeting] : []),
    ])
    if (otherMeeting && path === `/meetings/${otherMeeting.id}`) return json(otherMeeting)
    if (path === `/meetings/${meeting.id}/permanent` && method === 'DELETE') {
      deleted = true
      return new Response(null, { status: 204 })
    }
    if (path === `/meetings/${meeting.id}` && method === 'PATCH') {
      if (!staleSummary) Object.assign(meeting, body)
      return json(meeting)
    }
    if (path === `/meetings/${meeting.id}`) return json(meeting)
    if (path === `/meetings/${meeting.id}/analysis-preview` && method === 'POST') {
      expect(options?.cache).toBe('no-store')
      expect(new Headers(options?.headers).get('X-Meethen-Account')).toBe('1')
      return json({
        preview_id: 'c'.repeat(64), model: body.analysis_model, account_email: account.email,
        destination: 'https://api.openai.com/v1/responses',
        segments: Array.from({ length: 21 }, (_, i) => ({
          id: 'passage-' + i, sequence: i, text: '合成原文 ' + i, speaker: '甲方',
          start_ms: i * 1000, end_ms: i * 1000 + 867,
        })),
      })
    }
    if (path === `/meetings/${meeting.id}/retry` && method === 'POST') {
      meeting.status = 'queued'
      return json(meeting)
    }
    if (path.endsWith('/transcript')) return json(fixture.transcript)
    if (path === '/action-items') return json(meeting.action_items)
    if (/^\/action-items\/[^/]+\/history$/.test(path)) return json([])
    if (path.startsWith('/action-items/') && method === 'PATCH') {
      const item = meeting.action_items.find(item => item.id === path.split('/').at(-1))
      Object.assign(item!, body)
      return json(item)
    }
    if (path === '/decisions') return json(meeting.decisions)
    if (path === '/system/models') return json({ diarization: { model: 'pyannote/speaker-diarization-community-1', installed: true, configured: false } })
    if (path.startsWith('/system/chatgpt')) {
      expect(new Headers(options?.headers).get('X-Meethen-Account')).toBe('1')
      if (path.endsWith('/models')) return json([
        { id: 'model-a', name: 'Model A', is_default: true },
        { id: 'model-b', name: 'Model B', is_default: false },
      ])
      if (path.endsWith('/login')) account = { status: 'pending', verification_url: '/api/v1/system/chatgpt/authorize' }
      if (path.endsWith('/logout') || path.endsWith('/cancel')) account = { status: 'disconnected' }
      return json(account)
    }
    throw new Error(`Unmocked request: ${method} ${path}`)
  }))
})

afterEach(() => {
  clients.forEach(client => client.clear())
  clients = []
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function renderApp(path = '/meetings/qa-ready') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  clients.push(client)
  return render(<QueryClientProvider client={client}><MemoryRouter initialEntries={[path]}><App/></MemoryRouter></QueryClientProvider>)
}

test('deletes a meeting only after confirmation and permits retry after an error', async () => {
  renderApp('/meetings')
  const rowButton = await within(await screen.findByRole('main')).findByRole('button', { name: `刪除會議「${meeting.title}」` }, routeLoad)
  fireEvent.click(rowButton)
  let dialog = screen.getByRole('dialog', { name: `刪除「${meeting.title}」？` })
  expect(within(dialog).getByText(/預設保留已確認的待辦/)).toBeInTheDocument()
  expect(within(dialog).getByRole('button', { name: '取消' })).toHaveFocus()
  fireEvent.click(within(dialog).getByRole('button', { name: '取消' }))
  expect(requests.filter(request => request.method === 'DELETE')).toHaveLength(0)
  fireEvent.click(rowButton)
  dialog = screen.getByRole('dialog', { name: `刪除「${meeting.title}」？` })
  expect(within(dialog).getByRole('checkbox')).not.toBeChecked()
  fireEvent.click(within(dialog).getByRole('checkbox'))
  failure = 'DELETE /meetings/qa-ready/permanent'
  fireEvent.click(within(dialog).getByRole('button', { name: '永久刪除' }))
  expect(await within(dialog).findByRole('alert')).toBeInTheDocument()
  expect(rowButton).toBeInTheDocument()
  failure = null
  fireEvent.click(within(dialog).getByRole('button', { name: '永久刪除' }))
  expect(await screen.findByText(`已刪除「${meeting.title}」。`)).toBeInTheDocument()
  expect(fetch).toHaveBeenCalledWith('/api/v1/meetings/qa-ready/permanent?delete_related=true', expect.objectContaining({ method: 'DELETE' }))
  expect(rowButton).not.toBeInTheDocument()
  expect(screen.queryByRole('link', { name: meeting.title })).not.toBeInTheDocument()
})

test.each([true, false])('sidebar deletion targets its row while viewing it: %s', async viewingTarget => {
  meeting.status = 'failed'
  meeting.transcript_available = false
  otherMeeting = { ...meeting, id: 'qa-keep', title: '保留的會議' }
  const current = viewingTarget ? meeting : otherMeeting
  renderApp(`/meetings/${current.id}`)
  // This is the first lazy import of the meeting view in a cold test worker.
  expect(await screen.findByRole('heading', { name: current.title }, routeLoad)).toBeInTheDocument()
  const sidebar = within(screen.getByRole('complementary'))
  const remove = await sidebar.findByRole('button', { name: `刪除會議「${meeting.title}」` })
  fireEvent.click(remove)
  const confirmDialog = () => screen.getByRole('dialog', { name: `刪除「${meeting.title}」？` })
  fireEvent.click(within(confirmDialog()).getByRole('button', { name: '取消' }))
  expect(requests.filter(request => request.method === 'DELETE')).toHaveLength(0)
  fireEvent.click(remove)
  fireEvent.click(within(confirmDialog()).getByRole('button', { name: '永久刪除' }))
  expect(await screen.findByText(`已刪除「${meeting.title}」。`)).toBeInTheDocument()
  expect(await screen.findByRole('heading', { name: viewingTarget ? '會議紀錄' : otherMeeting.title, level: 1 })).toBeInTheDocument()
  expect(sidebar.queryByRole('link', { name: meeting.title })).not.toBeInTheDocument()
  expect(sidebar.getByRole('link', { name: otherMeeting.title })).toBeInTheDocument()
  expect(requests.filter(request => request.method === 'DELETE').map(request => request.path)).toEqual([`/meetings/${meeting.id}/permanent`])
})

test.each(['analyzing', 'failed'] as const)('reads the committed transcript while analysis is %s', async status => {
  meeting.status = status
  meeting.transcript_available = true
  renderApp()
  expect(await screen.findByText(fixture.transcript[0].text)).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: '編輯摘要' })).not.toBeInTheDocument()
  if (status === 'failed') {
    fireEvent.change(screen.getByRole('combobox', { name: '會議分析服務' }), { target: { value: 'codex' } })
    expect(screen.getByText(/將逐字稿、講者名稱和時間送往 OpenAI/)).toBeInTheDocument()
    await waitFor(() => expect(screen.getByRole('button', { name: '預覽將送出的內容' })).toBeEnabled())
    fireEvent.change(screen.getByRole('combobox', { name: '分析模型' }), { target: { value: 'model-b' } })
    fireEvent.click(screen.getByRole('button', { name: '預覽將送出的內容' }))
    expect(await screen.findByText('https://api.openai.com/v1/responses')).toBeInTheDocument()
    expect(screen.getByText('OpenAI · owner@example.test · model-b')).toBeInTheDocument()
    expect(screen.getByText('合成原文 0')).toBeInTheDocument()
    fireEvent.click(within(screen.getByRole('region', { name: '預覽將送出的內容' })).getByRole('button', { name: '下一頁' }))
    expect(screen.getByText('序號 20 · 20000–20867 毫秒')).toBeInTheDocument()
    expect(screen.getByText('ID passage-20')).toBeInTheDocument()
    expect(screen.getByText('合成原文 20')).toBeInTheDocument()
    expect(screen.getByText('甲方')).toBeInTheDocument()
    expect(requests.some(item => item.path.endsWith('/retry'))).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: '確認將全部 21 段送往 OpenAI 分析' }))
    await waitFor(() => expect(requests).toContainEqual({
      method: 'POST', path: '/meetings/qa-ready/retry', body: { analysis_provider: 'codex', analysis_model: 'model-b', confirmed_preview: 'c'.repeat(64) },
    }))
    expect(screen.getByText(fixture.transcript[0].text)).toBeInTheDocument()
  }
})

test.each(['failed', 'ready'] as const)('text mode reads a %s transcript without contacting the account', async status => {
  mode.textOnly = true
  meeting.status = status
  meeting.transcript_available = true
  meeting.analysis_provider = 'codex'
  renderApp('/meetings/qa-ready?tab=transcript')
  expect(await screen.findByText(fixture.transcript[0].text)).toBeInTheDocument()
  expect(screen.queryByText('重新分析選項')).not.toBeInTheDocument()
  expect(screen.queryByText('會議分析失敗')).not.toBeInTheDocument()
  expect(screen.queryByRole('combobox', { name: '會議分析服務' })).not.toBeInTheDocument()
  expect(requests.some(item => item.path.includes('chatgpt') || item.path.includes('/retry'))).toBe(false)
})

test('a failure before transcription does not offer an empty transcript', async () => {
  meeting.status = 'failed'
  meeting.transcript_available = false
  renderApp('/meetings/qa-ready?tab=transcript')
  expect(await screen.findByRole('alert')).toBeInTheDocument()
  expect(requests.some(request => request.path.endsWith('/transcript'))).toBe(false)
  expect(screen.queryByRole('heading', { name: '逐字稿' })).not.toBeInTheDocument()
})

test('connects, restores the pending challenge, shows the account, and signs out', async () => {
  account = { status: 'disconnected' }
  const first = renderApp('/system')
  fireEvent.click(await screen.findByRole('button', { name: '連接我的 ChatGPT' }))
  expect(await screen.findByRole('link', { name: '前往 OpenAI 授權' })).toHaveAttribute('href', '/api/v1/system/chatgpt/authorize')
  first.unmount()
  renderApp('/system')
  expect(await screen.findByRole('link', { name: '前往 OpenAI 授權' })).toBeInTheDocument()
  account = { status: 'connected', email: 'reader@example.test', plan: 'plus' }
  const logout = await screen.findByRole('button', { name: '登出 ChatGPT' }, { timeout: 4500 })
  expect(screen.getByText(/reader@example.test/)).toBeInTheDocument()
  fireEvent.click(logout)
  expect(await screen.findByRole('button', { name: '連接我的 ChatGPT' })).toBeInTheDocument()
  expect(screen.queryByText(/reader@example.test/)).not.toBeInTheDocument()
})

test('keeps Qwen available and requires connection only for a subscription retry', async () => {
  account = { status: 'disconnected' }
  meeting.status = 'failed'
  meeting.transcript_available = true
  renderApp()
  const retry = await screen.findByRole('button', { name: '重新分析' })
  expect(retry).toBeEnabled()
  const provider = screen.getByRole('combobox', { name: '會議分析服務' })
  fireEvent.change(provider, { target: { value: 'codex' } })
  fireEvent.click(await screen.findByRole('button', { name: '連接我的 ChatGPT' }))
  expect(screen.getByRole('button', { name: '預覽將送出的內容' })).toBeDisabled()
  fireEvent.click(await screen.findByRole('button', { name: '取消登入' }))
  await screen.findByRole('button', { name: '連接我的 ChatGPT' })
  fireEvent.change(provider, { target: { value: 'local' } })
  expect(screen.getByRole('button', { name: '重新分析' })).toBeEnabled()
})

test('starts with readable notes and tasks, fetching original words only on demand', async () => {
  const { container } = renderApp()
  expect(await screen.findByRole('heading', { name: '會議重點' })).toBeInTheDocument()
  expect(screen.getByText(fixture.meeting.summary)).toBeInTheDocument()
  expect(screen.getByRole('checkbox', { name: '完成：完成會議紀錄原型' })).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: '標記為已核對' })).not.toBeInTheDocument()
  expect(requests.some(request => request.path.endsWith('/transcript'))).toBe(false)
  fireEvent.click(container.querySelector('.wb-task-list .wb-source summary')!)
  expect(await screen.findByText(fixture.transcript[1].text)).toBeInTheDocument()
  expect(screen.getByRole('button', { name: '標記為已核對' })).toBeInTheDocument()
})

test('saves a trimmed summary and reads the persisted result after reopening', async () => {
  const view = renderApp()
  fireEvent.click(await screen.findByRole('button', { name: '編輯摘要' }))
  fireEvent.change(screen.getByRole('textbox', { name: '會議摘要' }), { target: { value: '  更新後的會議重點。  ' } })
  fireEvent.click(screen.getByRole('button', { name: '儲存修改' }))
  await screen.findByRole('button', { name: '編輯摘要' })
  expect(screen.getByText('更新後的會議重點。')).toBeInTheDocument()
  expect(requests).toContainEqual({ method: 'PATCH', path: '/meetings/qa-ready', body: { summary: '更新後的會議重點。', expected_summary: fixture.meeting.summary } })
  view.unmount()
  renderApp()
  expect(await screen.findByText('更新後的會議重點。')).toBeInTheDocument()
})

test('keeps edited text when saving fails and permits a successful retry', async () => {
  failure = 'PATCH /meetings/qa-ready'
  renderApp()
  fireEvent.click(await screen.findByRole('button', { name: '編輯摘要' }))
  fireEvent.change(screen.getByRole('textbox', { name: '會議摘要' }), { target: { value: '失敗後仍應保留的修改。' } })
  fireEvent.click(screen.getByRole('button', { name: '儲存修改' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('修改未能儲存')
  expect(screen.getByRole('textbox', { name: '會議摘要' })).toHaveValue('失敗後仍應保留的修改。')
  expect(meeting.summary).toBe(fixture.meeting.summary)
  failure = null
  fireEvent.click(screen.getByRole('button', { name: '儲存修改' }))
  await screen.findByRole('button', { name: '編輯摘要' })
  expect(screen.getByText('失敗後仍應保留的修改。')).toBeInTheDocument()
})

test('does not report success when an older backend silently ignores the summary patch', async () => {
  staleSummary = true
  renderApp()
  fireEvent.click(await screen.findByRole('button', { name: '編輯摘要' }))
  fireEvent.change(screen.getByRole('textbox', { name: '會議摘要' }), { target: { value: '伺服器尚未儲存的修改。' } })
  fireEvent.click(screen.getByRole('button', { name: '儲存修改' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('修改未能儲存')
  expect(screen.getByRole('textbox', { name: '會議摘要' })).toHaveValue('伺服器尚未儲存的修改。')
  expect(meeting.summary).toBe(fixture.meeting.summary)
})

test('a failed task update leaves the task open, then retry completes it', async () => {
  failure = 'PATCH /action-items/action-1'
  const { container } = renderApp()
  fireEvent.click(await screen.findByRole('checkbox', { name: '完成：完成會議紀錄原型' }))
  const row = container.querySelector('.wb-task-list .wb-task') as HTMLElement
  expect(await within(row).findByRole('alert')).toHaveTextContent('修改未能儲存')
  expect(screen.getByRole('checkbox', { name: '完成：完成會議紀錄原型' })).not.toBeChecked()
  expect(meeting.action_items[0].workflow_status).toBe('open')
  failure = null
  fireEvent.click(within(row).getByRole('button', { name: '重試' }))
  await waitFor(() => expect(screen.queryByRole('checkbox', { name: '完成：完成會議紀錄原型' })).not.toBeInTheDocument())
  expect(meeting.action_items[0].workflow_status).toBe('done')
  const completed = screen.getByText('已完成 2 項')
  await waitFor(() => expect(completed).toHaveFocus())
  fireEvent.click(completed)
  const reopen = screen.getByRole('checkbox', { name: '重新開啟：完成會議紀錄原型' })
  reopen.focus()
  fireEvent.click(reopen)
  await waitFor(() => expect(screen.getByRole('checkbox', { name: '完成：完成會議紀錄原型' })).toHaveFocus())
})

test('home links directly to case folders, search, tasks and past decisions', async () => {
  renderApp('/desk')
  await screen.findByRole('heading', { name: '我的工作台' })
  for (const path of ['/desk?view=work', '/workspace', '/followups', '/ledger']) {
    expect(screen.getAllByRole('link').some(a => a.getAttribute('href') === path)).toBe(true)
  }
})

test('the meeting list keeps separate source and minutes links with a return to the filtered list', async () => {
  meeting.title = '系列例會 2026-05-03'
  meeting.created_at = '2026-05-03T09:00:00'
  meeting.transcript_count = 12
  meeting.media_available = true
  const meta = document.createElement('meta')
  meta.name = 'meethen-drafts'
  meta.content = 'subscription'
  document.head.append(meta)
  try {
    const path = '/meetings?q=2026&media=audio'
    const { container } = renderApp(path)
    const action = await screen.findByRole('link', { name: /整理會議紀錄.*系列例會/ }, routeLoad)
    const source = container.querySelector('.wb-archive-link')!
    expect(source).toHaveAttribute('href', '/meetings/' + meeting.id)
    expect(source).toHaveAttribute('title', meeting.title)
    expect(source.querySelector('strong')).toHaveTextContent(/^系列例會$/)
    expect(source).not.toContainElement(action)
    expect(action).toHaveAttribute('href', '/meetings/' + meeting.id + '?tab=minutes')
    fireEvent.click(action)
    const back = await screen.findByRole('link', { name: '回到搜尋結果' }, routeLoad)
    expect(back).toHaveAttribute('href', path)
    fireEvent.click(back)
    expect(await screen.findByRole('textbox', { name: '搜尋會議' })).toHaveValue('2026')
    expect(screen.getByRole('checkbox', { name: '只看有原音' })).toBeChecked()
  } finally {
    meta.remove()
  }
})

test('the meeting list search has a recoverable empty state', async () => {
  const { container } = renderApp('/meetings')
  await waitFor(() => expect(container.querySelectorAll('.wb-archive-link')).toHaveLength(1))
  fireEvent.change(screen.getByRole('textbox', { name: '搜尋會議' }), { target: { value: '找不到的測試會議' } })
  expect(container.querySelectorAll('.wb-archive-link')).toHaveLength(0)
  fireEvent.click(screen.getAllByRole('button', { name: '清除搜尋' }).at(-1)!)
  expect(container.querySelectorAll('.wb-archive-link')).toHaveLength(1)
})

test('a failed initial meeting request offers retry and recovers', async () => {
  failure = 'GET /meetings/qa-ready'
  renderApp()
  expect(await screen.findByRole('alert')).toHaveTextContent('目前無法開啟這場會議')
  failure = null
  fireEvent.click(screen.getByRole('button', { name: '重試' }))
  expect(await screen.findByRole('heading', { name: '會議重點' })).toBeInTheDocument()
})

test('finds spoken passages across meetings, retries a later page and returns from the source', async () => {
  const hits = fixture.transcript.slice(0, 2).map(segment => ({
    id: segment.id, meeting_id: meeting.id, meeting_title: meeting.title,
    meeting_created_at: meeting.created_at, speaker: segment.speaker.display_name,
    start_ms: segment.start_ms, text: segment.text,
  }))
  const search = vi.spyOn(api, 'searchTranscript')
    .mockResolvedValueOnce({ items: [hits[0]], has_more: true })
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce({ items: [hits[1]], has_more: false })
  const { container } = renderApp('/meetings')
  fireEvent.change(screen.getByRole('textbox', { name: '搜尋會議' }), { target: { value: '原型' } })
  fireEvent.click(await screen.findByRole('button', { name: '到逐字稿找這個詞' }))
  const more = await screen.findByRole('button', { name: '載入更多原話' })
  fireEvent.click(more)
  expect(await screen.findByRole('alert')).toHaveTextContent('無法載入原話搜尋結果')
  expect(screen.getByText(hits[0].text)).toBeVisible()
  fireEvent.click(more)
  fireEvent.click(await screen.findByText(hits[1].text))
  await waitFor(() => expect(container.querySelector('.wb-utterance-selected')).toHaveTextContent(hits[1].text))
  fireEvent.click(screen.getByRole('tab', { name: '整理紀錄' }))
  fireEvent.click(screen.getByRole('link', { name: '回到搜尋結果' }))
  expect(screen.getByRole('textbox', { name: '搜尋所有會議的原話' })).toHaveValue('原型')
  expect(await screen.findByText(hits[1].text)).toBeVisible()
  expect(search.mock.calls.map(([q, offset]) => [q, offset])).toEqual([['原型', 0], ['原型', 1], ['原型', 1]])
})

test('copies one transcript passage with its own original words and source', async () => {
  const writeText = vi.fn().mockResolvedValue(undefined)
  vi.stubGlobal('navigator', { clipboard: { writeText } })
  const segment = fixture.transcript[1]
  renderApp(`/meetings/${meeting.id}?tab=transcript`)
  const row = (await screen.findByText(segment.text)).closest('article')!
  expect(screen.queryByRole('button', { name: '複製這段原話' })).toBeNull()
  const toggle = within(row).getByRole('button', { name: '段落工具（第 2 段）', expanded: false })
  fireEvent.click(screen.getByRole('button', { name: '段落工具（第 1 段）' }))
  fireEvent.click(toggle)
  expect(screen.getAllByRole('button', { name: '複製這段原話' })).toHaveLength(1)
  const copy = within(row).getByRole('button', { name: '複製這段原話' })
  fireEvent.click(copy)
  expect(await within(row).findByText('已複製原話與出處。')).toBeVisible()
  const date = new Date(meeting.created_at).toLocaleDateString('zh-TW', { dateStyle: 'long' })
  expect(writeText.mock.calls).toEqual([[`${segment.text}\n— ${meeting.title} · 紀錄建立於 ${date} · ${segment.speaker.display_name} · 00:15`]])
  fireEvent.keyDown(copy, { key: 'Escape' })
  expect(toggle).toHaveAttribute('aria-expanded', 'false')
  expect(toggle).toHaveFocus()
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  expect(row).not.toHaveClass('wb-utterance-selected')
  expect(requests.every(request => request.method === 'GET')).toBe(true)
})

test('labels written passages and copies a speakerless paragraph with its source', async () => {
  const writeText = vi.fn().mockResolvedValue(undefined)
  vi.stubGlobal('navigator', { clipboard: { writeText } })
  meeting.written_record = { kind: 'minutes', meeting_date: null, source_url: null, imported_at: meeting.created_at }
  const segment = { ...fixture.transcript[0], speaker: null, start_ms: null, end_ms: null,
    locator: 'Minutes · L3', source_url: 'https://example.org/minutes#L3', attribution: 'Working Group' }
  vi.spyOn(api, 'transcript').mockResolvedValue([segment, fixture.transcript[1]])
  renderApp('/meetings/' + meeting.id)
  const row = within((await screen.findByText(segment.text)).closest('article')!)
  expect(screen.getByRole('textbox', { name: '搜尋書面原文' })).toBeVisible()
  expect(screen.getByText('共 2 段')).toBeVisible()
  expect(row.queryByText('未辨識講者')).toBeNull()
  expect(screen.getByText(fixture.transcript[1].text).closest('article')).toHaveTextContent(fixture.transcript[1].speaker.display_name)
  expect(row.getByRole('button', { name: '前往 Minutes · L3' })).toBeVisible()
  expect(row.getByRole('link', { name: '開啟原文此段' })).toHaveAttribute('href', segment.source_url)
  fireEvent.click(row.getByRole('button', { name: /段落工具/ }))
  fireEvent.click(row.getByRole('button', { name: '複製這段原話' }))
  const date = new Date(meeting.created_at).toLocaleDateString('zh-TW', { dateStyle: 'long' })
  expect(writeText).toHaveBeenCalledWith(`${segment.text}\n— ${meeting.title} · 紀錄建立於 ${date} · Minutes · L3\nWorking Group\n${segment.source_url}`)
})

test('keeps a search result open and selects the full quote if clipboard access fails', async () => {
  await i18n.changeLanguage('en')
  const writeText = vi.fn().mockRejectedValue(new Error('denied'))
  vi.stubGlobal('navigator', { clipboard: { writeText } })
  const hit = {
    id: 'other-segment', meeting_id: 'other-meeting', meeting_title: 'Design review',
    meeting_created_at: '2024-03-13T12:00:00Z', speaker: null, start_ms: 123000,
    text: 'We can review the first draft on Tuesday.',
  }
  vi.spyOn(api, 'searchTranscript').mockResolvedValue({ items: [hit], has_more: false })
  renderApp('/meetings?scope=transcript&q=draft')
  const copy = await screen.findByRole('button', { name: 'Copy this passage' })
  expect(copy.closest('a')).toBeNull()
  fireEvent.click(copy)
  const manual = await screen.findByRole('textbox', { name: 'Passage and source' }) as HTMLTextAreaElement
  const date = new Date(hit.meeting_created_at).toLocaleDateString('en', { dateStyle: 'long' })
  expect(manual.value).toBe(`${hit.text}\n— Design review · Record created on ${date} · Unidentified speaker · 02:03`)
  expect(writeText).toHaveBeenCalledWith(manual.value)
  expect(manual).toHaveFocus()
  expect([manual.selectionStart, manual.selectionEnd]).toEqual([0, manual.value.length])
  expect(screen.getByRole('link', { name: /Design review/ })).toBeVisible()
  expect(requests.every(request => request.method === 'GET')).toBe(true)
})

test('offers up to three distinct included topics when no new conclusion is recorded', async () => {
  meeting.decisions = meeting.decisions.map(item => ({ ...item, review_status: 'rejected' }))
  const labels = ['excluded', ' R&D + 設計 ', 'R&D + 設計', 'Work', 'People', 'Later']
  meeting.keywords = labels.map((label, index) => ({
    ...meeting.keywords[0], id: String(index), label, review_status: index === 0 ? 'rejected' : 'draft',
  }))
  const search = vi.spyOn(api, 'searchTranscript').mockResolvedValue({ items: [], has_more: false })
  renderApp()
  expect(await screen.findByText(/這份會議紀錄沒有列出新結論/)).toBeVisible()
  const topics = screen.getByRole('group', { name: '用這場會議的主題搜尋' })
  expect(within(topics).getAllByRole('link').map(link => link.textContent)).toEqual(['R&D + 設計', 'Work', 'People'])
  fireEvent.click(within(topics).getByRole('link', { name: 'R&D + 設計' }))
  expect(await screen.findByRole('textbox', { name: '搜尋所有會議的原話' })).toHaveValue('R&D + 設計')
  await waitFor(() => expect(search).toHaveBeenCalledWith('R&D + 設計', 0, expect.anything(), false))
})

test('keeps superseded decisions readable and opens an empty historical search without topics', async () => {
  await i18n.changeLanguage('en')
  meeting.decisions = meeting.decisions.map(item => ({ ...item, lifecycle_status: 'superseded' }))
  meeting.keywords = []
  const search = vi.spyOn(api, 'searchTranscript')
  renderApp()
  expect(await screen.findByText(/Later decisions superseded the ones recorded here/)).toBeVisible()
  expect(screen.getByText(meeting.decisions[0].statement)).toBeVisible()
  expect(screen.queryByRole('group', { name: 'Search by a topic from this meeting' })).toBeNull()
  fireEvent.click(screen.getByText('More actions'))
  fireEvent.click(screen.getByRole('link', { name: 'Search past transcripts' }))
  expect(await screen.findByRole('textbox', { name: i18n.t('workspace.searchSpokenWords') })).toHaveValue('')
  expect(search).not.toHaveBeenCalled()
})

test('separates the original assignment from later changes and their sources', async () => {
  const task = meeting.action_items[0]
  const history = vi.spyOn(api, 'actionHistory').mockResolvedValue([{
    id: 'r1', action: 'update', created_at: '2026-11-03T06:00:00Z',
    before: { assignee: '初任同事' }, after: { assignee: '接班同事' },
    sources: [{
      segment_id: 'other-turn', meeting_id: 'other', meeting_title: '接班確認', meeting_created_at: '2026-11-03T06:00:00Z',
      start_ms: 75000, end_ms: 82000, speaker: '接班同事', text: '下一班交給我。',
    }],
  }, {
    id: 'r2', action: 'update', created_at: '2026-11-05T06:00:00Z',
    before: { workflow_status: 'open' }, after: { workflow_status: 'done' }, sources: [],
  }])
  task.review_status = 'confirmed'
  const { container } = renderApp('/followups')
  await screen.findByRole('heading', { name: task.task })
  expect(history).not.toHaveBeenCalled()
  fireEvent.click(container.querySelector(`[data-action-id="${task.id}"] .wb-source summary`)!)
  const updates = await screen.findByRole('region', { name: '後續變更' })
  expect(await within(updates).findByText('下一班交給我。')).toBeVisible()
  expect(updates).toHaveTextContent('初任同事 → 接班同事')
  expect(updates).toHaveTextContent('待完成 → 已完成')
  expect(within(updates).getByText('這次更新沒有附上逐字稿原話。')).toBeVisible()
  expect(within(updates).getByRole('link', { name: /接班確認/ })).toHaveAttribute('href', '/meetings/other?tab=transcript&segment=other-turn')
  expect(screen.getByRole('heading', { name: '最初交辦的原話' })).toBeVisible()
})

test('searching tasks shows related open and completed work together', async () => {
  meeting.action_items[0].review_status = 'confirmed'
  meeting.action_items[0].task = '盤點標示卡'
  meeting.action_items[2].task = '製作標示卡'
  renderApp('/followups')
  const search = await screen.findByRole('searchbox', { name: /搜尋工作/ })
  fireEvent.change(search, { target: { value: '標示卡' } })
  expect(screen.getByRole('heading', { name: '盤點標示卡' })).toBeVisible()
  expect(screen.getByRole('heading', { name: '製作標示卡' })).toBeVisible()
  expect(screen.getByText('已完成 · 1').closest('details')).toHaveAttribute('open')
  fireEvent.change(search, { target: { value: '一筆也沒有' } })
  expect(screen.getByText('沒有符合的工作。')).toBeVisible()
  fireEvent.change(search, { target: { value: '' } })
  expect(screen.getByText('已完成 · 1').closest('details')).not.toHaveAttribute('open')
})

test('unconfigured speaker identification is disabled before upload', async () => {
  renderApp('/meetings')
  fireEvent.click(screen.getAllByRole('button', { name: '加入會議' })[0])
  fireEvent.change(await screen.findByLabelText('選擇或拖入會議檔案', {}, routeLoad), { target: { files: [new File(['audio'], 'test.wav')] } })
  fireEvent.click(screen.getByText('語言與其他選項'))
  await waitFor(() => expect(screen.getByRole('option', { name: '自動區分講者' })).toBeDisabled())
  expect(await screen.findByText('自動區分講者尚未設定完成，請到「本機系統」查看設定方式。')).toBeInTheDocument()
  expect(requests.some(request => request.method === 'POST')).toBe(false)
})

test('uses the signed-in default model for reviewed transcripts and allows an override', async () => {
  const view = renderApp('/system')
  const preference = await screen.findByRole('combobox', { name: '預設分析模型' })
  expect(preference).toHaveValue('model-a')
  fireEvent.change(preference, { target: { value: 'model-b' } })
  view.unmount()
  renderApp()
  fireEvent.click(await screen.findByText('重新分析選項'))
  fireEvent.change(await screen.findByRole('combobox', { name: '會議分析服務' }), { target: { value: 'codex' } })
  const picker = await screen.findByRole('combobox', { name: '分析模型' })
  expect(picker).toHaveValue('model-b')
  fireEvent.change(picker, { target: { value: 'model-a' } })
  fireEvent.click(screen.getByRole('button', { name: '預覽將送出的內容' }))
  expect(await screen.findByText('OpenAI · owner@example.test · model-a')).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: '取消預覽' }))
  expect(screen.queryByText('合成原文 0')).not.toBeInTheDocument()
  expect(requests.some(item => item.path.endsWith('/retry'))).toBe(false)
})

test('a new upload can transcribe only and never authorizes an external analysis', async () => {
  renderApp('/meetings')
  fireEvent.click(screen.getAllByRole('button', { name: '加入會議' })[0])
  fireEvent.change(await screen.findByLabelText('選擇或拖入會議檔案', {}, routeLoad), { target: { files: [new File(['audio'], 'test.wav')] } })
  const provider = screen.getByRole('combobox', { name: '會議分析服務' })
  expect(provider).toHaveValue('local')
  expect(screen.getByText(/目前沒有逐字稿可預覽/)).toBeInTheDocument()
  expect(screen.queryByRole('option', { name: 'ChatGPT 訂閱' })).not.toBeInTheDocument()
  fireEvent.change(provider, { target: { value: 'transcript' } })
  fireEvent.submit(provider.closest('form')!)
  await waitFor(() => {
    const body = requests.find(request => request.method === 'POST' && request.path === '/meetings')?.body as FormData
    expect(body.get('analysis_provider')).toBe('transcript')
    expect(body.get('analysis_model')).toBeNull()
    expect(body.get('confirm_full_transcript_for')).toBeNull()
  })
  expect(requests.some(item => item.path.includes('chatgpt'))).toBe(false)
})

test('requires a new choice when a previous meeting model is no longer listed', async () => {
  meeting.analysis_provider = 'codex'
  meeting.analysis_model = 'retired'
  renderApp()
  fireEvent.click(await screen.findByText('重新分析選項'))
  const field = await screen.findByRole('combobox', { name: '分析模型' })
  expect(screen.getByRole('button', { name: '預覽將送出的內容' })).toBeDisabled()
  fireEvent.change(field, { target: { value: 'model-b' } })
  fireEvent.click(screen.getByRole('button', { name: '預覽將送出的內容' }))
  await screen.findByRole('button', { name: '確認將全部 21 段送往 OpenAI 分析' })
  fireEvent.change(field, { target: { value: 'model-a' } })
  expect(screen.queryByText('合成原文 0')).not.toBeInTheDocument()
  expect(requests.some(item => item.path.endsWith('/retry'))).toBe(false)
})

test('a previous external retry without a transcript offers transcription only', async () => {
  meeting.status = 'failed'
  meeting.transcript_available = false
  meeting.analysis_provider = 'codex'
  renderApp()
  expect(await screen.findByRole('combobox', { name: '會議分析服務' })).toHaveValue('transcript')
  expect(screen.queryByRole('option', { name: 'ChatGPT 訂閱' })).not.toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: '只轉錄' }))
  await waitFor(() => expect(requests).toContainEqual({
    method: 'POST', path: '/meetings/qa-ready/retry', body: { analysis_provider: 'transcript' },
  }))
  expect(requests.some(item => item.path.includes('chatgpt'))).toBe(false)
})

test('transcription only opens the transcript and waits for the owner to choose analysis', async () => {
  meeting.analysis_provider = 'transcript'
  meeting.transcript_available = true
  renderApp()
  expect(await screen.findByText(fixture.transcript[0].text)).toBeInTheDocument()
  expect(screen.getByText('已完成轉錄，選擇是否分析')).toBeInTheDocument()
  expect(screen.queryByText('原始分析 JSON')).not.toBeInTheDocument()
  expect(screen.queryByText('AI 整理')).not.toBeInTheDocument()
  expect(requests.some(item => item.path.includes('chatgpt') || item.method === 'POST')).toBe(false)
})

test('system explains missing speaker access and offers the local setup command', async () => {
  renderApp('/system')
  expect(await screen.findByText('需要設定存取權')).toBeInTheDocument()
  expect(screen.getByText('./scripts/configure-speakers.ps1')).toBeInTheDocument()
  expect(screen.getByRole('link', { name: '模型存取授權' })).toHaveAttribute('href', 'https://huggingface.co/pyannote/speaker-diarization-community-1')
})

test('uses the current case for shared tasks, changes, notes and links, then opens the same meeting globally', async () => {
  const task = meeting.action_items[1]
  const { container } = renderApp('/meetings/qa-ready?case=trial')
  await screen.findByRole('button', { name: '編輯摘要' }, routeLoad)
  const scoped = '/api/v1/meetings/qa-ready?case_id=trial'
  expect(fetch).toHaveBeenCalledWith(scoped, undefined)
  expect(clients[0].getQueryData(['meeting', meeting.id, 'trial'])).toBeTruthy()
  expect(clients[0].getQueryData(['meeting', meeting.id])).toBeUndefined()
  expect(screen.getByRole('link', { name: '查看案件待辦' })).toHaveAttribute('href', '/followups?case=trial')
  expect(within(container.querySelector<HTMLElement>('[data-action-id="action-2"]')!).getByRole('link', { name: '查看進度' })).toHaveAttribute('href', '/followups?action=action-2&case=trial')
  fireEvent.click(screen.getByRole('button', { name: '編輯摘要' }))
  fireEvent.change(screen.getByRole('textbox', { name: '會議摘要' }), { target: { value: '案內摘要' } })
  fireEvent.click(screen.getByRole('button', { name: '儲存修改' }))
  await screen.findByRole('button', { name: '編輯摘要' })
  expect(fetch).toHaveBeenCalledWith(scoped, expect.objectContaining({ method: 'PATCH' }))
  const row = container.querySelector('[data-action-id="action-2"]')!
  fireEvent.click(row.querySelector('.wb-source summary')!)
  await waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/v1/action-items/action-2/history?case_id=trial', expect.anything()))
  failure = 'PATCH /action-items/action-2'
  fireEvent.click(row.querySelector('input[type="checkbox"]')!)
  await waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/v1/action-items/action-2?case_id=trial', expect.objectContaining({ method: 'PATCH' })))
  expect(task.workflow_status).toBe('in_progress')
  expect(fetch).not.toHaveBeenCalledWith('/api/v1/action-items/action-2', expect.anything())
  fireEvent.click(within(screen.getByRole('complementary')).getByRole('link', { name: meeting.title }))
  await screen.findByRole('link', { name: '查看全部待辦' })
  expect(fetch).toHaveBeenCalledWith('/api/v1/meetings/qa-ready', undefined)
  expect(within(container.querySelector<HTMLElement>('[data-action-id="action-2"]')!).getByRole('link', { name: '查看進度' })).toHaveAttribute('href', '/followups?action=action-2')
})

test('stops showing a cached meeting after its case membership is revoked', async () => {
  renderApp('/meetings/qa-ready?case=trial')
  await screen.findByRole('button', { name: '編輯摘要' }, routeLoad)
  vi.spyOn(api, 'meeting').mockRejectedValueOnce(new ApiError(404, 'Meeting not found'))
  await clients[0].invalidateQueries({ queryKey: ['meeting', meeting.id, 'trial'] })
  await waitFor(() => expect(screen.queryByRole('button', { name: '編輯摘要' })).toBeNull())
  expect(screen.queryByText(meeting.action_items[1].task)).toBeNull()
  expect(fetch).not.toHaveBeenCalledWith('/api/v1/meetings/qa-ready', undefined)
})

test('keeps unsaved minutes mounted but unavailable across a failed case recheck and retry', async () => {
  meeting.transcript_count = 1
  meeting.minutes_revision = 1
  vi.spyOn(minutes, 'read').mockResolvedValue({
    revision: 1, first: 1, last: 1, total: 1, edited: false, stale: false,
    sources: [{ id: 'seg-1', number: 1, text: '測試整理稿來源' }],
    content: { summary: { text: '舊稿', citations: ['seg-1'] }, highlights: [], decisions: [], actions: [], questions: [] },
  })
  renderApp('/meetings/qa-ready?case=trial&tab=minutes')
  fireEvent.click(await screen.findByRole('button', { name: '修改整理稿' }, routeLoad))
  const editor = screen.getByLabelText('整理摘要')
  fireEvent.change(editor, { target: { value: '離線前未存的修改' } })
  failure = 'GET /meetings/qa-ready'
  await clients[0].invalidateQueries({ queryKey: ['meeting', meeting.id, 'trial'] })
  const failurePanel = await screen.findByRole('alert')
  expect(editor).not.toBeVisible()
  expect(editor.closest('[inert]')).not.toBeNull()
  expect(screen.queryByRole('button', { name: '儲存新版' })).toBeNull()
  failure = null
  fireEvent.click(within(failurePanel).getByRole('button', { name: i18n.t('meeting.retry') }))
  await waitFor(() => expect(editor).toBeVisible())
  expect(screen.getByLabelText('整理摘要')).toBe(editor)
  expect(editor).toHaveValue('離線前未存的修改')
})

test('cancelling the sidebar link to the same meeting outside a case preserves a summary edit', async () => {
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
  vi.stubGlobal('Request', class extends Request {
    constructor(input: RequestInfo | URL, init?: RequestInit) { super(input, { ...init, signal: undefined }) }
  })
  const router = createMemoryRouter([{path:'*', element:<DraftNavigation><App/></DraftNavigation>}],
    { initialEntries:['/meetings/qa-ready?case=trial'] })
  const client = new QueryClient({ defaultOptions:{ queries:{ retry:false } } })
  clients.push(client)
  try {
    render(<QueryClientProvider client={client}><RouterProvider router={router} useTransitions={false}/></QueryClientProvider>)
    fireEvent.click(await screen.findByRole('button', { name:'編輯摘要' }, routeLoad))
    fireEvent.change(screen.getByRole('textbox', { name:'會議摘要' }), { target:{ value:'尚未儲存的摘要' } })
    fireEvent.click(within(screen.getByRole('complementary')).getByRole('link', { name:meeting.title }))
    await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1))
    expect(router.state.location.search).toBe('?case=trial')
    expect(screen.getByRole('textbox', { name:'會議摘要' })).toHaveValue('尚未儲存的摘要')
  } finally { router.dispose() }
})

test('a delayed chapter save does not discard changes made after switching tabs', async () => {
  const chapter = {start_ms:1000, title:'交接', note:'', revision:'one'}
  vi.spyOn(chaptersApi,'list').mockResolvedValue([chapter])
  let finish!: (row:ListeningChapter) => void
  const save = vi.spyOn(chaptersApi,'save').mockReturnValue(new Promise(resolve => { finish = resolve }))
  const {container} = renderApp('/meetings/qa-ready?tab=transcript&at=1000')
  fireEvent.click(await screen.findByRole('button',{name:/編輯.*交接/}, routeLoad))
  fireEvent.change(screen.getByLabelText('章名'),{target:{value:'儲存中的標題'}})
  fireEvent.click(screen.getByText('儲存章節'))
  await waitFor(()=>expect(save).toHaveBeenCalledOnce())
  fireEvent.click(container.querySelector('#meeting-notes-tab')!)
  fireEvent.click(container.querySelector('#meeting-transcript-tab')!)
  fireEvent.change(screen.getByLabelText('章名'),{target:{value:'回來後的修改'}})
  finish({...chapter,title:'儲存中的標題', revision:'two'})
  await waitFor(()=>expect(clients[0].isMutating()).toBe(0))
  expect(screen.getByLabelText('章名')).toHaveValue('回來後的修改')
})
