import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { StrictMode, type ComponentProps } from 'react'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import * as api from '../api'
import i18n from '../i18n'
import { defaultPreferences } from '../preferences'
import { assistant } from './assistantRequest'
import { MeetingOrganize } from './MeetingOrganize'
import { ReadingContext, useMeetingReading } from './meetingReading'
import { ReadingLayer } from './ReadingLayer'
import { markings, topics } from './minutesReading'

const subscription = { account_id: 'acc', email: 'editor@example.invalid', model: 'sample', model_name: 'Sample model' }
const isSummary = (_: string, node: Element | null) =>
  node?.matches('[data-item=summary0] > .mr-text') === true && node.textContent === content.summary.text
const sources = ['請先確認範圍。', '只試辦兩間。'].map((text, i) => ({ text, id: 'source-' + i, number: i + 1 }))
const preview = { token: 'approval', revision: 0, first: 1, last: 2, total: 2, subscription, sources }
const content = {
  summary: { text: '試辦兩間', citations: ['source-0', 'source-1'] },
  highlights: [], decisions: [], questions: [], actions: [{ text: '確認範圍', citations: ['source-0'] }],
}
const saved = { revision: 1, first: 1, last: 2, total: 2, edited: false, content, stale: false, sources }
const endpoint = '/workspace/ai/minutes/'
function Reader(props: ComponentProps<typeof MeetingOrganize>) {
  const reading = useMeetingReading(!props.archived, undefined)
  return <ReadingContext.Provider value={reading}>
    <MeetingOrganize {...props}/>
    <ReadingLayer reading={reading} id={props.id} revision={props.revision} total={props.total}
      language="zh-TW" locate={props.locate} compare={false} readOnly={props.archived}/>
  </ReadingContext.Provider>
}
const setup = (props: Partial<ComponentProps<typeof MeetingOrganize>> = {}, Page = MeetingOrganize) => {
  const write = vi.fn(), locate = vi.fn()
  const client = new QueryClient()
  const meeting = (archived = props.archived ?? false) => <StrictMode><QueryClientProvider client={client}>
    <Page id="qa" title="會議甲" revision={0} total={2} note="保留原筆記"
      editing={false} write={write} locate={locate} {...props} archived={archived}/>
  </QueryClientProvider></StrictMode>
  const view = render(meeting())
  return { ...view, write, locate, archive: () => view.rerender(meeting(true)) }
}
const button = (name: string) => screen.getByRole('button', { name })
const click = (name: string) => fireEvent.click(button(name))
const ready = () => waitFor(() => expect(button('開始整理')).toBeEnabled())
const approve = async () => { await ready(); click('開始整理') }
const respond = () => vi.spyOn(api, 'request').mockResolvedValueOnce(preview).mockResolvedValueOnce({ content })
const protectedPage = () => !window.dispatchEvent(new Event('beforeunload', { cancelable: true }))

