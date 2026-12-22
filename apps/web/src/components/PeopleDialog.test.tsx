import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, expect, test, vi } from 'vitest'
import { PeopleDialog } from './PeopleDialog'
import { DeleteMeetingDialog } from './DeleteMeetingDialog'
import type { MeetingListItem } from '../types'
import '../i18n'

vi.mock('../textMode', () => ({ textOnly: true }))
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

function mount(view: React.ReactNode) {
  Object.defineProperty(HTMLDialogElement.prototype, 'showModal', { configurable: true, value: function (this: HTMLDialogElement) { this.open = true } })
  Object.defineProperty(HTMLDialogElement.prototype, 'close', { configurable: true, value: function (this: HTMLDialogElement) { this.open = false } })
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(<QueryClientProvider client={cache}><MemoryRouter>{view}</MemoryRouter></QueryClientProvider>)
}

test('a preview defaults to one passage and excludes a selected interruption from a batch', async () => {
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith('/people')) return Response.json([{ id: 'key', name: '小林', revision: 2, aliases: [], remember: false }])
    if (init?.method === 'POST') return Response.json({ changed: 7, samples: 0 })
    return Response.json({ rows: Array.from({ length: 8 }, (_, i) => ({ id: String(i), text: '第' + i + '句' })),
      person_id: null, version: 'v2', media: false, undo: null })
  })
  vi.stubGlobal('fetch', fetch)
  mount(<PeopleDialog mid="meeting" anchor="0" caseId="case" en={false} close={vi.fn()}/>)
  const select = await screen.findByRole('combobox')
  fireEvent.change(select, { target: { value: 'key' } })
  expect(screen.getByRole('button', { name: '指定給小林 · 1' })).toBeEnabled()
  fireEvent.click(screen.getByText('全選'))
  fireEvent.click(screen.getByLabelText('第3句'))
  fireEvent.click(screen.getByRole('button', { name: '指定給小林 · 7' }))
  await screen.findByText(/已更新 7 句/)
  const call = fetch.mock.calls.find(([, init]) => init?.method === 'POST')!
  expect(call[0]).toBe('/api/v1/meetings/meeting/speakers?case_id=case')
  expect(JSON.parse(String(call[1]?.body))).toMatchObject({
    person_id: 'key', revision: 2, version: 'v2', ids: ['0','1','2','4','5','6','7'],
  })
})

test('searching aliases narrows the picker without changing the assignment or batch', async () => {
  const fetch = vi.fn(async (url: string) => url.endsWith('/people')
    ? Response.json([{ id:'a', name:'李明', aliases:[] }, { id:'b', name:'林美', aliases:['Mei'] }, { id:'c', name:'陳雲', aliases:[] }])
    : Response.json({ rows:[{id:'0',text:'甲'}, {id:'1',text:'乙'}], person_id:'a', version:'v1', media:false }))
  vi.stubGlobal('fetch', fetch)
  mount(<PeopleDialog mid="meeting" anchor="0" en={false} close={vi.fn()}/>)
  fireEvent.click(await screen.findByText('全選'))
  fireEvent.change(screen.getByRole('searchbox'),{target:{value:'mei'}})
  expect(screen.getByRole('combobox')).toHaveValue('a')
  expect(screen.getByRole('option',{name:/林美/})).toBeVisible()
  expect(screen.queryByRole('option',{name:/陳雲/})).toBeNull()
  expect(screen.getByRole('button',{name:'指定給李明 · 2'})).toBeEnabled()
  expect(fetch).toHaveBeenCalledTimes(2)
})

test('voice deletion is independent of deleting related work', async () => {
  const fetch = vi.fn(async (_url: string, init?: RequestInit) =>
    init?.method === 'DELETE' ? new Response(null, { status: 204 }) : Response.json({ count: 8 }))
  vi.stubGlobal('fetch', fetch)
  mount(<DeleteMeetingDialog meeting={{ id: 'abc', title: '示例' } as MeetingListItem} onCancel={vi.fn()} onDeleted={vi.fn()}/>)
  const choices = await screen.findAllByRole('radio')
  expect(choices[0]).toBeChecked()
  fireEvent.click(choices[1])
  fireEvent.click(document.querySelector('.wb-permanent-delete')!)
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/v1/meetings/abc/permanent?voice_count=8&remove_voice=true', { method: 'DELETE' }))
})

test.each([true, false])('an automatic hint can be previewed and explicitly accepted or declined (%s)', async accept => {
  const hint = { name: '小林', person_id: 'key', token: 'proposal' }
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith('/people')) return Response.json([{ id: 'key', name: '小林', revision: 2, aliases: [], remember: true }])
    if (init?.method === 'POST') return Response.json({ changed: 1, samples: 0 })
    return Response.json({ rows: [{ id: 'one', text: '試聽內容', start_ms: 1000, end_ms: 3200 }],
      person_id: null, version: 'v2', media: true, undo: null, hint })
  })
  vi.stubGlobal('fetch', fetch)
  mount(<PeopleDialog mid="meeting" anchor="one" en={false} close={vi.fn()}/>)
  fireEvent.click(await screen.findByRole('button', { name: /試聽 00:01/ }))
  expect(document.querySelector('audio')?.src).toContain('#t=1,3.2')
  fireEvent.click(screen.getByText('換人'))
  expect(screen.getByRole('combobox')).toHaveFocus()
  expect(fetch.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false)
  fireEvent.click(screen.getByText(accept ? '確認這句' : '保留未知'))
  await screen.findByText(/已更新 1 句/)
  const call = fetch.mock.calls.find(([, init]) => init?.method === 'POST')!
  expect(JSON.parse(String(call[1]?.body))).toMatchObject(accept
    ? { ids: ['one'], person_id: 'key', hint_token: 'proposal' }
    : { ids: ['one'], person_id: null })
})
