import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { Link, MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { api } from '../api'
import i18n from '../i18n'
import type { ActionItem, TranscriptMatch } from '../types'
import { WorkspaceAmendment } from './WorkspaceAmendment'

const source: TranscriptMatch = {
  id: 'new', meeting_id: 'next', meeting_title: '進度會', meeting_created_at: '2026-12-10', speaker: '阿林',
  text: '四樓交接表改由小君負責，延到 12 月 18 日。', start_ms: null, locator: '§ 3',
}
const records = [{ id: 'a', title: '二樓會議' }, { id: 'b', title: '四樓會議' }, { id: 'next', title: '進度會' }]
const second: ActionItem = {
  id: 'second', meeting_id: 'a', task: '整理交接表', assignee: '小明', due_date: '2026-12-11',
  review_status: 'confirmed', workflow_status: 'open', evidence_segment_ids: ['s2'], created_at: '', updated_at: '2026-12-09T10:00:00Z',
}
const fourth: ActionItem = {
  ...second, id: 'fourth', meeting_id: 'b', assignee: '阿北', due_date: '2026-12-12',
  evidence_segment_ids: ['s4'], workflow_status: 'in_progress',
}
const fetcher = vi.fn<typeof fetch>()

beforeEach(async () => {
  await i18n.changeLanguage('zh-TW')
  Object.defineProperty(HTMLDialogElement.prototype, 'showModal', { configurable: true, value(this: HTMLDialogElement) { this.open = true } })
  Object.defineProperty(HTMLDialogElement.prototype, 'close', { configurable: true, value(this: HTMLDialogElement) { this.open = false } })
  vi.spyOn(api, 'actionItems').mockResolvedValue([
    second, fourth,
    { ...second, id: 'draft', review_status: 'draft' },
    { ...second, id: 'done', workflow_status: 'done' },
    { ...second, id: 'cancelled', workflow_status: 'cancelled' },
    { ...second, id: 'elsewhere', meeting_id: 'hidden' },
    { ...second, id: 'repeat', meeting_id: 'next', evidence_segment_ids: [source.id] },
  ])
  vi.spyOn(api, 'transcriptSegments').mockResolvedValue([{
    id: 's4', sequence: 0, start_ms: 7000, end_ms: 8200, text: '四樓交接表請阿北整理。',
    speaker: null, overlap: false, avg_logprob: null,
  }])
  fetcher.mockReset()
  vi.stubGlobal('fetch', (url: string, init?: RequestInit) => {
    if (url.startsWith('/api/v1/action-items?')) {
      const id = new URL(url, 'http://localhost').searchParams.get('case_id')
      return Response.json(id === 'hall' ? [second, fourth] : id === 'garden' ? [second] : [])
    }
    return fetcher(url, init)
  })
})
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals() })

function start(path = '/workspace') {
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(<QueryClientProvider client={cache}><MemoryRouter initialEntries={[path]}>
    <Link to="/workspace?case=garden">切換案件</Link>
    <WorkspaceAmendment source={source} records={records}/>
  </MemoryRouter></QueryClientProvider>)
  return cache
}

const button = (name: string) => screen.getByRole('button', { name })
const change = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } })
const payload = (index: number) => JSON.parse(fetcher.mock.calls[index][1]!.body as string)

async function chooseFourth() {
  fireEvent.click(button('更新待辦'))
  const picker = await screen.findByLabelText('選擇正式待辦')
  fireEvent.change(picker, { target: { value: 'fourth' } })
  await screen.findByText('四樓交接表請阿北整理。')
}

test('switching cases clears a frozen choice and reloads only eligible work in that case', async () => {
  start('/workspace?case=hall')
  await chooseFourth()
  change('負責人', '新窗口')
  fireEvent.click(button('預覽變更'))
  fireEvent.click(screen.getByText('切換案件'))
  expect(screen.queryByRole('dialog')).toBeNull()
  fireEvent.click(button('更新待辦'))
  const picker = await screen.findByLabelText('選擇正式待辦')
  expect(picker).toHaveValue('')
  expect(within(picker).queryByRole('option', { name: /阿北/ })).toBeNull()
  expect(screen.queryByText('新窗口')).toBeNull()
  expect(api.actionItems).not.toHaveBeenCalled()
  expect(fetcher).not.toHaveBeenCalled()
})

