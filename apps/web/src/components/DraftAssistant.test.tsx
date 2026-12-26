import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render as mount, screen, waitFor } from '@testing-library/react'
import { StrictMode, type ComponentProps, type ReactElement } from 'react'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import * as api from '../api'
import i18n from '../i18n'
import { defaultPreferences } from '../preferences'
import { DraftAssistant } from './DraftAssistant'

const question = '夜間維修會影響哪一班？'
const rows = ['夜間維修只改末班車。', '備註僅供內部查閱。', '若雨勢過大則順延。', '會後補發時刻表。']
  .map((text, i) => ({
    id: 'r' + i, text, meeting_id: 'shift', meeting_title: '班表核對', meeting_date: '2026-09-21',
    meeting_created_at: '2026-09-21T01:00:00Z', speaker: '小葉', start_ms: i * 2000,
  }))
const subscription = { account_id: 'profile-A', email: 'draft@example.org', model: 'model-A', model_name: 'Draft Model A' }
const preview = { token: 'local-token', sources: rows, subscription }
function SearchDraft(props: Partial<ComponentProps<typeof DraftAssistant>>) {
  return <DraftAssistant scopeLabel="選定會議" meetingIds={['shift']} segmentIds={[]} question={question} {...props}/>
}
function render(element: ReactElement) {
  const client = new QueryClient()
  return mount(element, { wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider> })
}
const answer = {
  draft: '維修只影響末班車，雨勢大則順延。', follow_up: '幾點決定是否順延？',
  claims: [
    { text: '只影響末班車', kind: 'fact', citations: ['r0'] },
    { text: '雨天可能改期', kind: 'caution', citations: ['r0', 'r2'] },
  ],
}
const base = '/workspace/ai/'
const button = (name: string) => screen.getByRole('button', { name })
const click = (name: string) => fireEvent.click(button(name))
const start = async () => fireEvent.click(await screen.findByRole('button', { name: '開始擬稿' }))
async function draft() {
  if (!screen.queryByRole('textbox', { name: '建議草稿' })) {
    fireEvent.click(await screen.findByRole('button', { name: '編輯草稿' }))
  }
  return screen.getByRole('textbox', { name: '建議草稿' })
}

function held() {
  let resolve!: (value: unknown) => void
  const promise = new Promise<unknown>(done => { resolve = done })
  return { resolve, promise }
}

