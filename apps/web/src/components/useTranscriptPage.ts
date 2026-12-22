import { useEffect, useMemo, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { api } from '../api'
import type { TranscriptWindow } from '../types'
import { transcriptPageSize } from './TranscriptPager'

export function useTranscriptPage(id: string, count: number | null | undefined, enabled: boolean, query: string, requested: number, focus: string | null) {
  const client = useQueryClient()
  const remote = (count ?? 0) > transcriptPageSize
  const needle = query.trim()
  const [settled, setSettled] = useState(needle)
  useEffect(() => {
    if (needle === settled) return
    const timer = window.setTimeout(() => setSettled(needle), 160)
    return () => window.clearTimeout(timer)
  }, [needle, settled])
  const fullTranscript = useQuery({
    queryKey: ['transcript', id], queryFn: () => api.transcript(id),
    enabled: enabled && !remote, staleTime: 60_000,
  })
  const windowPage = useQuery({
    queryKey: ['transcript-window', id, needle, requested, focus],
    queryFn: ({ signal }) => api.transcriptWindow(id, requested, needle, focus, signal),
    enabled: enabled && remote && (needle === '' || needle === settled), staleTime: 60_000,
    placeholderData: (previous, entry) => !focus && entry?.queryKey[1] === id && entry.queryKey[2] === needle ? previous : undefined,
  })
  const local = useMemo<TranscriptWindow | undefined>(() => {
    if (remote || !fullTranscript.data) return undefined
    const search = needle.toLocaleLowerCase()
    const rows = search ? fullTranscript.data.filter(row =>
      [row.text, row.speaker?.display_name, row.speaker?.label].some(value => value?.toLocaleLowerCase().includes(search))) : fullTranscript.data
    const focusIndex = focus ? rows.findIndex(row => row.id === focus) : -1
    const page = focusIndex >= 0 ? Math.floor(focusIndex / transcriptPageSize) + 1
      : Math.min(requested, Math.max(1, Math.ceil(rows.length / transcriptPageSize)))
    const offset = (page - 1) * transcriptPageSize
    const anchors = rows.filter((_, i) => i % transcriptPageSize === 0).map(row => row.locator ?? row.start_ms ?? '—')
    return { page, total: rows.length, rows: rows.slice(offset, offset + transcriptPageSize), anchors }
  }, [remote, fullTranscript.data, needle, requested, focus])
  const result = remote ? windowPage : fullTranscript
  const data = remote ? windowPage.data : local
  const changingPage = remote && windowPage.isPlaceholderData
  function reuseForFocus(segmentId: string) {
    if (remote && !needle && !changingPage && data?.rows.some(row => row.id === segmentId)) {
      client.setQueryData(['transcript-window', id, '', 1, segmentId], data, { updatedAt: windowPage.dataUpdatedAt })
    }
  }
  return {
    rows: changingPage ? undefined : data?.rows,
    total: data?.total ?? 0, anchors: data?.anchors ?? [],
    page: (changingPage ? Math.min(requested, Math.max(1, data?.anchors.length ?? 1)) : data?.page ?? 1) - 1,
    isPending: result.isPending, isError: result.isError, refetch: result.refetch,
    changingPage, reuseForFocus,
  }
}
