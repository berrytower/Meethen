import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import { afterEach, expect, test, vi } from 'vitest'
import fixture from '../../qa/fixture.json'
import { api, ApiError } from '../api'
import i18n from '../i18n'
import type { MeetingDetail, TranscriptSegment, TranscriptWindow } from '../types'
import { MeetingDetailPage } from './MeetingDetailPage'

afterEach(() => vi.restoreAllMocks())

function CurrentUrl() {
  const location = useLocation()
  return <output aria-label="Current URL">{location.pathname + location.search}</output>
}

async function openRecording(media = true, captions = false) {
  await i18n.changeLanguage('zh-TW')
  vi.spyOn(api, 'meeting').mockResolvedValue({ ...structuredClone(fixture.meeting) as MeetingDetail,
    caption_record: captions ? { filename: 'test.vtt', attribution: null, source_url: null, meeting_date: null } : null,
    media_available: media, transcript_available: true })
  vi.spyOn(api, 'transcript').mockResolvedValue(structuredClone(fixture.transcript))
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const url = '/meetings/qa-ready?tab=transcript&q=會議'
  const { container } = render(<QueryClientProvider client={client}><MemoryRouter initialEntries={[url]}><CurrentUrl/>
    <Routes><Route path="/meetings/:id" element={<MeetingDetailPage/>}/></Routes>
  </MemoryRouter></QueryClientProvider>)
  const second = await screen.findByText(fixture.transcript[1].text)
  const third = screen.getByText(fixture.transcript[2].text)
  const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined)
  const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
  return { second, third, player: container.querySelector('audio')!, url, client, play, pause }
}

test('plays and pauses inline, preserves filtered results and follows the player stopping', async () => {
  const { second, third, player, url, client, play, pause } = await openRecording()
  fireEvent.click(second, { detail: 1 })
  await waitFor(() => expect(play).toHaveBeenCalledTimes(1))
  expect(player.currentTime).toBe(15)
  fireEvent.click(screen.getByRole('button', { name: '暫停回聽 00:15' }))
  expect(pause).toHaveBeenCalledTimes(1)
  fireEvent.pause(player)
  fireEvent.click(screen.getByRole('button', { name: '從 00:15 開始聽' }))
  fireEvent.click(third)
  await waitFor(() => expect(player.currentTime).toBe(45))
  expect(play).toHaveBeenCalledTimes(3)
  fireEvent.ended(player)
  expect(screen.getByRole('button', { name: '從 00:45 開始聽' })).toBeVisible()
  expect(screen.getByLabelText('Current URL').textContent).toBe(url)
  expect(screen.getByLabelText(i18n.t('meeting.searchTranscript'))).toHaveValue('會議')
  client.clear()
})

test('preserves caption ranges, recovers after a failed play and resets after an external seek', async () => {
  const { player, client, play } = await openRecording(true, true)
  const start = () => screen.getByRole('button', { name: '從 00:15 開始聽' })
  expect(start()).toHaveTextContent('00:15–00:30')
  play.mockRejectedValueOnce(new DOMException('Playback unavailable', 'NotAllowedError'))
  fireEvent.click(start())
  expect(await screen.findByText(i18n.t('captions.playError'))).toBeVisible()
  fireEvent.click(start())
  expect(player.currentTime).toBe(15)
  fireEvent.seeking(player)
  expect(screen.getByRole('button', { name: '暫停回聽 00:15' })).toBeVisible()
  player.currentTime = 50
  fireEvent.seeking(player)
  expect(start()).toBeVisible()
  client.clear()
})

test('keeps a cross-passage selection, plays only on demand from its first passage and retains the other tools', async () => {
  const { second, third, player, client, play, pause } = await openRecording()
  const range = document.createRange()
  range.setStart(second.firstChild!, 3)
  range.setEnd(third.firstChild!, 4)
  Object.defineProperty(range, 'getBoundingClientRect', { value: () => new DOMRect() })
  const selection = window.getSelection()!
  selection.removeAllRanges()
  selection.addRange(range)
  const selected = selection.toString()
  fireEvent.mouseUp(third)
  fireEvent.click(third)
  expect(play).not.toHaveBeenCalled()
  const tools = within(screen.getByRole('group', { name: '選取文字工具' }))
  fireEvent.click(tools.getByRole('button', { name: '回聽' }))
  expect(play).toHaveBeenCalledTimes(1)
  expect(player.currentTime).toBe(15)
  fireEvent.click(tools.getByRole('button', { name: '暫停' }))
  expect(pause).toHaveBeenCalledTimes(1)
  expect(selection.toString()).toBe(selected)
  fireEvent.click(tools.getByRole('button', { name: '加入筆記' }))
  expect(screen.getByRole('textbox', { name: '會議摘要' })).toHaveValue(
    fixture.meeting.summary + '\n\n' + fixture.transcript[1].text.slice(3) + '\n' + fixture.transcript[2].text.slice(0, 4))
  selection.removeAllRanges()
  client.clear()
})

