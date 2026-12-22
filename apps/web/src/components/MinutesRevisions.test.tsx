import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { StrictMode } from 'react'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { ApiError } from '../api'
import i18n from '../i18n'
import { MeetingOrganize } from './MeetingOrganize'
import { MinutesReview } from './MinutesReview'
import { RevisionCompare } from './RevisionCompare'
import { minutes, type SavedMinutes } from './meetingMinutes'

const sources = ['週五先試辦', '小林確認範圍', '小吳回報'].map((text, i) => ({ text, id: 'p' + i, number: i + 1 }))
const actions = [{ text: '小林確認', citations: ['p1'] }, { text: '小吳回報', citations: ['p2'] }]
const content = {
  summary: { text: '週五試辦', citations: ['p0'] },
  highlights: [], decisions: [], questions: [], actions,
}
const base: SavedMinutes = { revision: 1, first: 1, last: 3, total: 3, edited: false, content, stale: false, sources }
const latest: SavedMinutes = { ...base, revision: 2, content: {
  ...content, summary: { ...content.summary, text: '另一分頁已確認' }, actions: [actions[1]],
} }
const button = (name: string | RegExp) => screen.getByRole('button', { name })
const click = (name: string | RegExp) => fireEvent.click(button(name))
const change = (name: string, value: string) => fireEvent.change(screen.getByLabelText(name), { target: { value } })
const key = (element: Element, key: string, props = {}) =>
  fireEvent.keyDown(element, { ctrlKey: true, key, ...props })
const protectedPage = () => !window.dispatchEvent(new Event('beforeunload', { cancelable: true }))

async function open(initial = base) {
  const read = vi.spyOn(minutes, 'read').mockResolvedValueOnce(initial)
  const revise = vi.spyOn(minutes, 'revise').mockRejectedValue(new ApiError(409, 'minutes_conflict'))
  const view = render(<StrictMode><QueryClientProvider client={new QueryClient()}>
    <MeetingOrganize id="qa" title="測試會議" revision={initial.revision} total={3} archived={false}
      editing={false} write={vi.fn()} locate={vi.fn()} requested/>
  </QueryClientProvider></StrictMode>)
  await screen.findByRole('button', { name: '修改整理稿' })
  return { read, revise, ...view }
}

beforeEach(async () => { await i18n.changeLanguage('zh-TW') })
afterEach(() => vi.restoreAllMocks())

test('undo and redo across fields, removal and restoration respect native controls and IME', async () => {
  const { revise } = await open()
  click('修改整理稿')
  change('整理摘要', '本頁摘要')
  change('待辦 2', '小吳週五回報')
  click('移除待辦 1')
  const toolbar = button('完成編輯')
  expect(key(screen.getByLabelText('整理摘要'), 'z')).toBe(true)
  expect(key(toolbar, 'z', { isComposing: true })).toBe(true)
  expect(key(toolbar, 'z', { keyCode: 229 })).toBe(true)
  expect(button('復原待辦 1')).toBeEnabled()
  expect(key(toolbar, 'z')).toBe(false)
  expect(screen.getByLabelText('待辦 1')).toHaveValue('小林確認')
  expect(key(toolbar, 'z')).toBe(false)
  expect(screen.getByLabelText('待辦 2')).toHaveValue('小吳回報')
  expect(key(toolbar, 'y')).toBe(false)
  expect(screen.getByLabelText('待辦 2')).toHaveValue('小吳週五回報')
  expect(key(toolbar, 'Z', { shiftKey: true })).toBe(false)
  expect(button('復原待辦 1')).toBeEnabled()
  click(/^本次修改/)
  const changes = screen.getByRole('region', { name: '本次修改' })
  expect(changes).toHaveTextContent('移除')
  expect(changes).toHaveTextContent('小林確認')
  fireEvent.click(within(changes).getByRole('button', { name: '還原待辦 1' }))
  expect(screen.getByLabelText('待辦 1')).toHaveValue('小林確認')
  click('復原上一步')
  expect(button('復原待辦 1')).toBeEnabled()
  change('整理摘要', '改走另一版')
  expect(button('重做下一步')).toBeDisabled()
  fireEvent.click(within(changes).getByRole('button', { name: '檢查並儲存' }))
  expect(button('確認儲存新版')).toBeEnabled()
  expect(revise).not.toHaveBeenCalled()
})