const writeText = vi.fn()
const mock = () => vi.spyOn(api, 'request')
beforeEach(async () => {
  writeText.mockReset()
  vi.stubGlobal('navigator', { clipboard:{ writeText } })
  await i18n.changeLanguage('zh-TW')
  vi.spyOn(api.api, 'chatgptAccount').mockResolvedValue({ status: 'connected', ...subscription })
  vi.spyOn(api.api, 'chatgptModels').mockResolvedValue([{ id: subscription.model, name: subscription.model_name, is_default: true }])
})
afterEach(() => {
  document.querySelector('meta[name=meethen-preferences]')?.remove()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

test('formats the AI draft, checks code before copying and keeps edits as plain text', async () => {
  const formatted = { ...answer, draft: '## 通知\n\n```ts\n  notify()\n```', follow_up: '**確認**時間？' }
  const send = mock().mockResolvedValueOnce(preview).mockResolvedValueOnce(formatted).mockResolvedValue(undefined)
  render(<SearchDraft defaultOpen/>)
  await start()
  expect(await screen.findByRole('heading', { level: 2, name: '通知' })).toBeVisible()
  expect(screen.getByText('確認').tagName).toBe('STRONG')
  click('複製程式碼')
  await waitFor(() => expect(writeText).toHaveBeenCalledWith('  notify()'))
  expect(send.mock.calls[2][0]).toBe(base + 'check')
  expect(send.mock.calls[2][1]?.body).toBe(send.mock.calls[1][1]?.body)
  const field = await draft()
  expect(field).toHaveValue(formatted.draft)
  fireEvent.change(field, { target: { value: '**手改**' } })
  click('完成編輯')
  expect(screen.getByText('**手改**')).toBeVisible()
  click('複製草稿')
  await waitFor(() => expect(writeText).toHaveBeenLastCalledWith('**手改**'))
})

test('preference changes allow verified copying but the next send requires a fresh review', async () => {
  document.head.insertAdjacentHTML('beforeend', '<meta name="meethen-preferences">')
  const option = { id: 'demo:writer', name: 'Writer', kind: 'llm', provider: 'Demo', host: 'demo.invalid',
    source: 'compatible', generation: 'current', available: true, remote: true, capabilities: [] }
  const target = { ...option, model: option.id, account_id: option.generation, email: null, revision: 1 }
  const settings = { ...defaultPreferences, revision: 1, llm: 'shared:other' }
  const client = new QueryClient()
  client.setQueryData(['workspace-models'], [option])
  client.setQueryData(['preferences'], settings)
  client.setQueryData(['processing', 'shift', undefined], { options: { model: option.id } })
  const check = held()
  const send = mock().mockResolvedValueOnce([]).mockResolvedValueOnce({ ...preview, subscription: target }).mockResolvedValueOnce(answer)
    .mockReturnValueOnce(check.promise)
    .mockResolvedValueOnce({ ...preview, token: 'stale-token', subscription: target })
    .mockResolvedValueOnce([]).mockResolvedValueOnce({ ...settings, revision: 3, favorites: [option.id] }).mockResolvedValueOnce([option])
  mount(<QueryClientProvider client={client}><SearchDraft defaultOpen/></QueryClientProvider>)
  await start()
  expect(JSON.parse(String(send.mock.calls[1][1]?.body)).model).toBe(option.id)
  fireEvent.change(await draft(), { target: { value: '我的修改' } })
  act(() => { client.setQueryData(['preferences'], { ...settings, revision: 2, ai: { ...settings.ai, instructions: '新偏好' } }) })
  fireEvent.click(await screen.findByRole('button',{name:/AI 模型.*Writer/}))
  fireEvent.click(await screen.findByText(/隨附偏好/))
  await screen.findByText('新偏好')
  fireEvent.keyDown(document.activeElement!,{key:'Escape'})
  click('複製草稿')
  expect(send.mock.calls[3][0]).toBe(base + 'check')
  expect(JSON.parse(String(send.mock.calls[3][1]?.body)).token).toBe(preview.token)
  act(() => { client.setQueryData(['preferences'], { ...settings, revision: 3, favorites: [option.id] }) })
  await waitFor(() => expect(screen.queryByText('新偏好')).toBeNull())
  await act(async () => check.resolve(undefined))
  expect(writeText.mock.calls[0][0]).toBe('我的修改')
  fireEvent.change(screen.getByRole('textbox', { name: '繼續追問' }), { target: { value: '還有呢？' } })
  click('送出')
  expect(await screen.findByRole('alert')).toHaveTextContent('帳號、授權或模型已變更')
  expect(send.mock.calls.map(([path]) => path)).toEqual([
    '/workspace/minutes-clients', base + 'preview', base + 'generate', base + 'check', base + 'preview',
    '/workspace/minutes-clients', '/workspace/preferences', '/workspace/models',
  ])
  expect(JSON.stringify(send.mock.calls)).not.toContain('我的修改')
})

test('draft effort refreshes only the local preview and each follow-up sends its own level', async () => {
  document.head.insertAdjacentHTML('beforeend', '<meta name="meethen-preferences">')
  const model = { id:'demo:writer', name:'Writer', kind:'llm', provider:'Demo', host:'demo.invalid',
    source:'openai', generation:'current', available:true, remote:true, thinking:['low','max'] }
  const target = { ...model, model:model.id, account_id:model.generation, email:null, revision:1 }
  const calls = mock().mockImplementation(async (path,init)=>{
    if (path==='/workspace/preferences') return {...defaultPreferences, revision:1, llm:model.id}
    if (path==='/workspace/models') return [model]
    if (path.endsWith('/processing')) return {options:{model:''}}
    const sent = JSON.parse(String(init?.body))
    if (path===base+'preview') return {...preview,subscription:{...target,effort:sent.reasoning==='auto'?null:sent.reasoning}}
    if (path===base+'generate') return answer
    throw Error(path)
  })
  const sent = () => calls.mock.calls.filter(([path])=>path===base+'generate').map(([,init])=>JSON.parse(String(init?.body)).reasoning)
  render(<SearchDraft defaultOpen/>)
  await screen.findByRole('button',{name:'開始擬稿'})
  const picker = screen.getByRole('button',{name:/AI 模型.*Writer.*Auto/})
  fireEvent.click(picker)
  fireEvent.keyDown(document.activeElement!,{key:'ArrowRight'})
  await screen.findByRole('button',{name:'開始擬稿'})
  expect(screen.getByRole('radio',{name:'Low'})).toHaveFocus()
  fireEvent.click(screen.getByRole('radio',{name:'Max'}))
  expect(sent()).toEqual([])
  await start()
  await draft()
  expect(sent()).toEqual(['max'])
  fireEvent.click(screen.getByRole('button',{name:/AI 模型.*Writer.*Max/}))
  fireEvent.click(screen.getByRole('radio',{name:'Auto'}))
  fireEvent.change(screen.getByRole('textbox',{name:'繼續追問'}),{target:{value:'補充說明'}})
  click('送出')
  await waitFor(()=>expect(sent()).toEqual(['max','auto']))
})

test('stopping a workspace draft clears streamed text before it can be copied', async () => {
  document.head.insertAdjacentHTML('beforeend', '<meta name="meethen-preferences">')
  const option = { id: 'demo:writer', name: 'Writer', kind: 'llm', provider: 'Demo', host: 'demo.invalid',
    source: 'compatible', generation: 'current', available: true, remote: true, capabilities: [] }
  const target = { ...option, model: option.id, account_id: option.generation, email: null, revision: 1 }
  const stopped = vi.fn()
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{"type":"text","field":"answer","index":0,"text":"暫稿"}\n'))
    },
    cancel: stopped,
  })
  vi.stubGlobal('fetch', vi.fn(async (path: string) => {
    if (path.endsWith('/workspace/preferences')) return Response.json({ ...defaultPreferences, revision: 1, llm: option.id })
    if (path.endsWith('/workspace/models')) return Response.json([option])
    if (path.endsWith('/processing')) return Response.json({ options: { model: '' } })
    if (path.endsWith('/preview')) return Response.json({ ...preview, subscription: target })
    if (path.endsWith('/generate')) return new Response(stream, { headers: { 'Content-Type': 'application/x-ndjson' } })
    throw Error('Unexpected operation')
  }))
  render(<SearchDraft defaultOpen/>)
  await start()
  expect(await screen.findByText('暫稿')).toBeVisible()
  click('取消')
  expect(screen.queryByText('暫稿')).toBeNull()
  expect(screen.queryByRole('button', { name: '複製草稿' })).toBeNull()
  expect(button('重新預覽原話')).toBeEnabled()
  expect(stopped).toHaveBeenCalledOnce()
})

