import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import * as api from '../api'
import i18n from '../i18n'
import { QuickFind, QuickFindButton } from './QuickFind'
import { useQuickFind } from './useQuickFind'

function Fixture() {
  const quick = useQuickFind(false)
  return <>
    <QuickFindButton open={quick.open}/>
    <div><textarea aria-label="私稿" defaultValue="未存的交接文字"/></div>
    <audio controls/>
    {quick.place && <QuickFind place={quick.place} close={quick.close}/>}
  </>
}

let client: QueryClient
beforeEach(async () => {
  await i18n.changeLanguage('zh-TW')
  client = new QueryClient()
  render(<MemoryRouter><QueryClientProvider client={client}><Fixture/></QueryClientProvider></MemoryRouter>)
})
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); client.clear() })

test('offers a matching meeting and its saved minutes before advanced results', async () => {
  client.setQueryData(['meetings'], [{ id: 'meeting', title: '北區例會', minutes_revision: 1 }])
  vi.spyOn(api, 'request').mockResolvedValue({ items: [{
    kind: 'case', id: 'work', title: '北區案件',
  }], has_more: false })
  fireEvent.click(screen.getByRole('button', { name: '快速查找' }))
  const input = screen.getByRole('searchbox')
  fireEvent.change(input, { target: { value: '北區' } })
  fireEvent.keyDown(input, { key: 'Enter' })
  expect(await screen.findByRole('link', { name: /北區\s*案件/ })).toHaveAttribute('href', '/cases/work')
  const meeting = screen.getByRole('link', { name: '北區例會' })
  expect(meeting).toHaveAttribute('href', '/meetings/meeting?tab=minutes')
  fireEvent.keyDown(input, { key: 'ArrowDown' })
  expect(meeting).toHaveFocus()
})

test('opens the complete meeting list with the same query without replacing a draft', async () => {
  client.setQueryData(['meetings'], Array.from({length: 5}, (_, i) => ({ id: String(i), title: '北區例會 ' + i })))
  vi.spyOn(api, 'request').mockResolvedValue({ items: [], has_more: false })
  fireEvent.click(screen.getByRole('button', { name: '快速查找' }))
  const input = screen.getByRole('searchbox')
  fireEvent.change(input, { target: { value: '北區' } })
  fireEvent.keyDown(input, { key: 'Enter' })
  const more = await screen.findByRole('link', { name: '顯示更多會議' })
  expect(more).toHaveAttribute('href', '/meetings?q=' + encodeURIComponent('北區'))
  expect(more).toHaveAttribute('target', '_blank')
  fireEvent.keyDown(input, { key: 'ArrowDown' })
  expect(screen.getByRole('link', { name: '北區例會 0' })).toHaveFocus()
})

test('opens work links in another tab and restores the unsaved selection and nested scroll on Escape', async () => {
  const request = vi.spyOn(api, 'request').mockResolvedValue({ items: [{
    kind: 'case', id: 'book', title: '交接給下一班', excerpt: '先看第一段。',
  }], has_more: false })
  const field = screen.getByLabelText('私稿') as HTMLTextAreaElement
  field.focus()
  field.setSelectionRange(3, 5, 'backward')
  field.scrollTop = 25
  field.parentElement!.scrollTop = 77
  fireEvent.keyDown(field, { key: 'k', ctrlKey: true })
  const search = screen.getByRole('searchbox')
  expect(search).toHaveFocus()
  expect(request).not.toHaveBeenCalled()
  fireEvent.change(search, { target: { value: ' 交接 ' } })
  fireEvent.keyDown(search, { key: 'Enter' })
  const link = await screen.findByRole('link', { name: /下一班/ })
  expect(request).toHaveBeenCalledWith('/search/places?q=' + encodeURIComponent('交接') + '&offset=0', expect.objectContaining({ signal: expect.any(AbortSignal) }))
  expect(link).toHaveAttribute('href', '/cases/book')
  expect(link).toHaveAttribute('target', '_blank')
  expect(link).toHaveAttribute('rel', 'noopener noreferrer')
  fireEvent.keyDown(search, { key: 'ArrowDown' })
  expect(link).toHaveFocus()
  field.scrollTop = 0
  field.parentElement!.scrollTop = 0
  field.setSelectionRange(0, 0)
  fireEvent.keyDown(link, { key: 'Escape' })
  expect(field).toHaveFocus()
  expect(field).toHaveValue('未存的交接文字')
  expect([field.selectionStart, field.selectionEnd, field.selectionDirection, field.scrollTop, field.parentElement!.scrollTop]).toEqual([3, 5, 'backward', 25, 77])
  expect(screen.queryByRole('dialog')).toBeNull()
})

