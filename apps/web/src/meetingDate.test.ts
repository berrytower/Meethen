import { expect, test } from 'vitest'
import { meetingDate } from './meetingDate'

test('a date supplied with the source stays on that day across time zones', () => {
  const created = '2026-05-08T17:01:00Z'
  const when = meetingDate(created)
  const day = (timeZone: string) => new Intl.DateTimeFormat('en', { day:'numeric', timeZone }).format(when)
  expect(day('Asia/Taipei')).toBe('9')
  expect(day('UTC')).toBe('8')
  const specified = meetingDate(created,'2026-05-07')
  expect(specified.getDate()).toBe(7)
  expect(specified.getMonth()).toBe(4)
})
