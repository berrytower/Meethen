import { useState, type ReactNode } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router-dom'
import { ArrowUpRight } from 'lucide-react'
import { api } from '../api'
import type { TranscriptMatch } from '../types'
import { sourcePosition } from './mediaTime'
import './passage-context.css'

export function PassageContext({ source, actions, newTabLabel }: {
  newTabLabel?: string
  source: TranscriptMatch
  actions?: (row: TranscriptMatch) => ReactNode
}) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const around = useQuery({
    queryKey: ['passage-context', source.meeting_id, source.id],
    queryFn: ({ signal }) => api.passageContext(source.meeting_id, source.id, signal),
    enabled: open, staleTime: 60_000,
  })
  return <details className="passage-context" onToggle={e => setOpen(e.currentTarget.open)}>
    <summary>{t('written.context')}</summary>
    {open && <div>
      {around.isPending && <p role="status">{t('meeting.loadingSource')}</p>}
      {around.isError && <p role="alert">{t('written.contextFailure')} <button className="wb-text-button" onClick={() => void around.refetch()}>{t('workspace.retry')}</button></p>}
      {around.data && !around.data.before.length && !around.data.after.length && <p>{t('written.noContext')}</p>}
      {around.data && (['before', 'after'] as const).map(side => around.data[side].length > 0 &&
        <div className="passage-context-group" key={side}><span>{t('written.' + side)}</span>
          {around.data[side].map(row => <article key={row.id}>
            <Link target={newTabLabel ? '_blank' : undefined} rel={newTabLabel ? 'noreferrer' : undefined}
              to={`/meetings/${encodeURIComponent(row.meeting_id)}?tab=transcript&segment=${encodeURIComponent(row.id)}`}>
              {row.speaker ?? t('meeting.unknownSpeaker')} · {sourcePosition(row)}
              {newTabLabel && <><ArrowUpRight size={14} aria-hidden="true"/><span className="sr-only"> ({newTabLabel})</span></>}
            </Link>
            <p>{row.text}</p>
            {actions?.(row)}
          </article>)}
        </div>)}
    </div>}
  </details>
}
