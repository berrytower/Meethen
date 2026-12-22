import { useEffect, useMemo, useState } from 'react'
import { previewRow, type BatchRow, type Preview } from './batchFiles'

// Work on one file at a time. Discard responses for edited titles, dates,
// sources, type changes or unpaired recordings before they can affect counts.
export function useBatchPreview(rows: BatchRow[], folder = '', credit = '', busy = false) {
  const [snapshot, setSnapshot] = useState<{
    rows: BatchRow[]; folder: string; credit: string; data: Map<BatchRow, Preview>; duplicates: Set<BatchRow>
  }>()
  const enabled = !!rows.length
  const [attempt, retry] = useState(0)
  useEffect(() => {
    if (!enabled || busy) return
    const abort = new AbortController()
    const timer = setTimeout(async () => {
      const data = new Map<BatchRow, Preview>()
      const duplicates = new Set<BatchRow>()
      const seen = new Set<string>()
      for (const row of rows) {
        if (abort.signal.aborted) return
        if (row.readError) continue
        const result = await previewRow(row, folder, credit, abort.signal).catch(() => null)
        if (!result?.digest) continue
        data.set(row, result)
        if (result.existing || seen.has(result.digest)) duplicates.add(row)
        seen.add(result.digest)
      }
      if (!abort.signal.aborted) setSnapshot({ rows, folder, credit, data, duplicates })
    }, 250)
    return () => { clearTimeout(timer); abort.abort() }
  }, [rows, folder, credit, busy, enabled, attempt])
  const current = snapshot?.rows === rows && snapshot.folder === folder && snapshot.credit === credit ? snapshot : undefined
  return { duplicates: current?.duplicates ?? new Set<BatchRow>(), data: current?.data, checking: enabled && !current && !busy,
    incomplete: !!current && current.data.size < rows.length, recheck: () => { setSnapshot(undefined); retry(n => n + 1) } }
}

export function useRecordingPreview(file: File, busy: boolean) {
  const rows = useMemo<BatchRow[]>(() => [{ file, kind: 'recording', date: '', title: '', preview: '' }], [file])
  return useBatchPreview(rows, '', '', busy).data?.get(rows[0])?.existing
}
