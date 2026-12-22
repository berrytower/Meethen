import { Pause, Play } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import type { TranscriptSegment } from '../types'
import { captionTime } from './mediaTime'

export function TranscriptTiming({ segment, caption, playback }: {
  segment: TranscriptSegment; caption: boolean; playback?: { playing: boolean; toggle: () => void }
}) {
  const { t } = useTranslation()
  const time = captionTime(segment.start_ms)
  const range = caption ? time + '–' + captionTime(segment.end_ms) : time
  const label = t(playback?.playing ? 'captions.pause' : 'captions.listen', { time })
  const Icon = playback?.playing ? Pause : Play
  return <>
    {playback ? <button type="button" className="wb-transcript-time" aria-label={label} title={label}
      onClick={playback.toggle}><Icon size={14} aria-hidden="true"/>{range}</button> : <span>{range}</span>}
    {caption && segment.overlap && <span>{t('captions.overlap')}</span>}
  </>
}
