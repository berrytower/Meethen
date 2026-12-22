import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, within } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { api } from '../api'
import { caseFolders, type CaseDetail } from '../caseFolders'
import { UploadContext } from '../components/upload-context'
import i18n from '../i18n'
import CasePage from './CasePage'

const folder: CaseDetail = { id: 'a', title: '打樣案', meetings: [{ id: 'north', title: '會議', status: 'ready', language: 'zh',
  speaker_mode: 'written', duration_ms: null, created_at: '2026-12-01', updated_at: '2026-12-01', summary: null }],
  version: 1, meeting_count: 1, return_note: '', updated_at: '' }
const term = '沙發坐墊'
const requests: URL[] = []
const work = { kind: 'chapter', id: '42', parent_id: 'north', title: '寄樣之前', parent_title: '', excerpt: term }

function Destination() {
  const location = useLocation()
  return <output>{JSON.stringify(location.state?.caseReturn)}</output>
}

function open(path: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(<QueryClientProvider client={client}><UploadContext.Provider value={{ openUpload: vi.fn() }}>
    <MemoryRouter initialEntries={[path]}><Routes>
      <Route path="/cases/:id" element={<CasePage/>}/><Route path="/meetings/:id" element={<Destination/>}/>
    </Routes></MemoryRouter>
  </UploadContext.Provider></QueryClientProvider>)
}

beforeEach(async () => {
  requests.length = 0
  await i18n.changeLanguage('zh-TW')
  vi.spyOn(caseFolders, 'detail').mockResolvedValue(folder)
  vi.spyOn(api, 'searchTranscript').mockResolvedValue({ items: [], has_more: false })
  vi.stubGlobal('fetch', vi.fn(async (input: string) => {
    const url = new URL(input, 'http://localhost')
    requests.push(url)
    const items = url.pathname.endsWith('/search/places') && url.searchParams.get('q') === term ? [work] : []
    return new Response(JSON.stringify({ items, has_more: false }))
  }))
})
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

test('opens an older passage search, reuses the term for work, and carries its scoped return address', async () => {
  open('/cases/a?' + new URLSearchParams({ q: term }))
  const field = await screen.findByRole('searchbox', { name: '搜尋本案' })
  expect(field).toHaveValue(term)
  expect(screen.getByRole('button', { name: '本案會議原話' })).toHaveAttribute('aria-pressed', 'true')
  fireEvent.click(await screen.findByRole('button', { name: '用同一個詞找章節' }))
  expect(await screen.findByRole('button', { name: '錄音章節' })).toHaveAttribute('aria-pressed', 'true')
  expect(screen.getAllByRole('searchbox')).toHaveLength(1)
  expect(field).toHaveValue(term)
  const workspace = new URL(screen.getByRole('link', { name: '搜尋與 AI 問答' }).getAttribute('href')!, 'http://localhost')
  expect(Object.fromEntries(workspace.searchParams)).toEqual({ case: 'a', q: term, scope: 'work' })
  const link = await within(screen.getByRole('region', { name: '搜尋本案' })).findByRole('link', { name: /寄樣之前/ })
  expect(link).toHaveAttribute('href', '/meetings/north?tab=transcript&at=42&case=a')
  const search = requests.find(url => url.pathname.endsWith('/search/places'))
  expect(search?.searchParams.get('case_id')).toBe('a')
  expect(search?.searchParams.get('q')).toBe(term)
  fireEvent.click(link)
  const state = JSON.parse((await screen.findByRole('status')).textContent ?? '{}')
  expect(state.id).toBe('a')
  expect(new URLSearchParams(state.search).get('scope')).toBe('work')
  expect(new URLSearchParams(state.search).get('q')).toBe(term)
})

test('keeps the case return when the incoming worker follows a link in a hand-written case note', async () => {
  vi.mocked(caseFolders.detail).mockResolvedValue({ ...folder, return_note: '[給早班的清單](' + window.location.origin + '/meetings/north)' })
  open('/cases/a')
  fireEvent.click(await screen.findByRole('link', { name: '給早班的清單' }))
  expect(JSON.parse((await screen.findByRole('status')).textContent ?? '{}')).toEqual({ id: 'a', title: '打樣案', search: '' })
})

test('puts the case note before tools and keeps collapsed links out of the tab order', async () => {
  vi.mocked(caseFolders.detail).mockResolvedValue({ ...folder, return_note: '仍在等待複測。\n'.repeat(6)
    + '[最新交接](' + window.location.origin + '/meetings/north)' })
  open('/cases/a')
  const note = await screen.findByRole('region', { name: '案件備忘' })
  const tools = screen.getByRole('navigation', { name: '本案工具' })
  expect(note.compareDocumentPosition(tools) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  expect(within(tools).getByRole('link', { name: '待辦事項' })).toHaveAttribute('href', '/followups?case=a')
  expect(screen.queryByRole('link', { name: '最新交接' })).toBeNull()
  const read = within(note).getByRole('button', { name: '看完整備忘' })
  read.focus()
  fireEvent.click(read)
  expect(read).toHaveFocus()
  expect(read).toHaveAttribute('aria-expanded', 'true')
  expect(within(note).getByRole('link', { name: '最新交接' })).toHaveAttribute('href', '/meetings/north?case=a')
  fireEvent.click(read)
  expect(read).toHaveFocus()
  expect(screen.queryByRole('link', { name: '最新交接' })).toBeNull()
})

test('waits for Chinese composition to finish and keeps the term when switching from empty work results', async () => {
  open('/cases/a')
  const field = await screen.findByRole('searchbox')
  fireEvent.compositionStart(field)
  fireEvent.change(field, { target: { value: 'ㄕ' } })
  await new Promise(resolve => setTimeout(resolve, 240))
  expect(requests.some(url => url.pathname.endsWith('/search/places'))).toBe(false)
  fireEvent.change(field, { target: { value: '實驗布料' } })
  fireEvent.compositionEnd(field)
  fireEvent.click(await screen.findByRole('button', { name: '用同一個詞找原話' }))
  await screen.findByRole('button', { name: '用同一個詞找章節' })
  expect(field).toHaveValue('實驗布料')
  expect(api.searchTranscript).toHaveBeenCalledWith('實驗布料', 0, expect.anything(), false, 'a')
  fireEvent.click(screen.getByRole('button', { name: /清除搜尋/ }))
  expect(field).toHaveValue('')
  expect(screen.getByRole('button', { name: '本案會議原話' })).toHaveAttribute('aria-pressed', 'true')
})
