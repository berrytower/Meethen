import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { afterEach, expect, test, vi } from 'vitest'
import fixture from '../../qa/fixture.json'
import { api, ApiError } from '../api'
import i18n from '../i18n'
import { chapterDocument, chaptersApi, indexAccessNote, parseChapterTime, type ListeningChapter } from '../listeningChapters'
import { MeetingDetailPage } from '../pages/MeetingDetailPage'
import type { MeetingDetail } from '../types'

const original = { start_ms: 3125, title: 'First concern', note: 'Listen to the condition.', revision: 'original-revision' }
async function meetingPage(search = '?tab=transcript', retained = true) {
  await i18n.changeLanguage('en')
  const info: MeetingDetail = {
    ...structuredClone(fixture.meeting) as MeetingDetail, id: 'meeting-1', title: 'Planning',
    media_available: retained, media_filename: 'source.wav', media_deleted_at: retained ? null : '2026-12-10T00:00:00Z',
  }
  vi.spyOn(api, 'meeting').mockResolvedValue(info)
  vi.spyOn(api, 'transcript').mockResolvedValue([])
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(<QueryClientProvider client={client}><MemoryRouter initialEntries={['/meetings/meeting-1' + search]}><Routes>
    <Route path="/meetings/:id" element={<MeetingDetailPage/>}/>
  </Routes></MemoryRouter></QueryClientProvider>)
}

function metadata(player: HTMLAudioElement) {
  Object.defineProperty(player, 'readyState', { configurable: true, value: 1 })
  Object.defineProperty(player, 'duration', { configurable: true, value: 60 })
  fireEvent.loadedMetadata(player)
}
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals() })