test('switching to a different model gets a fresh review without bringing excluded quotes back', async () => {
  const memory = new Map<string, string>()
  const setItem = vi.fn((key: string, value: string) => memory.set(key, value))
  vi.stubGlobal('localStorage', { getItem: (key: string) => memory.get(key) ?? null, setItem })
  const alternate = { ...subscription, model: 'special', model_name: 'Alternative' }
  vi.mocked(api.api.chatgptModels).mockResolvedValue([
    { id: subscription.model, name: subscription.model_name, is_default: true },
    { id: alternate.model, name: alternate.model_name, is_default: false },
  ])
  const send = mock().mockResolvedValueOnce(preview)
    .mockResolvedValueOnce({ ...preview, subscription: alternate, token: 'second-token' })
    .mockResolvedValueOnce(answer).mockResolvedValueOnce(undefined)
  render(<SearchDraft defaultOpen/>)
  fireEvent.click((await screen.findAllByRole('checkbox'))[1])
  fireEvent.change(screen.getByRole('combobox', { name: 'AI 模型' }), { target: { value: alternate.model } })
  await waitFor(() => expect(send).toHaveBeenCalledTimes(2))
  expect((await screen.findAllByRole('checkbox'))[1]).not.toBeChecked()
  await start()
  expect(await draft()).toHaveValue(answer.draft)
  click('複製草稿')
  await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1))
  const bodies = send.mock.calls.map(([, options]) => JSON.parse(String(options?.body)))
  expect(bodies.map(body => body.model)).toEqual([subscription.model, 'special', 'special', 'special'])
  expect(setItem).toHaveBeenCalledWith('meethen.chatgpt.model.' + subscription.account_id, alternate.model)
  expect(bodies[2]).toEqual({ ...bodies[1], token: 'second-token', selected: ['r0', 'r2', 'r3'] })
  expect(bodies[3]).toEqual(bodies[2])
})

