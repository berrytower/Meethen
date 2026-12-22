import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, within } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { afterEach, expect, test, vi } from 'vitest'
import fixture from '../../qa/fixture.json'
import { api } from '../api'
import { caseFolders } from '../caseFolders'
import { UploadContext } from '../components/upload-context'
import i18n from '../i18n'
import DeskPage from './DeskPage'
import { MeetingDetailPage } from './MeetingDetailPage'

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

function emptyDesk() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const openUpload = vi.fn()
  vi.spyOn(caseFolders, 'list').mockResolvedValue([])
  render(<QueryClientProvider client={client}><UploadContext.Provider value={{ openUpload }}>
    <MemoryRouter initialEntries={['/desk']}><Routes>
      <Route path="/desk" element={<DeskPage/>}/>
      <Route path="/meetings/:id" element={<MeetingDetailPage/>}/>
    </Routes></MemoryRouter>
  </UploadContext.Provider></QueryClientProvider>)
  return { client, openUpload }
}

test('keeps the search term across scopes, waits for composition and returns to the desk from a quote', async () => {
  await i18n.changeLanguage('zh-TW')
  const { meeting, transcript: [row] } = fixture
  const lookup = vi.spyOn(api, 'searchTranscript').mockResolvedValue({ items: [{
    id: row.id, meeting_id: meeting.id, meeting_title: meeting.title, meeting_created_at: meeting.created_at,
    speaker: row.speaker.display_name, start_ms: row.start_ms, text: row.text,
    reference: { minutes: '新版結論', keyword: '原型', pending: true, changed: false },
  }], has_more: false })
  const fetch = vi.fn(async (input: string) => Response.json(input.endsWith('/meetings/' + meeting.id)
    ? meeting : input.endsWith('/transcript') ? fixture.transcript : { items: [], has_more: false }))
  vi.stubGlobal('fetch', fetch)
  const { client } = emptyDesk()
  const scope = screen.getByRole('combobox', { name: '搜尋範圍' })
  const field = screen.getByRole('searchbox')
  fireEvent.compositionStart(field)
  fireEvent.change(field, { target: { value: 'ㄩ' } })
  await new Promise(resolve => setTimeout(resolve, 240))
  expect(fetch).not.toHaveBeenCalled()
  fireEvent.change(field, { target: { value: '原型' } })
  fireEvent.compositionEnd(field)
  await screen.findByText(/沒有找到含「原型」/)
  expect(lookup).not.toHaveBeenCalled()
  fireEvent.change(scope, { target: { value: 'transcript' } })
  expect(field).toHaveFocus()
  expect(field).toHaveValue('原型')
  expect(await screen.findByText(/最新整理稿 · 原型 — 新版結論/)).toBeVisible()
  expect(screen.getByText('待確認')).toBeVisible()
  fireEvent.click(await screen.findByText(row.text))
  const back = await screen.findByRole('link', { name: '回到搜尋結果' })
  expect(back).toHaveAttribute('href', '/desk?' + new URLSearchParams({ q: '原型', scope: 'transcript' }))
  fireEvent.click(back)
  expect(screen.getByRole('searchbox', { name: '搜尋所有會議的原話' })).toHaveValue('原型')
  expect(await screen.findByText(row.text)).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: '清除搜尋' }))
  expect(screen.getByRole('searchbox')).toHaveFocus()
  expect(screen.getByRole('combobox')).toHaveValue('transcript')
  expect(screen.getByRole('heading', { name: '案件夾' })).toBeVisible()
  client.clear()
})

test('moves keyboard focus to newly visible case folders', async () => {
  await i18n.changeLanguage('zh-TW')
  const when = '2026-11-23T11:20:00Z'
  vi.spyOn(caseFolders, 'list').mockResolvedValue(Array.from({ length: 6 }, (_, i) => ({
    id: 'case' + i, title: '交接 ' + i, return_note: '下週確認', meeting_count: 2, updated_at: when, version: 1,
  })))
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(<QueryClientProvider client={client}><MemoryRouter initialEntries={['/desk']}><DeskPage/></MemoryRouter></QueryClientProvider>)
  const cases = within(screen.getByRole('region', { name: '案件夾' }))
  fireEvent.click(await cases.findByRole('button', { name: '顯示更多案件夾' }))
  expect(cases.getByRole('link', { name: /交接 5/ })).toHaveFocus()
  expect(cases.getByRole('link', { name: /交接 5/ })).toHaveAttribute('href', '/cases/case5')
  client.clear()
})
