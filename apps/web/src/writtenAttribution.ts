import { request } from './api'

interface WrittenCredit {
  attribution: string | null
  original_attribution: string | null
  version: number
}

const path = (id: string) => '/written-records/' + encodeURIComponent(id) + '/attribution'

export const writtenAttribution = {
  get: (id: string, signal?: AbortSignal) => request<WrittenCredit>(path(id), { signal, cache: 'no-store' }),
  update: (id: string, version: number, attribution: string | null) => request<WrittenCredit>(path(id), {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ expected_version: version, attribution }),
  }),
}
