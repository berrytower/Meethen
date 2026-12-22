import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { ApiError } from '../api'
import { caseFolders } from '../caseFolders'
import i18n from '../i18n'
import { writtenAttribution } from '../writtenAttribution'
import { WrittenAttribution } from './WrittenAttribution'

const before = { attribution: 'MIT', original_attribution: 'MIT', version: 0 }
const full = 'MIT\n\nComplete notice'

beforeEach(async () => {
  await i18n.changeLanguage('en')
  vi.spyOn(caseFolders, 'related').mockResolvedValue([{
    id: 'case', title: 'Node', return_note: '', meeting_count: 2, updated_at: '', version: 1,
  }])
  vi.spyOn(caseFolders, 'writtenSources').mockResolvedValue([
    { meeting_id: 'may', title: 'May', attribution: 'MIT', source_url: null },
    { meeting_id: 'june', title: 'June', attribution: full, source_url: null },
  ])
})
afterEach(() => vi.restoreAllMocks())

async function start() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(<QueryClientProvider client={client}><WrittenAttribution meetingId="may"/></QueryClientProvider>)
  fireEvent.click(screen.getByText('Written record attribution and license'))
  fireEvent.click(await screen.findByRole('button', { name: 'Edit attribution' }))
  return screen.findByRole('textbox', { name: 'Full attribution and license' })
}

test('copies another meeting’s license into a draft, saves it and restores original text', async () => {
  vi.spyOn(writtenAttribution, 'get').mockResolvedValue(before)
  const update = vi.spyOn(writtenAttribution, 'update').mockImplementation(async (_, version, text) => ({
    attribution: text, original_attribution: 'MIT', version: version + 1,
  }))
  const input = await start()
  const select = await screen.findByRole('combobox', { name: 'Copy attribution from another meeting in this case' })
  expect(screen.queryByRole('option', { name: 'May' })).toBeNull()
  fireEvent.change(select, { target: { value: 'june' } })
  fireEvent.click(screen.getByRole('button', { name: 'Use this attribution in the editor' }))
  expect(input).toHaveValue(full)
  expect(update).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'Save attribution' }))
  expect(await screen.findByText('Attribution saved.')).toBeVisible()
  expect(update).toHaveBeenCalledWith('may', 0, full)
  fireEvent.click(screen.getByRole('button', { name: 'Edit attribution' }))
  fireEvent.click(screen.getByRole('button', { name: 'Use the original attribution in the editor' }))
  expect(screen.getByRole('textbox')).toHaveValue('MIT')
  fireEvent.click(screen.getByRole('button', { name: 'Save attribution' }))
  await waitFor(() => expect(update).toHaveBeenCalledWith('may', 1, 'MIT'))
})

test('preserves the local draft after a conflict and requires review before resubmission', async () => {
  const latest = { ...before, attribution: 'Another page’s text', version: 1 }
  vi.spyOn(writtenAttribution, 'get').mockResolvedValueOnce(before).mockResolvedValue(latest)
  const update = vi.spyOn(writtenAttribution, 'update')
    .mockRejectedValueOnce(new ApiError(409, 'written_attribution_changed'))
    .mockResolvedValue({ ...before, attribution: 'My note', version: 2 })
  const input = await start()
  fireEvent.change(input, { target: { value: 'My note' } })
  const save = screen.getByRole('button', { name: 'Save attribution' })
  fireEvent.click(save)
  expect(await screen.findByText('Another page’s text')).toBeVisible()
  expect(input).toHaveValue('My note')
  expect(save).toBeDisabled()
  fireEvent.click(screen.getByRole('button', { name: 'Keep my draft after reviewing the latest credit' }))
  fireEvent.click(save)
  await waitFor(() => expect(update).toHaveBeenLastCalledWith('may', 1, 'My note'))
})
