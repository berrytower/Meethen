import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, renderHook, waitFor, within } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { api } from '../api'
import i18n from '../i18n'
import { readingPlace, setReadingPlace } from '../readingPlace'
import type { MeetingListItem } from '../types'
import { Layout } from './Layout'
import { useReadingPlace } from './useReadingPlace'
import { listTitle, meetingAction } from './meetingList'

let client: QueryClient

beforeEach(async () => {
  await i18n.changeLanguage('zh-TW')
  const disk = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => disk.get(key) ?? null, setItem: (key: string, value: string) => disk.set(key, value),
    removeItem: (key: string) => disk.delete(key),
  })
  vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }))
  client = new QueryClient()
})

afterEach(() => { client.clear(); vi.restoreAllMocks(); vi.unstubAllGlobals() })

async function recent(titles: string[]) {
  const rows: MeetingListItem[] = titles.map((title, n) => ({
    title, id: 'entry-' + n, status: 'ready', language: 'en', speaker_mode: 'written', duration_ms: null,
    created_at: '2026-12-12T00:00:00Z', updated_at: '2026-12-12T00:00:00Z', summary: null,
  }))
  vi.spyOn(api, 'meetings').mockResolvedValue(rows)
  const { container } = render(<QueryClientProvider client={client}><MemoryRouter initialEntries={['/meetings/entry-1']}>
    <Layout/>
  </MemoryRouter></QueryClientProvider>)
  await waitFor(() => expect(container.querySelectorAll('.wb-sidebar .wb-recent-row')).toHaveLength(Math.min(3, titles.length)))
  return Array.from(container.querySelectorAll<HTMLElement>('.wb-recent'))
}

test('shows a single series in both navigation surfaces while keeping the historical dates, targets and original labels', async () => {
  const name = 'Node.js Diagnostics WorkGroup Meeting'
  const dates = ['2025-05-29', '2025-05-08', '2024-06-27']
  const titles = [name + ' ' + dates[0], name + ' ' + dates[1], 'Node.js  Diagnostics WorkGroup Meeting ' + dates[2], name + ' 2024-05-28']
  const panels = await recent(titles)
  expect(panels).toHaveLength(2)
  for (const panel of panels) {
    expect(within(panel).getAllByText(name)).toHaveLength(1)
    expect([...panel.querySelectorAll('time')].map(node => node.dateTime)).toEqual(dates)
    const links = panel.querySelectorAll('a')
    const buttons = panel.querySelectorAll('button')
    expect(links).toHaveLength(3)
    expect(buttons).toHaveLength(3)
    dates.forEach((date, i) => {
      expect(links[i]).toHaveTextContent(date)
      expect(links[i]).toHaveAttribute('aria-label', titles[i])
      expect(links[i]).toHaveAttribute('title', titles[i])
      expect(links[i]).toHaveAttribute('href', '/meetings/entry-' + i)
      expect(buttons[i]).toHaveAttribute('aria-label', i18n.t('workspace.deleteNamedMeeting', { title: titles[i] }))
    })
    expect(links[1]).toHaveAttribute('aria-current', 'page')
  }
})

test.each([
  ['同案交接 2025-05-20', '同案 交接 2025-05-19', '同案交接 2024-05-15'],
  ['供應商例會 2025-02-28', '供應商例會 2025-02-29', '供應商例會'],
  ['Notes 2025-05-20', 'NOTES 2025-05-19', 'Notes 2025-05-20 (revised)'],
  ['會議 2025-05-20', '會議 2025-05-20', '會議 5/21'],
])('keeps different, separated and uncertain titles apart for %s', async (...titles) => {
  const [panel] = await recent(titles)
  expect(panel.querySelector('.wb-recent-series')).toBeNull()
  expect([...panel.querySelectorAll('a')].map(a => a.title)).toEqual(titles)
  expect(panel.textContent).not.toContain('2026-12-12')
})

test('only hides the ISO title suffix when the list already shows that exact local date', () => {
  const title = 'Release review 2026-05-03'
  expect(listTitle({ title, created_at: '2026-05-03T23:55:00' })).toBe('Release review')
  expect(listTitle({ title, created_at: '2026-05-04T00:05:00' })).toBe(title)
  expect(listTitle({ title, created_at: 'invalid' })).toBe(title)
  const ambiguous = 'Release review 2026-02-29'
  expect(listTitle({ title: ambiguous, created_at: '2026-03-01T01:30:00' })).toBe(ambiguous)
})

test('offers manual notes without AI and retains access to saved minutes, even in the archive', () => {
  const row: MeetingListItem = {
    title: 'Review', id: 'entry', status: 'ready', transcript_count: 5, language: 'en', speaker_mode: 'written',
    duration_ms: null, created_at: '2026-12-12T00:00:00Z', updated_at: '2026-12-12T00:00:00Z', summary: null,
  }
  expect(meetingAction(row, false)?.search).toBe('?tab=notes')
  expect(meetingAction({ ...row, status: 'failed' }, true)?.search).toBe('?tab=notes')
  expect(meetingAction({ ...row, transcript_count: 0 }, false)).toBeNull()
  expect(meetingAction({ ...row, status: 'archived' }, false)).toBeNull()
  expect(meetingAction({ ...row, status: 'archived', minutes_revision: 2 }, true)?.search).toBe('?tab=minutes')
})

