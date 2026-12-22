import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { expect, test } from 'vitest'
import { WrittenPassageText } from './WrittenPassageText'

test('pasted workspace URLs keep passage, comparison and fragment positions; surrounding punctuation remains prose', () => {
  const origin = window.location.origin
  const passage = origin + '/meetings/a?tab=transcript&segment=b'
  const note = '原音　' + passage + '。\n通話　' + origin + '/briefs/c/calls/1#q-d\n版差　' + origin + '/briefs/e?from=1&to=2\n(https://example.org/a_(b)).'
  const { container } = render(<MemoryRouter><WrittenPassageText text={note} workspaceLinks/></MemoryRouter>)
  const links = screen.getAllByRole('link')
  expect(links.map(link => link.getAttribute('href'))).toEqual(['/meetings/a?tab=transcript&segment=b',
    '/briefs/c/calls/1#q-d', '/briefs/e?from=1&to=2', 'https://example.org/a_(b)'])
  expect(links[0]).not.toHaveAttribute('target')
  expect(links[3]).toHaveAttribute('rel', 'noreferrer')
  expect(container.textContent).toBe(note)
})