test('follow-ups carry only the immediately preceding AI turn and reviewed quotes, and never local edits', async () => {
  const selected = [rows[0], rows[2]]
  const ids = selected.map(row => row.id)
  const second = { ...answer, draft: '大雨會順延。' }
  const send = mock().mockResolvedValueOnce(preview).mockResolvedValueOnce(answer)
    .mockResolvedValueOnce({ ...preview, sources: selected, token: 'second' }).mockResolvedValueOnce(second)
    .mockResolvedValueOnce({ ...preview, sources: selected, token: 'third' }).mockResolvedValueOnce(answer)
    .mockResolvedValueOnce(undefined)
  render(<SearchDraft defaultOpen/>)
  const boxes = await screen.findAllByRole('checkbox')
  fireEvent.click(boxes[1])
  fireEvent.click(boxes[3])
  await start()
  const local = '手改過的草稿'
  fireEvent.change(await draft(), { target: { value: local } })
  const ask = screen.getByRole('textbox', { name: '繼續追問' })
  expect(screen.getByText('附上上一輪問答和 2 段原話')).toBeVisible()
  fireEvent.change(ask, { target: { value: '𠮷'.repeat(501) } })
  expect(button('送出')).toBeDisabled()
  const more = '下雨的話呢？'
  fireEvent.change(ask, { target: { value: more } })
  fireEvent.keyDown(ask, { key: 'Enter', isComposing: true })
  fireEvent.keyDown(ask, { key: 'Enter', shiftKey: true })
  expect(send).toHaveBeenCalledTimes(2)
  fireEvent.keyDown(ask, { key: 'Enter' })
  expect(await screen.findByText(second.draft, { selector: '.ai-markdown p' })).toBeVisible()
  fireEvent.click(screen.getByText('查看先前對話 (1)'))
  expect(screen.getByText(local)).toBeVisible()
  expect(ask).toHaveValue('')
  const last = '換成一句話。'
  fireEvent.change(ask, { target: { value: last } })
  click('送出')
  await screen.findByText('查看先前對話 (2)')
  expect(await draft()).toHaveValue(answer.draft)
  click('複製草稿')
  await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1))
  const bodies = send.mock.calls.map(([, options]) => JSON.parse(String(options?.body)))
  expect(bodies[2]).toEqual({ ...bodies[0], question: more, previous: { question, draft: answer.draft }, segment_ids: ids })
  expect(bodies[3]).toEqual({ ...bodies[2], token: 'second', selected: ids })
  expect(bodies[4]).toEqual({ ...bodies[0], question: last, previous: { question: more, draft: second.draft }, segment_ids: ids })
  expect(bodies[5]).toEqual({ ...bodies[4], token: 'third', selected: ids })
  expect(bodies[6]).toEqual(bodies[5])
  expect(JSON.stringify(bodies)).not.toContain(local)
})

test.each(['account', 'quote', 'model'])('never follows a changed %s silently', async changed => {
  const refreshed = {
    ...preview,
    sources: changed === 'quote' ? [{ ...rows[0], text: '內容已更新' }, ...rows.slice(1)] : rows,
    subscription: changed === 'quote' ? subscription :
      { ...subscription, [changed === 'account' ? 'account_id' : 'model']: 'other' },
  }
  const send = mock().mockResolvedValueOnce(preview).mockResolvedValueOnce(answer).mockResolvedValueOnce(refreshed)
  render(<SearchDraft defaultOpen/>)
  await start()
  fireEvent.change(await screen.findByRole('textbox', { name: '繼續追問' }), { target: { value: '幾點？' } })
  click('送出')
  expect(await screen.findByRole('alert')).toHaveTextContent(changed === 'quote' ? '原話已變更' : '帳號、授權或模型已變更')
  expect(await draft()).toHaveValue(answer.draft)
  expect(send.mock.calls.map(([path]) => path)).toEqual([base + 'preview', base + 'generate', base + 'preview'])
})

test('stopping an in-flight follow-up keeps the unsent wording and ignores a late result', async () => {
  const waiting = held()
  const send = mock().mockResolvedValueOnce(preview).mockResolvedValueOnce(answer)
    .mockResolvedValueOnce({ ...preview, token: 'next' }).mockReturnValueOnce(waiting.promise)
  render(<SearchDraft defaultOpen/>)
  await start()
  const ask = await screen.findByRole('textbox', { name: '繼續追問' })
  fireEvent.change(ask, { target: { value: '幾點？' } })
  click('送出')
  await waitFor(() => expect(send).toHaveBeenCalledTimes(4))
  click('取消')
  expect(send.mock.calls[3][1]?.signal?.aborted).toBe(true)
  await act(async () => waiting.resolve({ ...answer, draft: '遲來的回答' }))
  expect(ask).toHaveValue('幾點？')
  expect(await draft()).toHaveValue(answer.draft)
})