beforeEach(async () => {
  await i18n.changeLanguage('zh-TW')
  const meta = document.createElement('meta')
  meta.name = 'meethen-drafts'
  meta.content = 'subscription'
  document.head.append(meta)
  vi.stubGlobal('localStorage', sessionStorage)
  localStorage.removeItem('meethen.chatgpt.model.acc')
  vi.spyOn(api.api, 'chatgptModels').mockResolvedValue([
    { id: 'sample', name: 'Sample model', is_default: true },
    { id: 'other', name: 'Other model', is_default: false },
  ])
  vi.spyOn(api.api, 'chatgptAccount').mockResolvedValue({ status: 'connected', ...subscription })
})
afterEach(() => {
  document.querySelector('meta[name=meethen-preferences]')?.remove()
  document.querySelector('meta[name=meethen-drafts]')?.remove()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

test('uses the workspace model without a subscription, previews preferences and blocks stale destinations', async () => {
  document.querySelector('meta[name=meethen-drafts]')?.remove()
  document.head.insertAdjacentHTML('beforeend', '<meta name="meethen-preferences">')
  const remote = { id: 'first:demo', name: 'Demo', kind: 'llm', provider: 'Cloud', host: 'demo.invalid',
    source: 'openai', generation: 'cloud', available: true, remote: true, capabilities: ['reasoning'], thinking:['low','max'] }
  const local = { ...remote, id: 'second:demo', source: 'vllm', provider: 'My vLLM', host: 'localhost',
    remote: false, generation: 'desk', capabilities: [], thinking:[] }
  const settings = { ...defaultPreferences, revision: 3, llm: remote.id,
    ai: { ...defaultPreferences.ai, instructions: '保留限制', template: '簡報', reasoning: 'high', organize_reasoning:'max' },
    glossary: [{ name: 'M1', category: '測試', note: '第一月' }],
    templates: [{ name: '簡報', instructions: '核對人名', sections: ['重點'] }, { name: '私有', sections: [] }] }
  const models: string[] = []
  const call = vi.spyOn(api, 'request').mockImplementation(async (path, options) => {
    if (path === '/workspace/preferences') return settings
    if (path === '/workspace/models') return [remote, local, { ...remote, kind: 'speech', name: 'ASR' }]
    if (path !== endpoint + 'preview') throw Error('Unexpected operation')
    const { model, reasoning } = JSON.parse(String(options?.body))
    expect(reasoning).toBe(model === remote.id ? 'max' : 'auto')
    models.push(model)
    const destination = model === remote.id ? remote : local
    return { ...preview, subscription: { ...destination, account_id: destination.generation,
      email: null, model, revision: destination === remote ? 3 : 2 } }
  })
  setup({ requested: true })
  await ready()
  expect(screen.getByText('demo.invalid')).toBeVisible()
  fireEvent.click(screen.getByRole('button',{name:/AI 模型.*Demo.*Max/}))
  expect(screen.getByRole('radio',{name:'Max'})).toBeChecked()
  expect(screen.queryByText(/ASR/)).toBeNull()
  fireEvent.click(screen.getByText(/隨附偏好/))
  expect(screen.getByText('保留限制')).toBeVisible()
  expect(screen.getByText(/第一月/)).toBeVisible()
  expect(screen.getByText(/核對人名/)).toBeVisible()
  expect(screen.queryByText(/私有/)).toBeNull()
  click('切換模型')
  fireEvent.click(screen.getByRole('button',{name:/My vLLM/}))
  expect(screen.getByRole('button',{name:'AI 模型 · Demo'})).toHaveAttribute('aria-expanded','false')
  expect(button('開始整理')).toBeDisabled()
  await screen.findByText(/帳號或模型已變更/)
  click('AI 模型 · Demo')
  expect(screen.getByRole('button',{name:/My vLLM/})).toHaveAttribute('aria-pressed','true')
  expect(screen.queryByRole('radio')).toBeNull()
  expect(screen.queryByRole('button', { name: '開始整理' })).toBeNull()
  click('還原預設')
  await ready()
  expect(models).toEqual([remote.id, local.id, remote.id])
  expect(api.api.chatgptAccount).not.toHaveBeenCalled()
  expect(api.api.chatgptModels).not.toHaveBeenCalled()
  expect(call.mock.calls.every(([, init]) => !init?.method || init.method === 'POST')).toBe(true)
})

const manual = { id: 'claude_code:sonnet', name: 'Claude Sonnet', kind: 'llm', provider: 'Claude Code', host: 'Anthropic',
  source: 'claude_code', generation: 'connected', email: 'user@example.test', available: true, remote: true, capabilities: ['manual_meeting'] }
const desk = { ...manual, id: 'local:demo', name: 'Demo', source: 'managed', provider: 'Desk', host: 'localhost',
  remote: false, generation: 'local', email: null, capabilities: [] }

function workspace(local_only = false) {
  document.querySelector('meta[name=meethen-drafts]')?.remove()
  document.head.insertAdjacentHTML('beforeend', '<meta name="meethen-preferences">')
  const generate = vi.fn()
  let count = 0
  vi.spyOn(api, 'request').mockImplementation(async (path, options) => {
    if (path === '/workspace/preferences') return { ...defaultPreferences, llm: desk.id, extend: true }
    if (path === '/workspace/models') return [desk]
    if (path === '/workspace/minutes-clients') return [manual]
    if (path === '/meetings/qa/processing') return { version: 'v', review: {}, options: { local_only } }
    const data = JSON.parse(String(options?.body))
    if (path === endpoint + 'generate') { generate(data); return { content } }
    if (path !== endpoint + 'preview') throw Error('Unexpected operation')
    const option = data.model === manual.id ? manual : desk
    return { ...preview, token: 'ticket-' + ++count, first: data.first, sources: sources.slice(data.first - 1),
      subscription: { ...option, account_id: option.generation, model: option.id, revision: 0 } }
  })
  setup({ requested: true })
  return generate
}

test('manual clients require fresh consent, with no automatic proofreading or comparison', async () => {
  const generate = workspace()
  await ready()
  click('AI 模型 · Demo')
  fireEvent.click(screen.getByRole('button', {name:/Claude Code/}))
  const approval = await screen.findByRole('checkbox', {name:/Claude Code.*user@example.test/})
  await waitFor(() => expect(approval).toBeEnabled())
  expect(button('開始整理')).toBeDisabled()
  expect(screen.getAllByRole('checkbox')).toHaveLength(1)
  fireEvent.click(approval)
  await ready()
  click('整理選項')
  expect(screen.getAllByRole('checkbox')).toHaveLength(1)
  fireEvent.change(screen.getAllByRole('spinbutton')[0], { target: { value:'2' } })
  fireEvent.click(screen.getByRole('button', { name:/套用/ }))
  const newApproval = await screen.findByRole('checkbox', {name:/Claude Code.*user@example.test/})
  await waitFor(() => {
    expect(newApproval).toBeEnabled()
    expect(newApproval).not.toBeChecked()
  })
  expect(generate).not.toHaveBeenCalled()
  fireEvent.click(newApproval)
  fireEvent.click(screen.getByRole('button', {name:/開始整理/}))
  await waitFor(() => expect(generate).toHaveBeenCalledTimes(1))
  expect(generate.mock.calls[0][0]).toEqual({token:'ticket-3'})
})

test('a local-only meeting does not offer external minutes clients', async () => {
  workspace(true)
  await ready()
  click('AI 模型 · Demo')
  expect(screen.getByRole('button', {name:/Desk/})).toBeVisible()
  expect(screen.queryByRole('button', {name:/Claude Code/})).toBeNull()
})

test('only the selected range is previewed, changing it invalidates consent, and a late response cannot restore it', async () => {
  let release!: (value: unknown) => void
  const call = vi.spyOn(api, 'request').mockReturnValueOnce(new Promise(done => { release = done }))
    .mockResolvedValueOnce({ ...preview, first: 2, sources: [sources[1]], token: 'next' })
  const { write } = setup()
  expect(call).not.toHaveBeenCalled()
  click('整理會議紀錄')
  await waitFor(() => expect(call).toHaveBeenCalledTimes(1))
  expect(call.mock.calls[0][0]).toBe(endpoint + 'preview')
  expect(JSON.parse(String(call.mock.calls[0][1]?.body))).toEqual({ meeting_id: 'qa', first: 1, last: 2, language: 'zh-TW', model: 'sample' })
  click('整理選項')
  fireEvent.change(screen.getByLabelText('起始段落'), { target: { value: '2' } })
  click('套用選項')
  expect(call.mock.calls[0][1]?.signal?.aborted).toBe(true)
  await act(async () => release(preview))
  await waitFor(()=>expect(button('開始整理 1 段')).toBeEnabled())
  expect(screen.getByText(subscription.email)).toBeVisible()
  expect(screen.getByLabelText('AI 模型')).toHaveValue('sample')
  expect(screen.queryByText(/確認後才送至/)).toBeNull()
  click('整理選項')
  fireEvent.change(screen.getByLabelText('結束段落'), { target: { value: '1' } })
  expect(button('套用選項')).toBeDisabled()
  click('修改筆記')
  expect(write).toHaveBeenCalledTimes(1)
  expect(call).toHaveBeenCalledTimes(2)
})

test('deep link previews once, waits for confirmation and saves edited content with the original citations only', async () => {
  const call = respond().mockResolvedValueOnce({ ...saved, edited: true })
  const { locate } = setup({ requested: true })
  await ready()
  expect(call).toHaveBeenCalledTimes(1)
  await approve()
  await screen.findByText(isSummary)
  expect(call).toHaveBeenCalledTimes(2)
  expect(protectedPage()).toBe(true)
  fireEvent.click(screen.getAllByText('查看原話')[0])
  click('定位第 2 段')
  expect(locate).toHaveBeenCalledWith('source-1', expect.any(HTMLButtonElement))
  click('編輯整理稿')
  fireEvent.change(screen.getByLabelText('整理摘要'), { target: { value: '僅兩處' } })
  click('移除待辦 1')
  click('收合整理')
  expect(protectedPage()).toBe(true)
  click('接續整理稿')
  expect(screen.getByLabelText('整理摘要')).toHaveValue('僅兩處')
  click('採用並儲存')
  await screen.findByText('已儲存 · 第 1 版')
  expect(protectedPage()).toBe(false)
  expect(call.mock.calls.map(([path, init]) => [path, JSON.parse(String(init?.body))])).toEqual([
    [endpoint + 'preview', { meeting_id: 'qa', first: 1, last: 2, language: 'zh-TW', model: 'sample' }],
    [endpoint + 'generate', { token: 'approval' }],
    [endpoint + 'save', { token: 'approval', content: { ...content, actions: [], summary: { ...content.summary, text: '僅兩處' } } }],
  ])
  expect(call.mock.calls.every(([, init]) => new Headers(init?.headers).get('X-Meethen-Draft') === '1')).toBe(true)
})

test('the first sentence is readable while generating but only a checked draft has actions', async () => {
  let stream!: ReadableStreamDefaultController<Uint8Array>
  const body = new ReadableStream<Uint8Array>({ start(controller) { stream = controller } })
  const headers = { 'Content-Type': 'application/x-ndjson' }
  const call = vi.spyOn(api, 'request').mockResolvedValueOnce(preview)
    .mockImplementationOnce((_path, options, read) => {
      expect(new Headers(options?.headers).get('Accept')).toBe('application/x-ndjson')
      return read!(new Response(body, { headers }))
    })
  setup()
  click('整理會議紀錄')
  await approve()
  const send = (event: unknown) => stream.enqueue(new TextEncoder().encode(JSON.stringify(event) + '\n'))
  send({ type: 'text', field: 'summary', index: 0, text: '先試辦兩間。' })
  expect(await screen.findByText('先試辦兩間。')).toBeVisible()
  expect(screen.getByText('生成中 · 尚未核對')).toBeVisible()
  expect(screen.queryByRole('button', { name: /採用並儲存|編輯整理稿|問 AI 這場會議/ })).toBeNull()
  send({ type: 'result', value: { content } })
  stream.close()
  expect(await screen.findByText(isSummary)).toBeVisible()
  expect(screen.queryByText('先試辦兩間。')).toBeNull()
  expect(button('採用並儲存')).toBeEnabled()
  expect(call).toHaveBeenCalledTimes(2)
})

test('a second revision requires confirmation, and a conflict keeps local edits available to copy', async () => {
  const call = vi.spyOn(api, 'request').mockResolvedValueOnce(saved)
    .mockResolvedValueOnce({ ...preview, revision: 1 }).mockResolvedValueOnce({ content })
    .mockRejectedValueOnce(new api.ApiError(409, 'minutes_conflict'))
  const writeText = vi.fn().mockResolvedValue(undefined)
  vi.stubGlobal('navigator', { clipboard: { writeText } })
  setup({ requested: true, revision: 1 })
  fireEvent.click(await screen.findByRole('button', { name: '重新產生整理稿' }))
  await approve()
  fireEvent.click(await screen.findByRole('button', { name: '編輯整理稿' }))
  const input = screen.getByLabelText('整理摘要')
  fireEvent.change(input, { target: { value: '保留的文字' } })
  click('採用並儲存')
  expect(call).toHaveBeenCalledTimes(3)
  click('確認儲存新版')
  expect(await screen.findByRole('alert')).toHaveTextContent(/已儲存新版/)
  expect(input).toHaveValue('保留的文字')
  click('複製整理結果')
  await screen.findByText('已複製。')
  expect(writeText).toHaveBeenCalledWith(expect.stringContaining('保留的文字 [第 1, 2 段]'))
  expect(writeText.mock.calls[0][0]).toContain('僅供參考')
  expect(writeText.mock.calls[0][0]).not.toContain('保留原筆記')
  click('捨棄草稿')
  click('取消')
  expect(input).toHaveValue('保留的文字')
  click('捨棄草稿')
  click('確認捨棄')
  expect(protectedPage()).toBe(false)
})

test('saved revisions remain readable without a subscription, including stale historical text without source links', async () => {
  document.querySelector('meta[name=meethen-drafts]')!.remove()
  const call = vi.spyOn(api, 'request').mockResolvedValueOnce({ ...saved, revision: 2 })
    .mockResolvedValueOnce({ ...saved, stale: true, sources: [], content: { ...content, summary: { text: '舊版', citations: ['gone'] } } })
  setup({ revision: 2, requested: true })
  await screen.findByText(isSummary)
  click('上一版')
  await screen.findByText('舊版')
  expect(screen.queryByText(isSummary)).toBeNull()
  expect(screen.queryByText('查看原話')).toBeNull()
  expect(screen.queryByText('修改整理稿')).toBeNull()
  expect(await screen.findByRole('alert')).toHaveTextContent(/原文已變更/)
  expect(button('下一版')).toBeVisible()
  expect(api.api.chatgptAccount).not.toHaveBeenCalled()
  expect(call.mock.calls.map(([path]) => path)).toEqual(['/meetings/qa/minutes', '/meetings/qa/minutes?revision=1'])
})

test('edits saved minutes locally, preserving citations and omitting only the selected item without a subscription', async () => {
  document.querySelector('meta[name=meethen-drafts]')!.remove()
  const revised = { ...content, summary: { ...content.summary, text: '兩處試辦。' }, actions: [] }
  const call = vi.spyOn(api, 'request').mockResolvedValueOnce(saved)
    .mockResolvedValueOnce({ ...saved, revision: 2, content: revised, edited: true }).mockResolvedValueOnce(saved)
  setup({ revision: 1, requested: true })
  fireEvent.click(await screen.findByRole('button', { name: '修改整理稿' }))
  const summary = screen.getByLabelText('整理摘要')
  expect(summary).toHaveFocus()
  expect(button('儲存新版')).toBeDisabled()
  click('移除待辦 1')
  expect(button('儲存新版')).toBeEnabled()
  click('復原待辦 1')
  expect(button('儲存新版')).toBeDisabled()
  fireEvent.change(summary, { target: { value: '兩處試辦。' } })
  fireEvent.change(summary, { target: { value: content.summary.text } })
  expect(button('儲存新版')).toBeDisabled()
  fireEvent.change(summary, { target: { value: '兩處試辦。' } })
  click('移除待辦 1')
  click('儲存新版')
  await waitFor(() => expect(button('確認儲存新版')).toHaveFocus())
  click('取消')
  expect(call).toHaveBeenCalledTimes(1)
  click('儲存新版')
  click('確認儲存新版')
  await screen.findByText('已儲存 · 第 2 版')
  expect(screen.getByText('兩處試辦。')).toBeVisible()
  expect(screen.queryByText('確認範圍')).toBeNull()
  expect(protectedPage()).toBe(false)
  expect(call.mock.calls[1][0]).toBe('/meetings/qa/minutes')
  const init = call.mock.calls[1][1]!
  expect(init.method).toBe('POST')
  expect(new Headers(init.headers).has('X-Meethen-Draft')).toBe(false)
  expect(JSON.parse(String(init.body))).toEqual({ expected_revision: 1, content: revised })
  click('上一版')
  await screen.findByText(isSummary)
  expect(screen.queryByText('修改整理稿')).toBeNull()
  expect(api.api.chatgptAccount).not.toHaveBeenCalled()
  expect(call).toHaveBeenCalledTimes(3)
})

test.each(['minutes_conflict', 'preview_changed'])('a local save conflict retains text until explicit discard (%s)', async code => {
  const latest = { ...saved, revision: 2, content: { ...content, summary: { ...content.summary, text: '另一分頁' } } }
  const call = vi.spyOn(api, 'request').mockResolvedValueOnce(saved)
    .mockRejectedValueOnce(new api.ApiError(409, code)).mockResolvedValueOnce(latest)
  setup({ revision: 1, requested: true })
  fireEvent.click(await screen.findByRole('button', { name: '修改整理稿' }))
  click('取消修改')
  expect(screen.getByText(isSummary)).toBeVisible()
  expect(call).toHaveBeenCalledTimes(1)
  click('修改整理稿')
  const field = screen.getByLabelText('整理摘要')
  fireEvent.change(field, { target: { value: '本頁未儲存' } })
  click('儲存新版')
  click('確認儲存新版')
  await screen.findByRole('alert')
  expect(field).toHaveValue('本頁未儲存')
  expect(protectedPage()).toBe(true)
  click('取消修改')
  click('取消')
  expect(field).toHaveValue('本頁未儲存')
  click('取消修改')
  click('確認捨棄')
  await screen.findByText('另一分頁')
  expect(protectedPage()).toBe(false)
  expect(api.api.chatgptAccount).not.toHaveBeenCalled()
  expect(call).toHaveBeenCalledTimes(3)
})

test('even the current revision cannot be edited in an archived meeting', async () => {
  vi.spyOn(api, 'request').mockResolvedValueOnce(saved)
  setup({ revision: 1, requested: true, archived: true })
  const summary = await screen.findByText(isSummary)
  expect(summary).not.toHaveAttribute('role', 'button')
  fireEvent.click(summary)
  expect(screen.queryByRole('button', { name: /問 AI 這場會議|修改這段|會議對話/ })).toBeNull()
  expect(screen.queryByRole('textbox')).toBeNull()
  expect(screen.queryByText('修改整理稿')).toBeNull()
  expect(screen.queryByText('重新產生整理稿')).toBeNull()
  expect(button('複製整理結果')).toBeVisible()
})

test('a pending generation can be cancelled without reusing its approval', async () => {
  let complete!: (value: unknown) => void
  const call = vi.spyOn(api, 'request').mockResolvedValueOnce(preview)
    .mockReturnValueOnce(new Promise(done => { complete = done })).mockResolvedValueOnce({ ...preview, token: 'new' })
  setup()
  click('整理會議紀錄')
  await approve()
  click('取消')
  await act(async () => complete({ content }))
  expect(call.mock.calls[1][1]?.signal?.aborted).toBe(true)
  expect(screen.queryByText(isSummary)).toBeNull()
  expect(screen.queryByText('確認送至 OpenAI')).toBeNull()
  click('再試一次')
  await ready()
  expect(call.mock.calls.at(-1)?.[0]).toBe(endpoint + 'preview')
})

test.each([{ total: 0 }, { total: 2, archived: true }])('does not request an account or send a preview when unavailable %o', async props => {
  const call = vi.spyOn(api, 'request')
  setup({ ...props, requested: true })
  await waitFor(() => expect(screen.queryByText('整理會議紀錄')).toBeNull())
  expect(call).not.toHaveBeenCalled()
  expect(api.api.chatgptAccount).not.toHaveBeenCalled()
})

test('a long meeting previews the entire range and handles an insufficient context without truncation', async () => {
  await i18n.changeLanguage('en')
  const call = vi.spyOn(api, 'request').mockRejectedValueOnce(new api.ApiError(422, 'minutes_range_too_large'))
  const { write } = setup({ total: 1201, note: null })
  click('Organize meeting')
  expect(await screen.findByRole('alert')).toHaveTextContent('larger context')
  expect(call).toHaveBeenCalledTimes(1)
  expect(JSON.parse(String(call.mock.calls[0][1]?.body))).toEqual({ meeting_id: 'qa', first: 1, last: 1201, language: 'en', model: 'sample' })
  click('Write notes')
  expect(write).toHaveBeenCalledTimes(1)
})

test('unavailable models leave the text preview and manual editor accessible without generating', async () => {
  const call = vi.spyOn(api, 'request').mockResolvedValueOnce({ ...preview, subscription: null, subscription_error: 'models_unavailable' })
  const { write } = setup()
  click('整理會議紀錄')
  await screen.findByText(/暫時無法取得可用模型/)
  expect(screen.queryByText('確認送至 OpenAI')).toBeNull()
  click('整理選項')
  fireEvent.click(screen.getByText(/核對使用內容 · 2 段/))
  expect(await screen.findByText(sources[1].text)).toBeVisible()
  click('修改筆記')
  expect(write).toHaveBeenCalledTimes(1)
  expect(call).toHaveBeenCalledTimes(1)
})

test('switching models renews the ticket and never submits the previous choice', async () => {
  const call = vi.spyOn(api, 'request').mockResolvedValueOnce(preview)
    .mockResolvedValueOnce({ ...preview, token: 'other-ticket', subscription: { ...subscription, model: 'other' } })
    .mockResolvedValueOnce({ content })
  setup({ requested: true })
  await ready()
  fireEvent.change(screen.getByLabelText('AI 模型'), { target: { value: 'other' } })
  expect(button('開始整理')).toBeDisabled()
  await approve()
  await screen.findByText(isSummary)
  expect(localStorage.getItem('meethen.chatgpt.model.acc')).toBe('other')
  expect(JSON.parse(String(call.mock.calls[1][1]?.body)).model).toBe('other')
  expect(JSON.parse(String(call.mock.calls[2][1]?.body))).toEqual({ token: 'other-ticket' })
})

test('erroneous citations outside the preview cannot be accepted', async () => {
  const call = vi.spyOn(api, 'request').mockResolvedValueOnce(preview)
    .mockResolvedValueOnce({ content: { ...content, summary: { text: '範圍外的引文', citations: ['missing'] } } })
  setup()
  click('整理會議紀錄')
  await approve()
  expect(await screen.findByRole('alert')).toHaveTextContent('無法核對草稿的引文')
  expect(screen.queryByText('採用並儲存')).toBeNull()
  expect(call).toHaveBeenCalledTimes(2)
})

test('closing a docked edit after reading further does not jump back to the offscreen paragraph', async () => {
  respond()
  const { container } = setup()
  const tools = container.querySelector<HTMLElement>('.meeting-tools')!
  tools.style.position = 'fixed'
  click('整理會議紀錄')
  await approve()
  const line = await screen.findByText(isSummary)
  click('修改這段 · 整理摘要')
  expect(screen.getByLabelText('修改後的文字')).toHaveFocus()
  vi.spyOn(line, 'getBoundingClientRect').mockReturnValue(new DOMRect(260, -1800, 600, 50))
  line.scrollIntoView = vi.fn()
  click('關閉段落工具')
  await waitFor(() => expect(button('收合整理')).toHaveFocus())
  expect(line.scrollIntoView).not.toHaveBeenCalled()
  expect(button('修改這段 · 整理摘要')).toHaveAttribute('aria-expanded', 'false')
})

const approval = { token: 'question', subscription, context: 8192, used: 90,
  tools: true, meetings: 1, sources: [{ id: 'qa', revision: 1, title: '會議甲' }] }
const reply = { answer: '還沒確認。', activities: [], context: 8192, used: 120, stale: [] }
function conversation() {
  const calls = vi.spyOn(api, 'request').mockImplementation(async path => {
    if (path === '/meetings/qa/minutes') return saved
    if (path === endpoint + 'preview') return preview
    if (path === endpoint + 'generate') return { content }
    if (path === '/assistant/history/qa') return { turns: [] }
    if (path === '/assistant/preview') return approval
    if (path === '/assistant/run') return reply
    throw Error('Unexpected request ' + path)
  })
  return (path: string) => calls.mock.calls.filter(([route]) => route === path).map(([,init]) => JSON.parse(String(init?.body)))
}

const question = () => screen.getByLabelText('詢問這場會議')
const previewQuestion = async (text: string) => {
  fireEvent.change(question(), { target: { value: text } })
  await waitFor(() => expect(button('送出')).toBeEnabled())
  click('送出')
  return screen.findByRole('button', { name: '確認送出' })
}

test('paragraphs and the whole meeting use one assistant, retaining the question and verified history', async () => {
  const body = conversation()
  setup({ requested: true, revision: 1 })
  const line = await screen.findByText(isSummary)
  fireEvent.keyDown(line, { key: 'Enter' })
  const confirm = await previewQuestion('只限兩間嗎？')
  expect(body('/assistant/preview')[0]).toMatchObject({
    meeting_id: 'qa', intent: 'ask', question: '只限兩間嗎？', focus: content.summary.text,
    focus_refs: content.summary.citations, scope: 'meeting', history: false,
  })
  expect(body('/assistant/preview')[0].draft).toBeUndefined()
  expect(body('/assistant/run')).toEqual([])
  fireEvent.click(confirm)
  await screen.findByText(reply.answer)
  expect(body('/assistant/run')).toEqual([{ token: 'question' }])
  const input = question()
  fireEvent.change(input, { target: { value: '期限呢？' } })
  fireEvent.click(screen.getByText('確認範圍'))
  expect(input).toHaveValue('期限呢？')
  expect(screen.getByRole('log')).toHaveTextContent(reply.answer)
  click('送出')
  await screen.findByRole('button', { name: '確認送出' })
  expect(body('/assistant/preview')[1]).toMatchObject({
    focus: content.actions[0].text, focus_refs: content.actions[0].citations, history: true, question: '期限呢？',
  })
  click('返回修改')
  click('問 AI 這場會議 · 整理摘要')
  expect(screen.getByRole('log')).toHaveTextContent(reply.answer)
  expect(question()).toHaveValue('期限呢？')
  await previewQuestion('還要討論什麼？')
  expect(body('/assistant/preview')[2]).toMatchObject({ focus: '', history: true })
  expect(body('/assistant/preview')[2].focus_refs ?? []).toEqual([])
  expect(body('/assistant/run')).toHaveLength(1)
})

test('an explicit edit from a selected paragraph uses the draft bridge, shows changes and can be undone', async () => {
  const body = conversation()
  const draft = { ...content, summary: { ...content.summary, text: '僅限兩間。' } }
  vi.spyOn(assistant, 'run').mockResolvedValueOnce({ ...reply, draft })
  setup({ requested: true })
  await approve()
  fireEvent.click(await screen.findByText(isSummary))
  fireEvent.change(screen.getByLabelText('任務'), { target: { value: 'edit' } })
  fireEvent.click(await previewQuestion('精簡這一段'))
  expect(body('/assistant/preview')[0]).toMatchObject({
    intent: 'edit', focus: content.summary.text, focus_refs: content.summary.citations, draft_revision: 0, draft: content,
  })
  await screen.findByText(/已修改草稿/)
  expect(screen.getByRole('region', { name: '本次修改' })).toHaveTextContent(draft.summary.text)
  click('復原上一步')
  expect(screen.getByText(isSummary)).toBeVisible()
  click('重做下一步')
  expect(document.querySelector('[data-item=summary0] > .mr-text')).toHaveTextContent(draft.summary.text)
  expect(body(endpoint + 'save')).toEqual([])
})

test('a phrase across marks and a cited follow-up share one chat and require separate approvals', async () => {
  const body = conversation()
  setup({ requested: true, revision: 1 }, Reader)
  const line = await screen.findByText(isSummary)
  const range = document.createRange()
  range.setStart(line.firstChild!, 1)
  range.setEnd(line.querySelector('mark')!.firstChild!, 1)
  const selection = window.getSelection()!
  selection.removeAllRanges()
  selection.addRange(range)
  fireEvent.mouseUp(line)
  click('問 AI 這段')
  selection.removeAllRanges()
  await previewQuestion('核准了嗎？')
  expect(body('/assistant/preview')[0]).toMatchObject({ focus: '辦兩', focus_refs: content.summary.citations })
  expect(body('/assistant/preview')[0].draft).toBeUndefined()
  click('核對負責人與期限')
  expect(screen.getByRole('complementary', { name: '原話預覽' })).toHaveTextContent(sources[0].text)
  click('接著追問')
  expect(screen.queryByRole('button', { name: '確認送出' })).toBeNull()
  expect(question()).toHaveValue('核准了嗎？')
  expect(body('/assistant/run')).toEqual([])
  await previewQuestion('期限？')
  expect(body('/assistant/preview')[1]).toMatchObject({ focus: '確認範圍', focus_refs: ['source-0'] })
  expect(body('/assistant/run')).toEqual([])
})

test('a new paragraph cancels the pending preview and rejects a late grant without clearing the question', async () => {
  const body = conversation()
  let release!: (value: typeof approval) => void
  const preview = vi.spyOn(assistant, 'preview').mockReturnValueOnce(new Promise(resolve => { release = resolve }))
  setup({ requested: true, revision: 1 })
  fireEvent.click(await screen.findByText(isSummary))
  fireEvent.change(question(), { target: { value: '什麼時候？' } })
  await waitFor(() => expect(button('送出')).toBeEnabled())
  click('送出')
  expect(preview.mock.calls[0][1].aborted).toBe(false)
  fireEvent.click(screen.getByText('確認範圍'))
  expect(preview.mock.calls[0][1].aborted).toBe(true)
  await act(async () => release(approval))
  expect(screen.queryByRole('button', { name: '確認送出' })).toBeNull()
  expect(question()).toHaveValue('什麼時候？')
  expect(body('/assistant/run')).toEqual([])
})

test('an unapplied manual edit blocks a chat switch, saving and leaving until the reader acts', async () => {
  const call = respond()
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
  setup({ requested: true })
  await approve()
  const line = await screen.findByText(isSummary)
  click('修改這段 · 待辦 1')
  const edit = screen.getByLabelText('修改後的文字')
  fireEvent.change(edit, { target: { value: '自己補上' } })
  fireEvent.click(line)
  expect(confirm).toHaveBeenCalledOnce()
  expect(edit).toHaveValue('自己補上')
  expect(screen.queryByRole('region', { name: '會議對話' })).toBeNull()
  expect(button('收合整理')).toBeDisabled()
  expect(button('採用並儲存')).toBeDisabled()
  click('套用到草稿')
  expect(screen.getByText('自己補上')).toBeVisible()
  expect(button('採用並儲存')).toBeEnabled()
  click('復原這段修改')
  expect(screen.getByText('確認範圍')).toBeVisible()
  expect(call).toHaveBeenCalledTimes(2)
})

test('editing a repeated selection preserves the exact offset, then protects the rewrite if access changes', async () => {
  const text = '試辦兩間，最後仍是兩間。'
  const content = { ...saved.content, summary: { ...saved.content.summary, text } }
  const calls = vi.spyOn(api, 'request').mockResolvedValueOnce({ ...saved, content })
  const { archive } = setup({ requested: true, revision: 1 }, Reader)
  const line = (await screen.findAllByText('兩間'))[0].parentElement!
  const select = (index: number) => {
    const range = document.createRange()
    range.selectNodeContents(line.querySelectorAll('mark')[index])
    const selection = window.getSelection()!
    selection.removeAllRanges()
    selection.addRange(range)
    fireEvent.mouseUp(line)
    selection.removeAllRanges()
  }
  select(1)
  click('修改')
  const edit = screen.getByLabelText('修改後的文字') as HTMLTextAreaElement
  expect(edit.selectionStart).toBe(text.lastIndexOf('兩間'))
  expect(edit.selectionEnd).toBe(edit.selectionStart + 2)
  fireEvent.change(edit, { target: { value: '仍只有兩間門市。' } })
  select(0)
  click('修改')
  expect(edit).toHaveValue('仍只有兩間門市。')
  expect(edit.selectionStart).toBe(edit.selectionEnd)
  expect(protectedPage()).toBe(true)
  select(1)
  archive()
  expect(screen.queryByRole('group', { name: '選取文字工具' })).toBeNull()
  expect(screen.queryByRole('button', { name: '問 AI 這段' })).toBeNull()
  expect(screen.queryByRole('button', { name: '修改' })).toBeNull()
  expect(edit).toHaveValue('仍只有兩間門市。')
  expect(edit).toHaveAttribute('readonly')
  expect(button('套用到草稿')).toBeDisabled()
  expect(protectedPage()).toBe(true)
  expect(calls).toHaveBeenCalledOnce()
})

test('local paragraph edits on a saved version survive language switches and create only a draft', async () => {
  document.querySelector('meta[name=meethen-drafts]')!.remove()
  const call = vi.spyOn(api, 'request').mockResolvedValueOnce(saved)
  setup({ revision: 1, requested: true })
  fireEvent.click(await screen.findByText('確認範圍'))
  fireEvent.change(screen.getByLabelText('修改後的文字'), { target: { value: '確認門市範圍' } })
  await act(async () => { await i18n.changeLanguage('en') })
  expect(screen.getByLabelText('New wording')).toHaveValue('確認門市範圍')
  expect(protectedPage()).toBe(true)
  click('Apply to draft')
  expect(button('Save new revision')).toBeEnabled()
  click('Undo paragraph edit')
  expect(screen.getByText('確認範圍')).toBeVisible()
  expect(button('Save new revision')).toBeDisabled()
  expect(call).toHaveBeenCalledTimes(1)
})

test('topic filters and marks only change the local reading view', async () => {
  const tagged = { ...content, summary: { text: '預估 12.35 歐元，不含語音辨識。', citations: ['source-0'] },
    highlights: [{ text: '語音辨識成本尚未確認。', citations: ['source-1'] }] }
  const call = vi.spyOn(api, 'request').mockResolvedValueOnce({ ...saved, content: tagged })
  setup({ revision: 1, requested: true })
  expect(topics(tagged, 'zh-TW')).toContain('語音辨識')
  expect(markings(tagged.summary.text, ['語音辨識'])).toHaveLength(3)
  fireEvent.click(await screen.findByText('#語音辨識'))
  expect(screen.queryByText('確認範圍')).toBeNull()
  click('隱藏標記')
  expect(screen.getByText(tagged.summary.text)).toBeVisible()
  click('全部')
  expect(screen.getByText('確認範圍')).toBeVisible()
  expect(call).toHaveBeenCalledTimes(1)
})

test('search treats punctuation literally, copies just the visible rows, and leaves the full save intact', async () => {
  const writeText = vi.fn().mockResolvedValue(undefined)
  vi.stubGlobal('navigator', { clipboard: { writeText } })
  const result = { ...content, actions: [
    { text: '留在本機', citations: ['source-1'] },
    { text: '確認 A+B (TW)', citations: ['source-0'] },
  ] }
  const call = vi.spyOn(api, 'request').mockResolvedValueOnce(preview)
    .mockResolvedValueOnce({ content: result }).mockResolvedValueOnce({ ...saved, content: result })
  setup({ requested: true })
  await approve()
  fireEvent.click(await screen.findByRole('button', { name: '搜尋整理稿' }))
  const input = screen.getByRole('searchbox', { name: '搜尋整理稿' })
  fireEvent.change(input, { target: { value: '[.*' } })
  expect(screen.getByText('沒有符合的段落')).toBeVisible()
  expect(button('複製篩選結果')).toBeDisabled()
  fireEvent.change(input, { target: { value: 'a+b (tw)' } })
  expect(screen.getByText('A+B (TW)').tagName).toBe('MARK')
  expect(screen.queryByText(isSummary)).toBeNull()
  click('複製篩選結果')
  expect(await screen.findByText('已複製篩選結果。')).toBeVisible()
  const excerpt = writeText.mock.calls[0][0]
  expect(excerpt).toContain('整理稿節錄')
  expect(excerpt).toContain('確認 A+B (TW) [第 1 段]')
  expect(excerpt).not.toMatch(/試辦兩間|留在本機/)
  expect(button('儲存整份整理稿')).toBeVisible()
  click('前往儲存')
  await waitFor(() => expect(screen.getByRole('group', { name: '儲存整理稿' })).toHaveFocus())
  expect(call).toHaveBeenCalledTimes(2)
  click('儲存整份整理稿')
  await screen.findByText('已儲存 · 第 1 版')
  expect(JSON.parse(String(call.mock.calls[2][1]?.body))).toMatchObject({ content: result })
})

test('late replies to a paragraph question leave another editor focused', async () => {
  conversation()
  let release!: (value: typeof reply) => void
  const run = vi.spyOn(assistant, 'run').mockReturnValueOnce(new Promise(resolve => { release = resolve }))
  const { container } = setup({ requested: true, revision: 1 })
  fireEvent.click(await screen.findByText(isSummary))
  fireEvent.click(await previewQuestion('請白話解釋'))
  await waitFor(() => expect(run).toHaveBeenCalledOnce())
  const note = container.appendChild(document.createElement('textarea'))
  note.focus()
  await act(async () => release(reply))
  expect(await screen.findByText(reply.answer)).toBeVisible()
  expect(note).toHaveFocus()
})

test('price comparisons and uncertainty outrank sequence numbers and repeated topics', () => {
  const text = '第 109 案的語音辨識預估為 12.35 歐元，上限 12.50 歐元。'
  expect(markings(text, ['語音辨識']).map(x => text.slice(x.start, x.end)))
    .toEqual(['預估', '12.35 歐元', '12.50 歐元'])
  const date = '7 月 19 日的會議未正式決定由誰接手。'
  expect(markings(date, []).map(x => date.slice(x.start, x.end))).toEqual(['7 月 19 日', '未正式決定'])
  const amounts = '下週五送審，預估二十萬元。'
  expect(markings(amounts, []).map(x => amounts.slice(x.start, x.end))).toEqual(['下週五', '預估', '二十萬元'])
  const repeated = '第 20 案先試辦兩間門市，兩間合計預估二十萬元，另加 50 美元。'
  expect(markings(repeated, []).map(x => repeated.slice(x.start, x.end))).toEqual(['預估', '二十萬元', '50 美元'])
  expect(markings(repeated, [], true).map(x => repeated.slice(x.start, x.end)))
    .toEqual(['兩間', '兩間', '預估', '二十萬元', '50 美元'])
  const passages = '第 41、42 段、第 59–60 段、第 61-62 段與 63 至 64 段都有提到週五的 42 元。'
  expect(markings(passages, [], true).map(x => passages.slice(x.start, x.end))).toEqual(['週五', '42 元'])
})

test('IME composition cannot dismiss a paragraph edit or submit an assistant question', async () => {
  const body = conversation()
  setup({ requested: true, revision: 1 })
  fireEvent.click(await screen.findByText(isSummary))
  const input = question()
  fireEvent.change(input, { target: { value: '何時開始？' } })
  await waitFor(() => expect(button('送出')).toBeEnabled())
  fireEvent.keyDown(input, { key: 'Enter', isComposing: true })
  fireEvent.keyDown(input, { key: 'Escape', isComposing: true })
  fireEvent.keyDown(input, { key: 'Escape', keyCode: 229 })
  expect(input).toBeVisible()
  click('修改這段 · 整理摘要')
  const edit = screen.getByLabelText('修改後的文字')
  fireEvent.keyDown(edit, { key: 'Escape', isComposing: true })
  fireEvent.keyDown(edit, { key: 'Escape', keyCode: 229 })
  expect(edit).toBeVisible()
  click('取消這次修改')
  expect(question()).toHaveValue('何時開始？')
  expect(body('/assistant/preview')).toEqual([])
})
