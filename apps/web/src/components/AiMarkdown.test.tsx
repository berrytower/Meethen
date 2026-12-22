import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import { AiMarkdown } from './AiMarkdown'

afterEach(() => vi.unstubAllGlobals())

test('renders GFM tables, nested lists, emphasis, quotations and inline code inside a focusable reply', () => {
  const text = [
    '## 試辦', '', '1. **兩店**', '   - *確認* `id`', '', '> 尚未表決', '',
    '| 門市 | 日期 |', '| --- | ---: |', '| 北區 | 週五 |',
  ].join('\n')
  const { container } = render(<AiMarkdown en={false} answer>{text}</AiMarkdown>)
  expect(screen.getByRole('heading', { level: 2 })).toHaveTextContent('試辦')
  expect(container.querySelector('[data-answer]')).toHaveAttribute('tabindex', '-1')
  expect(container.querySelector('ol > li > strong')).toHaveTextContent('兩店')
  expect(container.querySelector('li ul li em')).toHaveTextContent('確認')
  expect(container.querySelector('li code')).toHaveTextContent('id')
  expect(container.querySelector('blockquote')).toHaveTextContent('尚未表決')
  expect(screen.getByRole('table').parentElement).toHaveClass('ai-table')
  expect(screen.getByRole('cell', { name: '週五' })).toHaveStyle({ textAlign: 'right' })
})

test('allows only web links without credentials, skips raw HTML and never mounts remote images', () => {
  const { container } = render(<AiMarkdown en>{[
    '[web](https://example.org/faq) http://example.org',
    '[script](javascript:alert%281%29) [data](data:text/html,abc) [local](/desk)',
    '[file](file:///sample) [relative](//example.org) [user](https://name@example.org/)',
    '![diagram](https://example.org/private.png) <img src="https://example.org/tracker">',
    '', '<iframe src="https://example.org/frame"></iframe>', '', '<script>alert(1)</script>',
  ].join('\n')}</AiMarkdown>)
  expect(screen.getAllByRole('link')).toHaveLength(2)
  const web = screen.getByRole('link', { name: 'web' })
  expect(web).toHaveAttribute('href', 'https://example.org/faq')
  expect(web).toHaveAttribute('target', '_blank')
  expect(web).toHaveAttribute('rel', 'noopener noreferrer')
  expect(container).toHaveTextContent('script data local file relative user diagram')
  expect(container.querySelector('img, iframe, script, [src]')).toBeNull()
})

test('streams without actions, then copies the exact code block without the fence or button', async () => {
  const writeText = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error())
  vi.stubGlobal('navigator', { clipboard: { writeText } })
  const code = '  if (a < b) {\n    log("&")\n  }'
  const text = '[read](https://example.org)\n\n```js\n' + code
  const { rerender } = render(<AiMarkdown en preview>{text}</AiMarkdown>)
  expect(screen.getByText(/log/).tagName).toBe('CODE')
  expect(screen.queryByRole('link')).toBeNull()
  expect(screen.queryByRole('button')).toBeNull()
  rerender(<AiMarkdown en copyCode>{text + '\n```\n\n```\nsecond\n```'}</AiMarkdown>)
  const [first, second] = screen.getAllByRole('button', { name: 'Copy code' })
  fireEvent.click(first)
  await screen.findByText('Copied')
  expect(writeText).toHaveBeenCalledWith(code)
  fireEvent.click(second)
  expect(await screen.findByRole('alert')).toHaveTextContent('manually')
  expect(writeText).toHaveBeenLastCalledWith('second')
})
