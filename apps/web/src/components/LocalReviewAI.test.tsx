import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import * as api from '../api'
import * as comparison from './comparisonRequest'
import { LocalReviewAI } from './LocalReviewAI'
import type { LocalView, ReviewScope } from './localReviewApi'

vi.mock('../draftMode', () => ({ draftsEnabled: () => true }))
vi.mock('./meetingProcessing', () => ({ useStateQuery: () => ({ isLoading:false }) }))
vi.mock('./DraftModelPicker', () => ({ DraftModelPicker: () => null, ModelDestination: () => null }))
const identity = vi.hoisted(() => ({ model: 'test', accountId: 'mock' }))
vi.mock('./useDraftModel', () => ({
  useDraftModel: () => ({
    ...identity, ready: true, workspace:true, effort:'xhigh',
    matches: (data: { subscription: string }) => data.subscription === 'expected',
  }),
}))

const scope: ReviewScope = { first: 41, last: 42, case_id: 'a', meeting_ids: [] }
const view: LocalView = {
  digest: 'digest', limited: false, issues: [], visible_meeting_ids: ['m', 'past'],
  quotes: [
    { key: 'p', kind: 'passage', meeting_id: 'm', title: '內部', number: 41, revision: null, text: '尚未表決。' },
    { key: 'n', kind: 'note', meeting_id: 'm', title: '內部', number: null, revision: null, text: '已通過？' },
    { key: 'h', kind: 'minutes', meeting_id: 'past', title: '上週', number: null, revision: 2, text: '兩店試辦。' },
  ],
}
const preview = { token: 'once', subscription: 'expected', sources: [view.quotes[0]] }
const reply = { answer: '沒有表決。', question: '另有決議嗎？', suggestion: '提案待議。', citations: ['p'] }
const props = { scope, view, id: 'm', en: false }
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }))
const send = () => click('送出 1 段')
const body = (options?: RequestInit) => JSON.parse(String(options?.body))

function open() {
  const add = vi.fn().mockResolvedValue(undefined)
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: add } })
  const page = render(<LocalReviewAI {...props}/>)
  click('請 AI 比對')
  fireEvent.click(screen.getByRole('checkbox', { name: /尚未表決/ }))
  return { ...page, add }
}

afterEach(() => { vi.restoreAllMocks(); Object.assign(identity, { model: 'test', accountId: 'mock' }) })

test('formatted answers and suggestions keep citations, recheck before code copy and preserve raw answers', async () => {
  const formatted = { ...reply, answer: '**試辦**\n\n```\nfirst()\n```', suggestion: '*待議*' }
  const request = vi.spyOn(api, 'request').mockResolvedValueOnce(preview).mockResolvedValueOnce(formatted)
    .mockRejectedValueOnce(new api.ApiError(409, 'preview_changed')).mockResolvedValue(null)
  const { add } = open()
  send()
  expect((await screen.findByText('試辦')).tagName).toBe('STRONG')
  expect(screen.getByText('待議').tagName).toBe('EM')
  fireEvent.click(screen.getByText(/查看引文/))
  expect(screen.getByRole('log').querySelector('blockquote')).toHaveTextContent('尚未表決。')
  click('複製程式碼')
  await screen.findByRole('alert')
  expect(add).not.toHaveBeenCalled()
  click('複製程式碼')
  await waitFor(() => expect(add).toHaveBeenCalledWith('first()'))
  expect(body(request.mock.calls[3][1]).result).toEqual(formatted)
  click('複製回答')
  await waitFor(() => expect(add).toHaveBeenLastCalledWith(formatted.answer))
})