test('leaves double clicks and Shift selection alone, and removes playback controls on media error', async () => {
  const { second, player, play, client } = await openRecording()
  vi.useFakeTimers()
  try {
    fireEvent.click(second, { detail: 1 })
    fireEvent.pointerDown(second)
    fireEvent.click(second, { detail: 2 })
    vi.advanceTimersByTime(500)
    fireEvent.click(second, { shiftKey: true })
    vi.advanceTimersByTime(500)
    fireEvent.error(player)
    fireEvent.click(second)
    vi.advanceTimersByTime(500)
    expect(play).not.toHaveBeenCalled()
    expect(screen.getByText('00:15').closest('button')).toBeNull()
  } finally { vi.useRealTimers(); client.clear() }
})

test('shows read-only timestamps for recordings without media', async () => {
  const { second, player, client, play } = await openRecording(false)
  expect(player).toBeNull()
  expect(screen.getByText('00:15').closest('button')).toBeNull()
  fireEvent.click(second)
  expect(play).not.toHaveBeenCalled()
  client.clear()
})

test('keeps a personal edit on a second-tab conflict, requires review and retries against exactly the reviewed text', async () => {
  await i18n.changeLanguage('zh-TW')
  const meeting: MeetingDetail = {
    ...structuredClone(fixture.meeting) as MeetingDetail, id: 'only-notes', status: 'failed',
    transcript_available: true, transcript_count: 0, summary: '第一版筆記', decisions: [], action_items: [],
  }
  vi.spyOn(api, 'meeting').mockImplementation(async () => ({ ...meeting }))
  const patch = vi.spyOn(api, 'patchMeeting').mockImplementationOnce(async () => {
    meeting.summary = '另一個分頁儲存的筆記'
    throw new ApiError(409, 'summary_conflict')
  }).mockImplementationOnce(async (_id, body) => {
    meeting.summary = body.summary!
    return { ...meeting }
  })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(<QueryClientProvider client={client}><MemoryRouter initialEntries={['/meetings/only-notes?tab=notes']}>
    <Routes><Route path="/meetings/:id" element={<MeetingDetailPage/>}/></Routes>
  </MemoryRouter></QueryClientProvider>)
  await screen.findByText('第一版筆記')
  expect(screen.queryByText('整理會議紀錄')).toBeNull()
  expect(screen.queryByText('AI 整理')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: '修改筆記' }))
  const editor = screen.getByLabelText('會議摘要')
  fireEvent.change(editor, { target: { value: '本頁修改' } })
  expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(false)
  vi.spyOn(window, 'confirm').mockReturnValue(false)
  fireEvent.keyDown(editor, { key: 'Escape' })
  expect(editor).toHaveValue('本頁修改')
  const save = screen.getByRole('button', { name: '儲存修改' })
  fireEvent.click(save)
  await screen.findByText('另一個分頁儲存的筆記')
  expect(editor).toHaveValue('本頁修改')
  expect(save).toBeDisabled()
  expect(patch).toHaveBeenCalledWith('only-notes', { expected_summary: '第一版筆記', summary: '本頁修改' }, undefined)
  fireEvent.click(screen.getByRole('button', { name: '已核對最新筆記，繼續編輯' }))
  expect(editor).toHaveFocus()
  fireEvent.click(save)
  await waitFor(() => expect(editor).not.toBeInTheDocument())
  expect(patch).toHaveBeenLastCalledWith('only-notes', { expected_summary: '另一個分頁儲存的筆記', summary: '本頁修改' }, undefined)
  expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(true)
  client.clear()
})

