import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { StrictMode, type ReactNode } from 'react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import * as api from '../api'
import i18n from '../i18n'
import { defaultPreferences } from '../preferences'
import { TokenUse } from './AssistantActivity'
import { minutesJobs } from './minutesJobs'
import { MeetingOrganize } from './MeetingOrganize'
import { assistant, type Result } from './assistantRequest'
import { reminders } from './reminders'
import { minutes } from './meetingMinutes'
import { ReadingContext, pickPassages, useMeetingReading } from './meetingReading'
import { PassageControl } from './PassageControl'
import { ReadingLayer } from './ReadingLayer'

vi.mock('../textMode', () => ({ textOnly:true }))

const model = { id:'test:sample', kind:'llm', provider:'Test', host:'sample.invalid', source:'openai', generation:'cloud',
  name:'Sample', available:true, remote:true, thinking:['low','high','xhigh'], capabilities:['reasoning'], tools:true, context:8192 }
const subscription = { ...model, revision:4, email:null, account_id:'cloud', model:model.id }
const sources = ['準備試辦','確認時間'].map((text,i) => ({ id:'s'+i, text, number:i+1 }))
const content = {
  summary:{ text:'試辦', citations:['s0'] }, highlights:[], decisions:[], questions:[],
  actions:[{ text:'準備', citations:['s0'] }, { text:'確認', citations:['s1'] }],
}
const saved = { content, revision:1, first:1, last:2, total:2, stale:false, edited:false, sources }
const merged = { ...content, actions:[{ text:'準備試辦與確認時間', citations:['s0','s1'] }] }
const data = { token:'single', subscription, context:8192, used:111, tools:true, meetings:1,
  sources:[{ id:'main', title:'週會', revision:1 }] }
const result:Result = { answer:'週五確認。', activities:[{ name:'read', data:{ label:'週會', count:2 } }], context:8192, used:555, stale:[] }
const button = (name:string) => screen.getByRole('button',{ name })
const click = (name:string) => fireEvent.click(button(name))
const change = (name:string, value:string) => fireEvent.change(screen.getByLabelText(name),{ target:{ value } })
const ask = async (value:string) => {
  change('詢問這場會議',value)
  await waitFor(() => expect(button('送出')).toBeEnabled())
  click('送出')
}
function Reader({ children, text }: { children:ReactNode; text:string }) {
  const reading = useMeetingReading(true,undefined)
  const rows = [text,'確認時間'].map((text,sequence) => ({ text, sequence, id:'s'+sequence, avg_logprob:null,
    start_ms:null, end_ms:null, speaker:null, overlap:false }))
  return <ReadingContext.Provider value={reading}>
    <ReadingLayer id="main" language="zh-TW" reading={reading} compare revision={1} total={2} locate={vi.fn()}/>
    {children}
    <div onMouseUp={event => pickPassages(event.currentTarget,rows,reading,false)}>
      {rows.map(row => <article key={row.id} id={'transcript-'+row.id}>
        <PassageControl en={false} row={row}/>
        <p className="passage-content">{row.text}</p>
      </article>)}
    </div>
  </ReadingContext.Provider>
}
const open = (revision=0, extend=false, remote=true, text?:string, caseId?:string, configured=false, policyOnly=false) => {
  const review = vi.fn()
  const calls = vi.spyOn(api,'request').mockImplementation(async (path, options) => {
    if (path === '/workspace/preferences') return { ...defaultPreferences, revision:4, llm:configured?'other:default':model.id, extend }
    if ((configured || policyOnly) && path === '/meetings/main/processing' + (caseId ? '?case_id=' + caseId : '')) return { review:{}, options:{ model:model.id,local_only:false,listen:false,automatic:false } }
    if (path === '/workspace/models') return configured ? [model,{ ...model,id:'other:default',name:'Shared' }] : [{ ...model, remote }]
    const pinned = caseId ? '?case_id=' + encodeURIComponent(caseId) : ''
    if (path === '/assistant/history/main' + pinned) return { turns:[] }
    if (path === '/assistant/history/main/reset' + pinned) return { reset:true }
    if (path === '/assistant/preview') return { ...data, excluded:configured?2:0,
      subscription:{ ...subscription,remote, model:configured ? 'other:default' : model.id } }
    if (path === '/assistant/run') return result
    if (path === '/meetings/main/minutes' && !options?.method) return saved
    if (path === '/workspace/ai/minutes/preview') return { ...saved, revision:0, token:'minutes', subscription, batches:3 }
    if (path === '/workspace/ai/minutes/generate') return { content }
    throw Error('Unexpected call ' + path)
  })
  const tools = <MeetingOrganize id="main" caseId={caseId} title="週會" total={2} revision={revision} archived={false} note="舊筆記"
    writeNote={review} editing={false} write={vi.fn()} locate={vi.fn()}/>
  render(<StrictMode><QueryClientProvider client={new QueryClient()}><MemoryRouter>
    {text ? <Reader text={text}>{tools}</Reader> : tools}
  </MemoryRouter></QueryClientProvider></StrictMode>)
  const body = (path:string) => calls.mock.calls.filter(([url]) => url === path).map(([,init]) => JSON.parse(String(init?.body)))
  return { review, body, calls }
}
beforeEach(async () => {
  await i18n.changeLanguage('zh-TW')
  document.head.insertAdjacentHTML('beforeend', '<meta name="meethen-preferences">')
})
afterEach(() => { document.querySelector('meta[name=meethen-preferences]')?.remove(); vi.restoreAllMocks() })

