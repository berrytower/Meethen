import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { api } from '../api'
import { caseFolders, type CaseDetail } from '../caseFolders'
import { UploadContext } from '../components/upload-context'
import i18n from '../i18n'
import type { MeetingListItem, TranscriptMatch } from '../types'
import WorkspacePage from './WorkspacePage'

const meeting: MeetingListItem = {
  id: 'north', title: '北區週會', status: 'ready', speaker_mode: 'written', duration_ms: null,
  language: 'zh', created_at: '2026-12-01', updated_at: '2026-12-01', summary: null,
}
const folder: CaseDetail = {
  id: 'pilot', title: '試用案', meetings: [meeting], meeting_count: 1, version: 1,
  return_note: '', updated_at: '',
}
const original: TranscriptMatch = {
  id: 'decision', meeting_id: meeting.id, meeting_title: meeting.title, meeting_created_at: meeting.created_at,
  speaker: '窗口', text: '板橋、新店兩店試用。', locator: '§ 2', start_ms: null,
  source_url: 'http://localhost/private', attribution: '內部附註',
}
const later = { ...original, id: 'limit', text: '新店改到下週。', locator: '§ 7' }
const searches: { q: string; meeting_ids: string[]; offset: number }[] = []

beforeEach(async () => {
  await i18n.changeLanguage('zh-TW')
  searches.length = 0
  vi.spyOn(caseFolders, 'list').mockResolvedValue([folder])
  vi.spyOn(caseFolders, 'detail').mockResolvedValue(folder)
  vi.spyOn(api, 'meetings').mockResolvedValue([meeting, { ...meeting, id: 'other', title: '其他會議' }])
  vi.stubGlobal('fetch', vi.fn(async (path: string, init: RequestInit) => {
    const input = JSON.parse(init.body as string)
    if (path === '/api/v1/workspace/search') {
      searches.push(input)
      const hit = input.q === '下週' ? later : input.q === '試點' ? {
        ...original, reference: { minutes: '試點尚未決定', keyword: null, pending: true, changed: true },
      } : original
      return Response.json({
        items: [{ hit, following: null, meeting_date: hit === original ? null : '2026-11-29' }],
        has_more: false,
      })
    }
    throw new Error('Unexpected request ' + path)
  }))
})
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

function openCase(query = '') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(<QueryClientProvider client={client}><UploadContext.Provider value={{ openUpload: vi.fn() }}>
    <MemoryRouter initialEntries={['/workspace?case=pilot' + query]}><WorkspacePage/></MemoryRouter>
  </UploadContext.Provider></QueryClientProvider>)
}

test('moves to the first passage on Enter even before the debounce, excluding IME composition', async () => {
  openCase()
  const search = await screen.findByRole('searchbox')
  search.focus()
  fireEvent.change(search, { target: { value: '兩店' } })
  fireEvent.keyDown(search, { key: 'Enter' })
  const link = await screen.findByRole('link', { name: /查看原段/ })
  await waitFor(() => expect(link).toHaveFocus())
  expect(searches).toEqual([{ case_id: 'pilot', meeting_ids: ['north'], q: '兩店', offset: 0 }])
  expect(screen.getByRole('button', { name: '建立待辦' })).toBeVisible()
  expect(screen.getByRole('button', { name: '更新待辦' })).toBeVisible()
  search.focus()
  fireEvent.compositionStart(search)
  fireEvent.keyDown(search, { key: 'Enter', isComposing: true })
  fireEvent.compositionEnd(search)
  await screen.findByRole('link', { name: /查看原段/ })
  expect(search).toHaveFocus()
})

test('distinguishes a changed minutes item from its quoted passage', async () => {
  openCase()
  fireEvent.change(await screen.findByRole('searchbox'), { target: { value: '試點' } })
  expect(await screen.findByText(/最新整理稿 — 試點尚未決定/)).toBeVisible()
  expect(screen.getByText('內容有異動 · 待確認')).toBeVisible()
  expect(screen.getByText(original.text)).toBeVisible()
  expect(screen.getByRole('link', { name: /查看原段/ }).getAttribute('href')).toContain(original.id)
})

test('adding data keeps unfinished text and restores only eligible records in the case', async()=>{
  openCase()
  const add = await screen.findByRole('button',{name:'加入資料'})
  expect(screen.getByText('選取既有紀錄')).not.toBeVisible()
  fireEvent.click(add)
  expect(screen.getByText('加入錄音或字幕')).toBeVisible()
  fireEvent.change(screen.getByLabelText('貼上紀錄'),{target:{value:'草稿'}})
  fireEvent.click(add)
  fireEvent.click(add)
  expect(screen.getByLabelText('貼上紀錄')).toHaveValue('草稿')
  fireEvent.click(screen.getByText(/1 份紀錄/))
  fireEvent.click(screen.getByRole('button',{name:'移出範圍 北區週會'}))
  expect(screen.queryByRole('searchbox')).toBeNull()
  expect(screen.queryByText('其他會議')).toBeNull()
  fireEvent.click(screen.getByRole('button',{name:'恢復全部範圍'}))
  expect(await screen.findByRole('searchbox')).toBeVisible()
  expect(screen.getByLabelText('貼上紀錄')).toHaveValue('草稿')
  expect(searches).toHaveLength(0)
})

test('does not fall back to the whole archive when an incoming case is unavailable', async () => {
  vi.mocked(caseFolders.detail).mockRejectedValue(new Error('Case unavailable'))
  openCase()
  expect(await screen.findByRole('alert')).toBeVisible()
  expect(screen.queryByRole('searchbox')).toBeNull()
  expect(searches).toHaveLength(0)
})
