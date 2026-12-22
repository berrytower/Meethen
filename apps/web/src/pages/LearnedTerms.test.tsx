import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import * as api from '../api'
import { LearnedTerms } from './LearnedTerms'

afterEach(() => { vi.restoreAllMocks() })

test('only an explicit action copies the preferred name, never its source, to the glossary draft', async () => {
  const add = vi.fn()
  const term = {original:'米聽',replacement:'Meethen',count:2}
  const read = vi.spyOn(api,'request').mockResolvedValueOnce([term]).mockResolvedValue([])
  render(<QueryClientProvider client={new QueryClient()}><LearnedTerms en={false} terms={[]} add={add}/></QueryClientProvider>)
  expect(read).not.toHaveBeenCalled()
  fireEvent.click(screen.getByText('從校正中學習'))
  fireEvent.click(await screen.findByText(/加入個人詞庫 · Meethen/))
  expect(add.mock.calls).toEqual([['Meethen']])
  fireEvent.click(screen.getByText('忘記'))
  await screen.findByText('目前沒有學到的用詞。')
  expect(JSON.parse(String(read.mock.calls[1][1]?.body))).toEqual({ original:'米聽',replacement:'Meethen',value:null })
})