test('meeting default and disclosed scope use one send after revalidation and show excluded meetings', async () => {
  const {body} = open(0,false,true,undefined,undefined,true)
  click('會議對話')
  await screen.findByText('逐字稿、整理稿及模型偏好')
  expect(screen.getByRole('button',{name:/AI 模型.*Sample.*Auto/})).toBeVisible()
  fireEvent.click(screen.getByLabelText('搜尋工作台內可用的其他會議'))
  await ask('哪些場次？')
  await screen.findByText(result.answer)
  expect(body('/assistant/preview')[0]).toMatchObject({model:'other:default',scope:'workspace'})
  expect(body('/assistant/run')).toEqual([{token:'single'}])
  expect(screen.getByText('查閱 1 場 · 略過 2 場')).toBeInTheDocument()
})

test('chat displays and submits the current model effort', async () => {
  const { body } = open()
  click('會議對話')
  const picker = await screen.findByRole('button',{name:/AI 模型.*Sample.*思考 Auto/})
  fireEvent.click(picker)
  expect(screen.getByRole('radio',{name:'Auto'})).toHaveFocus()
  fireEvent.keyDown(document.activeElement!,{key:'End'})
  expect(screen.getByRole('radio',{name:'Extra High'})).toBeChecked()
  fireEvent.keyDown(document.activeElement!,{key:'Escape'})
  expect(picker).toHaveFocus()
  expect(picker).toHaveTextContent('Extra High')
  expect(body('/assistant/preview')).toEqual([])
  await ask('什麼時候？')
  await screen.findByRole('button',{ name:'確認送出' })
  expect(body('/assistant/preview')[0]).toMatchObject({model:model.id,reasoning:'xhigh'})
})

test('chat without minutes confirms a remote task once, displays activities and resets only the context', async () => {
  const { body } = open()
  click('會議對話')
  await ask('什麼時候？')
  await screen.findByRole('button',{ name:'確認送出' })
  expect(body('/assistant/preview')).toEqual([{ meeting_id:'main', scope:'meeting', language:'zh-TW', mode:'chat', intent:'ask',
    model:model.id, reasoning:'auto', notes:false, history:false, remind:false, focus:'', question:'什麼時候？' }])
  expect(body('/assistant/run')).toEqual([])
  click('確認送出')
  await screen.findByText(result.answer)
  expect(body('/assistant/run')).toEqual([{ token:'single' }])
  expect(screen.getByText(/555/)).toHaveTextContent('8,192 tokens')
  expect(screen.getByText(/讀取 · 週會 · 2/)).toBeInTheDocument()
  change('詢問這場會議','尚未送出')
  click('清除上下文')
  await screen.findByText('新對話上下文')
  expect(screen.getByText(result.answer)).toBeVisible()
  expect(screen.getByLabelText('詢問這場會議')).toHaveValue('尚未送出')
  expect(body('/assistant/history/main/reset')).toEqual([{}])
})

