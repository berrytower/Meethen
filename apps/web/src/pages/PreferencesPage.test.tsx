import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { colors, defaultAppearance, navigationChanged, navKey, palette, readAppearance } from '../appearance'
import { api } from '../api'
import { defaultPreferences, readIntakeWorkflow, type Preferences } from '../preferences'
import i18n from '../i18n'
import PreferencesPage from './PreferencesPage'
import { encodeSettings, parseSettings } from './preferenceFile'

const models = [
  {id:'local:small',kind:'llm',name:'Small',provider:'Local',available:true,host:'',remote:false,thinking:['off','on']},
  {id:'acme:large',kind:'llm',name:'Large',provider:'Acme',available:true,host:'example.invalid',remote:true,capabilities:['reasoning']},
  {id:'managed:openai/whisper-large-v3-turbo',kind:'speech',source:'managed',name:'Turbo',provider:'vLLM',available:true,host:'localhost',remote:false},
]
let saved: Preferences
function open() {
  const client = new QueryClient({defaultOptions:{queries:{retry:false}}})
  return render(<MemoryRouter><QueryClientProvider client={client}><PreferencesPage/></QueryClientProvider></MemoryRouter>)
}
const button = (name:string)=>screen.getByRole('button',{name})
const click = (name:string)=>fireEvent.click(button(name))
const change = (name:string,value:string)=>fireEvent.change(screen.getByLabelText(name),{target:{value}})
const warned = ()=>!window.dispatchEvent(new Event('beforeunload',{cancelable:true}))

