import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { afterEach, expect, test, vi } from 'vitest'
import { api, ApiError } from '../api'
import { caseFolders, type CaseDetail } from '../caseFolders'
import i18n from '../i18n'
import type { MeetingListItem } from '../types'
import CaseIntakePage from './CaseIntakePage'
import CaseEditorPage from './CaseEditorPage'

afterEach(() => vi.restoreAllMocks())

test.each([true,false])('shows existing notes and keeps new notes across collapse (editing: %s)',async editing=>{
  await i18n.changeLanguage('zh-TW')
  vi.spyOn(api,'meetings').mockResolvedValue([])
  vi.spyOn(caseFolders,'detail').mockResolvedValue({
    id:'trial',title:'試辦',return_note:'現有備忘',version:1,meeting_count:0,updated_at:'',meetings:[],
  })
  const client = new QueryClient()
  render(<QueryClientProvider client={client}><MemoryRouter initialEntries={[editing?'/cases/trial/edit':'/cases/new']}>
    <Routes><Route path="/cases/:id/edit" element={<CaseEditorPage/>}/><Route path="/cases/new" element={<CaseEditorPage/>}/></Routes>
  </MemoryRouter></QueryClientProvider>)
  const note = await screen.findByLabelText('案件備忘')
  if(editing) {
    expect(note).toBeVisible()
    expect(note).toHaveValue('現有備忘')
  } else {
    expect(note).not.toBeVisible()
    const summary = screen.getByText('新增備忘')
    fireEvent.click(summary)
    fireEvent.change(note,{target:{value:'未存草稿'}})
    fireEvent.click(summary)
    fireEvent.click(summary)
    expect(note).toBeVisible()
    expect(note).toHaveValue('未存草稿')
  }
  if(editing) fireEvent.change(note,{target:{value:'更新備忘'}})
  expect(window.dispatchEvent(new Event('beforeunload', {cancelable:true}))).toBe(false)
  client.clear()
})

test('files only the chosen records and keeps the selection when case membership changes in another tab', async () => {
  await i18n.changeLanguage('zh-TW')
  const meeting = (id: string) => ({ id, title: id, status: 'ready' } as MeetingListItem)
  const rows = ['original', 'May 8', 'May 29'].map(meeting)
  const folder: CaseDetail = { id: 'target', title: '六月交班', updated_at: '2026-01-01', version: 1,
    return_note: '保留前一版', meetings: [rows[0]], meeting_count: 1, }
  let version = 1
  vi.spyOn(api, 'meetings').mockResolvedValue(rows)
  vi.spyOn(caseFolders, 'list').mockResolvedValue([folder])
  vi.spyOn(caseFolders, 'detail').mockImplementation(async () => ({ ...folder, version }))
  const file = vi.spyOn(caseFolders, 'file').mockImplementationOnce(async () => {
    version = 2
    throw new ApiError(409, 'case_filing_changed')
  }).mockResolvedValueOnce({ ...folder, version: 3, meetings: [rows[0], rows[2]], meeting_count: 2 })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(<QueryClientProvider client={client}><MemoryRouter initialEntries={['/case-intake?meetings=May+8%2CMay+29&case=target']}>
    <Routes><Route path="/case-intake" element={<CaseIntakePage/>}/><Route path="/cases/target" element={<h1>已回到此案</h1>}/></Routes>
  </MemoryRouter></QueryClientProvider>)
  fireEvent.click(await screen.findByRole('checkbox', { name: 'May 8' }))
  fireEvent.click(screen.getByRole('button', { name: '加入 1 場紀錄' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('案件剛有變更')
  fireEvent.click(screen.getByRole('button', { name: '更新案件名單' }))
  await vi.waitFor(() => expect(screen.getByRole('button', { name: '加入 1 場紀錄' })).toBeEnabled())
  fireEvent.click(screen.getByRole('button', { name: '加入 1 場紀錄' }))
  expect(await screen.findByRole('heading', { name: '已回到此案' })).toBeVisible()
  expect(file.mock.calls).toEqual([['target', 1, ['May 29']], ['target', 2, ['May 29']]])
  client.clear()
})
