import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, expect, test, vi } from 'vitest'
import * as api from '../api'
import { PrivateReminders } from './PrivateReminders'
import { type Reminder } from './reminders'

const initial:Reminder = { id:'due', meeting_id:'test', state:'pending', revision:2, due_at:'2020-01-01T09:00:00Z', text:'跟進' }
function open(data:Reminder[]) {
  const calls = vi.spyOn(api,'request').mockImplementation(async (url,init) => {
    const payload = JSON.parse(String(init?.body ?? '{}'))
    if (init?.method === 'POST') {
      const entry = { id:payload.request_id, meeting_id:null, text:payload.text, due_at:payload.due_at, state:'pending' as const, revision:1 }
      data.push(entry)
      return entry
    }
    if (init?.method === 'PUT') {
      const row = data.find(item => url.endsWith('/' + item.id))!
      if (payload.revision !== row.revision) throw new api.ApiError(409,'reminder_conflict')
      Object.assign(row,payload,{revision:row.revision+1})
      return { ...row }
    }
    return data.map(item => ({ ...item }))
  })
  render(<MemoryRouter><QueryClientProvider client={new QueryClient()}><PrivateReminders en={false}/></QueryClientProvider></MemoryRouter>)
  return calls
}
const click = (name:string) => fireEvent.click(screen.getByRole('button',{name}))
const type = (name:string,value:string) => fireEvent.change(screen.getByLabelText(name),{target:{value}})
afterEach(() => vi.restoreAllMocks())

test('shows overdue reminders even when collapsed and checks revisions before completion', async () => {
  const data = [{...initial}]
  const calls = open(data)
  await screen.findByText('1 則已到期')
  expect(screen.getByRole('link',{name:'查看會議'})).toHaveAttribute('href','/meetings/test')
  click('完成')
  await waitFor(() => expect(screen.queryByText('1 則已到期')).toBeNull())
  const update = calls.mock.calls.find(([,init]) => init?.method === 'PUT')!
  expect(update[0]).toBe('/assistant/reminders/due')
  expect(JSON.parse(String(update[1]?.body))).toEqual({text:'跟進',due_at:initial.due_at,state:'done',revision:2})
})

test('creates a one-time personal reminder at the selected local time and retains a conflicting edit', async () => {
  const data:Reminder[] = []
  const calls = open(data)
  expect(screen.getByRole('button',{name:'私人提醒'})).toBeVisible()
  click('新增提醒')
  type('提醒內容','電話確認')
  type('本機日期與時間','2030-03-18T18:22')
  click('儲存提醒')
  await screen.findByText('電話確認')
  const create = calls.mock.calls.find(([,init]) => init?.method === 'POST')!
  expect(JSON.parse(String(create[1]?.body))).toEqual({text:'電話確認',due_at:new Date(2030,2,18,18,22).toISOString(),request_id:expect.any(String),meeting_id:null})
  click('修改')
  type('提醒內容','保留手改')
  data[0].revision++
  click('儲存提醒')
  await screen.findByText(/提醒已更新/)
  expect(screen.getByLabelText('提醒內容')).toHaveValue('保留手改')
  expect(screen.getByRole('button',{name:'儲存提醒'})).toBeDisabled()
})