test('IME does not send, follow-ups include the exact clarification and edit only while sources stay selected', async () => {
  const request = vi.spyOn(api, 'request').mockResolvedValueOnce(preview).mockResolvedValueOnce(reply)
    .mockResolvedValueOnce({ ...preview, token: 'twice' }).mockResolvedValueOnce({ ...reply, answer: '仍未定案。' })
  const { add } = open()
  const input = screen.getByRole('textbox')
  fireEvent.compositionStart(input)
  fireEvent.keyDown(input, { key: 'Enter' })
  fireEvent.compositionEnd(input)
  fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 })
  fireEvent.keyDown(input, { key: 'Enter', shiftKey: true })
  expect(request).not.toHaveBeenCalled()
  fireEvent.keyDown(input, { key: 'Enter' })
  await screen.findByText(reply.answer)
  const first = body(request.mock.calls[0][1])
  expect(first).toMatchObject({ selected: ['p'], allow_notes: false, allow_past: false, history: [], reasoning:'xhigh' })
  expect(body(request.mock.calls[1][1])).toMatchObject({reasoning:'xhigh'})
  expect(JSON.stringify(first)).not.toMatch(/已通過|上週|兩店|內部/)
  fireEvent.change(input, { target: { value: '沒有，幫我改短。' } })
  send()
  await screen.findByText('仍未定案。')
  const follow = body(request.mock.calls[2][1])
  expect(follow.history).toEqual([{
    token: 'once', question: first.question, answer: reply.answer, clarification: reply.question, suggestion: reply.suggestion,
  }])
  fireEvent.click(screen.getByRole('checkbox', { name: /已通過/ }))
  expect(screen.queryByRole('log')).toBeNull()
  expect(add).not.toHaveBeenCalled()
})

test.each([
  { ...preview, sources: [{ ...view.quotes[0], text: '替換過的句子。' }] },
  { ...preview, sources: [view.quotes[0], view.quotes[1]] },
  { ...preview, subscription: 'someone else' },
])('prevent a send if the preview or account differs', async changed => {
  const request = vi.spyOn(api, 'request').mockResolvedValueOnce(changed)
  const { add } = open()
  send()
  await screen.findByRole('alert')
  expect(request).toHaveBeenCalledTimes(1)
  expect(add).not.toHaveBeenCalled()
})

test('stop a pending preview before the provider receives the question', async () => {
  let finish!: () => void
  const request = vi.spyOn(api, 'request').mockImplementationOnce(() =>
    new Promise<typeof preview>(resolve => { finish = () => resolve(preview) }))
  open()
  const input = screen.getByRole('textbox')
  fireEvent.change(input, { target: { value: '試辦範圍？' } })
  send()
  click('停止')
  await act(async () => finish())
  await waitFor(() => expect(input).toHaveValue('試辦範圍？'))
  expect(request).toHaveBeenCalledTimes(1)
  expect(request.mock.calls[0][1]?.signal?.aborted).toBe(true)
})

test.each(['meeting-tools', 'meeting-rail-panel'])('returns focus and scrolls only the %s when comparison fails', async owner => {
  let fail!: (reason: Error) => void
  vi.spyOn(api, 'request').mockImplementationOnce(() => new Promise((_, reject) => { fail = reject }))
  const { container } = open()
  container.className = owner
  container.style.overflowY = 'auto'
  const field = screen.getByRole('textbox')
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    if (this === container) return new DOMRect(800, 60, 400, 690)
    const top = 500 + (container.querySelector('[role="log"]') ? 300 : 0) - container.scrollTop
    return new DOMRect(810, this.matches('[role="log"]') ? top - 350 : top, 320, 44)
  })
  fireEvent.change(field, { target: { value: '試辦多久？' } })
  field.focus()
  send()
  expect(container.scrollTop).toBe(300)
  screen.getByRole('button', { name: '停止' }).focus()
  await act(async () => fail(new api.ApiError(502, 'invalid_draft')))
  expect(container.scrollTop).toBe(0)
  expect(field).toHaveFocus()
  expect(field).toHaveValue('試辦多久？')
})

