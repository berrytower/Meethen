import { fireEvent, render, screen } from '@testing-library/react'
import { expect, test, vi } from 'vitest'
import { RevisionDiff } from './RevisionDiff'
import { changesInText, sensitiveChanges } from './revisionText'

test('unchanged text, repeated wording and graphemes survive each selected replacement', () => {
  const before = '週五到店 10 人，週五離店 10 人。👩🏽‍💻'
  const after = '週六到店 20 人，週六離店 30 人。🙋🏾‍♀️'
  const parts = changesInText(before, after)
  expect(parts.map(p => p.before).join('')).toBe(before)
  expect(parts.map(p => p.after).join('')).toBe(after)
  expect(parts.filter(p => p.before !== p.after).map(p => p.before)).toEqual(['五', '10', '五', '10', '👩🏽‍💻'])
  const choose = vi.fn()
  const view = render(<RevisionDiff before={before} after={after} language="zh-TW" onChoose={choose}/>)
  expect(view.container.querySelectorAll('.revision-columns del')).toHaveLength(5)
  expect(view.container.querySelectorAll('.revision-columns ins')).toHaveLength(5)
  const choices = screen.getAllByRole('checkbox')
  fireEvent.click(choices[3])
  expect(choose).toHaveBeenLastCalledWith('週六到店 20 人，週六離店 10 人。🙋🏾‍♀️')
  fireEvent.click(choices[0])
  expect(choose).toHaveBeenLastCalledWith('週五到店 20 人，週六離店 10 人。🙋🏾‍♀️')
  view.rerender(<RevisionDiff before={before} after="已更改" language="zh-TW" onChoose={choose}/>)
  expect(screen.getAllByRole('checkbox').every(el => (el as HTMLInputElement).checked)).toBe(true)
})

test('warns about changed meaning without flagging unchanged references to dates and numbers', () => {
  expect(sensitiveChanges('週二尚未確認 10 件', '週五承諾交付 12 件')).toEqual(['number', 'date', 'negation', 'commitment'])
  expect(sensitiveChanges('12 件，週五先看', '12 件，週五再看')).toEqual([])
  expect(sensitiveChanges('We might not deliver on Friday.', 'We will deliver on Monday.')).toEqual(['date', 'negation', 'commitment'])
  expect(sensitiveChanges('預計 12 月 3 日完成', '預計 12 月 4 日完成')).toContain('date')
  expect(sensitiveChanges('只同意兩店試辦。', '只同意三店試辦。')).toContain('number')
  expect(sensitiveChanges('只核准兩店試辦。', '只核准全店試辦。')).toContain('number')
  expect(sensitiveChanges('週五小林在場，不需小陳', '週五小林不在場，需小陳')).toContain('negation')
  expect(sensitiveChanges('台北店不試辦，桃園店試辦。', '台北店試辦，桃園店不試辦。')).toContain('negation')
  expect(sensitiveChanges('甲未核准，乙核准。', '甲核准，乙未核准。')).toContain('negation')
  expect(changesInText('A quick test.', 'A quiet test.').filter(p => p.before !== p.after))
    .toEqual([{ before: 'quick', after: 'quiet' }])
})

test('read-only comparisons expose inserted and deleted words with no automatic edit action', () => {
  const { container } = render(<RevisionDiff before="May not ship 50." after="Will ship 15." language="en"/>)
  expect(container.querySelector('del')).toHaveTextContent('May')
  expect(container.querySelector('ins')).toHaveTextContent('Will')
  expect(screen.getByText(/negation/)).toBeVisible()
  expect(screen.queryByRole('checkbox')).toBeNull()
})
