import { createHash, webcrypto } from 'node:crypto'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import * as api from '../api'
import { PreviousEvidence } from './PreviousEvidence'

const base = '/meetings/today/local-review'
const phrase = '冷氣單價改為 1,200 元。'
const source = '🔒不選這一句。' + phrase + '不選結尾。'
const props = {
  id: 'today', language: 'zh-TW' as const, revision: 3, total: 99, focus: '1,200 元',
  sources: [{ id: 'a', number: 41, text: source }, { id: 'b', number: 42, text: '其他引文。' }],
}
const options = {
  cases: [{ id: 'case-a', title: '採購案' }], meetings: [{ id: 'old', title: '前次估價' }],
}
const result = {
  quotes: [
    { key: 'a', kind: 'passage', title: '採購進度', meeting_id: 'today', number: 41, text: phrase, revision: null },
    { key: 'old', kind: 'minutes', title: '前次估價', meeting_id: 'old', number: null, text: '冷氣單價為 950 元。', revision: 7 },
  ],
  issues: [], limited: false,
  relations: [{ current: 'a', prior: 'old', kind: 'change', current_status: 'record', prior_status: 'record', prior_date: '2026-11-12' }],
}
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }))
const body = (options?: RequestInit) => JSON.parse(String(options?.body))
const fresh = { ...result, quotes: [result.quotes[0], { ...result.quotes[1], text: '冷氣單價為 980 元。', revision: 8 }] }

beforeEach(() => { vi.stubGlobal('crypto', webcrypto) })
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals() })

test('a case lookup sends only the highlighted sentence location with the full source fingerprint', async () => {
  const request = vi.spyOn(api, 'request').mockResolvedValueOnce(result)
  render(<MemoryRouter initialEntries={[{ pathname: '/', state: { caseReturn: { id: 'case-a' } } }]}>
    <PreviousEvidence {...props}/>
  </MemoryRouter>)
  expect(request).not.toHaveBeenCalled()
  click('查看上次說法')
  expect(await screen.findByText('冷氣單價為 950 元。')).toBeVisible()
  expect(screen.getByText(phrase)).toBeVisible()
  expect(screen.getByText(/前次估價 · 整理稿 第 7 版/)).toBeVisible()
  expect(screen.queryByText(/不選|其他引文/)).toBeNull()
  expect(request).toHaveBeenCalledTimes(1)
  expect(request.mock.calls[0][0]).toEqual(base + '/previous')
  expect(body(request.mock.calls[0][1])).toEqual({
    revision: 3, total: 99, case_id: 'case-a', meeting_ids: [], language: 'zh-TW',
    passages: [{ id: 'a', number: 41, digest: createHash('sha256').update(source).digest('hex'),
      start: [...'🔒不選這一句。'].length, end: [...('🔒不選這一句。' + phrase)].length }],
  })
})

test('no case requires a deliberate selection, and switching scope discards a late result', async () => {
  let done!: (value: unknown) => void
  const request = vi.spyOn(api, 'request').mockResolvedValueOnce(options)
    .mockReturnValueOnce(new Promise(resolve => { done = resolve }))
  render(<MemoryRouter><PreviousEvidence {...props}/></MemoryRouter>)
  click('查看上次說法')
  const search = await screen.findByRole('button', { name: '查詢上次說法' })
  expect(search).toBeDisabled()
  expect(request).toHaveBeenCalledTimes(1)
  const old = screen.getByLabelText('前次估價')
  fireEvent.click(old)
  fireEvent.click(search)
  await waitFor(() => expect(request).toHaveBeenCalledTimes(2))
  expect(body(request.mock.calls[1][1])).toMatchObject({ case_id: null, meeting_ids: ['old'] })
  fireEvent.click(old)
  expect(request.mock.calls[1][1]?.signal?.aborted).toBe(true)
  await act(async () => done(result))
  expect(screen.queryByText('冷氣單價為 950 元。')).toBeNull()
})