test('comparison previews stay out of the draft and history, including after a failed send and retry', async () => {
  const request = vi.spyOn(api, 'request').mockResolvedValue(preview)
  let fail!: (reason: Error) => void
  let finish!: (turn: comparison.ComparisonTurn) => void
  const ask = vi.spyOn(comparison, 'askComparison')
    .mockImplementationOnce(() => new Promise((_, reject) => { fail = reject }))
    .mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  const { add } = open()
  const field = screen.getByRole('textbox')
  field.focus()
  fireEvent.change(field, { target: { value: '何時開始？' } })
  send()
  await waitFor(() => expect(ask).toHaveBeenCalledOnce())
  const first = ask.mock.calls[0][2]!
  act(() => first({ answer: '**未確認的試辦日期**' }))
  expect(screen.getByRole('status')).toHaveTextContent('尚未核對')
  expect(screen.getByText('未確認的試辦日期').closest('[aria-live="off"]')).toBeInTheDocument()
  expect(screen.queryByText(/查看引文|複製回答/)).toBeNull()
  await act(async () => fail(new api.ApiError(502, 'invalid_draft')))
  expect(screen.getByRole('alert')).toBeVisible()
  expect(screen.queryByRole('log')).toBeNull()
  expect(field).toHaveValue('何時開始？')
  send()
  await waitFor(() => expect(ask).toHaveBeenCalledTimes(2))
  const [sent, , update] = ask.mock.calls[1]
  expect(body(request.mock.calls[1][1]).history).toEqual([])
  act(() => { update!({ answer: '第二次的片段' }); first({ answer: '遲到的舊答' }) })
  expect(screen.queryByText('遲到的舊答')).toBeNull()
  expect(screen.getByText('第二次的片段')).toBeVisible()
  await act(async () => finish({ sent, reply }))
  expect(screen.queryByText('第二次的片段')).toBeNull()
  expect(screen.getByText(reply.answer)).toBeVisible()
  expect(field).toHaveFocus()
  expect(add).not.toHaveBeenCalled()
  click('複製回答')
  await waitFor(() => expect(add).toHaveBeenCalledWith(reply.answer))
  expect(body(request.mock.calls[2][1]).result).toEqual(reply)
})

test.each(['stop', 'source', 'close'])('discards a pending comparison on %s and ignores later output', async action => {
  vi.spyOn(api, 'request').mockResolvedValue(preview)
  let finish!: (turn: comparison.ComparisonTurn) => void
  const ask = vi.spyOn(comparison, 'askComparison').mockImplementationOnce(() => new Promise(done => { finish = done }))
  const { rerender, add } = open()
  fireEvent.change(screen.getByRole('textbox'), { target: { value: '試辦範圍？' } })
  send()
  await waitFor(() => expect(ask).toHaveBeenCalledOnce())
  const [sent, signal, update] = ask.mock.calls[0]
  act(() => update!({ answer: '第一段' }))
  expect(screen.getByText('第一段')).toBeVisible()
  if (action === 'stop') click('停止')
  if (action === 'source') rerender(<LocalReviewAI {...props} view={{ ...view, digest: 'new' }}/>)
  if (action === 'close') { click('關閉 AI 比對'); click('請 AI 比對') }
  expect(signal.aborted).toBe(true)
  await act(async () => { update!({ answer: '遲到片段' }); finish({ sent, reply }) })
  expect(screen.queryByRole('log')).toBeNull()
  if (action === 'source') expect(screen.getByRole('textbox')).toHaveValue('')
  if (action === 'stop') expect(screen.getByRole('textbox')).toHaveValue('試辦範圍？')
  expect(add).not.toHaveBeenCalled()
})

test.each(['reply', 'stop', 'failure'])('comparison keeps a separate IME draft on %s, never auto-sends', async outcome => {
  const apiCall = vi.spyOn(api, 'request').mockResolvedValue(preview)
  let complete!: () => void
  const ask = vi.spyOn(comparison, 'askComparison').mockImplementationOnce(sent => new Promise((resolve, reject) => {
    complete = () => outcome === 'failure' ? reject(new api.ApiError(502, 'invalid_draft')) : resolve({ sent, reply })
  }))
  open()
  const field = screen.getByRole('textbox')
  field.focus()
  fireEvent.change(field, { target: { value: '上一問' } })
  send()
  expect(field).not.toHaveAttribute('readonly')
  fireEvent.change(field, { target: { value: '下一問' } })
  fireEvent.keyDown(field, { key: 'Enter' })
  await waitFor(() => expect(ask).toHaveBeenCalledOnce())
  expect(screen.getByRole('log')).toHaveTextContent('上一問')
  expect(screen.getByRole('log')).not.toHaveTextContent('下一問')
  act(() => ask.mock.calls[0][2]!({ answer: '文字', checking: true }))
  expect(screen.getByRole('status')).toHaveTextContent('核對引文')
  fireEvent.compositionStart(field)
  if (outcome === 'stop') click('停止')
  await act(async () => complete())
  fireEvent.keyDown(field, { key: 'Enter' })
  fireEvent.compositionEnd(field)
  expect(field).toHaveValue('下一問')
  expect(field).toHaveFocus()
  if (outcome === 'reply') expect(screen.getByText(reply.answer)).toBeVisible()
  else {
    fireEvent.click(screen.getByRole('button', { name: /取回問題.*上一問/ }))
    expect(field).toHaveValue('上一問')
    fireEvent.click(screen.getByRole('button', { name: /取回問題.*下一問/ }))
    expect(field).toHaveValue('下一問')
  }
  expect(apiCall).toHaveBeenCalledOnce()
})