test('captures the instant of the click, orders the index, plays the chapter and exports exact links', async () => {
  let rows: ListeningChapter[] = [original]
  vi.spyOn(chaptersApi, 'list').mockImplementation(async () => [...rows])
  const save = vi.spyOn(chaptersApi, 'save').mockImplementation(async (_, draft) => {
    const stored = { start_ms: draft.start_ms, title: draft.title, note: draft.note, revision: 'new-revision' }
    rows = [...rows, stored].sort((a, b) => a.start_ms - b.start_ms)
    return stored
  })
  const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue()
  const { container } = await meetingPage()
  const mark = await screen.findByRole('button', { name: 'Mark this moment' })
  const audio = container.querySelector('audio')!
  expect(mark).toBeDisabled()
  metadata(audio)
  audio.currentTime = 1.875
  fireEvent.click(mark)
  expect(screen.getByLabelText('Chapter title')).toHaveFocus()
  audio.currentTime = 9.5
  fireEvent.change(screen.getByLabelText('Chapter title'), { target: { value: 'The premise' } })
  fireEvent.change(screen.getByLabelText('Listening note (optional)'), { target: { value: 'Check the target date.' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save chapter' }))
  await screen.findByText('Chapter saved.')
  expect(save).toHaveBeenCalledWith('meeting-1', { start_ms: 1875, title: 'The premise', note: 'Check the target date.', expected_revision: null })
  const index = within(screen.getByRole('region', { name: 'Listening index' }))
  const links = index.getAllByRole('link')
  expect(links.map(link => link.getAttribute('href'))).toEqual([
    '/meetings/meeting-1?tab=transcript&at=1875', '/meetings/meeting-1?tab=transcript&at=3125',
  ])
  fireEvent.click(links[0])
  expect(play).toHaveBeenCalledTimes(1)
  expect(audio.currentTime).toBe(1.875)
  fireEvent.click(links[0])
  expect(play).toHaveBeenCalledTimes(2)
  fireEvent.click(index.getByRole('button', { name: 'Copy index' }))
  const copy = await index.findByRole('textbox', { name: 'Listening index with recording links' }) as HTMLTextAreaElement
  expect(copy.value).toContain('1. 00:01.875  The premise\nCheck the target date.')
  expect(copy.value).toContain(window.location.origin + '/meetings/meeting-1?tab=transcript&at=3125')
  expect(copy.value.indexOf('The premise')).toBeLessThan(copy.value.indexOf('First concern'))
  expect(index.getByRole('button', { name: 'Download HTML index' })).toBeEnabled()
})

test('shared position waits for metadata, then seeks once and preserves the position if autoplay is blocked', async () => {
  vi.spyOn(chaptersApi, 'list').mockResolvedValue([original])
  const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockRejectedValue(new Error('Autoplay requires interaction'))
  const { container } = await meetingPage('?tab=transcript&at=3125')
  await screen.findByRole('link', { name: /Play from 00:03.125/ })
  expect(play).not.toHaveBeenCalled()
  const audio = container.querySelector('audio')!
  metadata(audio)
  expect(await screen.findByText('Ready at this position. Press play to listen.')).toBeVisible()
  expect(audio.currentTime).toBe(3.125)
  fireEvent.loadedMetadata(audio)
  expect(play).toHaveBeenCalledTimes(1)
  await act(() => i18n.changeLanguage('zh-TW').then(() => undefined))
  expect(screen.getByRole('button', { name: '從 00:03.125 播放' })).toBeVisible()
  fireEvent.emptied(audio)
  audio.currentTime = 0
  metadata(audio)
  await waitFor(() => expect(audio.currentTime).toBe(3.125))
  expect(play).toHaveBeenCalledTimes(2)
})

test('removed recording keeps the chapter notes and does not offer playback or new marks', async () => {
  vi.spyOn(chaptersApi, 'list').mockResolvedValue([original])
  const { container } = await meetingPage('?tab=transcript&at=3125', false)
  expect(await screen.findByText('Listen to the condition.')).toBeVisible()
  expect(container.querySelector('audio')).toBeNull()
  expect(screen.queryByRole('link', { name: /Play from/ })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Mark this moment' })).toBeNull()
  expect(screen.getByText('The original recording is unavailable.')).toBeVisible()
})

test('a recording removed by another listener leaves the unsaved draft available to copy', async () => {
  vi.spyOn(chaptersApi, 'list').mockResolvedValue([])
  vi.spyOn(chaptersApi, 'save').mockRejectedValue(new ApiError(409, 'recording_unavailable'))
  const { container } = await meetingPage()
  const mark = await screen.findByRole('button', { name: 'Mark this moment' })
  const audio = container.querySelector('audio')!
  metadata(audio)
  fireEvent.click(mark)
  fireEvent.change(screen.getByLabelText('Chapter title'), { target: { value: 'Keep my observation' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save chapter' }))
  await screen.findByText('The recording is unavailable. You can copy your text from the fields.')
  expect(screen.getByLabelText('Chapter title')).toHaveValue('Keep my observation')
  expect(screen.getByRole('button', { name: 'Save chapter' })).toBeDisabled()
})

test('conflicting edits preserve the local text and require review before saving the latest revision', async () => {
  const latest = { ...original, title: 'From another listener', revision: 'changed-revision' }
  vi.spyOn(chaptersApi, 'list').mockResolvedValueOnce([original]).mockResolvedValue([latest])
  const save = vi.spyOn(chaptersApi, 'save').mockRejectedValueOnce(new ApiError(409, 'chapter_changed')).mockResolvedValueOnce(latest)
  await meetingPage()
  fireEvent.click(await screen.findByRole('button', { name: 'Listening index' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Edit · First concern' }))
  fireEvent.change(screen.getByLabelText('Chapter title'), { target: { value: 'My question' } })
  const submit = screen.getByRole('button', { name: 'Save chapter' })
  fireEvent.click(submit)
  expect(await screen.findByText('From another listener')).toBeVisible()
  expect(submit).toBeDisabled()
  expect(screen.getByLabelText('Chapter title')).toHaveValue('My question')
  fireEvent.click(screen.getByRole('button', { name: 'Edit against latest version' }))
  fireEvent.click(submit)
  await waitFor(() => expect(save).toHaveBeenLastCalledWith('meeting-1', {
    title: 'My question', note: original.note, start_ms: 3125, expected_revision: latest.revision,
  }))
})

test('the shareable HTML is readable offline and escapes listener text and source credit', () => {
  const html = chapterDocument({ title: '<Meeting & guest>', meeting: 'source', hasMedia: true, attribution: '<Original author>', sourceUrl: 'javascript:void(0)' },
    [{ ...original, title: '<em>Uncertain</em>', note: 'Question & answer\nNew line' }], 'https://office.example', 'en')
  const page = new DOMParser().parseFromString(html, 'text/html')
  expect(page.querySelector('h1')?.textContent).toBe('<Meeting & guest>')
  expect(page.querySelector('a')?.getAttribute('href')).toBe('https://office.example/meetings/source?tab=transcript&at=3125')
  expect(page.querySelector('li p')?.textContent).toBe('Question & answer\nNew line')
  expect(page.querySelector('em')).toBeNull()
  expect(page.querySelectorAll('a')).toHaveLength(1)
  expect(page.body.textContent).toContain('<Original author>')
  expect(page.body.textContent).toContain('Recipients need access to this Meethen')
  expect(indexAccessNote(true, 'http://[::1]:8000', 'zh')).toContain('執行這個 Meethen 的電腦')
  expect(indexAccessNote(false, 'https://office.example', 'en')).toContain('recording is unavailable')
  expect(['0', '1875', '', '-2', 'foo', '9999999999'].map(parseChapterTime)).toEqual([0, 1875, null, null, null, null])
})
