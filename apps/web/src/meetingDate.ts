// Imported dates are calendar days. Creation timestamps are instants in the reader's time zone.
export function meetingDate(created: string, day?: string | null) {
  return new Date(day ? day + 'T12:00:00' : created)
}