test('a comparison reopens with matching excerpts only, never carries questions or answers to a different case, range or version', async () => {
  const request = vi.spyOn(api, 'request').mockResolvedValueOnce(preview).mockResolvedValueOnce(reply)
  const { rerender } = open()
  send()
  await screen.findByText(reply.answer)
  fireEvent.change(screen.getByRole('textbox'), { target: { value: '接著問' } })
  click('關閉 AI 比對')
  click('請 AI 比對')
  const select = () => fireEvent.click(screen.getByRole('checkbox', { name: /尚未表決/ }))
  expect(screen.getByRole('checkbox', { name: /尚未表決/ })).not.toBeChecked()
  expect(screen.queryByRole('log')).toBeNull()
  select()
  expect(screen.getByText(reply.answer)).toBeVisible()
  expect(screen.getByRole('textbox')).toHaveValue('接著問')
  for (const change of [
    { scope: { ...scope, case_id: 'b' } }, { scope: { ...scope, last: 43 } },
    { view: { ...view, digest: 'other' } },
    { view: { ...view, quotes: view.quotes.map(q => q.kind === 'minutes' ? { ...q, revision: 3 } : q) } },
  ]) {
    rerender(<LocalReviewAI {...props} {...change}/>)
    select()
    expect(screen.queryByRole('log')).toBeNull()
    expect(screen.getByRole('textbox')).toHaveValue('')
  }
  expect(request).toHaveBeenCalledTimes(2)
})

test.each(['model', 'accountId'] as const)('different %s cannot read a comparison draft or turn even after checking the same text', async field => {
  vi.spyOn(api, 'request').mockResolvedValueOnce(preview).mockResolvedValueOnce(reply)
  const { rerender } = open()
  send()
  await screen.findByText(reply.answer)
  fireEvent.change(screen.getByRole('textbox'), { target: { value: '未送出的補充' } })
  identity[field] = 'different'
  rerender(<LocalReviewAI {...props}/>)
  const checkbox = screen.getByRole('checkbox', { name: /尚未表決/ })
  expect(checkbox).not.toBeChecked()
  fireEvent.click(checkbox)
  expect(screen.queryByRole('log')).toBeNull()
  expect(screen.getByRole('textbox')).toHaveValue('')
})

test('a question written before the first selection stays in the field, changing selection isolates conversation and draft', async () => {
  vi.spyOn(api, 'request').mockResolvedValueOnce(preview).mockResolvedValueOnce(reply)
  render(<LocalReviewAI {...props}/>)
  click('請 AI 比對')
  const field = screen.getByRole('textbox')
  fireEvent.change(field, { target: { value: '我先寫問題' } })
  fireEvent.click(screen.getByRole('checkbox', { name: /尚未表決/ }))
  expect(field).toHaveValue('我先寫問題')
  send()
  await screen.findByText(reply.answer)
  fireEvent.change(field, { target: { value: '先追問' } })
  const second = screen.getByRole('checkbox', { name: /已通過/ })
  fireEvent.click(second)
  expect(screen.queryByRole('log')).toBeNull()
  expect(field).toHaveValue('')
  fireEvent.click(second)
  expect(screen.getByRole('log')).toHaveTextContent(reply.answer)
  expect(field).toHaveValue('先追問')
})
