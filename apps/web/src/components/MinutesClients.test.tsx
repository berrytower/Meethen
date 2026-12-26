import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import * as api from '../api'
import i18n from '../i18n'
import { MinutesClients } from './MinutesClients'

afterEach(() => {
  document.querySelector('meta[name=meethen-preferences]')?.remove()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

test('restoring one provider’s reminders works while disconnected and never probes a client', async () => {
  await i18n.changeLanguage('zh-TW')
  vi.stubGlobal('localStorage',sessionStorage)
  const prefix='meethen.search-notice.v1.'
  sessionStorage.setItem(prefix+'claude_code','compact')
  sessionStorage.setItem(prefix+'antigravity','compact')
  const request = vi.spyOn(api,'request')
  render(<QueryClientProvider client={new QueryClient()}><MinutesClients en={false}/></QueryClientProvider>)
  fireEvent.click(screen.getByRole('button',{name:'恢復 Claude Code 的搜尋提醒'}))
  expect(sessionStorage.getItem(prefix+'claude_code')).toBeNull()
  expect(screen.queryByRole('button',{name:'恢復 Claude Code 的搜尋提醒'})).toBeNull()
  expect(sessionStorage.getItem(prefix+'antigravity')).toBe('compact')
  fireEvent.click(screen.getByRole('button',{name:/恢復 Gemini/}))
  expect(sessionStorage.getItem(prefix+'antigravity')).toBeNull()
  expect(request).not.toHaveBeenCalled()
})

test('only explicit connection actions probe the CLI, using the last observed generation', async () => {
  await i18n.changeLanguage('en')
  document.head.insertAdjacentHTML('beforeend','<meta name="meethen-preferences">')
  const calls: unknown[] = []
  let connected = false
  vi.spyOn(api, 'request').mockImplementation(async (path, options) => {
    if (path === '/workspace/minutes-clients') return connected ? [{ source: 'claude_code', email: 'demo@example.test', generation: 'one' }] : []
    const data = JSON.parse(String(options?.body))
    calls.push([path, data])
    if (path.endsWith('antigravity')) throw new api.ApiError(409, 'client_missing')
    connected = data.enabled
    return {}
  })
  render(<QueryClientProvider client={new QueryClient()}><MinutesClients en/></QueryClientProvider>)
  const google = within(screen.getByRole('group', {name: /Gemini/}))
  const claude = within(screen.getByRole('group', {name: /Claude Code/}))
  await waitFor(() => expect(google.getByText('Connect')).toBeEnabled())
  fireEvent.click(screen.getAllByText('Installation and sign-in')[0])
  expect(screen.getByText('claude auth login')).toBeVisible()
  expect(calls).toHaveLength(0)
  fireEvent.click(google.getByText('Connect'))
  expect(await screen.findByRole('alert')).toHaveTextContent('CLI not found')
  await waitFor(() => expect(claude.getByText('Connect')).toBeEnabled())
  fireEvent.click(claude.getByText('Connect'))
  expect(await screen.findByText('demo@example.test')).toBeVisible()
  await waitFor(() => expect(claude.getByText('Disconnect')).toBeEnabled())
  fireEvent.click(claude.getByText('Disconnect'))
  await waitFor(() => expect(screen.queryByText('demo@example.test')).toBeNull())
  expect(calls).toEqual([
    ['/workspace/minutes-clients/antigravity', { enabled: true, generation: '' }],
    ['/workspace/minutes-clients/claude_code', { enabled: true, generation: '' }],
    ['/workspace/minutes-clients/claude_code', { enabled: false, generation: 'one' }],
  ])
})