test('reopening a local lookup rechecks access before restoring a selection and reads the latest text', async () => {
  let reload!: (value: unknown) => void
  const request = vi.spyOn(api, 'request').mockResolvedValueOnce(options).mockResolvedValueOnce(result)
    .mockReturnValueOnce(new Promise(resolve => { reload = resolve })).mockResolvedValueOnce(fresh)
    .mockResolvedValueOnce(options).mockRejectedValueOnce(new api.ApiError(409, 'local_sources_changed'))
    .mockResolvedValueOnce(options)
  render(<PreviousEvidence {...props}/>)
  click('查看上次說法')
  fireEvent.click(await screen.findByLabelText('前次估價'))
  click('查詢上次說法')
  await screen.findByText('冷氣單價為 950 元。')
  click('收合上次說法')
  click('查看上次說法')
  await waitFor(() => expect(request).toHaveBeenCalledTimes(3))
  expect(screen.queryByLabelText('前次估價')).toBeNull()
  expect(screen.queryByText('冷氣單價為 950 元。')).toBeNull()
  await act(async () => reload(options))
  expect(await screen.findByLabelText('前次估價')).toBeChecked()
  expect(await screen.findByText('冷氣單價為 980 元。')).toBeVisible()
  expect(body(request.mock.calls[3][1])).toEqual(body(request.mock.calls[1][1]))
  click('收合上次說法')
  click('查看上次說法')
  await screen.findByRole('alert')
  expect(screen.queryByLabelText('前次估價')).toBeNull()
  expect(screen.queryByText('冷氣單價為 980 元。')).toBeNull()
  click('重讀範圍')
  expect(await screen.findByLabelText('前次估價')).not.toBeChecked()
  expect(request.mock.calls.map(([url]) => url)).toEqual([base, base + '/previous', base, base + '/previous',
    base, base + '/previous', base])
})

test('a remount in the same tab recalls only the exact original range, content, case and version', async () => {
  const first = new QueryClient()
  const other = new QueryClient()
  const start = source.indexOf(phrase)
  const excerpt = { ...props.sources[0], start, end: start + phrase.length }
  const page = (client: QueryClient, changes: Partial<typeof props> & { caseId?: string } = {}) =>
    <QueryClientProvider client={client}><PreviousEvidence {...props} sources={[excerpt]} focus="" {...changes}/></QueryClientProvider>
  const request = vi.spyOn(api, 'request').mockImplementation(async path => path === base ? options : result)
  const { rerender } = render(page(first))
  click('查看上次說法')
  fireEvent.click(await screen.findByLabelText('前次估價'))
  click('查詢上次說法')
  await screen.findByText('冷氣單價為 950 元。')
  for (const changes of [
    { sources: [props.sources[1]] }, { focus: '冷氣' }, { revision: 4 }, { total: 100 },
    { sources: [{ ...excerpt, end: source.length }] },
    { sources: [{ ...excerpt, text: source + '另增。' }] },
  ]) {
    rerender(page(first, changes))
    click('查看上次說法')
    expect(await screen.findByLabelText('前次估價')).not.toBeChecked()
  }
  rerender(page(first, { caseId: 'case-b' }))
  click('查看上次說法')
  await screen.findByText('冷氣單價為 950 元。')
  expect(body(request.mock.calls.at(-1)?.[1])).toMatchObject({ case_id: 'case-b', meeting_ids: [] })
  rerender(<></>)
  rerender(page(other))
  click('查看上次說法')
  expect(await screen.findByLabelText('前次估價')).not.toBeChecked()
  rerender(<></>)
  rerender(page(first))
  expect(screen.queryByLabelText('前次估價')).toBeNull()
  click('查看上次說法')
  expect(await screen.findByLabelText('前次估價')).toBeChecked()
  expect(await screen.findByText('冷氣單價為 950 元。')).toBeVisible()
  expect(request.mock.calls.filter(([url]) => url === base + '/previous')).toHaveLength(3)
  expect(body(request.mock.calls.at(-1)?.[1])).toEqual(body(request.mock.calls[1][1]))
})

test('an unsubmitted selection stays local and a missing meeting clears the entire remembered scope', async () => {
  const two = { ...options, meetings: [...options.meetings, { id: 'second', title: '第二場' }] }
  const request = vi.spyOn(api, 'request').mockResolvedValueOnce(two).mockResolvedValueOnce(two)
    .mockResolvedValueOnce(result).mockResolvedValueOnce(options).mockResolvedValueOnce(two)
  render(<PreviousEvidence {...props}/>)
  click('查看上次說法')
  fireEvent.click(await screen.findByLabelText('前次估價'))
  click('收合上次說法')
  click('查看上次說法')
  expect(await screen.findByLabelText('前次估價')).toBeChecked()
  expect(request).toHaveBeenCalledTimes(2)
  fireEvent.click(screen.getByLabelText('第二場'))
  click('查詢上次說法')
  await screen.findByText('冷氣單價為 950 元。')
  click('收合上次說法')
  click('查看上次說法')
  expect(await screen.findByLabelText('前次估價')).not.toBeChecked()
  expect(screen.queryByLabelText('第二場')).toBeNull()
  click('收合上次說法')
  click('查看上次說法')
  expect(await screen.findByLabelText('第二場')).not.toBeChecked()
  expect(screen.getByLabelText('前次估價')).not.toBeChecked()
  expect(request.mock.calls.map(([url]) => url)).toEqual([base, base, base + '/previous', base, base])
})

