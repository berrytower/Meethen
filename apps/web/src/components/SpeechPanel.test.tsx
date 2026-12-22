import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import * as api from '../api'
import i18n from '../i18n'
import { SpeechProgress } from './SpeechPanel'

const local = { id: 'managed:voice', generation: 'v1', source: 'managed', name: 'Local voice', provider: 'vLLM',
  remote: false, host: 'localhost', kind: 'speech', available: true, capabilities: ['timestamps'] }
const remote = { ...local, id: 'service:new', source: 'compatible', name: 'Remote voice', provider: 'Service',
  remote: true, host: 'example.invalid', generation: 'v2' }
const failed = { stage: 'speech_failed', id: 'original', can_retry: false, reason: 'speech_model_changed',
  title: '測試會議', language: 'zh', attempt: 2, elapsed_ms: 67000, progress: 0.2,
  restart: { revision: 'a'.repeat(64), local_only: false, needs_media: false } }
const button = (name: string) => screen.getByRole('button', {name})

beforeEach(async () => {
  await i18n.changeLanguage('zh-TW')
  for (const name of ['meethen-speech', 'meethen-preferences']) {
    const meta = document.createElement('meta')
    meta.name = name
    meta.content = 'local'
    document.head.append(meta)
  }
})

afterEach(() => {
  document.querySelector('meta[name=meethen-speech]')?.remove()
  document.querySelector('meta[name=meethen-preferences]')?.remove()
  vi.restoreAllMocks()
})

async function mount(snapshot = failed) {
  const client = new QueryClient()
  const submissions: FormData[] = []
  vi.spyOn(api, 'request').mockImplementation(async (path, options) => {
    if (path === '/workspace/models') return [local, remote]
    if (path === '/workspace/speech/meetings/m') return submissions.length
      ? { ...snapshot, stage: 'speech_wait', restart: null, reason: null } : snapshot
    if (options?.method === 'POST') {
      expect(path).toBe('/workspace/speech/jobs/original/restart')
      expect(options.headers).toEqual({ 'X-Meethen-Speech': '1' })
      submissions.push(options.body as FormData)
    }
    return { state: 'off', jobs: [] }
  })
  render(<QueryClientProvider client={client}><MemoryRouter>
    <SpeechProgress id="m" reason={null} hasMedia={!snapshot.restart.needs_media} write={vi.fn()} editing={false}/>
  </MemoryRouter></QueryClientProvider>)
  await screen.findByRole('button', { name: '選擇模型並重新轉錄' })
  return { submissions, client }
}

async function select(id: string) {
  const picker = await screen.findByRole('combobox', {name:'轉錄模型'})
  await waitFor(() => expect(picker).toBeEnabled())
  fireEvent.change(picker, {target:{value:id}})
}

test('an unusable model snapshot offers an in-place restart, and cancelling keeps progress', async () => {
  const {submissions} = await mount()
  expect(screen.getByRole('alert')).toHaveTextContent('無法沿用原本的轉錄模型')
  expect(screen.queryByRole('button', { name: '重試轉錄' })).toBeNull()
  fireEvent.click(button('選擇模型並重新轉錄'))
  await select(remote.id)
  expect(screen.getByText(/01:07/)).toHaveTextContent('保留')
  expect(screen.getByText(/只轉錄/)).toHaveTextContent('關閉自動校對')
  fireEvent.click(screen.getByRole('checkbox'))
  fireEvent.click(button('取消'))
  fireEvent.click(button('選擇模型並重新轉錄'))
  await select(remote.id)
  expect(screen.getByRole('checkbox')).not.toBeChecked()
  expect(submissions).toHaveLength(0)
})

