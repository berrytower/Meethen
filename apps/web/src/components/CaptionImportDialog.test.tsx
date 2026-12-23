import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, within } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import fixture from '../../qa/fixture.json'
import { api } from '../api'
import i18n from '../i18n'
import { MeetingDetailPage } from '../pages/MeetingDetailPage'
import type { MeetingDetail, TranscriptSegment } from '../types'
import { CaptionImportDialog } from './CaptionImportDialog'

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals() })

beforeEach(async () => {
  await i18n.changeLanguage('en')
  Object.defineProperty(HTMLDialogElement.prototype, 'showModal', { configurable: true, value: function (this: HTMLDialogElement) { this.open = true } })
  Object.defineProperty(HTMLDialogElement.prototype, 'close', { configurable: true, value: function (this: HTMLDialogElement) { this.open = false } })
})

test('keeps one visible name for each preselected file and submits only the replacement caption', async () => {
  const caption = new File(['first'], 'original.vtt')
  const audio = new File(['media'], 'matching.wav')
  const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ detail: 'Try again' }), { status: 503 }))
  vi.stubGlobal('fetch', fetch)
  const client = new QueryClient()
  render(<QueryClientProvider client={client}><MemoryRouter>
    <CaptionImportDialog initialFile={caption} initialMedia={audio} onClose={() => {}}/>
  </MemoryRouter></QueryClientProvider>)
  for (const name of [caption.name, audio.name]) expect(screen.getByText(name)).toBeVisible()
  const input = screen.getByLabelText('Caption file (VTT or SRT)')
  expect(input).not.toBeVisible()
  expect(screen.getByLabelText('Matching recording (optional)')).not.toBeVisible()
  const change = screen.getByRole('button', { name: 'Change file', description: /original\.vtt/ })
  const pick = vi.spyOn(input, 'click')
  fireEvent.click(change)
  expect(pick).toHaveBeenCalledOnce()
  fireEvent.change(input, { target: { files: [] } })
  expect(screen.getByText(caption.name)).toBeVisible()
  fireEvent.change(input, { target: { files: [new File(['replacement'], 'revised.srt')] } })
  expect(screen.queryByText(caption.name)).not.toBeInTheDocument()
  expect(screen.getByText('revised.srt')).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: 'Remove this recording' }))
  expect(screen.queryByText(audio.name)).not.toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'Import captions' }))
  await screen.findByRole('alert')
  const body = fetch.mock.calls[0][1].body as FormData
  expect((body.get('captions') as File).name).toBe('revised.srt')
  expect(body.has('media')).toBe(false)
  client.clear()
})

test('retry with the selected local captions and listen from a fractional timestamp', async () => {
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() })
  const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue()
  const caption = new File(['WEBVTT\n\n00:02.875 --> 00:04.375\n<v Alice>Original quote'], 'source.vtt')
  const info: MeetingDetail = {
    ...structuredClone(fixture.meeting) as MeetingDetail, id: 'imported', media_filename: 'speech.wav',
    speaker_mode: 'captions', transcript_available: true,
    caption_record: { filename: 'source.vtt', attribution: 'Archive Collection', source_url: null, meeting_date: null },
  }
  const passage: TranscriptSegment = {
    id: 'cue-1', start_ms: 2875, end_ms: 4375, sequence: 0, text: 'Original quote',
    source_url: 'https://example.org/archive/1', attribution: 'Archive Collection · CC BY',
    speaker: { id: 'alice', label: 'Alice', display_name: null, source: 'captions' }, avg_logprob: null, overlap: true,
  }
  vi.spyOn(api, 'meeting').mockResolvedValue(info)
  vi.spyOn(api, 'transcript').mockResolvedValue([passage])
  const fetch = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ detail: 'Try again' }), { status: 503 }))
    .mockResolvedValueOnce(new Response(JSON.stringify({ id: 'imported' })))
  vi.stubGlobal('fetch', fetch)
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const { container } = render(<QueryClientProvider client={client}><MemoryRouter initialEntries={['/import']}><Routes>
    <Route path="/import" element={<CaptionImportDialog onClose={() => {}}/>}/>
    <Route path="/meetings/:id" element={<MeetingDetailPage/>}/>
  </Routes></MemoryRouter></QueryClientProvider>)
  const form = within(screen.getByRole('dialog'))
  fireEvent.change(form.getByLabelText('Caption file (VTT or SRT)'), { target: { files: [caption] } })
  const submit = form.getByRole('button', { name: 'Import captions' })
  expect(submit).toBeEnabled()
  fireEvent.submit(submit.closest('form')!)
  expect(await form.findByRole('alert')).toHaveTextContent('Import failed. Your files are still selected.')
  fireEvent.submit(submit.closest('form')!)
  const listen = await screen.findByRole('button', { name: 'Listen from 00:02.875' })
  expect(fetch.mock.calls.map(call => call[0])).toEqual(['/api/v1/caption-records', '/api/v1/caption-records'])
  const body = fetch.mock.calls[1][1].body as FormData
  expect((body.get('captions') as File).name).toBe('source.vtt')
  expect(body.has('media')).toBe(false)
  expect(screen.getByText('Original quote')).toBeVisible()
  expect(screen.getByText('Overlapping captions')).toBeVisible()
  expect(screen.queryByText('AI-organized')).not.toBeInTheDocument()
  const audio = container.querySelector('audio')!
  Object.defineProperty(audio, 'readyState', { configurable: true, value: 1 })
  fireEvent.click(listen)
  expect(audio.currentTime).toBe(2.875)
  expect(play).toHaveBeenCalledTimes(1)
  expect(audio).toHaveAttribute('src', '/api/v1/meetings/imported/media')
  fireEvent.click(screen.getByRole('button', { name: 'Passage tools for paragraph 1' }))
  fireEvent.click(screen.getByRole('button', { name: i18n.t('meeting.copyPassage') }))
  const copied = await screen.findByRole('textbox', { name: i18n.t('meeting.passageWithSource') }) as HTMLTextAreaElement
  expect(copied.value).toContain('Archive Collection · CC BY\nhttps://example.org/archive/1')
  client.clear()
})
