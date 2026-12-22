import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import i18n from '../i18n'
import { WorkspaceIntake } from './WorkspaceIntake'
import type { WrittenRecordInput } from './writtenRecord'

beforeEach(async () => { await i18n.changeLanguage('en') })
afterEach(() => vi.unstubAllGlobals())

function start(recordCount = 0) {
  const onImported = vi.fn()
  const onComplete = vi.fn()
  const cache = new QueryClient()
  const view = (n: number) => <QueryClientProvider client={cache}>
    <WorkspaceIntake onImported={onImported} onComplete={onComplete} recordCount={n}/>
  </QueryClientProvider>
  const { rerender } = render(view(recordCount))
  return { onImported, onComplete, setCount: (n: number) => rerender(view(n)) }
}

function file(name: string, content: string) {
  const item = new File([content], name)
  Object.defineProperty(item, 'arrayBuffer', { value: async () => new TextEncoder().encode(content).buffer })
  return item
}

async function choose(files: File[], replace = false) {
  fireEvent.change(screen.getByLabelText(replace ? 'Replace file' : 'Choose files'), { target: { files } })
  await waitFor(() => expect(screen.getByRole('button', { name: replace ? 'Retry failed' : 'Add to search' })).toBeEnabled())
}

function archive(failFirst = false) {
  const sent: WrittenRecordInput[] = []
  vi.stubGlobal('fetch', vi.fn(async (path: string, init: RequestInit) => {
    if (path.endsWith('/imports/preview')) return Response.json({ digest: init.body, existing: null })
    const row: WrittenRecordInput = JSON.parse(init.body as string)
    sent.push(row)
    if (path !== '/api/v1/written-records' || init.method !== 'POST') return new Response(null, { status: 404 })
    if (failFirst && sent.length === 1) return new Response(null, { status: 503 })
    const index = sent.findIndex(item => JSON.stringify(item) === init.body)
    return Response.json({ id: String(index), title: row.title, existing: index < sent.length - 1 })
  }))
  return sent
}

test('choosing an existing record folds only the initially empty intake', () => {
  const { onComplete, onImported, setCount } = start()
  expect(onComplete).not.toHaveBeenCalled()
  setCount(1)
  expect(onComplete).toHaveBeenCalledOnce()
  setCount(81)
  expect(onComplete).toHaveBeenCalledOnce()
  expect(onImported).not.toHaveBeenCalled()
})

test('an existing record never folds pending pasted notes or a queued file', async () => {
  const { onComplete, setCount } = start()
  const paste = screen.getByLabelText('Paste a conversation')
  fireEvent.change(paste, { target: { value: 'Unsent note' } })
  setCount(1)
  expect(paste).toHaveValue('Unsent note')
  setCount(0)
  fireEvent.change(paste, { target: { value: '' } })
  await choose([file('queued.txt', 'Unsent passage')])
  setCount(1)
  expect(screen.getByText('Unsent passage')).toBeVisible()
  expect(onComplete).not.toHaveBeenCalled()
})

test('makes four valid records searchable, then replaces just the empty file', async () => {
  const sent = archive()
  const { onImported, onComplete } = start()
  await choose([
    file('a.txt', '採購：全店上線？\n窗口：只試兩店。'), file('b.md', '# Report\n\nNot approved.'),
    file('bad.txt', ' '), file('2025-03-10.txt', '延期。'), file('d.txt', '待確認。'),
  ])
  expect(sent).toHaveLength(0)
  fireEvent.click(screen.getByRole('button', { name: 'Add to search' }))
  expect(await screen.findByText(/4 ready to search/)).toBeVisible()
  expect(onComplete).not.toHaveBeenCalled()
  expect(onImported).toHaveBeenCalledWith([
    { id: '0', title: 'a' }, { id: '1', title: 'Report' }, { id: '2', title: '2025-03-10' }, { id: '3', title: 'd' },
  ])
  expect(sent[0].passages).toEqual([{ speaker: '採購', text: '全店上線？' }, { speaker: '窗口', text: '只試兩店。' }])
  expect(sent[1].passages[1]).toEqual({ text: 'Not approved.', locator: 'Report · L3' })
  expect(sent[2].meeting_date).toBe('2025-03-10')
  await choose([file('fixed.txt', '補送')], true)
  fireEvent.click(screen.getByRole('button', { name: 'Retry failed' }))
  await waitFor(() => expect(onImported).toHaveBeenLastCalledWith([{ id: '4', title: 'fixed' }]))
  expect(onComplete).toHaveBeenCalledTimes(1)
  expect(sent).toHaveLength(5)
})