test('unknown outcomes warn about charges and need fresh consent for the reviewed service and revision', async () => {
  const {submissions,client} = await mount({...failed, reason:'speech_unknown'})
  fireEvent.click(button('選擇模型並重新轉錄'))
  await select(remote.id)
  expect(screen.getByRole('alert')).toHaveTextContent('可能已計費')
  expect(screen.getByText(/完整音軌/)).toBeInTheDocument()
  expect(button('確認送出錄音並重新轉錄')).toBeDisabled()
  fireEvent.click(screen.getByRole('checkbox'))
  await select(local.id)
  await select(remote.id)
  expect(screen.getByRole('checkbox')).not.toBeChecked()
  fireEvent.click(screen.getByRole('checkbox'))
  act(() => { client.setQueryData(['workspace-models'], [{...remote,generation:'v3'}]) })
  await waitFor(() => expect(screen.getByRole('checkbox')).not.toBeChecked())
  fireEvent.click(screen.getByRole('checkbox'))
  act(() => { client.setQueryData(['local-speech','m'], {...failed,attempt:3,restart:{...failed.restart, revision:'b'.repeat(64)}}) })
  await screen.findByRole('button',{name:'選擇模型並重新轉錄'})
  expect(screen.queryByRole('checkbox')).toBeNull()
  expect(submissions).toHaveLength(0)
})

test.each(['removed', 'unavailable', 'changed'])('a returning model needs fresh consent after it was %s', async reason => {
  const {client, submissions} = await mount()
  fireEvent.click(button('選擇模型並重新轉錄'))
  await select(remote.id)
  fireEvent.click(screen.getByRole('checkbox'))
  expect(button('確認送出錄音並重新轉錄')).toBeEnabled()
  const changed = reason === 'changed' ? { ...remote, generation: 'v3', name: 'New voice' } : { ...remote, available: false }
  act(() => { client.setQueryData(['workspace-models'], reason === 'removed' ? [local] : [local, changed]) })
  if (reason === 'changed') await waitFor(() => expect(screen.getByRole('checkbox')).not.toBeChecked())
  else await waitFor(() => expect(screen.queryByRole('checkbox')).toBeNull())

  act(() => { client.setQueryData(['workspace-models'], [local, remote]) })
  await screen.findByRole('option', {name:/Remote voice/})
  expect(screen.getByRole('combobox')).toHaveValue(remote.id)
  expect(screen.getByRole('checkbox')).not.toBeChecked()
  const submit = button('確認送出錄音並重新轉錄')
  expect(submit).toBeDisabled()
  fireEvent.submit(submit.closest('form')!)
  expect(submissions).toHaveLength(0)
  fireEvent.click(screen.getByRole('checkbox'))
  fireEvent.click(submit)
  await screen.findByText('等待轉錄')
  expect(submissions).toHaveLength(1)
})

test('a double submit sends the reviewed job and destination only once', async () => {
  const {submissions} = await mount()
  fireEvent.click(button('選擇模型並重新轉錄'))
  await select(remote.id)
  fireEvent.click(screen.getByRole('checkbox'))
  const form = button('確認送出錄音並重新轉錄').closest('form')!
  act(() => {fireEvent.submit(form); fireEvent.submit(form)})
  await screen.findByText('等待轉錄')
  expect(submissions).toHaveLength(1)
  expect(Object.fromEntries(submissions[0])).toEqual({revision:failed.restart.revision, confirmed_attempt:'2',
    model_id:remote.id, generation:remote.generation, confirmed:'true', allow_remote:'true'})
})

test('missing source requires an original file and local-only hides remote models', async () => {
  const {submissions} = await mount({...failed,restart:{...failed.restart,local_only:true,needs_media:true}})
  fireEvent.click(button('選擇模型並重新轉錄'))
  await select(local.id)
  expect(screen.queryByRole('option',{name:/Remote voice/})).toBeNull()
  expect(button('確認重新轉錄')).toBeDisabled()
  const file = new File(['synthetic'],'original.wav')
  fireEvent.change(screen.getByLabelText(/缺少原音/), {target:{files:[file]}})
  expect(button('確認重新轉錄')).toBeEnabled()
  fireEvent.submit(button('確認重新轉錄').closest('form')!)
  await screen.findByText('等待轉錄')
  expect(submissions[0].get('media')).toBe(file)
  expect(submissions[0].get('model_id')).toBe(local.id)
  expect(submissions[0].has('allow_remote')).toBe(false)
})
