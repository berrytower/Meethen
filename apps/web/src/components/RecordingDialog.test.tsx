import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import * as api from '../api'
import i18n from '../i18n'
import { defaultPreferences } from '../preferences'
import { RecordingDialog } from './RecordingDialog'
import { CaptionImportDialog } from './CaptionImportDialog'
import { WorkspaceIntake } from './WorkspaceIntake'
import { WrittenRecordDialog } from './WrittenRecordDialog'
import { WrittenBatchForm } from './WrittenBatchForm'
import { SpeechProgress, SpeechResult } from './SpeechPanel'

const requests: ImportRequest[] = []
class ImportRequest extends EventTarget {
  upload = new EventTarget()
  open = vi.fn()
  setRequestHeader = vi.fn()
  response?: object
  status = 0
  body!: FormData
  send(body: FormData) { this.body = body; requests.push(this) }
  finish(status: number, response: object) {
    this.status = status
    this.response = response
    this.dispatchEvent(new Event('load'))
  }
}

beforeEach(async () => {
  await i18n.changeLanguage('zh-TW')
  requests.length = 0
  const meta = document.createElement('meta')
  meta.name = 'meethen-speech'
  meta.content = 'local'
  document.head.append(meta)
  vi.stubGlobal('XMLHttpRequest', ImportRequest)
  // Exercise the local digest endpoint, including jsdom File objects without arrayBuffer().
  vi.stubGlobal('crypto', { randomUUID: crypto.randomUUID.bind(crypto) })
  vi.spyOn(api, 'request').mockResolvedValue({ state: 'off', jobs: [] })
  Object.defineProperty(HTMLDialogElement.prototype, 'showModal', { configurable: true, value: function (this: HTMLDialogElement) { this.open = true } })
  Object.defineProperty(HTMLDialogElement.prototype, 'close', { configurable: true, value: function (this: HTMLDialogElement) { this.open = false } })
})