test('binds an amendment to the selected version and case and hides material that left the case', async () => {
  start('/workspace?case=hall')
  fetcher.mockResolvedValueOnce(Response.json({ detail: 'action_not_found' }, { status: 404 }))
  await chooseFourth()
  change('負責人', '新窗口')
  fireEvent.click(button('預覽變更'))
  fireEvent.click(button('確認更新這筆待辦'))
  expect(await screen.findByRole('alert')).toHaveTextContent('已不在本案')
  expect(payload(0)).toMatchObject({ case_id: 'hall', expected_updated_at: fourth.updated_at })
  expect(screen.queryByText('四樓交接表請阿北整理。')).toBeNull()
  expect(screen.queryByText(source.text)).toBeNull()
  expect(screen.queryByText('確認更新這筆待辦')).toBeNull()
})

test('unscoped workspace binds the amendment and return link to the case', async () => {
  const owned = { ...fourth, case_id: 'hall' }
  vi.mocked(api.actionItems).mockResolvedValue([owned])
  fetcher.mockResolvedValueOnce(Response.json({ ...owned, assignee: '新窗口' }))
  start()
  await chooseFourth()
  change('負責人', '新窗口')
  fireEvent.click(button('預覽變更'))
  fireEvent.click(button('確認更新這筆待辦'))
  expect(await screen.findByRole('link', { name: '查看待辦事項' })).toHaveAttribute('href', '/followups?action=fourth&case=hall')
  expect(payload(0).case_id).toBe('hall')
})

test('defers loading and shows only confirmed open tasks within scope, excluding the same source', async () => {
  start()
  expect(api.actionItems).not.toHaveBeenCalled()
  fireEvent.click(button('更新待辦'))
  expect(screen.getByRole('dialog')).toBeVisible()
  expect(screen.getByText(source.text)).toBeVisible()
  const picker = await screen.findByLabelText('選擇正式待辦')
  const choices = within(picker).getAllByRole('option')
  expect(choices).toHaveLength(3)
  expect(choices[1]).toHaveTextContent(/整理交接表 · 二樓會議 · 小明 · 2026-12-11/)
  expect(choices[2]).toHaveTextContent(/整理交接表 · 四樓會議 · 阿北 · 2026-12-12/)
  expect(api.transcriptSegments).not.toHaveBeenCalled()
  fireEvent(screen.getByRole('dialog'), new Event('cancel', { cancelable: true }))
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(fetcher).not.toHaveBeenCalled()
})

test('previews a change to one matching task and retries the exact request after losing the response', async () => {
  const cache = start()
  const invalidate = vi.spyOn(cache, 'invalidateQueries')
  fetcher.mockRejectedValueOnce(new TypeError('lost response'))
    .mockResolvedValueOnce(Response.json({ ...fourth, due_date: '2026-12-18' }))
  await chooseFourth()
  expect(api.transcriptSegments).toHaveBeenCalledWith('b', ['s4'], expect.anything())
  expect(button('預覽變更')).toBeDisabled()
  change('期限', '2026-12-18')
  fireEvent.keyDown(screen.getByLabelText('負責人'), { key: 'Enter', isComposing: true })
  expect(fetcher).not.toHaveBeenCalled()
  fireEvent.click(button('預覽變更'))
  expect(screen.getByText(/2026-12-12 →/)).toHaveTextContent('2026-12-12 → 2026-12-18')
  expect(fetcher).not.toHaveBeenCalled()
  fireEvent.click(button('確認更新這筆待辦'))
  expect(await screen.findByRole('alert')).toHaveTextContent('無法確認更新結果')
  expect(fetcher.mock.calls[0][0]).toBe('/api/v1/action-items/fourth/amend')
  expect(fetcher.mock.calls[0][1]?.method).toBe('POST')
  expect(payload(0)).toEqual({
    request_id: expect.stringMatching(/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i),
    segment_id: 'new', case_id: null, expected_updated_at: fourth.updated_at,
    expected: { task: fourth.task, assignee: '阿北', due_date: '2026-12-12' },
    changes: { due_date: '2026-12-18' },
  })
  fireEvent.click(button('重試這次更新'))
  expect(await screen.findByText(/已更新這筆待辦/)).toBeVisible()
  expect(payload(1)).toEqual(payload(0))
  expect(invalidate).toHaveBeenCalledWith({ queryKey: ['actions'] })
  expect(invalidate).toHaveBeenCalledWith({ queryKey: ['action-history', 'fourth'] })
  expect(invalidate).toHaveBeenCalledWith({ queryKey: ['meeting', 'b'] })
})