test('compares both revisions and their citations without changing which revision is editable', async () => {
  const { read, revise } = await open(latest)
  read.mockResolvedValueOnce(base)
  await act(async () => { click('比較版本') })
  const comparison = screen.getByRole('region', { name: '版本差異' })
  expect(comparison).toHaveTextContent('第 1 版')
  expect(comparison).toHaveTextContent('第 2 版')
  expect(comparison).toHaveTextContent('全場共 3 段')
  expect(comparison).toHaveTextContent('移除')
  expect(comparison).toHaveTextContent('小林確認')
  expect(comparison).toHaveTextContent('第 2 段')
  expect(within(comparison).queryByRole('textbox')).toBeNull()
  expect(read).toHaveBeenLastCalledWith('qa', expect.any(AbortSignal), 1)
  expect(revise).not.toHaveBeenCalled()
  read.mockResolvedValueOnce(base)
  click('上一版')
  await screen.findByText(/已儲存 · 第 1 版/)
  expect(document.querySelector('[data-item=summary0] .mr-text')).toHaveTextContent('週五試辦')
  expect(screen.queryByRole('button', { name: '修改整理稿' })).toBeNull()
  expect(screen.queryByRole('region', { name: '版本差異' })).toBeNull()
})

test('a conflict retains local text and reapplies only selected unchanged targets to a new unsaved draft', async () => {
  const { read, revise } = await open()
  read.mockResolvedValueOnce(latest)
  click('修改整理稿')
  change('整理摘要', '本頁摘要')
  change('待辦 2', '小吳週五回報')
  click('儲存新版')
  click('確認儲存新版')
  await screen.findByRole('alert')
  expect(read).toHaveBeenCalledTimes(1)
  click('查看新版差異')
  const comparison = await screen.findByRole('region', { name: '新版差異' })
  expect(comparison).toHaveTextContent('本頁摘要')
  expect(comparison).toHaveTextContent('另一分頁已確認')
  expect(within(comparison).queryByRole('checkbox', { name: /整理摘要/ })).toBeNull()
  expect(button('套用到新版草稿')).toBeDisabled()
  fireEvent.click(within(comparison).getByRole('checkbox', { name: /待辦 2/ }))
  click('套用到新版草稿')
  expect(revise).toHaveBeenCalledTimes(1)
  expect(screen.getByLabelText('整理摘要')).toHaveValue('另一分頁已確認')
  expect(screen.getByLabelText('待辦 1')).toHaveValue('小吳週五回報')
  expect(screen.getByText('本頁摘要')).toBeInTheDocument()
  expect(protectedPage()).toBe(true)
  const merged = { ...latest.content, actions: [{ ...actions[1], text: '小吳週五回報' }] }
  revise.mockResolvedValueOnce({ ...latest, revision: 3, content: merged })
  click('儲存新版')
  click('確認儲存新版')
  await screen.findByText('已儲存 · 第 3 版')
  expect(revise).toHaveBeenLastCalledWith('qa', 2, merged, expect.any(AbortSignal))
  expect(protectedPage()).toBe(false)
})

test('aborting a comparison ignores late reads and leaves the original draft in place', async () => {
  const { read } = await open()
  let release!: (value: SavedMinutes) => void
  read.mockReturnValueOnce(new Promise(resolve => { release = resolve }))
  click('修改整理稿')
  change('待辦 2', '本頁修改')
  click('儲存新版')
  click('確認儲存新版')
  await screen.findByRole('alert')
  click('查看新版差異')
  await waitFor(() => expect(read).toHaveBeenCalledTimes(2))
  click('收合比較')
  expect(read.mock.calls[1][1].aborted).toBe(true)
  await act(async () => release(latest))
  expect(screen.getByLabelText('待辦 2')).toHaveValue('本頁修改')
  expect(screen.queryByRole('region', { name: '新版差異' })).toBeNull()
})