test('loads one server window, ignores a late page, and restores the search from its URL', async () => {
  await i18n.changeLanguage('en')
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() })
  vi.spyOn(api, 'meeting').mockResolvedValue({ ...structuredClone(fixture.meeting) as MeetingDetail,
    id: 'large', transcript_available: true, transcript_count: 95, media_available: false, media_filename: null })
  const full = vi.spyOn(api, 'transcript')
  const rows: TranscriptSegment[] = Array.from({ length: 95 }, (_, i) => ({
    id: 'large-' + i, sequence: i, text: 'Passage ' + i, start_ms: null, end_ms: null, locator: '§ ' + (i + 1),
    speaker: null, avg_logprob: null, overlap: false,
  }))
  let resolveSecond: (() => void) | undefined
  const fetchWindow = vi.spyOn(api, 'transcriptWindow').mockImplementation(async (_id, requested, query, focus) => {
    const matches = rows.filter(r => r.text.includes(query))
    const i = matches.findIndex(r => r.id === focus)
    const page = i >= 0 ? Math.floor(i / 40) + 1 : requested
    const result: TranscriptWindow = { total: matches.length, page, anchors: matches.filter((_, n) => n % 40 === 0).map(row => row.locator!), rows: matches.slice((page-1)*40, page*40) }
    if (page === 2) await new Promise<void>(resolve => { resolveSecond = resolve })
    return result
  })
  const mount = (url: string) => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const view = render(<QueryClientProvider client={client}><MemoryRouter initialEntries={[url]}><CurrentUrl/><Routes>
      <Route path="/meetings/:id" element={<MeetingDetailPage/>}/>
    </Routes></MemoryRouter></QueryClientProvider>)
    return { ...view, client }
  }
  const first = mount('/meetings/large?tab=transcript&segment=large-90')
  await waitFor(() => expect(document.activeElement?.id).toBe('transcript-large-90'))
  expect(fetchWindow).toHaveBeenCalledTimes(1)
  expect(first.container.querySelector('audio')).toBeNull()
  const nav = () => within(screen.getByRole('navigation', { name: 'Continue reading passages' }))
  fireEvent.change(screen.getByRole('combobox', { name: i18n.t('written.rangeSelect') }), { target: { value: '0' } })
  await waitFor(() => expect(document.activeElement?.id).toBe('transcript-large-0'))
  fireEvent.click(nav().getByRole('button', { name: 'Next' }))
  await waitFor(() => expect(resolveSecond).toBeDefined())
  fireEvent.click(nav().getByRole('button', { name: 'Next' }))
  await waitFor(() => expect(document.activeElement?.id).toBe('transcript-large-80'))
  resolveSecond!()
  expect(screen.queryByText('Passage 40')).toBeNull()
  const calls = fetchWindow.mock.calls.length
  fireEvent.click(within(screen.getByText('Passage 81').closest('article')!).getByText('§ 82'))
  await waitFor(() => expect(document.activeElement?.id).toBe('transcript-large-81'))
  expect(fetchWindow).toHaveBeenCalledTimes(calls)
  fireEvent.change(screen.getByLabelText(i18n.t('meeting.searchTranscript')), { target: { value: 'Passage 94' } })
  await waitFor(() => expect(first.container.querySelectorAll('.wb-utterance')).toHaveLength(1))
  expect(screen.getByText('Passage 94')).toBeVisible()
  const savedUrl = screen.getByLabelText('Current URL').textContent!
  expect(savedUrl).toContain('q=Passage+94')
  first.unmount(); first.client.clear()
  const reopened = mount(savedUrl)
  expect(await screen.findByText('Passage 94')).toBeVisible()
  expect(screen.getByLabelText(i18n.t('meeting.searchTranscript'))).toHaveValue('Passage 94')
  expect(full).not.toHaveBeenCalled()
  reopened.client.clear()
})

test('opens the page containing a deep link and searches every passage while rendering at most forty', async () => {
  await i18n.changeLanguage('en')
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() })
  vi.spyOn(api, 'meeting').mockResolvedValue({
    ...(structuredClone(fixture.meeting) as MeetingDetail), id: 'long', status: 'ready', transcript_available: true,
  })
  const rows: TranscriptSegment[] = Array.from({ length: 95 }, (_, i) => ({
    id: 'cue-' + i, sequence: i, text: 'Passage ' + i, start_ms: i * 1500, end_ms: (i + 1) * 1500,
    speaker: null, avg_logprob: null, overlap: false,
  }))
  const transcript = vi.spyOn(api, 'transcript').mockResolvedValue(rows)
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const { container } = render(<QueryClientProvider client={client}>
    <MemoryRouter initialEntries={['/meetings/long?tab=transcript&segment=cue-90']}><Routes>
      <Route path="/meetings/:id" element={<MeetingDetailPage/>}/>
    </Routes></MemoryRouter>
  </QueryClientProvider>)
  await waitFor(() => expect(document.activeElement?.id).toBe('transcript-cue-90'))
  expect(container.querySelectorAll('.wb-utterance')).toHaveLength(15)
  const bottom = within(screen.getByRole('navigation', { name: 'Continue reading passages' }))
  expect(bottom.getByRole('button', { name: 'Next' })).toBeDisabled()
  fireEvent.click(bottom.getByRole('button', { name: 'Previous' }))
  await waitFor(() => expect(document.activeElement?.id).toBe('transcript-cue-40'))
  expect(container.querySelectorAll('.wb-utterance')).toHaveLength(40)
  fireEvent.change(screen.getByLabelText(i18n.t('meeting.searchTranscript')), { target: { value: 'Passage 94' } })
  expect(await screen.findByText('Passage 94')).toBeVisible()
  expect(container.querySelectorAll('.wb-utterance')).toHaveLength(1)
  fireEvent.click(screen.getByRole('button', { name: i18n.t('meeting.clearSearch') }))
  expect(await screen.findByText('Passage 0')).toBeVisible()
  expect(transcript).toHaveBeenCalledTimes(1)
  client.clear()
})

test('inline playback ends with the passage and releases the player for normal listening',async()=>{
  const {player,pause,client}=await openRecording(true,true)
  const play=screen.getByRole('button',{name:'從 00:15 開始聽'})
  fireEvent.click(play)
  player.currentTime=29.95
  fireEvent.timeUpdate(player)
  expect(pause).not.toHaveBeenCalled()
  player.currentTime=30
  fireEvent.timeUpdate(player)
  expect(pause).toHaveBeenCalledOnce()
  expect(screen.getByRole('button',{name:'從 00:15 開始聽'})).toBeVisible()
  player.currentTime=32
  fireEvent.timeUpdate(player)
  expect(pause).toHaveBeenCalledOnce()
  client.clear()
})
