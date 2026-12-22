import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import fixture from '../../qa/fixture.json'
import i18n from '../i18n'
import type { MeetingDetail } from '../types'
import { MeetingExport } from './MeetingExport'
import { minutes, minutesMarkdown, type SavedMinutes } from './meetingMinutes'

const saved: SavedMinutes = {
  first: 41, last: 42, total: 99, revision: 2, stale: false, edited: true,
  sources: [{ id: 'a', number: 41, text: '不附帶的逐字內容' }, { id: 'b', number: 42, text: '原稿第二句' }],
  content: {
    summary: { text: '僅試辦兩店。', citations: ['a', 'b'] },
    highlights: [], decisions: [], actions: [{ text: '週五回覆。', citations: ['b'] }], questions: [],
  },
}
const meeting = {
  ...fixture.meeting, title: '北區/試辦', id: 'north', summary: null, action_items: [], decisions: [],
  written_record: { attribution: '授權資料', source_url: null, kind: 'transcript', meeting_date: null, imported_at: '' },
} as MeetingDetail
const files: Blob[] = []
const names: string[] = []
const primary = () => screen.getByRole('button', { name: '匯出會議紀錄 Markdown' })
const text = (file: Blob) => new Promise<string>(resolve => {
  const reader = new FileReader()
  reader.onload = () => resolve(String(reader.result))
  reader.readAsText(file)
})
function menu(revision: number, item = meeting) {
  return <details open><summary>更多操作</summary>
    <MeetingExport key={item.id + revision} item={item} revision={revision} pending={false}/>
  </details>
}

beforeEach(async () => {
  await i18n.changeLanguage('zh-TW')
  files.length = names.length = 0
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL(file: Blob) { files.push(file); return 'blob:minutes' }
    static revokeObjectURL() {}
  })
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
    names.push(this.download)
  })
})
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals() })

test('exports complete saved minutes with revision, credit and citations even when notes are empty', async () => {
  const read = vi.spyOn(minutes, 'read').mockResolvedValue(saved)
  render(menu(2))
  expect(primary()).toHaveAccessibleDescription('已存整理稿第 2 版 · 全部章節')
  fireEvent.click(primary())
  await waitFor(() => expect(names).toEqual(['北區-試辦-minutes-v2.md']))
  expect(read).toHaveBeenCalledWith('north', expect.any(AbortSignal), 2)
  const md = await text(files[0])
  for (const line of ['# 北區/試辦', '第 2 版', '第 41–42 段，共 99 段', '授權資料', 'AI 起草，經人工修改。',
    '## 整理摘要', '僅試辦兩店。 [第 41, 42 段]', '## 待辦', '- 週五回覆。 [第 42 段]']) expect(md).toContain(line)
  for (const absent of ['## 決議', '## 重點', '## 待釐清', '使用者筆記', '不附帶的逐字內容']) expect(md).not.toContain(absent)
  expect(screen.getByText('更多操作')).toHaveFocus()
})

test('stale versions retain saved text but never reconstruct citations from newer sources', () => {
  const md = minutesMarkdown('Review', { ...saved, stale: true }, 'en', [])
  expect(md).toContain('Saved minutes · Revision 2')
  expect(md).toContain('Passages 41–42 of 99')
  expect(md).toContain('Previous citations are unavailable.')
  expect(md).toContain('僅試辦兩店。')
  expect(md).not.toContain('[passage ')
})

test('disables an empty template and still exports a standalone note without invented sections', async () => {
  const read = vi.spyOn(minutes, 'read')
  const ui = render(menu(0))
  expect(primary()).toBeDisabled()
  expect(primary()).toHaveAccessibleDescription('請先儲存整理稿或筆記。')
  fireEvent.click(primary())
  expect(files).toHaveLength(0)
  ui.rerender(menu(0, { ...meeting, summary: '手寫筆記' }))
  fireEvent.click(primary())
  expect(read).not.toHaveBeenCalled()
  expect(names).toEqual(['北區-試辦-notes.md'])
  const md = await text(files[0])
  expect(md).toContain('使用者筆記')
  expect(md).toContain('手寫筆記')
  expect(md).not.toContain('## 待辦')
  expect(md).not.toContain('## 結論')
})

test('never silently substitutes private notes for a missing, wrong or failed revision and allows retry', async () => {
  const read = vi.spyOn(minutes, 'read').mockRejectedValueOnce(new Error('Read failed'))
    .mockResolvedValueOnce(null).mockResolvedValueOnce({ ...saved, revision: 3 })
    .mockResolvedValueOnce({ ...saved, sources: [] }).mockResolvedValueOnce(saved)
  render(menu(2, { ...meeting, summary: '不與整理稿一起交付' }))
  primary().focus()
  for (let n = 1; n <= 4; n++) {
    fireEvent.click(primary())
    await screen.findByRole('alert')
    expect(primary()).toHaveFocus()
    expect(read).toHaveBeenCalledTimes(n)
    expect(files).toHaveLength(0)
  }
  fireEvent.click(primary())
  await waitFor(() => expect(files).toHaveLength(1))
  expect(await text(files[0])).not.toContain('不與整理稿一起交付')
})

test.each(['close', 'navigate'])('ignores a late response after %s and prevents duplicate downloads', async action => {
  let release!: (value: SavedMinutes) => void
  const read = vi.spyOn(minutes, 'read').mockImplementation(() => new Promise(resolve => { release = resolve }))
  const ui = render(menu(2))
  primary().focus()
  fireEvent.click(primary())
  expect(primary()).toHaveFocus()
  expect(primary()).toHaveAttribute('aria-busy', 'true')
  fireEvent.click(primary())
  expect(read).toHaveBeenCalledTimes(1)
  if (action === 'close') fireEvent.click(screen.getByText('更多操作'))
  else ui.rerender(menu(2, { ...meeting, id: 'south' }))
  await waitFor(() => expect(read.mock.calls[0][1].aborted).toBe(true))
  await act(async () => { release(saved) })
  expect(files).toHaveLength(0)
})