test('general chat, transcript and minutes keep one input and history, discarding an older approval', async () => {
  const { body } = open(1,false,true,'準備試辦')
  click('查看整理結果')
  await screen.findByRole('button',{name:'修改整理稿'})
  click('會議對話')
  await ask('先前的問題')
  fireEvent.click(await screen.findByRole('button',{name:'確認送出'}))
  await screen.findByText(result.answer)
  const question = screen.getByLabelText('詢問這場會議')
  change('詢問這場會議','進度如何？')
  click('問 AI 第 1 段')
  expect(screen.getByLabelText('詢問這場會議')).toBe(question)
  expect(question).toHaveValue('進度如何？')
  expect(button('查看上次說法')).toBeVisible()
  expect(screen.getByText(result.answer)).toBeVisible()
  click('送出')
  await screen.findByText('選文與本場相關原文')
  expect(body('/assistant/preview')[1]).toMatchObject({ focus:'準備試辦', focus_refs:['s0'], scope:'meeting',
    intent:'ask', history:true, notes:false, remind:false, model:model.id })
  expect(body('/assistant/preview')[1]).not.toHaveProperty('draft')
  fireEvent.click(document.querySelector('[data-item=actions1] .mr-text')!)
  expect(screen.queryByRole('button',{name:'確認送出'})).toBeNull()
  expect(screen.getByLabelText('詢問這場會議')).toHaveValue('進度如何？')
  expect(screen.getByText(result.answer)).toBeVisible()
  click('送出')
  await screen.findByRole('button',{name:'確認送出'})
  expect(body('/assistant/preview')[2]).toMatchObject({ focus:'確認', focus_refs:['s1'], history:true, scope:'meeting' })
  expect(body('/assistant/preview')[2]).not.toHaveProperty('draft')
  click('返回修改')
  click('移除選文')
  click('送出')
  await screen.findByRole('button',{name:'確認送出'})
  expect(body('/assistant/preview')[3]).toMatchObject({ focus:'', question:'進度如何？', history:true })
  expect(body('/assistant/preview')[3]).not.toHaveProperty('focus_refs')
  expect(body('/assistant/run')).toHaveLength(1)
})

test('a multi-passage highlight sends only the selected words and local references, with case restrictions', async () => {
  const { body, calls } = open(0,false,true,'🔒試辦','case/A')
  const range = document.createRange()
  const paragraphs = document.querySelectorAll('.passage-content')
  range.setStart(paragraphs[0].firstChild!,2)
  range.setEnd(paragraphs[1].firstChild!,2)
  const selection = window.getSelection()!
  selection.removeAllRanges()
  selection.addRange(range)
  const rect = Object.getOwnPropertyDescriptor(Range.prototype,'getBoundingClientRect')
  Object.defineProperty(Range.prototype,'getBoundingClientRect',{ configurable:true, value:() => new DOMRect() })
  try {
    fireEvent.mouseUp(paragraphs[1])
    click('問 AI 這段')
  } finally {
    selection.removeAllRanges()
    if (rect) Object.defineProperty(Range.prototype,'getBoundingClientRect',rect)
    else Reflect.deleteProperty(Range.prototype,'getBoundingClientRect')
  }
  expect(screen.getByText('搜尋本案內的其他會議')).toBeInTheDocument()
  await ask('這段說什麼？')
  await screen.findByRole('button',{name:'確認送出'})
  expect(body('/assistant/preview')[0]).toMatchObject({ case_id:'case/A', focus:'試辦\n確認', focus_refs:['s0','s1'], scope:'meeting' })
  expect(screen.getByText(/本案內可讀取的會議/)).toBeVisible()
  click('確認送出')
  await screen.findByText(result.answer)
  click('清除上下文')
  await screen.findByText('新對話上下文')
  expect(body('/assistant/history/main/reset?case_id=case%2FA')).toEqual([{}])
  expect(calls.mock.calls.filter(([path]) => path === '/assistant/history/main')).toHaveLength(0)
})

test('an oversized passage cannot be sent and a replacement never loses the pending input', async () => {
  const { body } = open(0,false,true,'甲'.repeat(12001))
  click('問 AI 第 1 段')
  expect(screen.getByRole('alert')).toHaveTextContent('請反白選取較短的內容')
  change('詢問這場會議','哪一天？')
  expect(button('送出')).toBeDisabled()
  click('問 AI 第 2 段')
  expect(screen.getByLabelText('詢問這場會議')).toHaveValue('哪一天？')
  await waitFor(() => expect(button('送出')).toBeEnabled())
  expect(body('/assistant/preview')).toHaveLength(0)
})

