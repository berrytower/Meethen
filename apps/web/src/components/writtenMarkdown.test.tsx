import { render, screen } from '@testing-library/react'
import { expect, test } from 'vitest'
import { WrittenPassageText } from './WrittenPassageText'
import { markdownDetails, splitWrittenMarkdown } from './writtenMarkdown'

test('retains the parent issue and original lines for a soft-wrapped subitem', () => {
  const url = 'https://github.com/team/repo/blob/abc/notes.md'
  const rows = splitWrittenMarkdown('# Meeting\r\n\r\n## Agenda\r\n\r\n* Ownership [#634](https://github.com/org/repo/issues/634)\r\n  * The package moved\r\n    but the repository still needs to move.', url)
  expect(rows.at(-1)).toEqual({
    text: '* The package moved\n    but the repository still needs to move.',
    locator: 'Ownership #634 · L6–7', source_url: url + '?plain=1#L6-L7',
  })
  expect(rows[0].source_url).toBe(url + '?plain=1#L1')
})

test('keeps fenced code as one passage, validates dates and leaves generic publisher links as given', () => {
  const fence = '```'
  const content = ['# Notes', fence + 'md', '# Sample', '', '* sample', fence, 'After'].join('\n')
  const rows = splitWrittenMarkdown(content, 'https://example.org/report')
  expect(rows).toHaveLength(3)
  expect(rows[1].text).toBe([fence + 'md', '# Sample', '', '* sample', fence].join('\n'))
  expect(rows.every(row => row.source_url === undefined)).toBe(true)
  expect(markdownDetails('# May planning', '2024-05-28.md')).toEqual({ title: 'May planning', date: '2024-05-28' })
  expect(markdownDetails('', '2024-02-31.txt')).toEqual({ title: '2024-02-31', date: '' })
})

test('exposes an issue link while keeping unsupported link text readable', () => {
  render(<WrittenPassageText text={'See [#634](https://github.com/org/repo/issues/634) or [other](relative.md)'}/>)
  expect(screen.getAllByRole('link')).toHaveLength(1)
  expect(screen.getByRole('link', { name: '#634' })).toHaveAttribute('href', 'https://github.com/org/repo/issues/634')
  expect(screen.getByText(/\[other\]/)).toBeVisible()
})