test('a failed comparison can retry without changing the editor and a changed source is never reapplied', async () => {
  const { read, revise } = await open()
  read.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ ...latest, stale: true, sources: [] })
  click('修改整理稿')
  change('待辦 2', '手稿仍保留')
  click('儲存新版')
  click('確認儲存新版')
  await screen.findByRole('alert')
  click('查看新版差異')
  await screen.findByText(/暫時無法讀取版本/)
  expect(screen.getByLabelText('待辦 2')).toHaveValue('手稿仍保留')
  click('重試')
  await screen.findByText(/無法安全重套/)
  expect(screen.queryByRole('button', { name: '套用到新版草稿' })).toBeNull()
  expect(revise).toHaveBeenCalledTimes(1)
  expect(button('儲存新版')).toBeDisabled()
})

test('retains a modified AI draft while collapsed and when the meeting becomes read-only', () => {
  const save = vi.fn()
  const props = {
    id: 'qa', pendingEdit: false, lock: vi.fn(), title: '測試會議',
    language: 'zh-TW' as const, scope: { ...base, revision: 0 }, content, locate: vi.fn(), save,
  }
  const view = render(<MinutesReview {...props} visible/>)
  click('編輯整理稿')
  change('整理摘要', '保存手改文字')
  expect(protectedPage()).toBe(true)
  view.rerender(<MinutesReview {...props} visible={false}/>)
  expect(protectedPage()).toBe(true)
  view.rerender(<MinutesReview {...props} visible readOnly/>)
  expect(screen.getByLabelText('整理摘要')).toHaveValue('保存手改文字')
  expect(screen.getByLabelText('整理摘要')).toHaveAttribute('readonly')
  expect(button('採用並儲存')).toBeDisabled()
  expect(button('移除待辦 1')).toBeDisabled()
  expect(button('複製整理結果')).toBeEnabled()
  expect(save).not.toHaveBeenCalled()
})

test('a newer revision invalidates checked edits until the user reads it and chooses again', async () => {
  const read = vi.spyOn(minutes, 'read').mockResolvedValueOnce(latest).mockResolvedValueOnce({ ...latest, revision: 3 })
  const rebase = vi.fn()
  const props = {
    id: 'qa', language: 'zh-TW' as const, base: { scope: base, content }, disabled: false,
    conflict: { local: { draft: content, omitted: new Set([actions[1]]) }, rebase },
  }
  const view = render(<RevisionCompare {...props} latestRevision={2}/>)
  click('查看新版差異')
  fireEvent.click(await screen.findByRole('checkbox', { name: /待辦 2/ }))
  expect(button('套用到新版草稿')).toBeEnabled()
  view.rerender(<RevisionCompare {...props} latestRevision={3}/>)
  expect(screen.queryByRole('button', { name: '套用到新版草稿' })).toBeNull()
  expect(screen.getByRole('alert')).toHaveTextContent('已有更新版本')
  click('重試')
  expect(await screen.findByRole('checkbox', { name: /待辦 2/ })).not.toBeChecked()
  expect(button('套用到新版草稿')).toBeDisabled()
  expect(read).toHaveBeenCalledTimes(2)
  expect(rebase).not.toHaveBeenCalled()
})

test('an invalid comparison can be reopened and corrected after clearing or choosing the current revision', async () => {
  const read = vi.spyOn(minutes,'read').mockResolvedValue({...latest, content:{...content,actions:[...actions].reverse()}})
  render(<RevisionCompare id="qa" language="zh-TW" latestRevision={3} disabled={false}
    base={{scope:{...base,revision:3},content}}/>)
  click('比較版本')
  await screen.findByText(/僅調整段落順序/)
  expect(screen.getByText(/新增 0 · 修改 0 · 移除 0/)).toBeVisible()
  for (const n of ['', '9', '3']) {
    change('比較版號',n)
    click('收合比較')
    click('比較版本')
    expect(screen.getByLabelText('比較版號')).toHaveAttribute('aria-invalid','true')
    expect(button('載入比較')).toBeDisabled()
  }
  expect(read).toHaveBeenCalledTimes(1)
  change('比較版號','2')
  click('載入比較')
  await screen.findByRole('region',{name:'版本差異'})
  expect(read).toHaveBeenCalledTimes(2)
})