test('respects existing dialogs, audio controls and IME composition, and drops delayed searches on close', () => {
  vi.useFakeTimers()
  const request = vi.spyOn(api, 'request')
  const field = screen.getByLabelText('私稿')
  const shortcut = { key: 'k', metaKey: true }
  const modal = document.createElement('dialog')
  modal.open = true
  document.body.appendChild(modal)
  fireEvent.keyDown(field, shortcut)
  modal.remove()
  fireEvent.keyDown(document.querySelector('audio')!, shortcut)
  fireEvent.keyDown(field, { ...shortcut, isComposing: true })
  fireEvent.keyDown(field, { ...shortcut, shiftKey: true })
  fireEvent.compositionStart(field)
  fireEvent.keyDown(field, shortcut)
  expect(screen.queryByRole('dialog')).toBeNull()
  fireEvent.compositionEnd(field)
  fireEvent.keyDown(field, shortcut)
  const search = screen.getByRole('searchbox')
  fireEvent.compositionStart(search)
  fireEvent.change(search, { target: { value: '一' } })
  fireEvent.keyDown(search, { key: 'Enter' })
  fireEvent.keyDown(search, { key: 'Escape' })
  act(() => vi.advanceTimersByTime(300))
  expect(search).toHaveFocus()
  expect(request).not.toHaveBeenCalled()
  fireEvent.compositionEnd(search)
  fireEvent.keyDown(search, { key: 'Escape' })
  act(() => vi.advanceTimersByTime(300))
  expect(request).not.toHaveBeenCalled()
})

test('cancels an outstanding request when the user closes quick find', () => {
  const request = vi.spyOn(api, 'request').mockImplementation(() => new Promise(() => {}))
  fireEvent.click(screen.getByRole('button', { name: '快速查找' }))
  const input = screen.getByRole('searchbox')
  fireEvent.change(input, { target: { value: '報告' } })
  fireEvent.keyDown(input, { key: 'Enter' })
  const signal = request.mock.calls[0][1]!.signal
  expect(signal?.aborted).toBe(false)
  fireEvent.click(screen.getByRole('button', { name: '關閉快速查找' }))
  expect(signal?.aborted).toBe(true)
})

test('mouse opening preserves editor focus, while keyboard button activation returns to the button', () => {
  const trigger = screen.getByRole('button', { name: '快速查找' })
  const field = screen.getByLabelText('私稿') as HTMLTextAreaElement
  field.focus()
  field.setSelectionRange(3, 5, 'backward')
  field.scrollTop = 26
  field.parentElement!.scrollTop = 80
  // jsdom does not perform the browser's default mousedown focus transfer.
  if (fireEvent.mouseDown(trigger, { button: 0 })) trigger.focus()
  fireEvent.click(trigger)
  field.setSelectionRange(0, 0)
  field.scrollTop = 0
  field.parentElement!.scrollTop = 0
  fireEvent.keyDown(screen.getByRole('searchbox'), { key: 'Escape' })
  expect(field).toHaveFocus()
  expect([field.selectionStart, field.selectionEnd, field.selectionDirection, field.scrollTop, field.parentElement!.scrollTop]).toEqual([3, 5, 'backward', 26, 80])
  trigger.focus()
  fireEvent.click(trigger, { detail: 0 })
  fireEvent.keyDown(screen.getByRole('searchbox'), { key: 'Escape' })
  expect(trigger).toHaveFocus()
})

function searchAgain() {
  fireEvent.keyDown(window, { key: 'k', ctrlKey: true })
  const input = screen.getByRole('searchbox')
  fireEvent.change(input, { target: { value: '門市' } })
  fireEvent.keyDown(input, { key: 'Enter' })
  return input
}

const page = (title: string, more = false) => ({
  items: [{ kind: 'case', id: title, title, excerpt: '兩家門市先試用。' }], has_more: more,
})