test('an unsaved paragraph edit is preserved while attempting to ask from the transcript', async () => {
  open(1,false,true,'準備試辦')
  click('查看整理結果')
  fireEvent.click(await screen.findByRole('button',{ name:'修改這段 · 整理摘要' }))
  change('修改後的文字','保留修改')
  click('問 AI 第 1 段')
  expect(screen.getByText('請先完成或關閉段落修改。')).toBeVisible()
  expect(screen.getByLabelText('修改後的文字')).toHaveValue('保留修改')
  expect(screen.queryByRole('region',{name:'會議對話'})).toBeNull()
})

test('verified local models can explore the workspace, update an index and limit context to this meeting', async () => {
  const { body } = open(0,false,false)
  vi.spyOn(assistant,'run').mockResolvedValueOnce({ ...result, stale:['main'] }).mockResolvedValueOnce({ ...result, answer:'更新完成' })
  click('會議對話')
  await ask('其他會議提過什麼？')
  await screen.findByText(result.answer)
  expect(body('/assistant/preview')[0].scope).toBe('workspace')
  expect(screen.queryByRole('button',{ name:'確認送出' })).toBeNull()
  fireEvent.click(screen.getByText(/索引待更新/))
  click('更新索引')
  await screen.findByText('更新完成')
  expect(body('/assistant/preview')[1]).toMatchObject({ mode:'index', scope:'meeting', history:false, meeting_id:'main' })
  expect(screen.queryByText(/索引待更新/)).toBeNull()
})

test('external approval never applies after a different draft appears and other intents cannot edit it', async () => {
  open(1)
  const run = vi.spyOn(assistant,'run').mockResolvedValueOnce({ ...result,draft:merged })
  click('查看整理結果')
  fireEvent.click(await screen.findByRole('button',{ name:'修改整理稿' }))
  click('會議對話')
  await ask('確認範圍')
  await screen.findByRole('button',{ name:'確認送出' })
  change('整理摘要','新的範圍')
  click('確認送出')
  await screen.findByText(/來源、模型或對話已更新/)
  expect(run).not.toHaveBeenCalled()
  await ask('重問一次')
  fireEvent.click(await screen.findByRole('button',{ name:'確認送出' }))
  await screen.findByText(result.answer)
  expect(screen.getByLabelText('待辦 2')).toHaveValue('確認')
})

test('a scope change needs a new preview and a stopped request cannot append a late answer', async () => {
  const { body } = open()
  let finish!: (value:Result) => void
  const pending = vi.spyOn(assistant,'run').mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
  click('會議對話')
  await ask('追蹤什麼？')
  fireEvent.click(await screen.findByRole('button',{ name:'返回修改' }))
  expect(screen.getByLabelText('詢問這場會議')).toHaveValue('追蹤什麼？')
  change('任務','note')
  click('送出')
  fireEvent.click(await screen.findByRole('button',{ name:'確認送出' }))
  expect(body('/assistant/preview')[1]).toMatchObject({ intent:'note', notes:true })
  change('詢問這場會議','保留新問題')
  click('停止')
  expect(pending.mock.calls[0][1].aborted).toBe(true)
  await act(async () => finish(result))
  expect(screen.queryByText(result.answer)).toBeNull()
  expect(screen.getByLabelText('詢問這場會議')).toHaveValue('保留新問題')
  expect(screen.getByRole('button',{ name:/取回問題 · 追蹤什麼/ })).toBeEnabled()
})

test('AI can merge cited items into a new draft, undo and redo as one change, and save only after confirmation', async () => {
  open(1)
  const store = vi.spyOn(minutes,'revise').mockResolvedValueOnce({ ...saved, revision:2, content:merged })
  vi.spyOn(assistant,'run').mockResolvedValueOnce({ ...result, draft:merged })
  click('查看整理結果')
  await screen.findByRole('button',{ name:'修改整理稿' })
  click('會議對話')
  change('任務','edit')
  await ask('合併兩個待辦')
  fireEvent.click(await screen.findByRole('button',{ name:'確認送出' }))
  await screen.findByText(/已修改草稿/)
  expect(screen.getByRole('region',{ name:'本次修改' })).toHaveTextContent('準備試辦與確認時間')
  expect(store).not.toHaveBeenCalled()
  click('復原上一步')
  expect(document.querySelector('[data-item=actions1]')).toHaveTextContent('確認')
  click('重做下一步')
  click('儲存新版')
  expect(store).not.toHaveBeenCalled()
  click('確認儲存新版')
  await waitFor(() => expect(store).toHaveBeenCalledWith('main',1,merged,expect.any(AbortSignal)))
})