test('keeps the pasted draft on network failure, never submits on IME Enter, and clears only after saving', async () => {
  await i18n.changeLanguage('zh-TW')
  const sent = archive(true)
  const { onImported } = start()
  const body = screen.getByLabelText('貼上紀錄')
  const value = '採購：可以全店上線嗎？\n窗口：只試兩店。'
  fireEvent.change(body, { target: { value } })
  fireEvent.keyDown(body, { key: 'Enter', isComposing: true })
  expect(sent).toHaveLength(0)
  fireEvent.click(screen.getByRole('button', { name: '加入並查找' }))
  const retry = await screen.findByRole('button', { name: '只重試失敗項目' })
  expect(onImported).not.toHaveBeenCalled()
  expect(body).toHaveValue(value)
  fireEvent.click(retry)
  await waitFor(() => expect(onImported).toHaveBeenCalledTimes(1))
  expect(sent[1]).toEqual(sent[0])
  expect(sent[1].passages[1]).toEqual({ speaker: '窗口', text: '只試兩店。' })
  expect(body).toHaveValue('')
})

test('lets the user distinguish same-name files before import and returns each reused ID once', async () => {
  const sent = archive()
  const { onImported } = start()
  const original = file('notes.txt', 'Original wording')
  await choose([original, file('notes.txt', 'Corrected wording'), original])
  expect(screen.getByText('Corrected wording')).toBeVisible()
  expect(screen.getByText(/Files with the same name/)).toBeVisible()
  fireEvent.change(screen.getAllByDisplayValue('notes')[1], { target: { value: 'Correction' } })
  fireEvent.click(screen.getByRole('button', { name: 'Add to search' }))
  await waitFor(() => expect(onImported).toHaveBeenCalledWith([{ id: '0', title: 'notes' }, { id: '1', title: 'Correction' }]))
  expect(sent[0]).toEqual(sent[2])
})

test('links a same-name revision only when chosen, including a retry after its predecessor fails', async () => {
  const sent = archive(true)
  const { onImported } = start()
  await choose([file('June.txt', 'Old note'), file('June.txt', 'Revised note')])
  const relation = screen.getByRole('combobox', { name: 'Revision of · June' })
  const predecessor = screen.getByRole('option', { name: /Old note/ }) as HTMLOptionElement
  fireEvent.change(relation, { target: { value: predecessor.value } })
  fireEvent.click(screen.getByRole('button', { name: 'Add to search' }))
  await screen.findByText(/2 failed/)
  expect(sent).toHaveLength(1)
  expect(onImported).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'Retry failed' }))
  await waitFor(() => expect(onImported).toHaveBeenCalledTimes(1))
  expect(sent).toHaveLength(3)
  expect(sent[2]).toMatchObject({ title: 'June', revision_of: '0' })
})

test('retries a single failed file without sending another failed file or an unrelated draft', async () => {
  const sent = archive(true)
  const { onImported } = start()
  await choose([file('schedule.txt', '集合時間 14:30。'), file('empty.md', '')])
  fireEvent.click(screen.getByRole('button', { name: 'Add to search' }))
  const retry = await screen.findByRole('button', { name: 'Retry file · schedule.txt' })
  const body = screen.getByLabelText('Paste a conversation')
  fireEvent.change(body, { target: { value: 'Separate draft' } })
  fireEvent.click(retry)
  await waitFor(() => expect(onImported).toHaveBeenCalledWith([{ id: '0', title: 'schedule' }]))
  expect(sent).toHaveLength(2)
  expect(sent[1].passages).toEqual([{ text: '集合時間 14:30。' }])
  expect(body).toHaveValue('Separate draft')
  expect(screen.getByDisplayValue('empty')).toBeVisible()
})

test('keeps a pasted draft and lets a mixed batch use completed items when speech is unavailable', async () => {
  const sent = archive()
  const { onImported, onComplete } = start()
  fireEvent.change(screen.getByLabelText('Paste a conversation'), { target: { value: 'Unsaved notes' } })
  await choose([file('ready.txt', '決議：延期'), file('talk.wav', 'test')])
  fireEvent.click(screen.getByRole('button', { name: 'Add to search' }))
  const useReady = await screen.findByRole('button', { name: 'Use completed records' })
  expect(screen.getByRole('button', { name: 'Retry 1 remaining' })).toBeEnabled()
  expect(sent).toMatchObject([{ title: 'ready', kind: 'minutes', passages: [{ text: '決議：延期' }] }])
  fireEvent.click(useReady)
  expect(onImported).toHaveBeenCalledWith([{ id: '0', title: 'ready' }])
  expect(onComplete).not.toHaveBeenCalled()
  expect(screen.getByLabelText('Paste a conversation')).toHaveValue('Unsaved notes')
})