test('recent navigation resumes each meeting independently in the desktop rail and the drawer', async () => {
  setReadingPlace({ meetingId: 'entry-0', kind: 'passage', segmentId: 's42', number: 42 })
  setReadingPlace({ meetingId: 'entry-1', kind: 'audio', ms: 9200 })
  const panels = await recent(['甲', '乙', '丙'])
  for (const panel of panels) {
    expect([...panel.querySelectorAll('a')].map(a => a.getAttribute('href'))).toEqual([
      '/meetings/entry-0?tab=transcript&segment=s42',
      '/meetings/entry-1?tab=transcript&at=9200',
      '/meetings/entry-2',
    ])
  }
})

test('a saved minutes position is specific to both the meeting and the revision', async () => {
  setReadingPlace({ meetingId: 'entry-0', kind: 'minutes', revision: 2, item: 'highlights4' })
  const rows: MeetingListItem[] = [{
    title: '甲', id: 'entry-0', status: 'ready', language: 'en', speaker_mode: 'written', duration_ms: null,
    created_at: '2026-12-12T00:00:00Z', updated_at: '2026-12-12T00:00:00Z', summary: null, minutes_revision: 2,
  }]
  vi.spyOn(api, 'meetings').mockResolvedValue(rows)
  const { container } = render(<QueryClientProvider client={client}><MemoryRouter><Layout/></MemoryRouter></QueryClientProvider>)
  const link = () => container.querySelector('.wb-sidebar .wb-recent a')
  await waitFor(() => expect(link()).toHaveAttribute('href', '/meetings/entry-0?tab=minutes&revision=2&item=highlights4'))
  client.setQueryData(['meetings'], [{ ...rows[0], minutes_revision: 3 }])
  await waitFor(() => expect(link()).toHaveAttribute('href', '/meetings/entry-0'))
})

test('captures a touch scroll before immediate navigation and ignores automatic citation jumps', () => {
  vi.stubGlobal('scrollY', 1200)
  const row = { id: 'p57', sequence: 56, text: '合成原文', start_ms: null, end_ms: null, speaker: null, avg_logprob: null, overlap: false }
  const view = render(<><article id="transcript-p57"/><button>離開</button></>)
  vi.spyOn(view.getByRole('article'), 'getBoundingClientRect').mockReturnValue(new DOMRect(0, innerHeight / 3, 600, 160))
  renderHook(() => useReadingPlace('one', 'entry', [row], { current: null }, false))
  fireEvent.scroll(window)
  fireEvent.click(view.getByRole('button'))
  expect(readingPlace('one')).toBeNull()
  fireEvent.touchMove(view.getByRole('article'))
  fireEvent.scroll(window)
  fireEvent.click(view.getByRole('button'))
  expect(readingPlace('one')).toMatchObject({ segmentId: 'p57', number: 57 })
})

test('reading mode preserves the mounted content, chosen navigation and keyboard rail width', async () => {
  vi.stubGlobal('innerWidth', 1366)
  vi.spyOn(api, 'meetings').mockResolvedValue([])
  const desk = () => render(<QueryClientProvider client={client}><MemoryRouter initialEntries={['/meetings/one']}>
    <Routes><Route element={<Layout/>}><Route path="/meetings/:id" element={
      <section className="meeting-organize" data-dock="true"><textarea defaultValue="未送出"/></section>
    }/></Route></Routes>
  </MemoryRouter></QueryClientProvider>)
  const view = desk()
  const sidebar = within(view.container.querySelector<HTMLElement>('.wb-sidebar')!)
  const editor = view.getByRole('textbox')
  const divider = view.getByRole('separator', { name: '調整右欄寬度' })
  expect(divider).toHaveAttribute('aria-orientation', 'vertical')
  const initial = Number(divider.getAttribute('aria-valuenow'))
  fireEvent.keyDown(divider, { key: 'ArrowLeft' })
  const chosen = Number(divider.getAttribute('aria-valuenow'))
  expect(chosen).toBeGreaterThan(initial)
  fireEvent.click(sidebar.getByRole('button', { name: '收合導覽' }))
  fireEvent.click(sidebar.getByRole('button', { name: '專注閱讀' }))
  expect(view.getByRole('textbox')).toBe(editor)
  expect(sidebar.getByRole('button', { name: '結束專注閱讀' })).toBeInTheDocument()
  fireEvent.keyDown(window, { key: 'Escape', isComposing: true })
  fireEvent.click(sidebar.getByRole('button', { name: '結束專注閱讀' }))
  expect(view.getByRole('textbox')).toBe(editor)
  expect(divider).toHaveAttribute('aria-valuenow', String(chosen))
  view.unmount()
  const reopened = desk()
  const restored = reopened.getByRole('separator', { name: '調整右欄寬度' })
  expect(restored).toHaveAttribute('aria-valuenow', String(chosen))
  expect(reopened.getByRole('button', { name: '展開導覽' })).toBeInTheDocument()
  fireEvent.keyDown(restored, { key: 'Home' })
  expect(restored.getAttribute('aria-valuenow')).toBe(restored.getAttribute('aria-valuemin'))
  fireEvent.keyDown(restored, { key: 'End' })
  expect(restored.getAttribute('aria-valuenow')).toBe(restored.getAttribute('aria-valuemax'))
  fireEvent.keyDown(restored, { key: 'Enter' })
  expect(restored).toHaveAttribute('aria-valuenow', String(initial))
})
