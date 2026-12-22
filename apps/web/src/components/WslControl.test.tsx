import { msg } from '../messages'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { WslControl } from './WslControl'

beforeEach(() => {
  Object.defineProperty(HTMLDialogElement.prototype,'showModal',{ configurable:true, value(this:HTMLDialogElement){ this.open=true } })
  Object.defineProperty(HTMLDialogElement.prototype,'close',{ configurable:true, value(this:HTMLDialogElement){ this.open=false } })
})
afterEach(() => {vi.unstubAllGlobals()})

function open(onlySession=false, changed=false) {
  const sent:unknown[]=[]
  let info = {state:onlySession?'stopped':'running', ram:2147483648, distros:onlySession?[]:['Ubuntu','Debian'], sessions:['demo']}
  vi.stubGlobal('fetch',vi.fn(async (path:string, init:RequestInit)=>{
    if(path.endsWith('/preview')) return Response.json({...info,token:'one',containers:{demo:[{name:'worker'}]}, models:{}})
    if(path.endsWith('/shutdown')) {
      sent.push(JSON.parse(String(init.body)))
      if(changed) return Response.json({detail:'wsl_changed'},{status:409})
      info={...info,state:'stopped',ram:0,distros:[],sessions:onlySession?[]:['demo']}
    }
    return Response.json(info)
  }))
  const client = new QueryClient()
  render(<QueryClientProvider client={client}><WslControl t={key=>msg(false,key)} busy={false}/></QueryClientProvider>)
  return sent
}
const confirm = () => screen.getByRole('button',{name:'確認關閉所選環境'})
test('manual review shows work, focuses cancel and scopes shutdown to WSL',async()=>{
  const sent=open()
  expect(await screen.findByText(/VmmemWSL 2.00 GiB/)).toBeVisible()
  const start=await screen.findByText('關閉 WSL…')
  fireEvent.click(start)
  expect(await screen.findByText('Ubuntu、Debian')).toBeVisible()
  expect(screen.getByText(/demo · worker/)).toBeVisible()
  expect(screen.getByText('取消')).toHaveFocus()
  fireEvent.click(screen.getByText('取消'))
  expect(sent).toEqual([])
  fireEvent.click(start)
  await screen.findByRole('dialog')
  fireEvent.click(confirm())
  expect(await screen.findByText('WSL 已確認關閉。')).toBeVisible()
  expect(sent).toEqual([{confirmed:true,wsl:true,wslc:false,token:'one'}])
  expect(await screen.findByText('關閉 WSLC…')).toBeVisible()
})
test('WSLC alone requires explicit selection, changed state never retries',async()=>{
  const sent=open(true,true)
  fireEvent.click(await screen.findByText('關閉 WSLC…'))
  await screen.findByRole('dialog')
  expect(confirm()).toBeDisabled()
  fireEvent.click(screen.getByRole('checkbox'))
  fireEvent.click(confirm())
  expect(await screen.findByRole('alert')).toHaveTextContent('重新核對')
  expect(sent).toEqual([{confirmed:true,wsl:false,wslc:true,token:'one'}])
})