test('only previews locally on expansion, sends exactly the reviewed selection, and checks the source before copying', async () => {
  const send = mock().mockResolvedValueOnce(preview).mockResolvedValueOnce(answer).mockResolvedValueOnce(undefined)
  render(<SearchDraft caseId="folder" segmentIds={rows.map(s => s.id)}/>)
  expect(send).not.toHaveBeenCalled()
  click('用原話擬短答')
  const choices = await screen.findAllByRole('checkbox')
  expect(choices).toHaveLength(4)
  choices.forEach(input => expect(input).toBeChecked())
  await screen.findByText(subscription.email)
  expect(screen.getByRole('combobox', { name: 'AI 模型' })).toHaveDisplayValue(subscription.model_name)
  expect(screen.getByRole('combobox', { name: 'AI 模型' })).toHaveValue(subscription.model)
  click('取消全選')
  expect(button('開始擬稿')).toBeDisabled()
  for (const i of [3, 2, 0]) fireEvent.click(choices[i])
  expect(send).toHaveBeenCalledTimes(1)
  await start()
  const field = await draft()
  expect(window.dispatchEvent(new Event('beforeunload', { cancelable:true }))).toBe(false)
  expect(writeText).not.toHaveBeenCalled()
  fireEvent.click(screen.getByText('逐項依據 (2)'))
  fireEvent.click(screen.getByText('雨天可能改期'))
  const link = screen.getAllByRole('link').at(-1)
  expect(link).toHaveAttribute('href', '/meetings/shift?tab=transcript&segment=r2&case=folder')
  expect(link).toHaveAttribute('target', '_blank')
  expect(screen.getAllByText(rows[2].text).some(node => node.closest('.da-claim[open]'))).toBe(true)
  fireEvent.change(field, { target: { value: '本機調整後的末班車說明' } })
  click('複製草稿')
  await waitFor(() => expect(writeText).toHaveBeenCalledWith('本機調整後的末班車說明'))
  const body = { question, model: subscription.model, mode: 'reply', case_id: 'folder', meeting_ids: ['shift'], segment_ids: rows.map(s => s.id), language: 'zh-TW' }
  const approved = { ...body, token: preview.token, selected: ['r0', 'r2', 'r3'] }
  expect(send.mock.calls.map(([url]) => url)).toEqual(['preview', 'generate', 'check'].map(step => base + step))
  expect(send.mock.calls.map(([, o]) => JSON.parse(String(o?.body)))).toEqual([body, approved, approved])
  for (const [, options] of send.mock.calls) expect(options).toMatchObject({
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Meethen-Draft': '1' }, signal: expect.any(AbortSignal),
  })
})

test('keeps edits through collapse and failed checks, requires a new token for another draft, and never sends the draft', async () => {
  const send = mock().mockResolvedValueOnce(preview).mockResolvedValueOnce(answer)
    .mockRejectedValueOnce(new api.ApiError(410, 'preview_expired'))
    .mockResolvedValueOnce({ ...preview, token: 'next' }).mockResolvedValueOnce(answer).mockResolvedValueOnce(undefined)
  render(<SearchDraft defaultOpen/>)
  fireEvent.click((await screen.findAllByRole('checkbox'))[1])
  await start()
  const local = '只在本機修改這份建議'
  fireEvent.change(await draft(), { target: { value: local } })
  click('用原話擬短答')
  click('用原話擬短答')
  expect(await draft()).toHaveValue(local)
  click('複製草稿')
  expect(await screen.findByRole('alert')).toHaveTextContent('過期')
  expect(writeText).not.toHaveBeenCalled()
  click('重新預覽原話')
  click('繼續編輯')
  expect(await draft()).toHaveValue(local)
  click('重新預覽原話')
  click('捨棄修改並重選')
  expect((await screen.findAllByRole('checkbox'))[1]).not.toBeChecked()
  await start()
  fireEvent.change(await draft(), { target: { value: local } })
  click('複製草稿')
  await waitFor(() => expect(writeText).toHaveBeenCalledWith(local))
  expect(send.mock.calls.map(([url]) => url)).toEqual(['preview', 'generate', 'check', 'preview', 'generate', 'check'].map(step => base + step))
  expect(send.mock.calls[4][1]?.body).toContain('next')
  expect(JSON.stringify(send.mock.calls)).not.toContain(local)
})

