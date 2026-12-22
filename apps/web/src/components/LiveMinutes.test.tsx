import { fireEvent, render, screen } from '@testing-library/react'
import { expect, test, vi } from 'vitest'
import { LiveMinutes } from './LiveMinutes'

test('jumps only to sections with text, never offers actions before a checked result', () => {
  const props = { cancel: vi.fn(), language: 'zh-TW' as const, height: 0, label: '取消' }
  const { rerender } = render(<LiveMinutes {...props}/>)
  const actions = screen.getByRole('button', { name: '待辦' })
  expect(actions).toBeDisabled()
  expect(screen.getByRole('status')).toHaveTextContent('等候')
  const value = { summary: '摘要', actions: ['第一項'] }
  rerender(<LiveMinutes {...props} value={value}/>)
  expect(screen.getByRole('status')).toHaveTextContent('生成中 · 尚未核對')
  expect(actions).toBeEnabled()
  expect(screen.getByRole('button', { name: '決議' })).toBeDisabled()
  const heading = screen.getByRole('heading', { name: '待辦' })
  heading.scrollIntoView = vi.fn()
  fireEvent.click(actions)
  expect(heading).toHaveFocus()
  expect(heading.scrollIntoView).toHaveBeenCalledOnce()
  rerender(<LiveMinutes {...props} value={{ ...value, checking: true }}/>)
  expect(screen.getByRole('status')).toHaveTextContent('核對引文')
  expect(screen.getByText('第一項')).toBeVisible()
  expect(heading).toHaveFocus()
  expect(screen.queryByRole('button', { name: /套用|儲存|編輯/ })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: '取消' }))
  expect(props.cancel).toHaveBeenCalledOnce()
})
