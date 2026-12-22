import { useRef } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { caseQuery, request } from '../api'

export type TextEdit = { id: string; revision: string | null; before: string; text: string; hide?:boolean; finding_ids?:string[] }

export function useSaveEdits(id: string, caseId: string | undefined, done?: () => void) {
  const client = useQueryClient()
  const attempt = useRef<{ body: string; key: string } | null>(null)
  return useMutation({
    retry: false,
    mutationFn: (edits: TextEdit[]) => {
      const body = JSON.stringify(edits)
      if (attempt.current?.body !== body) attempt.current = { body, key: crypto.randomUUID() }
      return request(`/meetings/${encodeURIComponent(id)}/transcript-edits` + caseQuery(caseId), {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ request_id: attempt.current.key, edits }),
      })
    },
    onSuccess: () => {
      void client.invalidateQueries({ predicate: ({ queryKey }) =>
        queryKey.includes(id) || ['meetings', 'workspace-search', 'search', 'learned-terms'].includes(String(queryKey[0])) })
      done?.()
    },
  })
}