test('changing quotes while checking the source cancels copying but keeps the local edit', async () => {
  const check = held()
  const send = mock().mockResolvedValueOnce(preview).mockResolvedValueOnce(answer)
    .mockReturnValueOnce(check.promise)
  const { rerender } = render(<SearchDraft defaultOpen/>)
  await start()
  fireEvent.change(await draft(), { target: { value: '手改的文字' } })
  click('複製草稿')
  expect(send.mock.calls[2][0]).toBe(base + 'check')
  rerender(<SearchDraft segmentIds={['r1']}/>)
  expect(send.mock.calls[2][1]?.signal?.aborted).toBe(true)
  await act(async () => check.resolve(undefined))
  expect(writeText).not.toHaveBeenCalled()
  fireEvent.click(screen.getByText('找回上一組原話的手改文字'))
  expect(screen.getByDisplayValue('手改的文字')).toBeVisible()
})

test('can retrieve local edits but cannot reuse consent after changing sources', async () => {
  mock().mockResolvedValueOnce(preview).mockResolvedValueOnce(answer).mockResolvedValueOnce({ token: 'new', sources: [] })
  const { rerender } = render(<SearchDraft defaultOpen caseId="one"/>)
  await start()
  fireEvent.change(await draft(), { target: { value: '未帶回的文字' } })
  rerender(<SearchDraft meetingIds={[]} caseId="one"/>)
  expect(screen.queryByRole('button', { name: '開始擬稿' })).toBeNull()
  expect(screen.getByText('找回上一組原話的手改文字')).toBeVisible()
  const back = new Event('beforeunload', { cancelable: true })
  window.dispatchEvent(back)
  expect(back.defaultPrevented).toBe(true)
  rerender(<SearchDraft defaultOpen question="另一題" caseId="one"/>)
  rerender(<SearchDraft caseId="one"/>)
  fireEvent.click(screen.getByText('找回上一組原話的手改文字'))
  expect(screen.getByDisplayValue('未帶回的文字')).toBeVisible()
  click('清除上次手改文字')
  expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(true)
  expect(screen.queryByDisplayValue('未帶回的文字')).toBeNull()
  expect(screen.queryByRole('button', { name: '複製草稿' })).toBeNull()
})

test('cancelling or changing sources isolates late responses, including in StrictMode', async () => {
  const old = held(), next = held()
  const send = mock().mockResolvedValueOnce(preview).mockReturnValueOnce(old.promise)
    .mockResolvedValueOnce({ ...preview, token: 'new' }).mockReturnValueOnce(next.promise)
    .mockResolvedValueOnce({ token: 'empty', sources: [] })
  const view = (scope: string) => <StrictMode><SearchDraft defaultOpen caseId={scope}/></StrictMode>
  const { rerender } = render(view('first'))
  await start()
  expect(window.dispatchEvent(new Event('beforeunload', { cancelable:true }))).toBe(false)
  click('取消')
  expect(send.mock.calls[1][1]?.signal?.aborted).toBe(true)
  expect(window.dispatchEvent(new Event('beforeunload', { cancelable:true }))).toBe(true)
  click('重新預覽原話')
  await start()
  expect(send.mock.calls[3][1]?.body).toContain('new')
  await act(async () => old.resolve(answer))
  expect(screen.queryByDisplayValue(answer.draft)).toBeNull()
  rerender(view('second'))
  expect(send.mock.calls[3][1]?.signal?.aborted).toBe(true)
  await act(async () => next.resolve(answer))
  expect(await screen.findByText(/找不到相符/)).toBeVisible()
  expect(screen.queryByDisplayValue(answer.draft)).toBeNull()
  expect(send).toHaveBeenCalledTimes(5)
})

test('supports English, changes mode and question without implicit consent, and counts whole Unicode code points', async () => {
  await i18n.changeLanguage('en')
  const send = mock().mockResolvedValue({ subscription, token: 'new', sources: [{ ...rows[0], text: '𠮷'.repeat(16000) }, rows[1]] })
  render(<SearchDraft defaultOpen question=""/>)
  const ask = screen.getByRole('textbox', { name: 'What would you like to answer?' })
  fireEvent.change(ask, { target: { value: '𠮷'.repeat(501) } })
  expect(button('Preview quotes')).toBeDisabled()
  fireEvent.change(ask, { target: { value: '𠮷'.repeat(500) } })
  fireEvent.change(screen.getByRole('combobox', { name: 'Draft type' }), { target: { value: 'brief' } })
  expect(send).not.toHaveBeenCalled()
  click('Preview quotes')
  const choices = await screen.findAllByRole('checkbox')
  expect(await screen.findByRole('button', { name: 'Start draft' })).toBeDisabled()
  fireEvent.click(choices[1])
  expect(button('Start draft')).toBeEnabled()
  expect(send.mock.calls[0][1]?.body).toContain('"mode":"brief"')
  expect(send.mock.calls[0][1]?.body).toContain('"language":"en"')
  fireEvent.change(ask, { target: { value: 'Updates?' } })
  expect(screen.queryByRole('checkbox')).toBeNull()
  expect(send).toHaveBeenCalledTimes(1)
})