test('reminders disclose scope, require confirmation by default and send no draft unless available', async () => {
  const { body } = open()
  const reminder = { id:'test-id', meeting_id:'main', text:'記得試辦', due_at:'2027-01-01T14:00:00+08:00', state:'pending' as const, revision:0 }
  vi.spyOn(assistant,'run').mockResolvedValueOnce({ ...result, reminder_proposal:reminder })
  const save = vi.spyOn(reminders,'save').mockResolvedValueOnce({ ...reminder, revision:1 })
  click('會議對話')
  change('任務','reminder')
  expect(screen.getByText(/可讀取本場私人提醒/)).toBeVisible()
  await ask('元旦下午兩點提醒我')
  fireEvent.click(await screen.findByRole('button',{ name:'確認送出' }))
  await screen.findByRole('button',{ name:'確認儲存提醒' })
  expect(save).not.toHaveBeenCalled()
  expect(body('/assistant/preview')[0]).toMatchObject({ intent:'reminder', scope:'meeting', remind:true })
  expect(body('/assistant/preview')[0].direct_reminder).toBeUndefined()
  click('確認儲存提醒')
  await screen.findByText(/已更新私人提醒/)
  expect(save).toHaveBeenCalledWith(reminder,undefined)
})

test.each([0,3])('new and revised reminder proposals retain the case scope for revision %i', async revision => {
  const { calls } = open(0,false,true,undefined,'first/case')
  const reminder = { id:'reminder', meeting_id:'main', text:'提醒', due_at:'2027-01-02T08:00:00+08:00', state:'pending' as const, revision }
  vi.spyOn(assistant,'run').mockResolvedValueOnce({ ...result,reminder_proposal:reminder })
  click('會議對話')
  change('任務','reminder')
  expect(screen.getByText(/可讀取本場私人提醒/)).toBeVisible()
  await ask('提醒我')
  fireEvent.click(await screen.findByRole('button',{name:'確認送出'}))
  const confirm = await screen.findByRole('button',{name:'確認儲存提醒'})
  calls.mockResolvedValueOnce({ ...reminder,revision:revision+1 })
  fireEvent.click(confirm)
  await screen.findByText(/已更新私人提醒/)
  expect(calls).toHaveBeenLastCalledWith('/assistant/reminders' + (revision ? '/reminder' : '') + '?case_id=first%2Fcase',
    expect.objectContaining({method:revision ? 'PUT' : 'POST'}))
})

test('a late draft response does not overwrite new hand edits', async () => {
  open(1)
  let finish!: (value:Result) => void
  vi.spyOn(assistant,'run').mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
  click('查看整理結果')
  fireEvent.click(await screen.findByRole('button',{ name:'修改整理稿' }))
  click('會議對話')
  change('任務','edit')
  await ask('改稿')
  fireEvent.click(await screen.findByRole('button',{ name:'確認送出' }))
  change('整理摘要','後來手改')
  await act(async () => finish({ ...result,draft:merged }))
  await screen.findByText(/草稿已變動/)
  expect(screen.getByLabelText('整理摘要')).toHaveValue('後來手改')
})

test.each(['繼續','先回答'])('revalidates the parent revision and immutable draft before %s', async decision => {
  const { body } = open(1)
  const run = vi.spyOn(assistant,'run').mockResolvedValueOnce({ ...result, answer:'', continuation:'next' })
  click('查看整理結果')
  fireEvent.click(await screen.findByRole('button',{ name:'修改整理稿' }))
  click('會議對話')
  change('任務','edit')
  await ask('改摘要')
  fireEvent.click(await screen.findByRole('button',{ name:'確認送出' }))
  await screen.findByRole('button',{name:decision})
  expect(body('/assistant/preview')[0]).toMatchObject({draft_revision:1})
  change('整理摘要','不同版本')
  click(decision)
  await screen.findByText(/來源、模型或對話已更新/)
  expect(run).toHaveBeenCalledTimes(1)
  expect(screen.getByLabelText('整理摘要')).toHaveValue('不同版本')
})

