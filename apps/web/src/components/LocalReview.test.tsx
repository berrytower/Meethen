import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { StrictMode, type ComponentProps } from 'react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import * as api from '../api'
import i18n from '../i18n'
import { MeetingOrganize } from './MeetingOrganize'
import type { LocalView, ReviewOptions, ReviewScope } from './localReviewApi'

vi.mock('../textMode', () => ({ textOnly: true }))
const base = '/meetings/m/local-review'
const options: ReviewOptions = {
  cases: [{ id: 'case-a', title: '門市試辦案' }, { id: 'case-b', title: '其他案件' }],
  meetings: [{ id: 'a', title: '上週審查' }, { id: 'b', title: '上月討論' }],
}
const question = '哪兩家已核准？'
const scope: ReviewScope = { first: 41, last: 42, meeting_ids: ['a'], case_id: null }
const view: LocalView = {
  digest: 'a'.repeat(64), limited: false, visible_meeting_ids: ['m', 'a'],
  quotes: [
    { key: 'note', kind: 'note', meeting_id: 'm', title: '進度', number: null, revision: null, text: '筆記稱全台已核准。' },
    { key: 'now', kind: 'passage', meeting_id: 'm', title: '進度', number: 42, revision: null, text: '提案尚未表決。' },
    { key: 'old', kind: 'minutes', meeting_id: 'a', title: '審查', number: null, revision: 3, text: '僅批准兩家。' },
  ],
  issues: [{ kind: 'conflict', question, refs: ['note', 'now'] }],
}
const unchanged: LocalView = { ...view, issues: [] }
type Props = ComponentProps<typeof MeetingOrganize>
const button = (name: string | RegExp) => screen.getByRole('button', { name })
const click = (name: string | RegExp) => fireEvent.click(button(name))
const body = (options?: RequestInit) => JSON.parse(String(options?.body))

function mount(initial: Partial<Props> = {}, caseId?: string) {
  const client = new QueryClient()
  const state = caseId ? { caseReturn: { id: caseId } } : null
  const renderPage = (props: Partial<Props>) => <StrictMode><QueryClientProvider client={client}>
    <MemoryRouter initialEntries={[{ pathname: '/meetings/m', state }]}>
      <MeetingOrganize id="m" title="進度" revision={0} total={99} archived={false} editing={false}
        note="手寫原稿不應隨預覽送出" write={vi.fn()} locate={vi.fn()} {...initial} {...props}/>
    </MemoryRouter>
  </QueryClientProvider></StrictMode>
  const result = render(renderPage({}))
  return { ...result, update: (props: Partial<Props>) => result.rerender(renderPage(props)) }
}

async function open() {
  click('本機對照')
  await screen.findByRole('button', { name: '開始對照' })
}

beforeEach(async () => { await i18n.changeLanguage('zh-TW') })
afterEach(() => {
  document.querySelector('meta[name=meethen-drafts]')?.remove()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

test('compares only the chosen range and meetings and refreshes visible sources on reopen', async () => {
  const request = vi.spyOn(api, 'request').mockResolvedValueOnce(options).mockResolvedValueOnce(view)
    .mockResolvedValueOnce(options).mockResolvedValueOnce(unchanged)
  mount()
  await open()
  expect(request).toHaveBeenCalledTimes(1)
  fireEvent.change(screen.getByLabelText('對照起始段'), { target: { value: '41' } })
  fireEvent.change(screen.getByLabelText('對照結束段'), { target: { value: '42' } })
  fireEvent.click(screen.getByText(/手選其他會議/))
  fireEvent.click(screen.getByLabelText('上週審查'))
  click('開始對照')
  await screen.findByText(question)
  await act(async () => { await i18n.changeLanguage('zh-CN') })
  expect(screen.getByText(question)).toBeVisible()
  await act(async () => { await i18n.changeLanguage('zh-TW') })
  expect(request).toHaveBeenCalledTimes(2)
  expect(body(request.mock.calls[1][1])).toEqual({ ...scope, language: 'zh-TW' })
  click('本機對照')
  click('本機對照')
  await screen.findByText('沒有偵測到需核對的差異。')
  expect(body(request.mock.calls[3][1])).toEqual({ ...scope, language: 'zh-TW' })
})

test('a case entry restricts the picker and prior scopes to that case, while reading saved minutes supplies only their range', async () => {
  const saved = { revision: 1, first: 41, last: 42, total: 99, sources: [{ id: 'p', text: '原稿', number: 41 }],
    content: { summary: { text: '已存整理', citations: ['p'] }, highlights: [], decisions: [], actions: [], questions: [] } }
  const request = vi.spyOn(api, 'request').mockResolvedValueOnce(saved).mockResolvedValueOnce(options).mockResolvedValueOnce(unchanged)
  mount({ revision: 1 }, 'case-a')
  click('查看整理結果')
  await screen.findByText('已存整理')
  await open()
  expect(request.mock.calls[1][0]).toBe(base + '?case_id=case-a')
  expect(screen.queryByText(/其他案件|上週審查|手選其他會議/)).toBeNull()
  expect(screen.getByLabelText('對照起始段')).toHaveValue(41)
  expect(screen.getByLabelText('對照結束段')).toHaveValue(42)
  click('開始對照')
  await screen.findByText('沒有偵測到需核對的差異。')
  expect(body(request.mock.calls[2][1])).toEqual({ ...scope, meeting_ids: [], case_id: 'case-a', language: 'zh-TW' })
  expect(screen.queryByRole('button', { name: '就地補充' })).toBeNull()
  expect(screen.queryByRole('button', { name: '稍後再答' })).toBeNull()
})

test('revoked case membership never falls back to unrestricted meeting options', async () => {
  const request = vi.spyOn(api, 'request').mockRejectedValueOnce(new api.ApiError(409, 'case_scope_changed'))
    .mockResolvedValueOnce({ ...options, cases: [options.cases[1]] })
  mount({}, 'case-a')
  click('本機對照')
  expect(await screen.findByRole('alert')).toHaveTextContent('這個範圍已無法使用')
  click('重讀範圍')
  await screen.findByRole('alert')
  expect(screen.queryByText(/其他案件|手選其他會議|開始對照/)).toBeNull()
  expect(request.mock.calls.map(([path]) => path)).toEqual([base + '?case_id=case-a', base + '?case_id=case-a'])
})
