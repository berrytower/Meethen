import { useQuery } from '@tanstack/react-query'
import { caseQuery, request } from '../api'

export type VoiceHint = { person_id: string; name: string; token: string }
type Hints = { active: boolean; pending: boolean; items: Record<string, VoiceHint> }

export function useVoiceHints(mid: string, caseId: string | undefined, enabled: boolean) {
  const result = useQuery({
    queryKey: ['voice-hints', mid, caseId], gcTime: 0, retry: false, enabled,
    queryFn: ({ signal }) => request<Hints>('/meetings/' + encodeURIComponent(mid) + '/speakers/hints' + caseQuery(caseId), { signal, cache: 'no-store' }),
    refetchInterval: ({ state }) => !state.data?.active || state.error ? false : state.data.pending ? 2500 : 12000,
  })
  return enabled && result.isSuccess ? result.data.items : undefined
}