test('rejects a citation to an excluded source', async () => {
  mock().mockResolvedValueOnce(preview).mockResolvedValueOnce(answer)
  render(<SearchDraft defaultOpen/>)
  fireEvent.click((await screen.findAllByRole('checkbox'))[2])
  await start()
  expect(await screen.findByRole('alert')).toHaveTextContent('引文')
  expect(screen.queryByDisplayValue(answer.draft)).toBeNull()
})

test.each([409, 422, 429, 503])('a %i failure requires local review before another attempt', async status => {
  const send = mock().mockResolvedValueOnce(preview).mockRejectedValueOnce(new api.ApiError(status, 'internal-details'))
  render(<SearchDraft defaultOpen/>)
  await start()
  expect(await screen.findByRole('alert')).not.toHaveTextContent('internal-details')
  expect(screen.getByRole('alert')).toHaveFocus()
  if (status === 429) expect(screen.getByRole('alert')).toHaveTextContent('已達用量上限')
  if (status === 503) expect(screen.getByRole('alert')).toHaveTextContent('無法連線擬稿')
  expect(button('重新預覽原話')).toBeEnabled()
  expect(send).toHaveBeenCalledTimes(2)
})

test('the search selection bounds a progress check and local edits reset permission', async () => {
  const other = { ...rows[3], meeting_id: 'night', meeting_title: '夜間人力' }
  const send = mock().mockResolvedValueOnce({ ...preview, sources: [rows[0], other] })
    .mockResolvedValueOnce({ ...answer, claims: [answer.claims[0]] }).mockResolvedValueOnce(preview)
  render(<SearchDraft meetingIds={['shift','night']} defaultOpen/>)
  const type = screen.getByRole('combobox', { name: '草稿類型' })
  fireEvent.change(type, { target: { value: 'check' } })
  click('預覽原話')
  fireEvent.click((await screen.findAllByRole('checkbox'))[1])
  expect(button('用原話核對進度')).toBeVisible()
  await start()
  expect(await draft()).toHaveValue(answer.draft)
  expect(JSON.parse(String(send.mock.calls[1][1]?.body))).toMatchObject({ selected: ['r0'], meeting_ids: ['shift','night'], mode: 'check' })
  click('重選原話')
  await screen.findByRole('button', { name: '開始擬稿' })
  fireEvent.change(screen.getByRole('textbox', { name: '想回答什麼？' }), { target: { value: '進度如何？' } })
  expect(screen.queryByRole('checkbox')).toBeNull()
  expect(send).toHaveBeenCalledTimes(3)
})

test('keeps preview local while disconnected and asks for a fresh destination after sign-in', async () => {
  vi.mocked(api.api.chatgptAccount).mockResolvedValueOnce({ status: 'disconnected' })
  vi.spyOn(api.api, 'changeChatGPTAccount').mockResolvedValue({ status: 'connected', ...subscription })
  const models = vi.spyOn(api.api, 'chatgptModels')
  const send = mock().mockResolvedValueOnce({ sources: rows, subscription: null }).mockResolvedValueOnce(preview)
  render(<SearchDraft/>)
  expect(api.api.chatgptAccount).not.toHaveBeenCalled()
  click('用原話擬短答')
  fireEvent.click((await screen.findAllByRole('checkbox'))[1])
  fireEvent.click(await screen.findByRole('button', { name: '連接我的 ChatGPT' }))
  const refresh = await screen.findByRole('button', { name: '重新預覽原話' })
  expect(screen.queryByRole('button', { name: '開始擬稿' })).toBeNull()
  fireEvent.click(refresh)
  expect(await screen.findByRole('button', { name: '開始擬稿' })).toBeEnabled()
  expect(screen.getAllByRole('checkbox')[1]).not.toBeChecked()
  expect(models).toHaveBeenCalledTimes(1)
  expect(send.mock.calls.map(([path]) => path)).toEqual([base + 'preview', base + 'preview'])
})