test('returning to a visible tab refreshes a selected case and drops it if membership was withdrawn', async () => {
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
  const request = vi.spyOn(api, 'request').mockResolvedValueOnce(options).mockResolvedValueOnce(result)
    .mockResolvedValueOnce(options).mockResolvedValueOnce(fresh)
    .mockResolvedValueOnce({ ...options, cases: [] }).mockResolvedValueOnce(options)
  render(<PreviousEvidence {...props}/>)
  click('查看上次說法')
  fireEvent.change(await screen.findByLabelText('對照範圍'), { target: { value: 'case-a' } })
  click('查詢上次說法')
  await screen.findByText('冷氣單價為 950 元。')
  hidden.mockReturnValue(true)
  fireEvent(document, new Event('visibilitychange'))
  expect(screen.queryByText('冷氣單價為 950 元。')).toBeNull()
  expect(screen.queryByLabelText('對照範圍')).toBeNull()
  hidden.mockReturnValue(false)
  fireEvent(document, new Event('visibilitychange'))
  expect(await screen.findByText('冷氣單價為 980 元。')).toBeVisible()
  expect(screen.getByLabelText('對照範圍')).toHaveValue('case-a')
  expect(body(request.mock.calls[3][1])).toMatchObject({ case_id: 'case-a', meeting_ids: [] })
  click('收合上次說法')
  click('查看上次說法')
  expect(await screen.findByLabelText('前次估價')).not.toBeChecked()
  expect(screen.queryByLabelText('對照範圍')).toBeNull()
  click('收合上次說法')
  click('查看上次說法')
  expect(await screen.findByLabelText('對照範圍')).toHaveValue('')
  expect(request.mock.calls.map(([url]) => url)).toEqual([base, base + '/previous', base, base + '/previous', base, base])
})

test('a pinned case rechecks only the chosen occurrence, then forgets the choice on a withdrawal', async () => {
  const text = phrase + '夜間施工加價 1,200 元。'
  const request = vi.spyOn(api, 'request').mockResolvedValueOnce(result).mockResolvedValueOnce(fresh)
    .mockRejectedValueOnce(new api.ApiError(409, 'case_scope_changed'))
  render(<PreviousEvidence {...props} caseId="case-a" sources={[{ id: 'a', number: 41, text }]}/>)
  click('查看上次說法')
  fireEvent.click(screen.getByRole('radio', { name: /冷氣單價/ }))
  click('查詢上次說法')
  await screen.findByText('冷氣單價為 950 元。')
  click('收合上次說法')
  click('查看上次說法')
  await screen.findByText('冷氣單價為 980 元。')
  expect(screen.getByRole('radio', { name: /冷氣單價/ })).toBeChecked()
  expect(body(request.mock.calls[1][1])).toEqual(body(request.mock.calls[0][1]))
  click('收合上次說法')
  click('查看上次說法')
  await screen.findByRole('alert')
  expect(screen.getByRole('radio', { name: /冷氣單價/ })).not.toBeChecked()
  click('收合上次說法')
  click('查看上次說法')
  await waitFor(() => expect(screen.queryByText('正在本機查找…')).toBeNull())
  expect(screen.getByRole('button', { name: '查詢上次說法' })).toBeDisabled()
  expect(request.mock.calls.map(([url]) => url)).toEqual(Array(3).fill(base + '/previous'))
})

test('a revoked case stays pinned and a revision change hides previous results', async () => {
  const request = vi.spyOn(api, 'request').mockResolvedValueOnce(result)
    .mockRejectedValueOnce(new api.ApiError(409, 'case_scope_changed'))
  const page = (revision: number) => <MemoryRouter><PreviousEvidence {...props} revision={revision} caseId="case-a"/></MemoryRouter>
  const { rerender } = render(page(3))
  click('查看上次說法')
  expect(await screen.findByText('冷氣單價為 950 元。')).toBeVisible()
  rerender(page(4))
  expect(screen.queryByText('冷氣單價為 950 元。')).toBeNull()
  click('查看上次說法')
  expect(await screen.findByRole('alert')).toHaveTextContent('重新')
  expect(screen.queryByText('前次估價')).toBeNull()
  expect(request.mock.calls.map(([path]) => path)).toEqual([base + '/previous', base + '/previous'])
})

