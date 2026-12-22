import { useSyncExternalStore } from 'react'
import { Link, NavLink, type LinkProps } from 'react-router-dom'
import { chapterPath } from '../listeningChapters'
import { minutesPlacePath, readingPlace, subscribeReadingPlace } from '../readingPlace'
import { passagePath } from '../readingPlace'
import type { MeetingListItem } from '../types'

// Only plain meeting entries resume. Explicit notes, minutes, search and
// citation links keep their own destination, even when a place exists.
export function ResumeMeetingLink({ meeting, recent, state, ...props }: Omit<LinkProps, 'to'> & {
  meeting: MeetingListItem; recent?: boolean
}) {
  const place = useSyncExternalStore(subscribeReadingPlace, () => readingPlace(meeting.id))
  const Entry = recent ? NavLink : Link
  if (place?.kind === 'minutes' && meeting.minutes_revision === place.revision) {
    return <Entry {...props} to={minutesPlacePath(place)} state={state}/>
  }
  if (place?.kind === 'audio' && meeting.media_available !== false) {
    return <Entry {...props} to={chapterPath(meeting.id, place.ms)} state={{ ...state, resumeAudio: place.ms }}/>
  }
  const path = place?.kind === 'passage' && meeting.transcript_count !== 0
    ? passagePath({ meeting_id: meeting.id, id: place.segmentId })
    : '/meetings/' + encodeURIComponent(meeting.id)
  return <Entry {...props} to={path} state={state}/>
}