test('rejects a preview for a different account and a preview without a model', async () => {
  const send = mock().mockResolvedValueOnce({ ...preview, subscription: { ...subscription, account_id: 'other' } })
    .mockResolvedValueOnce({ ...preview, subscription: null, subscription_error: 'models_unavailable' })
  render(<SearchDraft defaultOpen/>)
  fireEvent.click(await screen.findByRole('button', { name: '重新預覽原話' }))
  expect(await screen.findByText(/暫時無法取得所選模型/)).toBeVisible()
  expect(screen.queryByRole('button', { name: '開始擬稿' })).toBeNull()
  expect(send).toHaveBeenCalledTimes(2)
})

test.each([[401, 'expired', '授權失效'], [409, 'subscription_changed', '帳號、授權或模型已變更']] as const)(
  'keeps the edit local when checking the destination fails with %i', async (status, detail, message) => {
    mock().mockResolvedValueOnce(preview).mockResolvedValueOnce(answer).mockRejectedValueOnce(new api.ApiError(status, detail))
    render(<SearchDraft defaultOpen/>)
    await start()
    fireEvent.change(await draft(), { target: { value: '調整過的建議' } })
    click('複製草稿')
    expect(await screen.findByRole('alert')).toHaveTextContent(message)
    expect(writeText).not.toHaveBeenCalled()
    expect(await draft()).toHaveValue('調整過的建議')
    click('重新預覽原話')
    click('繼續編輯')
    expect(await draft()).toHaveValue('調整過的建議')
    expect(screen.queryByRole('button',{ name:'複製草稿' })).toBeNull()
  })

test('an unsent question survives a new selection in the same case but uses fresh evidence', async () => {
  const calls = mock().mockResolvedValue(preview)
  const { rerender } = render(<SearchDraft defaultOpen caseId="one"/>)
  const edit = await screen.findByDisplayValue(question)
  fireEvent.change(edit, { target:{value:'要準備幾個貨架？'} })
  expect(window.dispatchEvent(new Event('beforeunload',{cancelable:true}))).toBe(false)
  rerender(<SearchDraft defaultOpen caseId="one" segmentIds={['r2']}/>)
  expect(screen.getByDisplayValue('要準備幾個貨架？')).toBeVisible()
  await waitFor(() => expect(JSON.parse(String(calls.mock.calls.at(-1)?.[1]?.body))).toMatchObject({
    question:'要準備幾個貨架？', segment_ids:['r2'], case_id:'one',
  }))
  expect(calls.mock.calls.every(([url]) => url.endsWith('/preview'))).toBe(true)
  rerender(<SearchDraft defaultOpen caseId="two"/>)
  expect(screen.getByDisplayValue(question)).toBeVisible()
})

test('an unsent follow-up becomes a fresh question when the excerpts change', async () => {
  const calls = mock().mockResolvedValueOnce(preview).mockResolvedValueOnce(answer)
    .mockResolvedValue({ ...preview, sources:[rows[2]] })
  const { rerender } = render(<SearchDraft defaultOpen caseId="pilot"/>)
  await start()
  const ask = await screen.findByRole('textbox',{ name:'繼續追問' })
  fireEvent.change(ask, { target:{ value:'未送出的追問' } })
  rerender(<SearchDraft defaultOpen caseId="pilot" segmentIds={['r2']}/>)
  expect(screen.getByDisplayValue('未送出的追問')).toBeVisible()
  await waitFor(() => expect(calls).toHaveBeenCalledTimes(3))
  const [url, options] = calls.mock.calls[2]
  expect(url).toBe(base + 'preview')
  const body = JSON.parse(String(options?.body))
  expect(body).toMatchObject({ question:'未送出的追問', segment_ids:['r2'] })
  expect(body.previous).toBeFalsy()
  expect(calls.mock.calls.filter(([path]) => path.endsWith('/generate'))).toHaveLength(1)
})


test('switching the interface preserves an edited draft, its question and follow-up', async () => {
  const send = mock().mockResolvedValueOnce(preview).mockResolvedValueOnce(answer)
  render(<SearchDraft defaultOpen/>)
  await start()
  const editor = await draft()
  fireEvent.change(editor, { target: { value: 'Keep 試點 and 试点' } })
  const next = screen.getByRole('textbox', { name: '繼續追問' })
  fireEvent.change(next, { target: { value: 'Which store?' } })
  await act(async () => { await i18n.changeLanguage('zh-CN') })
  expect(editor).toHaveValue('Keep 試點 and 试点')
  expect(next).toHaveValue('Which store?')
  expect(editor).toBeInTheDocument()
  expect(next).toBeInTheDocument()
  expect(send).toHaveBeenCalledTimes(2)
})
