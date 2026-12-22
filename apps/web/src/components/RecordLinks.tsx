import { copyKey } from '../languages'
import { useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { request } from '../api'
import { recordLinksCopy } from '../locales/recordLinks'

interface VersionRef { id: string; title: string; imported_at: string }
interface VersionLinks { previous: VersionRef | null; next: VersionRef | null; previous_removed: boolean }

export function RecordLinks({ id }: { id: string }) {
  const { i18n } = useTranslation()
  const c = recordLinksCopy[copyKey()]
  const [open, setOpen] = useState(false)
  const { data, isError, refetch } = useQuery({
    queryKey: ['record-links', id], enabled: open, staleTime: 0, retry: false,
    queryFn: ({ signal }) => request<VersionLinks>('/written-records/' + encodeURIComponent(id) + '/versions', { signal }),
  })
  function link(row: VersionRef, label: string) {
    return <div><a href={'/meetings/' + encodeURIComponent(row.id)} rel="noreferrer" target="_blank">
      {label} · {row.title} · {new Date(row.imported_at).toLocaleString(i18n.resolvedLanguage)}
    </a></div>
  }
  return <details className="record-links" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>{c.version}</summary>
    {isError ? <button className="wb-text-button" onClick={() => void refetch()}>{c.retry}</button>
      : !data ? c.loading : <>
        {data.previous_removed ? c.removed : data.previous && link(data.previous, c.previous)}
        {data.next && link(data.next, c.next)}
        {!data.previous && !data.previous_removed && !data.next && c.single}
      </>}
  </details>
}
