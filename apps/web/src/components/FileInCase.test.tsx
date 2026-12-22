import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { caseFolders, type CaseDetail } from '../caseFolders'
import i18n from '../i18n'
import { FileInCase } from './FileInCase'

const folder: CaseDetail = { id: 'a', title: '北區', version: 2, meetings: [], meeting_count: 0,
  return_note: '', updated_at: '' }
const options = [{ id: 'first', title: '交班第一版' }, { id: 'second', title: '交班修訂版' }]
const saved: CaseDetail = { ...folder, version: 3, meetings: options.map(r => ({
  ...r, language: 'zh', speaker_mode: 'written', created_at: '', updated_at: '', status: 'ready', duration_ms: null, summary: null,
})) }
beforeEach(async () => {
  await i18n.changeLanguage('zh-TW')
  Object.defineProperty(HTMLDialogElement.prototype, 'showModal', { configurable: true, value(this: HTMLDialogElement) { this.open = true } })
  Object.defineProperty(HTMLDialogElement.prototype, 'close', { configurable: true, value(this: HTMLDialogElement) { this.open = false } })
})
afterEach(() => { vi.restoreAllMocks() })

function setup() {
  const close = vi.fn()
  const query = new QueryClient()
  const send = vi.spyOn(caseFolders, 'file')
  const read = vi.spyOn(caseFolders, 'detail')
  render(<QueryClientProvider client={query}><MemoryRouter>
    <FileInCase filing={{ folder, id: 'second', options }} close={close}/>
  </MemoryRouter></QueryClientProvider>)
  return { close, query, send, read }
}

test('only checks the requested record and verifies a lost response without replaying the write', async () => {
  const { close, query, send, read } = setup()
  send.mockRejectedValueOnce(Error())
  read.mockResolvedValueOnce(saved)
  const [first, second] = screen.getAllByRole('checkbox')
  expect(first).not.toBeChecked()
  expect(second).toBeChecked()
  expect(send).not.toHaveBeenCalled()
  fireEvent.click(screen.getByText('確認歸入本案 · 1'))
  await waitFor(() => expect(close).toHaveBeenCalledOnce())
  expect(send).toHaveBeenCalledExactlyOnceWith('a', 2, ['second'])
  expect(read).toHaveBeenCalledExactlyOnceWith('a')
  expect(query.getQueryData(['case', 'a'])).toEqual(saved)
})

test('does not claim success if only one of the two chosen records is present', async () => {
  const { close, send, read } = setup()
  send.mockRejectedValueOnce(Error())
  read.mockResolvedValueOnce({ ...saved, meetings: saved.meetings.slice(1) })
  fireEvent.click(screen.getAllByRole('checkbox')[0])
  fireEvent.click(screen.getByText('確認歸入本案 · 2'))
  expect(await screen.findByRole('alert')).toHaveTextContent('還無法確認全部加入')
  expect(send).toHaveBeenCalledExactlyOnceWith('a', 2, ['second', 'first'])
  expect(close).not.toHaveBeenCalled()
  expect(screen.queryByText(/確認歸入本案/)).toBeNull()
})