beforeEach(async ()=>{
  await i18n.changeLanguage('zh-TW')
  vi.stubGlobal('localStorage',sessionStorage)
  document.head.insertAdjacentHTML('beforeend','<meta name="meethen-preferences">')
  saved = {...defaultPreferences,llm:'local:small',revision:3}
  vi.stubGlobal('fetch',vi.fn(async(path:string,init:RequestInit)=>{
    if(path==='/api/v1/workspace/models') return Response.json(models)
    if(path!=='/api/v1/workspace/preferences') throw Error(path)
    if(init.method==='PUT'){
      const value = JSON.parse(String(init.body))
      delete value.subscription_choice
      if(value.revision!==saved.revision) return Response.json({detail:'preferences_changed'},{status:409})
      saved = {...value,revision:saved.revision+1}
    }
    return Response.json(saved)
  }))
})
afterEach(()=>{
  document.querySelector('meta[name=meethen-preferences]')?.remove()
  document.querySelector('meta[name=meethen-drafts]')?.remove()
  document.documentElement.removeAttribute('style')
  delete document.documentElement.dataset.density
  sessionStorage.clear()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

test('automatic local speech selection can be pinned, saved and switched back to automatic', async()=>{
  const turbo = models[2]
  expect(saved.voice).toBe('')
  open()
  const select = await screen.findByRole('combobox',{name:'語音轉錄（ASR）'})
  expect(await within(select).findByRole('option',{name:/Turbo/})).toBeEnabled()
  expect(select).toHaveValue('')
  expect(within(select).getByRole('option',{name:'自動選擇工作台管理的模型'})).toBeEnabled()
  expect(within(screen.getByRole('complementary')).getByText(/vLLM · Turbo · localhost · 本機/)).toBeVisible()
  expect(button('儲存')).toBeDisabled()
  change('語音轉錄（ASR）',turbo.id)
  click('儲存')
  await screen.findByText('已儲存')
  expect(saved.voice).toBe(turbo.id)
  expect(select).toHaveValue(turbo.id)
  change('語音轉錄（ASR）','')
  click('儲存')
  await screen.findByText('已儲存')
  expect(saved.voice).toBe('')
  expect(select).toHaveValue('')
})

test('preview, cancel and save are isolated from model calls and workspace writes for local appearance', async()=>{
  const view = open()
  await screen.findByText('會議預覽')
  const preview = screen.getByRole('complementary')
  click('深色')
  click('靛藍')
  change('正文字級','16')
  change('段落間距','loose')
  expect(preview.style.colorScheme).toBe('dark')
  expect(preview.style.getPropertyValue('--accent')).toBe(palette.indigo[1])
  expect(readAppearance()).toEqual(defaultAppearance)
  expect(warned()).toBe(true)
  click('取消')
  expect(warned()).toBe(false)
  expect(screen.getByLabelText('正文字級')).toHaveValue('18')
  change('自訂主色 HEX','#efefef')
  expect(button('儲存')).toBeDisabled()
  click('深色')
  click('靛藍')
  change('正文字級','16')
  change('段落間距','loose')
  localStorage.setItem(navKey,'1')
  fireEvent(window,new CustomEvent(navigationChanged,{detail:true}))
  expect(screen.getByLabelText('左側導覽')).toHaveValue('collapsed')
  click('儲存')
  expect(readAppearance()).toMatchObject({mode:'dark',color:'indigo',size:16,spacing:'loose',compact:true})
  expect(document.documentElement.style.colorScheme).toBe('dark')
  view.unmount()
  open()
  expect(await screen.findByLabelText('正文字級')).toHaveValue('16')
  expect(saved.revision).toBe(3)
  expect(vi.mocked(fetch).mock.calls.map(c=>c[0])).toEqual([
    '/api/v1/workspace/preferences','/api/v1/workspace/models','/api/v1/workspace/preferences','/api/v1/workspace/models',
  ])
})

test('chat and minutes use English levels and reset only the unsupported choices on model changes', async()=>{
  document.head.insertAdjacentHTML('beforeend','<meta name="meethen-drafts" content="subscription">')
  vi.spyOn(api,'chatgptAccount').mockResolvedValue({status:'connected',account_id:'one'})
  vi.spyOn(api,'chatgptModels').mockResolvedValue([
    {id:'sample',name:'Sample',is_default:true,thinking:['none','minimal','xhigh','max','invalid','max']},
  ])
  saved = {...saved,llm:''}
  const view = open()
  const names = (label:string) => within(screen.getByLabelText(label)).getAllByRole('option').map(o=>o.textContent)
  await within(await screen.findByLabelText('對話思考')).findByRole('option',{name:'Max'})
  expect(names('對話思考')).toEqual(['Auto','None','Minimal','Extra High','Max'])
  expect(names('整理思考')).toEqual(names('對話思考'))
  change('對話思考','xhigh')
  change('整理模型','local:small')
  expect(names('整理思考')).toEqual(['Auto','Off','On'])
  change('整理思考','on')
  change('文字模型（LLM）','acme:large')
  expect(screen.queryByLabelText('對話思考')).toBeNull()
  expect(screen.getByLabelText('整理思考')).toHaveValue('on')
  change('文字模型（LLM）','sample')
  expect(screen.getByLabelText('對話思考')).toHaveValue('auto')
  change('對話思考','xhigh')
  click('儲存')
  await screen.findByText('已儲存')
  expect(saved.ai).toMatchObject({reasoning:'xhigh',organize_reasoning:'on'})
  const file = encodeSettings({preferences:saved,appearance:defaultAppearance})
  expect(parseSettings(JSON.stringify(file),saved.revision).preferences.ai).toEqual(saved.ai)
  view.unmount()
  open()
  await within(await screen.findByLabelText('對話思考')).findByRole('option',{name:'Max'})
  expect(screen.getByLabelText('對話思考')).toHaveValue('xhigh')
  expect(screen.getByLabelText('整理思考')).toHaveValue('on')
})

test('import defaults are local drafts and cannot start a job or overwrite another tab', async()=>{
  open()
  const workflow = '取得逐字稿後的預設流程'
  expect(await screen.findByLabelText(workflow)).toHaveValue('none')
  expect(screen.queryByRole('button',{name:'重設回覆與整理偏好'})).toBeNull()
  change(workflow,'review')
  expect(warned()).toBe(true)
  expect(readIntakeWorkflow()).toBe('none')
  click('取消')
  expect(screen.getByLabelText(workflow)).toHaveValue('none')
  change(workflow,'both')
  click('儲存')
  await screen.findByText('已儲存')
  expect(readIntakeWorkflow()).toBe('both')
  change(workflow,'minutes')
  localStorage.setItem('meethen.intake.workflow','review')
  click('儲存')
  expect(await screen.findByText(/其他分頁已修改匯入流程/)).toBeVisible()
  expect(readIntakeWorkflow()).toBe('review')
  click('取消')
  expect(screen.getByLabelText(workflow)).toHaveValue('review')
  expect(vi.mocked(fetch).mock.calls.map(c=>c[0])).toEqual(['/api/v1/workspace/preferences','/api/v1/workspace/models'])
  localStorage.setItem('meethen.intake.workflow','invalid')
  expect(readIntakeWorkflow()).toBe('none')
})

test('writing resets are independent of thinking and model filters clear on collapse',async()=>{
  open()
  await screen.findByLabelText('對話思考')
  change('對話思考','on')
  change('整理思考','off')
  change('語氣','formal')
  click('重設回覆與整理偏好')
  expect(screen.getByLabelText('對話思考')).toHaveValue('on')
  expect(screen.getByLabelText('整理思考')).toHaveValue('off')
  expect(screen.getByLabelText('語氣')).toHaveValue('natural')
  expect(screen.queryByLabelText('搜尋模型')).toBeNull()
  expect(screen.queryByLabelText(/啟動工作台時預載/)).toBeNull()
  click('搜尋模型、收藏與最近使用')
  change('搜尋模型','nonsense')
  expect(screen.queryByRole('option',{name:/Large/})).toBeNull()
  click('搜尋模型、收藏與最近使用')
  expect(within(screen.getByLabelText('文字模型（LLM）')).getByRole('option',{name:/Large/})).toBeEnabled()
  change('文字模型（LLM）','acme:large')
  expect(screen.queryByLabelText('對話思考')).toBeNull()
  expect(screen.queryByLabelText('整理思考')).toBeNull()
  click('儲存')
  await screen.findByText('已儲存')
  expect(saved.ai).toMatchObject({reasoning:'auto',organize_reasoning:'auto'})
})

test('the settings draft saves models, writing, glossary and ordered templates, then reopens', async()=>{
  const view = open()
  await within(await screen.findByLabelText('文字模型（LLM）')).findByRole('option',{name:/Large/})
  click('搜尋模型、收藏與最近使用')
  change('搜尋模型','Acme')
  change('文字模型（LLM）','acme:large')
  click('收藏 Large')
  change('整理模型','acme:large')
  fireEvent.click(screen.getByLabelText(/整理完成後/))
  change('錄音語言','ja')
  change('回覆語言','en')
  fireEvent.click(screen.getByText('寫作風格與自訂指令'))
  click('正式紀錄')
  change('自訂指令','保留英文產品名稱')
  const preview = within(screen.getByRole('complementary'))
  expect(preview.getByText(/two-store pilot/)).toBeVisible()
  expect(preview.getByText('保留英文產品名稱')).toBeVisible()
  click('新增詞彙')
  expect(button('儲存')).toBeDisabled()
  change('名稱','Meethen')
  click('新增模板')
  change('模板名稱','交接')
  click('上移 決議')
  click('設為預設')
  expect(preview.getByText('決議 → 摘要 → 待辦')).toBeVisible()
  click('複製')
  click('儲存')
  await screen.findByText('已儲存')
  expect(saved).toMatchObject({revision:4,llm:'acme:large',organize_llm:'acme:large',extend:true,spoken:'ja',favorites:['acme:large'],
    ai:{language:'en',tone:'formal',detail:'full',template:'交接'},glossary:[{name:'Meethen'}]})
  expect(saved.templates).toHaveLength(2)
  view.unmount()
  open()
  expect(await screen.findByLabelText('預設模板')).toHaveValue('交接')
  expect(screen.getByLabelText('名稱')).toHaveValue('Meethen')
  click('重設整理模板')
  expect(screen.getByLabelText('預設模板')).toHaveValue('')
  click('取消')
  expect(screen.getByLabelText('預設模板')).toHaveValue('交接')
})

test('a stale revision never discards pending edits or applies unsaved appearance',async()=>{
  open()
  await screen.findByText('會議預覽')
  click('深色')
  change('語氣','formal')
  saved = {...saved,revision:4}
  click('儲存')
  await screen.findByText(/其他分頁已更新/)
  expect(saved.ai.tone).toBe('natural')
  expect(screen.getByLabelText('語氣')).toHaveValue('formal')
  expect(readAppearance()).toEqual(defaultAppearance)
  expect(warned()).toBe(true)
})

test('a subscription choice belongs only to its connected account and is excluded from global settings',async()=>{
  document.head.insertAdjacentHTML('beforeend','<meta name="meethen-drafts" content="subscription">')
  vi.spyOn(api,'chatgptAccount').mockResolvedValue({status:'connected',account_id:'one'})
  vi.spyOn(api,'chatgptModels').mockResolvedValue([
    {id:'sample',name:'Sample',is_default:true}, {id:'writer',name:'Writer',is_default:false},
  ])
  await i18n.changeLanguage('en')
  open()
  await screen.findByRole('option',{name:/Writer/})
  change('Text model (LLM)','writer')
  expect(localStorage.getItem('meethen.chatgpt.model.one')).toBeNull()
  click('Save')
  await screen.findByText('Saved')
  expect(localStorage.getItem('meethen.chatgpt.model.one')).toBeNull()
  const put = vi.mocked(fetch).mock.calls.find(([,init])=>init?.method==='PUT')
  expect(JSON.parse(String(put?.[1]?.body)).subscription_choice).toEqual({account:'one',model:'writer'})
  expect(saved.llm).toBe('')
  change('Text model (LLM)','sample')
  click('Cancel')
  expect(screen.getByLabelText('Text model (LLM)')).toHaveValue('writer')
})

test('switching accounts reads only the active workspace model, ignoring old browser choices',async()=>{
  document.head.insertAdjacentHTML('beforeend','<meta name="meethen-drafts" content="subscription">')
  saved = {...saved,llm:''}
  localStorage.setItem('meethen.chatgpt.model.one','sample')
  vi.spyOn(api,'chatgptAccount').mockResolvedValueOnce({status:'connected',account_id:'one',preferred_model:'writer'})
    .mockResolvedValueOnce({status:'connected',account_id:'two'})
    .mockResolvedValueOnce({status:'connected',account_id:'one',preferred_model:'writer'})
  vi.spyOn(api,'chatgptModels').mockResolvedValue([
    {id:'sample',name:'Sample',is_default:true}, {id:'writer',name:'Writer',is_default:false},
  ])
  await i18n.changeLanguage('en')
  for (const expected of ['writer','sample','writer']) {
    const view = open()
    await screen.findByRole('option',{name:/Writer/})
    expect(screen.getByLabelText('Text model (LLM)')).toHaveValue(expected)
    view.unmount()
  }
})

test('imports reject unknown fields, malformed colors and unmatched templates, preserving the active revision',()=>{
  const value = encodeSettings({preferences:saved,appearance:defaultAppearance})
  expect(parseSettings(JSON.stringify(value),7).preferences).toMatchObject({revision:7,voice:''})
  expect(()=>parseSettings(JSON.stringify({...value,preferences:{...saved,voice:'invalid'}}),7)).toThrow()
  expect(()=>parseSettings(JSON.stringify({...value,preferences:{...saved,token:'unknown'}}),7)).toThrow()
  expect(()=>parseSettings(JSON.stringify({...value,appearance:{...defaultAppearance,accent:'bad'}}),7)).toThrow()
  expect(()=>parseSettings(JSON.stringify({...value,preferences:{...saved,ai:{...saved.ai,template:'missing'}}}),7)).toThrow()
  for(const color of Object.keys(palette) as (keyof typeof palette)[]){
    for(const dark of [true,false]) expect(colors({...defaultAppearance,color},dark).ok).toBe(true)
  }
})

test('file imports only update the draft, with confirmation before replacing an existing glossary',async()=>{
  open()
  await screen.findByText('會議預覽')
  const confirm = vi.spyOn(window,'confirm').mockReturnValue(true)
  const upload = (name:string,value:unknown)=>{
    const file = {size:42,text:async()=>JSON.stringify(value)}
    fireEvent.change(screen.getByLabelText(name),{target:{files:[file]}})
  }
  const term = {name:'舊詞',category:'產品',note:'舊名稱'}
  const file = encodeSettings({appearance:{...defaultAppearance,mode:'dark'},
    preferences:{...saved,revision:30,recent:['local:small'],glossary:[term]}})
  expect(file.preferences.recent).toEqual([])
  upload('匯入設定',file)
  expect(await screen.findByDisplayValue('舊詞')).toBeVisible()
  expect(warned()).toBe(true)
  expect(saved.glossary).toEqual([])
  expect(readAppearance().mode).toBe('auto')
  confirm.mockReturnValueOnce(false)
  upload('匯入詞庫',[{...term,name:'新詞'}])
  await vi.waitFor(()=>expect(confirm).toHaveBeenCalledTimes(2))
  expect(screen.getByLabelText('名稱')).toHaveValue('舊詞')
  upload('匯入詞庫',[{...term,name:'新詞'}])
  await screen.findByDisplayValue('新詞')
  click('儲存')
  await screen.findByText('已儲存')
  expect(saved).toMatchObject({revision:4,glossary:[{name:'新詞'}]})
  expect(readAppearance().mode).toBe('dark')
})

test('unavailable selections stay visible after sorting and resetting models keeps startup preloading',async()=>{
  saved={...saved,voice:'local:old',preload:true}
  const disabled={...models[2],name:'Old',id:'local:old',available:false,status:'disabled'}
  const local={...models[2],name:'External',source:'compatible',id:'local:new'}
  const fetchDefault=fetch
  vi.stubGlobal('fetch',vi.fn(async(path:string,init:RequestInit)=>
    path.endsWith('/models')?Response.json([disabled,local,...models]):fetchDefault(path,init)))
  open()
  const select=await screen.findByLabelText('語音轉錄（ASR）')
  expect(await within(select).findByRole('option',{name:'Old · 已停用'})).toBeDisabled()
  expect(select).toHaveValue('local:old')
  expect(within(select).getAllByRole('option').map(option=>option.getAttribute('value'))).toEqual(['',local.id,models[2].id,disabled.id])
  expect(screen.getByText('連接已有服務')).toHaveAttribute('href','/system#providers')
  expect(screen.getByText('設定本機模型')).toHaveAttribute('href','/system#models')
  click('重設模型與 AI')
  expect(select).toHaveValue('')
  expect(within(screen.getByRole('complementary')).getByText(/vLLM · Turbo/)).toBeVisible()
  click('儲存')
  await screen.findByText('已儲存')
  expect(saved.preload).toBe(true)
})