test('never offers cached links or Enter targets during a refresh or after a failed refresh', async () => {
  let fail!: (error: Error) => void
  const pending = new Promise((_, reject) => { fail = reject })
  const request = vi.spyOn(api, 'request')
    .mockResolvedValueOnce(page('過期交接', true))
    .mockReturnValueOnce(pending)
    .mockResolvedValueOnce(page('新交接'))
    .mockResolvedValueOnce({ items: [], has_more: false })
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
  const first = searchAgain()
  expect(await screen.findByText('過期交接')).toBeVisible()
  fireEvent.keyDown(first, { key: 'Escape' })
  const second = searchAgain()
  expect(request).toHaveBeenCalledTimes(2)
  expect(screen.queryByText('過期交接')).toBeNull()
  expect(screen.queryByText('顯示更多結果')).toBeNull()
  fireEvent.keyDown(second, { key: 'Enter' })
  fail(new Error('offline'))
  expect(await screen.findByRole('alert')).toBeVisible()
  expect(screen.queryByText('過期交接')).toBeNull()
  expect(screen.queryByText('顯示更多結果')).toBeNull()
  fireEvent.keyDown(second, { key: 'Enter' })
  expect(click).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: '重試' }))
  expect(await screen.findByText('新交接')).toBeVisible()
  fireEvent(window, new Event('visibilitychange'))
  await waitFor(() => expect(request).toHaveBeenCalledTimes(4))
  expect(await screen.findByText(/沒有找到含/)).toBeVisible()
  expect(screen.queryByText('新交接')).toBeNull()
})

test('keeps verified rows when paging fails and retries the next offset only', async () => {
  const request = vi.spyOn(api, 'request')
    .mockResolvedValueOnce(page('第一頁', true))
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(page('第二頁'))
  searchAgain()
  fireEvent.click(await screen.findByRole('button', { name: '顯示更多結果' }))
  expect(await screen.findByRole('alert')).toBeVisible()
  expect(screen.getByText('第一頁')).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: '重試' }))
  expect(await screen.findByText('第二頁')).toBeVisible()
  expect(screen.getByText('第一頁')).toBeVisible()
  expect(request.mock.calls.map(([path]) => path.split('offset=')[1])).toEqual(['0', '1', '1'])
})

test('rechecks on returning to a still-visible window without duplicating a tab refresh', async () => {
  const request = vi.spyOn(api, 'request')
    .mockResolvedValueOnce(page('第一稿'))
    .mockResolvedValueOnce(page('第二稿'))
    .mockResolvedValueOnce(page('第三稿'))
  const input = searchAgain()
  await screen.findByText('第一稿')
  fireEvent(window, new Event('blur'))
  fireEvent(window, new Event('focus'))
  expect(await screen.findByText('第二稿')).toBeVisible()
  fireEvent(window, new Event('blur'))
  fireEvent(window, new Event('visibilitychange'))
  await screen.findByText('第三稿')
  fireEvent(window, new Event('focus'))
  fireEvent.keyDown(input, { key: 'Escape' })
  fireEvent(window, new Event('blur'))
  fireEvent(window, new Event('focus'))
  expect(request).toHaveBeenCalledTimes(3)
})

test.each(['first', 'more'] as const)('restarts at offset zero if the %s request is still pending on return', async stage => {
  let releaseOld!: (value: ReturnType<typeof page>) => void
  let releaseCurrent!: () => void
  const stale = new Promise<ReturnType<typeof page>>(resolve => { releaseOld = resolve })
  const current = new Promise(resolve => { releaseCurrent = () => resolve({ items: [], has_more: false }) })
  const request = vi.spyOn(api, 'request')
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
  if (stage === 'more') request.mockResolvedValueOnce(page('已移除', true))
  request.mockReturnValueOnce(stale).mockReturnValueOnce(current)
  const input = searchAgain()
  if (stage === 'more') fireEvent.click(await screen.findByRole('button', { name: '顯示更多結果' }))
  const originalSignal = request.mock.calls.at(-1)![1]!.signal!
  expect(originalSignal.aborted).toBe(false)
  if (stage === 'more') {
    fireEvent(window, new Event('blur'))
    fireEvent(window, new Event('focus'))
  } else {
    fireEvent(window, new Event('visibilitychange'))
  }
  await waitFor(() => expect(originalSignal.aborted).toBe(true))
  expect(request.mock.calls.map(([path]) => path.split('offset=')[1])).toEqual(stage === 'more' ? ['0', '1', '0'] : ['0', '0'])
  await waitFor(() => expect(screen.queryByText('已移除')).toBeNull())
  expect(screen.queryByText('顯示更多結果')).toBeNull()
  fireEvent.keyDown(input, { key: 'Enter' })
  await act(async () => { releaseOld(page('遲到的舊回應')) })
  expect(screen.queryByText('遲到的舊回應')).toBeNull()
  expect(screen.getByRole('status')).toHaveTextContent('載入中')
  await act(async () => { releaseCurrent() })
  expect(await screen.findByText(/沒有找到含/)).toBeVisible()
  fireEvent.keyDown(input, { key: 'Enter' })
  expect(click).not.toHaveBeenCalled()
})