test('a minutes extension requests separate permission, once, using the generated draft', async () => {
  const { body } = open(0,true)
  click('整理會議紀錄')
  await screen.findByText(/原文共 3 批/)
  click('開始整理')
  const region = await screen.findByRole('region',{ name:'會議對話' })
  await within(region).findByRole('button',{ name:'確認送出' })
  expect(body('/assistant/preview')).toHaveLength(1)
  expect(body('/assistant/preview')[0]).toMatchObject({ scope:'workspace', mode:'extend', draft:content, draft_revision:0, notes:false, history:false })
  expect(body('/assistant/run')).toHaveLength(0)
  click('返回修改')
  click('關閉會議對話')
  expect(screen.queryByRole('region',{ name:'會議對話' })).toBeNull()
})

test('an additional round requires a new decision and notes wait for the manual editor', async () => {
  const { review } = open()
  const run = vi.spyOn(assistant,'run').mockResolvedValueOnce({ ...result, answer:'', continuation:'next' })
    .mockResolvedValueOnce({ ...result, note:'新筆記' })
  click('會議對話')
  change('任務','note')
  await ask('寫工作筆記')
  fireEvent.click(await screen.findByRole('button',{ name:'確認送出' }))
  fireEvent.click(await screen.findByRole('button',{ name:'先回答' }))
  await screen.findByRole('button',{ name:'帶入筆記編輯區' })
  expect(run.mock.calls[1][0]).toBe('next')
  expect(run.mock.calls[1][3]).toBe('answer')
  expect(review).not.toHaveBeenCalled()
  click('帶入筆記編輯區')
  expect(review).toHaveBeenCalledWith('新筆記')
})

test('meeting preferences cannot approve a remote extension of a case draft', async () => {
  const { body } = open(0,true,true,undefined,'pilot',false,true)
  click('整理會議紀錄')
  await screen.findByText(/原文共 3 批/)
  click('開始整理')
  const region = await screen.findByRole('region',{ name:'會議對話' })
  await waitFor(() => expect(body('/assistant/preview')).toHaveLength(1))
  expect(body('/assistant/preview')[0]).toMatchObject({ case_id:'pilot', mode:'extend', draft:content })
  const approve = await within(region).findByRole('button',{ name:'確認送出' })
  expect(body('/assistant/run')).toHaveLength(0)
  fireEvent.click(approve)
  fireEvent.click(approve)
  await screen.findByText(result.answer)
  expect(body('/assistant/run')).toHaveLength(1)
})

test.each(['pilot', null])('only the starting scope %s can claim an extension, once', async caseId => {
  const queue = minutesJobs(new QueryClient())
  vi.spyOn(minutes,'generate').mockResolvedValue({ content })
  const preview = { ...saved, subscription, extend:true, token:'minutes', batches:1, revision:0 }
  await queue.start('main','週會',preview,caseId)
  const [task] = queue.snapshot()
  expect(task.caseId).toBe(caseId)
  expect(queue.claimExtension(task,'another')).toBe(false)
  expect(queue.claimExtension(task,caseId ? undefined : 'pilot')).toBe(false)
  expect(queue.claimExtension(task,caseId ?? undefined)).toBe(true)
  expect(queue.claimExtension(task,caseId ?? undefined)).toBe(false)
})

test('turning off history excludes recent exchanges from the next request', async () => {
  const { body } = open(0,false,false)
  click('會議對話')
  await ask('第一次查詢')
  await screen.findByText(result.answer)
  fireEvent.click(screen.getByText(/^範圍 · /))
  fireEvent.click(screen.getByLabelText(/附上前文/))
  await ask('單獨查詢')
  await waitFor(() => expect(body('/assistant/run')).toHaveLength(2))
  expect(body('/assistant/preview')[1].history).toBe(false)
})

test('token counts follow the UI even with a different system separator', () => {
  const format = Number.prototype.toLocaleString
  vi.spyOn(Number.prototype,'toLocaleString').mockImplementation(function(this:number, locale) {
    return format.call(this,locale ?? 'de-DE')
  })
  const view = render(<TokenUse used={1234} context={8192} en/>)
  expect(screen.getByText(/tokens/)).toHaveTextContent('Est. 1,234 / 8,192 tokens')
  view.rerender(<TokenUse used={1234} context={8192} en={false}/>)
  expect(screen.getByText(/tokens/)).toHaveTextContent('約 1,234 / 8,192 tokens')
})
