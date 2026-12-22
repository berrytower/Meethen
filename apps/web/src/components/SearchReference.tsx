import { msg } from '../messages'
import { useTranslation } from 'react-i18next'
import type { TranscriptMatch } from '../types'

export function SearchReference({ value }: { value: TranscriptMatch['reference'] }) {
  const en = useTranslation().i18n.resolvedLanguage === 'en'
  if (!value) return null
  const status = value.changed ? (msg(en, 'SearchReference.changedNeedsReview'))
    : value.pending ? (msg(en, 'SearchReference.needsReview')) : ''
  return <span className="wb-quote-origin">
    {status && <strong>{status}</strong>}
    {value.minutes && <>{status && ' · '}{msg(en, 'SearchReference.latestMinutes')}
      {value.keyword && ` · ${value.keyword}`} — {value.minutes}</>}
  </span>
}