test('an unavailable selected meeting is hidden until the manual picker is checked again', async () => {
  const request = vi.spyOn(api, 'request').mockResolvedValueOnce(options)
    .mockRejectedValueOnce(new api.ApiError(409, 'local_sources_changed'))
    .mockResolvedValueOnce({ ...options, meetings: [{ id: 'another', title: '其他估價' }] })
  render(<PreviousEvidence {...props}/>)
  click('查看上次說法')
  fireEvent.click(await screen.findByLabelText('前次估價'))
  click('查詢上次說法')
  await screen.findByRole('alert')
  expect(screen.queryByLabelText('前次估價')).toBeNull()
  click('重讀範圍')
  expect(await screen.findByLabelText('其他估價')).not.toBeChecked()
  expect(screen.getByRole('button', { name: '查詢上次說法' })).toBeDisabled()
  expect(request.mock.calls.map(([url]) => url)).toEqual([base, base + '/previous', base])
})

test('a failed pinned lookup retries only the same case and sentence', async () => {
  const request = vi.spyOn(api, 'request').mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(result)
  render(<PreviousEvidence {...props} caseId="case-a"/>)
  click('查看上次說法')
  await screen.findByRole('alert')
  click('重新查詢')
  expect(await screen.findByText('冷氣單價為 950 元。')).toBeVisible()
  expect(request.mock.calls.map(([url]) => url)).toEqual([base + '/previous', base + '/previous'])
  expect(body(request.mock.calls[0][1])).toEqual(body(request.mock.calls[1][1]))
})

test('a repeated amount requires choosing its sentence and never widens to an unrelated passage', async () => {
  const before = '未選的旅遊規定。'
  const night = '夜間施工加價 1,200 元。'
  const text = '🔒' + before + phrase + '其他規定。' + night + '另一筆未選的核銷資訊。'
  const request = vi.spyOn(api, 'request').mockResolvedValueOnce({ ...result, relations: [] })
  render(<PreviousEvidence {...props} caseId="case-a" sources={[{ id: 'a', number: 41, text }]}/>)
  click('查看上次說法')
  expect(screen.getByText(/有多句符合選字/)).toBeVisible()
  expect(screen.getAllByRole('radio')).toHaveLength(2)
  expect(screen.queryByText(/旅遊規定|其他規定|核銷/)).toBeNull()
  expect(screen.getByRole('button', { name: '查詢上次說法' })).toBeDisabled()
  fireEvent.click(screen.getByRole('radio', { name: /夜間施工加價/ }))
  expect(request).not.toHaveBeenCalled()
  click('查詢上次說法')
  await screen.findByText(/沒有找到相關的舊說法/)
  expect(request).toHaveBeenCalledTimes(1)
  const chosen = body(request.mock.calls[0][1]).passages
  expect(chosen).toHaveLength(1)
  expect([...text].slice(chosen[0].start, chosen[0].end).join('')).toEqual(night)
  expect(chosen[0].digest).toBe(createHash('sha256').update(text).digest('hex'))
  fireEvent.click(screen.getByRole('radio', { name: /冷氣單價/ }))
  expect(screen.queryByText(/沒有找到相關的舊說法/)).toBeNull()
})

test('a paraphrase unmatched in the original needs explicit confirmation inside the selected bounds', async () => {
  const request = vi.spyOn(api, 'request').mockResolvedValueOnce(result)
  const start = source.indexOf(phrase)
  const bounded = [{ ...props.sources[0], start, end: start + phrase.length }]
  render(<PreviousEvidence {...props} caseId="case-a" focus="冷氣最新報價" sources={bounded}/>)
  click('查看上次說法')
  expect(screen.getByText(/引文沒有完全相同的選字/)).toBeVisible()
  expect(screen.queryByText(/不選/)).toBeNull()
  expect(screen.getByRole('button', { name: '查詢上次說法' })).toBeDisabled()
  fireEvent.click(screen.getByRole('radio', { name: /冷氣單價/ }))
  expect(request).not.toHaveBeenCalled()
  click('查詢上次說法')
  await screen.findByText('冷氣單價為 950 元。')
  const chosen = body(request.mock.calls[0][1]).passages[0]
  expect([...source].slice(chosen.start, chosen.end).join('')).toBe(phrase)
})