afterEach(() => {
  document.querySelector('meta[name=meethen-speech]')?.remove()
  document.querySelector('meta[name=meethen-preferences]')?.remove()
  document.querySelector('meta[name=meethen-drafts]')?.remove()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function mount(client = new QueryClient()) {
  const chooseFile = vi.fn()
  const meeting = new File(['synthetic'], '採購.mp4')
  render(<QueryClientProvider client={client}>
    <MemoryRouter><Routes>
      <Route path="/" element={<RecordingDialog file={meeting} onClose={vi.fn()} chooseFile={chooseFile}/>}/>
      <Route path="/meetings/created" element={<h1>已開啟會議</h1>}/>
    </Routes></MemoryRouter>
  </QueryClientProvider>)
  return chooseFile
}
const button = (name: string) => screen.getByRole('button', { name })

test.each(['abort', 'error', 'timeout', 'server', 'truncated', 'blank', 'invalid', 'empty'])('retry after %s keeps the same recording and request', async reason => {
  catalog(defaultPreferences.voice, [turbo])
  mount()
  await screen.findByRole('button', { name: '開始本機轉錄' })
  expect(screen.queryByRole('checkbox', { name: /刪除/ })).toBeNull()
  if (screen.queryByTitle('調整轉錄設定')) fireEvent.click(screen.getByTitle('調整轉錄設定'))
  fireEvent.change(screen.getByRole('combobox', { name: '錄音語言' }), { target: { value: 'zh' } })
  fireEvent.click(screen.getByLabelText('僅使用本機 AI'))
  fireEvent.click(button('開始本機轉錄'))
  await waitFor(() => expect(requests).toHaveLength(1))
  const first = requests[0]
  expect(first.open).toHaveBeenCalledWith('POST', '/api/v1/workspace/speech/recordings')
  expect(first.setRequestHeader).toHaveBeenCalledWith('X-Meethen-Speech', '1')
  expect(first.body.get('language')).toBe('zh')
  expect(first.body.get('request_id')).toBeTruthy()
  expect(await screen.findByRole('progressbar')).not.toHaveAttribute('value')
  act(() => { first.upload.dispatchEvent(new ProgressEvent('progress', { lengthComputable: true, loaded: 199, total: 200 })) })
  await screen.findByText(/正在匯入本機 99%/)
  act(() => {
    if (reason === 'server') first.finish(503, { detail: 'model_unavailable' })
    else if (reason === 'truncated') first.finish(202, {})
    else if (reason === 'blank') first.finish(202, { id: '  ' })
    else if (reason === 'invalid') first.finish(202, { id: '..' })
    else if (reason === 'empty') first.finish(204, {})
    else first.dispatchEvent(new Event(reason))
  })
  expect(await screen.findByRole('alert')).toHaveTextContent('沿用同一檔案及設定')
  expect(screen.getByRole('textbox')).toBeDisabled()
  for (const select of screen.getAllByRole('combobox')) expect(select).toBeDisabled()
  fireEvent.click(button('重試'))
  await waitFor(() => expect(requests).toHaveLength(2))
  const header = first.setRequestHeader.mock.calls.find(([name])=>name==='X-Meethen-Process')?.[1]
  expect(JSON.parse(decodeURIComponent(header)).local_only).toBe(true)
  expect(JSON.parse(decodeURIComponent(header))).toMatchObject({ ui_language: 'zh-TW', output_language: 'ui' })
  expect(requests[1].setRequestHeader).toHaveBeenCalledWith('X-Meethen-Process',header)
  expect(first.body.has('processing')).toBe(false)
  for (const [key, value] of first.body) expect(requests[1].body.get(key)).toBe(value)
  act(() => { requests[1].finish(202, { id: 'created' }) })
  await screen.findByText('已開啟會議')
  expect(requests).toHaveLength(2)
})

test.each([413, 415])('reselect a rejected file without repeating a rejected upload (%i)', async status => {
  catalog(defaultPreferences.voice, [turbo])
  const chooseFile = mount()
  fireEvent.click(await screen.findByRole('button', { name: '開始本機轉錄' }))
  await waitFor(() => expect(requests).toHaveLength(1))
  act(() => { requests[0].finish(status, {}) })
  fireEvent.click(await screen.findByRole('button', { name: '重新選檔' }))
  expect(chooseFile).toHaveBeenCalledOnce()
  expect(requests).toHaveLength(1)
})

test('when a ready meeting is opened during cleanup, watch until transcription finishes', async () => {
  const client = new QueryClient()
  const invalidate = vi.spyOn(client, 'invalidateQueries')
  vi.mocked(api.request).mockResolvedValueOnce({ stage: 'speech_finishing', progress: 0.99 })
    .mockResolvedValueOnce({ stage: 'speech_complete' })
  render(<QueryClientProvider client={client}><SpeechResult id="m"/></QueryClientProvider>)
  await screen.findByText(/正在完成轉錄/)
  expect(invalidate).not.toHaveBeenCalled()
  await act(async () => { await client.refetchQueries({ queryKey: ['local-speech', 'm'] }) })
  await waitFor(() => expect(invalidate).toHaveBeenCalledWith({ queryKey: ['meeting', 'm'] }))
  expect(screen.queryByText(/正在完成轉錄/)).toBeNull()
  expect(requests).toHaveLength(0)
})

const external = {
  id: 'p:gemini-transcribe-1', name: 'Gemini Transcribe 1', remote: true, host: 'service.invalid',
  kind: 'speech', provider: 'Synthetic', source: 'gemini', generation: 'v1',
  capabilities: ['words', 'glossary', 'speakers'], available: true,
}

const turbo = {
  id: 'managed:openai/whisper-large-v3-turbo', name: 'openai/whisper-large-v3-turbo', kind: 'speech',
  provider: 'vLLM', host: 'localhost', source: 'managed', remote: false, available: true,
  generation: 'turbo-generation', capabilities: ['timestamps'],
}
const qwen = {
  ...turbo, id: 'managed:Qwen/Qwen3-ASR-1.7B', name: 'Qwen/Qwen3-ASR-1.7B',
  generation: 'qwen-generation', capabilities: ['estimated'],
}

function catalog(voice = 'disabled', models?: unknown[], duplicate?: string) {
  const meta = document.createElement('meta')
  meta.name = 'meethen-preferences'
  document.head.append(meta)
  vi.mocked(api.request).mockImplementation(async (path, init) => {
    if (path === '/imports/digest') return (init?.body as File).name
    if (path === '/imports/preview') {
      const data = JSON.parse(String(init?.body))
      const existing = data.kind === 'recording' && data.media === duplicate
        ? { id: 'created', title: '原會議', existing: true } : null
      return { digest: data.kind === 'recording' ? data.media : init?.body, existing }
    }
    if (path === '/caption-records') return { id: 'caption', title: '字幕', existing: false }
    if (path === '/workspace/models') return models ? [...models] : [
      { ...external, id: 'disabled', name: 'Disabled', available: false },
      qwen,
      external,
    ]
    if (path === '/workspace/preferences') return {
      ...defaultPreferences,
      voice, spoken: 'ja', glossary: [{ name: 'Meethen', note: 'private', category: 'internal' }],
    }
    if (path.startsWith('/workspace/speech/jobs/')) return { id: 'created' }
    return { state: 'off', jobs: [] }
  })
}

function subscription() {
  document.head.insertAdjacentHTML('beforeend', '<meta name="meethen-drafts" content="subscription">')
  vi.spyOn(api.api, 'chatgptAccount').mockResolvedValue({ status: 'connected', account_id: 'demo' })
  return vi.spyOn(api.api, 'chatgptModels').mockResolvedValue([
    { id: 'gpt-6.3-astra', name: 'Astra', is_default: true },
  ])
}

test.each(['recording', 'batch', 'captions', 'written', 'paste'])('unresolved text destinations block only automatic imports from %s', async kind => {
  await i18n.changeLanguage('en')
  catalog(turbo.id, [turbo])
  const lookup = subscription().mockImplementation(() => new Promise(() => {}))
  const client = new QueryClient()
  if (kind === 'recording') mount(client)
  else render(<QueryClientProvider client={client}><MemoryRouter>
    {kind === 'batch' ? <WrittenBatchForm files={[new File(['example'], 'speech.wav')]} busy={false} onBusy={vi.fn()} onBack={vi.fn()} onImported={vi.fn()}/>
      : kind === 'captions' ? <CaptionImportDialog initialFile={new File(['sample'], 'demo.srt')} onClose={vi.fn()}/>
      : kind === 'written' ? <WrittenRecordDialog onClose={vi.fn()}/>
      : <WorkspaceIntake onImported={vi.fn()} recordCount={0}/>}
  </MemoryRouter></QueryClientProvider>)
  if (kind === 'written' || kind === 'paste') {
    if (kind === 'written') fireEvent.change(screen.getByLabelText('Meeting name'), { target:{ value:'Test' } })
    fireEvent.change(screen.getByLabelText(kind === 'written' ? 'Original text' : 'Paste a conversation'), {
      target:{ value:'Sam: Question?\nLee: Confirmed.' },
    })
  }
  const select = await screen.findByLabelText('After import')
  const submit = () => document.querySelector('form footer .wb-primary, .intake-tools .wb-primary') as HTMLButtonElement
  fireEvent.change(select, { target:{ value:'both' } })
  await waitFor(() => expect(lookup).toHaveBeenCalled())
  expect(submit()).toBeDisabled()
  fireEvent.click(submit())
  if (submit().form) fireEvent.submit(submit().form!)
  expect(requests).toHaveLength(0)
  expect(vi.mocked(api.request).mock.calls.some(([path]) => ['/caption-records','/written-records'].includes(path))).toBe(false)
  fireEvent.change(select, { target:{ value:'none' } })
  await waitFor(() => expect(submit()).toBeEnabled())
})

test('local transcription and subscription minutes describe separate destinations and never enable audio implicitly', async () => {
  await i18n.changeLanguage('en')
  catalog(turbo.id, [turbo])
  const models = subscription()
  mount()
  expect(await screen.findByTitle('Adjust transcription settings')).toHaveTextContent('Transcription · Local · vLLM')
  expect(models).not.toHaveBeenCalled()
  fireEvent.change(screen.getByLabelText('After import'), { target: { value: 'both' } })
  await screen.findByText(/subscription connection accepts transcript text/)
  expect(screen.getByText('Proofreading and minutes').parentElement).toHaveTextContent('ChatGPT subscription · Astra')
  expect(screen.queryByLabelText(/Review audio if needed/)).toBeNull()
  expect(screen.getByText(/Included preferences/)).toHaveTextContent('Glossary 1')
  fireEvent.click(button('Start transcription and AI processing'))
  await waitFor(() => expect(requests).toHaveLength(1))
  const request = requests[0]
  expect(request.body.get('language')).toBe('ja')
  expect(request.body.get('confirmed')).toBe('false')
  const header = request.setRequestHeader.mock.calls.find(([name]) => name === 'X-Meethen-Process')?.[1]
  expect(JSON.parse(decodeURIComponent(header))).toMatchObject({
    automatic: true, model: '', listen: false, ui_language: 'en', output_language: 'ui',
  })
  act(() => request.finish(202, { id: 'created' }))
  await screen.findByText('已開啟會議')
})

test.each([true, false])('lookup after an uncertain recording stays available if text models disappear (batch %s)', async batch => {
  catalog(external.id, [external])
  subscription()
  const client = new QueryClient()
  const finish = vi.fn()
  if (batch) render(<QueryClientProvider client={client}>
    <WrittenBatchForm files={[new File(['example'], 'speech.wav')]} busy={false} onBusy={vi.fn()} onBack={vi.fn()} onImported={finish}/>
  </QueryClientProvider>)
  else mount(client)
  fireEvent.click(await screen.findByLabelText(batch ? /將本批未配對/ : /同意將這場錄音/))
  fireEvent.change(screen.getByLabelText('取得逐字稿後'), { target:{ value:'both' } })
  const submit = button(batch ? '匯入 1 份並建立案件' : '開始轉錄與後續 AI 處理')
  await waitFor(() => expect(submit).toBeEnabled())
  fireEvent.click(submit)
  await waitFor(() => expect(requests).toHaveLength(1))
  act(() => {
    requests[0].dispatchEvent(new Event('timeout'))
    client.setQueryData(['chatgpt-models', 'demo'], [])
  })
  fireEvent.click(await screen.findByRole('button', { name: batch ? '查詢先前的匯入結果' : '查詢匯入結果' }))
  if (batch) await waitFor(() => expect(finish).toHaveBeenCalledOnce())
  else await screen.findByText('已開啟會議')
  expect(requests).toHaveLength(1)
})

test('batch preview follows shared proofreading and minutes choices and clears obsolete clip consent', async () => {
  const local = { ...turbo, kind: 'llm', id: 'managed:proof', name: 'Proof' }
  const remote = { ...external, kind: 'llm', id: 'host:minutes', name: 'Minutes' }
  catalog(turbo.id, [turbo, local, remote])
  subscription()
  const client = new QueryClient()
  render(<QueryClientProvider client={client}>
    <WrittenBatchForm files={[new File(['speech'], 'sample.wav')]} busy={false} onBusy={vi.fn()} onBack={vi.fn()} onImported={vi.fn()}/>
  </QueryClientProvider>)
  fireEvent.change(await screen.findByLabelText('取得逐字稿後'), { target: { value: 'both' } })
  await screen.findByText(/訂閱連線僅支援文字校對/)
  expect(screen.queryByLabelText(/必要時複聽原音/)).toBeNull()
  act(()=>{client.setQueryData(['workspace-models'],[turbo,{...local,capabilities:['audio_review']},remote])
    client.setQueryData(['preferences'],{...defaultPreferences,llm:local.id})})
  fireEvent.click(await screen.findByLabelText(/必要時複聽原音/))
  expect(screen.queryByText(/複聽已關閉/)).toBeNull()
  act(()=>{client.setQueryData(['workspace-models'],[turbo,local,remote])})
  act(() => { client.setQueryData(['preferences'], { ...defaultPreferences, llm: local.id, organize_llm: remote.id }) })
  expect((await screen.findByText('校對')).parentElement).toHaveTextContent('本機 · vLLM · localhost · Proof')
  expect(screen.getByText('整理').parentElement).toHaveTextContent('遠端 · Synthetic · service.invalid · Minutes')
  expect(screen.getByText(/複聽已關閉/)).toBeVisible()
  act(() => { client.setQueryData(['workspace-models'], [turbo, local, { ...remote, available: false }]) })
  const submit = button('匯入 1 份並建立案件')
  await waitFor(() => expect(submit).toBeDisabled())
  fireEvent.click(screen.getByRole('button', { name: /AI 模型/ }))
  fireEvent.click(screen.getByRole('button', { name: /Astra/ }))
  expect(screen.getByText('校對及整理').parentElement).toHaveTextContent('ChatGPT 訂閱 · Astra')
  expect(submit).toBeEnabled()
  expect(screen.queryByLabelText(/必要時複聽原音/)).toBeNull()
  fireEvent.click(button('改回共用設定'))
  expect(screen.getByText('整理').parentElement).toHaveTextContent('service.invalid · Minutes')
  expect(submit).toBeDisabled()
  expect(requests).toHaveLength(0)
})

test('selecting local AI before choosing a workflow skips subscription lookup', async () => {
  catalog(turbo.id, [turbo])
  const models = subscription()
  mount()
  fireEvent.click(await screen.findByLabelText('僅使用本機 AI'))
  fireEvent.change(screen.getByLabelText('取得逐字稿後'), { target: { value: 'review' } })
  expect(await screen.findByText(/執行前請選擇可用的本機模型/)).toBeVisible()
  expect(screen.queryByText(/寫作偏好/)).toBeNull()
  expect(api.api.chatgptAccount).not.toHaveBeenCalled()
  expect(models).not.toHaveBeenCalled()
  expect(requests).toHaveLength(0)
})

test('a refused batch upload has no job to look up and requires fresh cloud approval', async () => {
  catalog(external.id)
  const file = new File(['test'], 'example.wav')
  const onImported = vi.fn()
  render(<QueryClientProvider client={new QueryClient()}>
    <WrittenBatchForm files={[file]} busy={false} onBusy={vi.fn()} onBack={vi.fn()} onImported={onImported}/>
  </QueryClientProvider>)
  fireEvent.click(await screen.findByLabelText(/將本批未配對的新影音/))
  fireEvent.click(button('匯入 1 份並建立案件'))
  await waitFor(() => expect(requests).toHaveLength(1))
  act(() => requests[0].finish(503, { detail: 'speech_upload_rejected' }))
  expect(await screen.findByText(/轉錄服務未接受這次上傳/)).toBeVisible()
  const consent = await screen.findByLabelText(/將本批未配對的新影音/)
  expect(consent).not.toBeChecked()
  fireEvent.click(button('重試剩餘 1 份'))
  expect(await screen.findByText(/請確認本次要送至雲端轉錄的影音/)).toBeVisible()
  expect(requests).toHaveLength(1)
  expect(onImported).not.toHaveBeenCalled()
  fireEvent.click(await screen.findByLabelText(/將本批未配對的新影音/))
  fireEvent.click(button('重試剩餘 1 份'))
  await waitFor(() => expect(requests).toHaveLength(2))
  act(() => requests[1].finish(202, { id: 'created' }))
  await waitFor(() => expect(onImported).toHaveBeenCalledOnce())
})

test.each(['timeout', 'server'])('batch recording only looks up an uncertain cloud request after %s', async reason => {
  catalog(external.id)
  const onImported = vi.fn()
  const file = new File(['test'], 'example.wav')
  render(<QueryClientProvider client={new QueryClient()}>
    <WrittenBatchForm files={[file]} busy={false} onBusy={vi.fn()} onBack={vi.fn()} onImported={onImported}/>
  </QueryClientProvider>)
  const consent = await screen.findByLabelText(/將本批未配對的新影音/)
  expect(requests).toHaveLength(0)
  fireEvent.click(consent)
  fireEvent.click(button('匯入 1 份並建立案件'))
  await waitFor(() => expect(requests).toHaveLength(1))
  const request = requests[0]
  expect(request.body.get('confirmed')).toBe('true')
  expect(request.body.get('generation')).toBe(external.generation)
  expect(request.body.get('model_id')).toBe(external.id)
  expect(request.body.get('language')).toBe('ja')
  expect(request.body.get('media')).toBe(file)
  act(() => {
    if (reason === 'server') request.finish(503, { detail: 'model_unavailable' })
    else request.dispatchEvent(new Event('timeout'))
  })
  fireEvent.click(await screen.findByRole('button', { name: '重試剩餘 1 份' }))
  await waitFor(() => expect(onImported).toHaveBeenCalledWith([{ id: 'created', title: 'example', existing: true }]))
  expect(requests).toHaveLength(1)
})

test('a duplicate recording opens the original meeting even without a working model', async () => {
  catalog('missing', [], '採購.mp4')
  mount()
  fireEvent.click(await screen.findByRole('button', { name: /開啟原會議/ }))
  expect(await screen.findByText('已開啟會議')).toBeVisible()
  expect(requests).toHaveLength(0)
})

test('only new, unpaired recordings are listed and a service revision invalidates consent', async () => {
  catalog(external.id, [external], 'original.wav')
  const client = new QueryClient()
  const captions = new File(['example'], 'paired.srt')
  Object.defineProperty(captions, 'arrayBuffer', { value: async () => new TextEncoder().encode('example').buffer })
  const files = ['new.wav', 'original.wav', 'paired.wav'].map(name => new File([name], name))
  render(<QueryClientProvider client={client}>
    <WrittenBatchForm files={[...files, captions]} busy={false} onBusy={vi.fn()} onBack={vi.fn()} onImported={vi.fn()}/>
  </QueryClientProvider>)
  const list = await screen.findByRole('list', { name: '將送出轉錄的影音' })
  expect(within(list).getAllByRole('listitem')).toHaveLength(1)
  expect(list).toHaveTextContent('new.wav')
  expect(screen.getByRole('link', { name: /開啟原會議/ })).toHaveAttribute('href', '/meetings/created')
  const consent = screen.getByLabelText(/將本批未配對的新影音/)
  fireEvent.click(consent)
  expect(consent).toBeChecked()
  act(() => { client.setQueryData(['workspace-models'], [{ ...external, generation: 'v2' }]) })
  await waitFor(() => expect(consent).not.toBeChecked())
  act(() => { client.setQueryData(['workspace-models'], [external]) })
  await waitFor(() => expect(consent).not.toBeChecked())
  expect(requests).toHaveLength(0)
})

test('cloud consent cannot cover newly unpaired audio or a same-name replacement after failure', async () => {
  catalog(external.id)
  const first = new File(['first'], 'A.wav')
  const paired = new File(['second'], 'B.wav')
  const captions = new File(['example'], 'B.srt')
  Object.defineProperty(captions, 'arrayBuffer', { value: async () => new TextEncoder().encode('example').buffer })
  render(<QueryClientProvider client={new QueryClient()}>
    <WrittenBatchForm files={[first, paired, captions]} busy={false} onBusy={vi.fn()} onBack={vi.fn()} onImported={vi.fn()}/>
  </QueryClientProvider>)
  const consent = await screen.findByLabelText(/將本批未配對的新影音/)
  fireEvent.click(consent)
  expect(consent).toBeChecked()
  const pairing = screen.getByLabelText('搭配影音')
  expect(pairing).toHaveDisplayValue('B.wav')
  fireEvent.change(pairing, { target: { value: '-1' } })
  const updated = await screen.findByLabelText(/將本批未配對的新影音/)
  expect(updated).not.toBeChecked()
  fireEvent.click(button('匯入 3 份並建立案件'))
  const retry = await screen.findByRole('button', { name: '重試剩餘 2 份' })
  expect(requests).toHaveLength(0)
  fireEvent.click(await screen.findByLabelText(/將本批未配對的新影音/))
  fireEvent.click(retry)
  await waitFor(() => expect(requests).toHaveLength(1))
  act(() => requests[0].finish(422, { detail: 'invalid' }))
  await waitFor(() => expect(requests).toHaveLength(2))
  act(() => requests[1].finish(202, { id: 'second' }))
  const remaining = await screen.findByRole('button', { name: '重試剩餘 1 份' })
  const subset = await screen.findByLabelText(/將本批未配對的新影音/)
  expect(subset).not.toBeChecked()
  fireEvent.click(subset)
  fireEvent.change(screen.getByLabelText('另選這份紀錄的檔案'), { target: { files: [new File(['new'], 'A.wav')] } })
  await waitFor(() => expect(subset).not.toBeInTheDocument())
  expect(await screen.findByLabelText(/將本批未配對的新影音/)).not.toBeChecked()
  fireEvent.click(remaining)
  await screen.findByText('請確認本次要送至雲端轉錄的影音。')
  expect(requests).toHaveLength(2)
}, 10000)

test.each([
  { chosen: turbo, models: [external, qwen, turbo] },
  { chosen: qwen, models: [external, { ...turbo, available: false }, qwen] },
])('auto selects $chosen.id after download, preferring Turbo when available', async ({ chosen, models }) => {
  catalog(defaultPreferences.voice, models)
  const client = new QueryClient()
  client.setQueryData(['workspace-models'], [external])
  mount(client)
  const start = await screen.findByRole('button', { name: '開始本機轉錄' })
  if (screen.queryByTitle('調整轉錄設定')) fireEvent.click(screen.getByTitle('調整轉錄設定'))
  expect(screen.getByRole('combobox', { name: '這場會議的轉錄模型' })).toHaveValue(chosen.id)
  expect(screen.getByRole('option', { name: new RegExp(chosen.name) })).toBeEnabled()
  fireEvent.click(start)
  await waitFor(() => expect(requests).toHaveLength(1))
  const data = requests[0].body
  expect(data.get('model_id')).toBe(chosen.id)
  expect(data.get('generation')).toBe(chosen.generation)
  expect(data.get('confirmed')).toBe('false')
  act(() => requests[0].finish(202, { id: 'created' }))
  await screen.findByText('已開啟會議')
})

test('an unavailable catalog never submits an implicit transcription request', async () => {
  mount()
  expect(await screen.findByRole('alert')).toHaveTextContent('無法使用語音服務')
  expect(button('開始轉錄')).toBeDisabled()
  expect(requests).toHaveLength(0)
})

test('auto cannot choose a configured endpoint, even on localhost', async () => {
  catalog(defaultPreferences.voice, [
    { ...qwen, source: 'vllm', id: 'endpoint:local' }, external, { ...turbo, kind: 'llm' },
  ])
  mount()
  await screen.findByRole('alert')
  expect(screen.getByRole('link', { name: '連接已有服務' })).toHaveAttribute('href', '/system#providers')
  expect(screen.getByRole('link', { name: '設定本機模型' })).toHaveAttribute('href', '/system#models')
  expect(screen.getByRole('combobox', { name: '這場會議的轉錄模型' })).toHaveValue('')
  expect(button('開始轉錄')).toBeDisabled()
  expect(requests).toHaveLength(0)
})

test('a rejected external upload cannot reuse consent after another tab switches to local', async () => {
  catalog(external.id, [external, turbo])
  const client = new QueryClient()
  mount(client)
  const consent = await screen.findByRole('checkbox', { name: /同意將這場錄音/ })
  fireEvent.click(consent)
  fireEvent.click(button('送出錄音並轉錄'))
  await waitFor(() => expect(requests).toHaveLength(1))
  expect(requests[0].body.get('confirmed')).toBe('true')
  act(() => requests[0].finish(409, { detail: 'speech_glossary_changed' }))
  await screen.findByRole('alert')
  expect(consent).not.toBeChecked()
  expect(button('重試')).toBeDisabled()
  if (screen.queryByTitle('調整轉錄設定')) fireEvent.click(screen.getByTitle('調整轉錄設定'))
  act(() => { client.setQueryData(['preferences'], defaultPreferences) })
  await waitFor(() => expect(screen.getByRole('combobox', { name: '這場會議的轉錄模型' })).toHaveValue(turbo.id))
  fireEvent.click(button('重試'))
  await waitFor(() => expect(requests).toHaveLength(2))
  const data = requests[1].body
  expect(data.get('model_id')).toBe(turbo.id)
  expect(data.get('confirmed')).toBe('false')
  expect(data.get('request_id')).not.toBe(requests[0].body.get('request_id'))
  act(() => requests[1].finish(202, { id: 'created' }))
  await screen.findByText('已開啟會議')
})

test('a pinned Qwen preference stays selected when Turbo becomes available', async () => {
  catalog(qwen.id, [external, turbo, qwen])
  mount()
  await screen.findByRole('button', { name: '開始本機轉錄' })
  if (screen.queryByTitle('調整轉錄設定')) fireEvent.click(screen.getByTitle('調整轉錄設定'))
  expect(screen.getByRole('combobox', { name: '這場會議的轉錄模型' })).toHaveValue(qwen.id)
})

test.each(['', turbo.id])('a missing runtime never redirects %s to another service', async preferred => {
  const models = [external, { ...turbo, available: false, status: 'runtime_missing' }]
  catalog(preferred, models)
  mount()
  const alert = await screen.findByRole('alert')
  expect(alert).toHaveTextContent('完成 vLLM 設定')
  expect(alert).toHaveTextContent('./scripts/wslc.ps1 runtime')
  expect(button('開始轉錄')).toBeDisabled()
  fireEvent.change(screen.getByRole('textbox'), { target: { value: '採購會議' } })
  models[1] = { ...turbo, status: 'ready' }
  fireEvent.click(button('重新檢查'))
  expect(await screen.findByRole('button', { name: '開始本機轉錄' })).toBeEnabled()
  if (screen.queryByTitle('調整轉錄設定')) fireEvent.click(screen.getByTitle('調整轉錄設定'))
  expect(screen.getByRole('combobox', { name: '這場會議的轉錄模型' })).toHaveValue(turbo.id)
  expect(screen.getByRole('textbox')).toHaveValue('採購會議')
  expect(requests).toHaveLength(0)
})

test('a pinned model missing a generation cannot be submitted or silently replaced', async () => {
  catalog(qwen.id, [turbo, { ...qwen, generation: '' }])
  mount()
  await screen.findByRole('alert')
  if (screen.queryByTitle('調整轉錄設定')) fireEvent.click(screen.getByTitle('調整轉錄設定'))
  expect(screen.getByRole('combobox', { name: '這場會議的轉錄模型' })).toHaveValue(qwen.id)
  expect(button('開始轉錄')).toBeDisabled()
  expect(requests).toHaveLength(0)
})

test('a disabled default leaves a working selector and external transcription requires an exact scope', async () => {
  catalog()
  mount()
  expect(await screen.findByRole('alert')).toHaveTextContent('錄音尚未儲存')
  expect(button('開始轉錄')).toBeDisabled()
  const model = screen.getByRole('combobox', { name: '這場會議的轉錄模型' })
  fireEvent.change(model, { target: { value: qwen.id } })
  expect(screen.getByText(/聲音活動估算/)).toBeVisible()
  expect(button('開始本機轉錄')).toBeEnabled()
  fireEvent.change(model, { target: { value: external.id } })
  expect(button('送出錄音並轉錄')).toBeDisabled()
  const consent = screen.getByRole('checkbox', { name: /同意將這場錄音/ })
  fireEvent.click(consent)
  expect(button('送出錄音並轉錄')).toBeEnabled()
  fireEvent.click(screen.getByText(/專有名詞提示/))
  fireEvent.click(screen.getByRole('checkbox', { name: 'Meethen' }))
  expect(consent).not.toBeChecked()
  fireEvent.click(screen.getByRole('checkbox', { name: /區分每段音訊/ }))
  expect(button('送出錄音並轉錄')).toBeDisabled()
  expect(requests).toHaveLength(0)
  fireEvent.click(consent)
  fireEvent.click(button('送出錄音並轉錄'))
  await waitFor(() => expect(requests).toHaveLength(1))
  const data = requests[0].body
  expect(data.get('model_id')).toEqual(external.id)
  expect(data.get('generation')).toEqual('v1')
  expect(data.get('confirmed')).toEqual('true')
  expect(data.get('speakers')).toEqual('true')
  expect(data.get('language')).toEqual('ja')
  expect(data.getAll('glossary')).toEqual(['Meethen'])
  expect(JSON.stringify([...data])).not.toContain('private')
  act(() => { requests[0].dispatchEvent(new Event('timeout')) })
  fireEvent.click(await screen.findByRole('button', { name: '查詢匯入結果' }))
  await screen.findByText('已開啟會議')
  expect(requests).toHaveLength(1)
  expect(api.request).not.toHaveBeenCalledWith('/workspace/preferences', expect.objectContaining({ method: 'PUT' }))
})

test('a failed local load shows recovery steps and preserves the retry action', async () => {
  const data = { stage: 'speech_failed', id: 'job', reason: 'model_unavailable', can_retry: true,
    options: { ...turbo, glossary: [] }, language: 'zh' }
  vi.mocked(api.request).mockImplementation(async path => path.endsWith('/meetings/m') ? data : { jobs: [] })
  render(<QueryClientProvider client={new QueryClient()}><MemoryRouter>
    <SpeechProgress id="m" reason="載入失敗" hasMedia write={vi.fn()} editing={false}/>
  </MemoryRouter></QueryClientProvider>)
  expect(await screen.findByRole('alert')).toHaveTextContent('請先載入模型再重試')
  expect(button('重試轉錄')).toBeEnabled()
})

test('a local retry shows the checkpoint and confirms the attempt without a billing warning', async () => {
  const data = { stage: 'speech_failed', id: 'job', reason: 'speech_unknown', attempt: 3, can_retry: true,
    elapsed_ms: 949240, options: { ...turbo, glossary: [] }, language: 'auto' }
  vi.mocked(api.request).mockImplementation(async path => path.endsWith('/meetings/m') ? data : { jobs: [] })
  render(<QueryClientProvider client={new QueryClient()}><MemoryRouter>
    <SpeechProgress id="m" reason="可能重複計費" hasMedia write={vi.fn()} editing={false}/>
  </MemoryRouter></QueryClientProvider>)
  expect(await screen.findByText(/已保留到 15:49/)).toBeVisible()
  expect(screen.queryByText(/計費/)).toBeNull()
  fireEvent.click(button('重試轉錄'))
  expect(screen.queryByText(/計費/)).toBeNull()
  expect(vi.mocked(api.request).mock.calls.every(([path]) => !path.endsWith('/retry'))).toBe(true)
  fireEvent.click(button('接續本機轉錄'))
  await waitFor(() => expect(api.request).toHaveBeenCalledWith('/workspace/speech/jobs/job/retry',
    expect.objectContaining({ method: 'POST', body: JSON.stringify({ confirmed_attempt: 3, generation: 'turbo-generation' }) })))
})

test('unknown results require reviewing the same model and attempt explicitly before retry', async () => {
  const data = { stage: 'speech_failed', id: 'job', reason: 'speech_unknown', attempt: 2, can_retry: true,
    options: { ...external, glossary: ['Meethen'] }, language: 'zh' }
  vi.mocked(api.request).mockImplementation(async path => path.endsWith('/meetings/m') ? data : { jobs: [] })
  render(<QueryClientProvider client={new QueryClient()}><MemoryRouter>
    <SpeechProgress id="m" reason="結果不明" hasMedia write={vi.fn()} editing={false}/>
  </MemoryRouter></QueryClientProvider>)
  fireEvent.click(await screen.findByRole('button', { name: '重試轉錄' }))
  expect(screen.getByText(/可能重複計費/)).toBeVisible()
  expect(vi.mocked(api.request).mock.calls.every(([path]) => !path.endsWith('/retry'))).toBe(true)
  fireEvent.click(button('確認並重新送出'))
  await waitFor(() => expect(api.request).toHaveBeenCalledWith('/workspace/speech/jobs/job/retry',
    expect.objectContaining({ method: 'POST', body: JSON.stringify({ confirmed_attempt: 2, generation: 'v1' }) })))
})

test('local only blocks cloud speech even with prior approval', async () => {
  catalog(external.id)
  mount()
  fireEvent.click(await screen.findByLabelText(/同意將這場錄音/))
  expect(button('送出錄音並轉錄')).toBeEnabled()
  fireEvent.click(screen.getByLabelText('僅使用本機 AI'))
  expect(button('送出錄音並轉錄')).toBeDisabled()
  expect(screen.getByRole('alert')).toHaveTextContent('請選本機轉錄模型')
  expect(requests).toHaveLength(0)
})