test('a conflict requires reloading the exact task and confirming a new comparison without losing edits', async () => {
  start()
  fetcher.mockResolvedValueOnce(Response.json({ detail: 'action_stale' }, { status: 409 }))
    .mockResolvedValueOnce(Response.json({ ...fourth, assignee: '小君', due_date: '2026-12-13' }))
  await chooseFourth()
  change('負責人', ' 小君 ')
  fireEvent.click(button('預覽變更'))
  fireEvent.click(button('確認更新這筆待辦'))
  expect(await screen.findByRole('alert')).toHaveTextContent('本次修改尚未套用')
  expect(screen.queryByRole('button', { name: '確認更新這筆待辦' })).toBeNull()
  vi.mocked(api.actionItems).mockResolvedValue([second, { ...fourth, due_date: '2026-12-13', updated_at: '2026-12-11T09:30:00Z' }])
  fireEvent.click(button('重讀這筆待辦'))
  expect(await screen.findByLabelText('負責人')).toHaveValue('小君')
  expect(screen.getByLabelText('期限')).toHaveValue('2026-12-13')
  fireEvent.click(button('預覽變更'))
  expect(fetcher).toHaveBeenCalledTimes(1)
  fireEvent.click(button('確認更新這筆待辦'))
  await screen.findByText(/已更新這筆待辦/)
  expect(payload(1).request_id).not.toBe(payload(0).request_id)
  expect(payload(1).expected.due_date).toBe('2026-12-13')
  expect(payload(1).expected_updated_at).toBe('2026-12-11T09:30:00Z')
  expect(payload(1).changes).toEqual({ assignee: '小君' })
})

test('rejects blank tasks, sends deliberate clears as null and keeps edits for a missing passage', async () => {
  start()
  fetcher.mockResolvedValueOnce(Response.json({ detail: 'action_source_unavailable' }, { status: 422 }))
  await chooseFourth()
  change('待辦內容', '   ')
  expect(button('預覽變更')).toBeDisabled()
  change('待辦內容', '只整理四樓晚班交接表')
  change('負責人', '')
  change('期限', '')
  fireEvent.click(button('預覽變更'))
  fireEvent.click(button('確認更新這筆待辦'))
  expect(await screen.findByRole('alert')).toHaveTextContent('請核對原話是否仍可使用')
  expect(payload(0).changes).toEqual({ task: '只整理四樓晚班交接表', assignee: null, due_date: null })
  fireEvent.click(button('返回修改'))
  expect(screen.getByLabelText('待辦內容')).toHaveValue('只整理四樓晚班交接表')
})

test('offers same-meeting tasks assigned in a different passage and retries a failed load', async () => {
  await i18n.changeLanguage('en')
  vi.mocked(api.actionItems).mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce([{ ...fourth, meeting_id: 'next' }])
  start()
  fireEvent.click(button('Update task'))
  const error = await screen.findByRole('alert')
  fireEvent.click(within(error).getByRole('button'))
  const picker = await screen.findByLabelText('Choose a confirmed task')
  await waitFor(() => expect(within(picker).getByRole('option', { name: /進度會/ })).toBeVisible())
  expect(fetcher).not.toHaveBeenCalled()
})

test('updates the due date on a task with progress and refreshes the task list', async () => {
  const cache = start()
  const invalidate = vi.spyOn(cache, 'invalidateQueries')
  const report = { report_id: 'receipt', created_at: '', body: '報表已寄' }
  vi.mocked(api.actionItems).mockResolvedValue([{ ...fourth, followup: report }])
  fetcher.mockResolvedValueOnce(Response.json({ ...fourth, due_date: '2026-12-18', followup: report }))
  await chooseFourth()
  change('期限', '2026-12-18')
  fireEvent.click(button('預覽變更'))
  fireEvent.click(button('確認更新這筆待辦'))
  expect(await screen.findByText(/已更新這筆待辦/)).toBeVisible()
  expect(invalidate).toHaveBeenCalledWith({ queryKey: ['followups'] })
})
