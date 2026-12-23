import { msg } from '../messages'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ApiError, request } from '../api'
import type { ModelOption } from '../preferences'

export const speechEnabled = () => document.querySelector('meta[name="meethen-speech"]')?.getAttribute('content') === 'local'
const root = '/workspace/speech'
const speechKey = ['local-speech'] as const
type SpeechOptions = Pick<ModelOption, 'id' | 'name' | 'provider' | 'host' | 'source' | 'remote' | 'generation' | 'capabilities'> & {
  glossary: string[]; speakers: boolean
}
export type RestartPlan = { revision: string; local_only: boolean; needs_media: boolean }
export type SpeechJob = {
  id: string; meeting_id: string; title: string; progress: number; can_retry: boolean; reason: string | null
  stage: 'speech_wait' | 'speech_paused' | 'speech_decode' | 'speech_finishing' | 'speech_complete' | 'speech_cancelled' | 'speech_failed'
  elapsed_ms?: number | null; total_ms?: number | null
  rows?: { start_ms: number; end_ms: number; text: string; speaker?: string | null; estimated?: boolean }[] | null
  options?: SpeechOptions | null; language: string; attempt: number
  restart?: RestartPlan | null
}
type Service = {
  state: 'unavailable' | 'off' | 'starting' | 'ready' | 'transcribing' | 'stopping' | 'error'
  idle_seconds: number; jobs: SpeechJob[]
}
type Command = { action: 'start' } | { action: 'stop'; jobs: string[] } | { action: 'cancel'; key: string }
  | { action: 'retry'; key: string; confirm?: { confirmed_attempt: number; generation: string } }
  | { action: 'restart'; key: string; data: FormData }

export function useSpeech(active = false) {
  const client = useQueryClient()
  const status = useQuery({
    queryKey: speechKey, enabled: speechEnabled(),
    queryFn: ({ signal }) => request<Service>(root, { signal, cache: 'no-store' }),
    refetchInterval: query => {
      const state = query.state.data
      if (query.state.status === 'error') return false
      if (state?.jobs?.length || ['starting', 'stopping'].includes(state?.state ?? '')) return 1600
      return active ? 6000 : false
    },
    retry: false, staleTime: 1500,
  })
  const control = useMutation({
    mutationFn: (command: Command) => request<Service>(root + ('key' in command
      ? '/jobs/' + encodeURIComponent(command.key) : '') + '/' + command.action, {
      method: 'POST', headers: command.action === 'restart' ? { 'X-Meethen-Speech': '1' }
        : { 'Content-Type': 'application/json', 'X-Meethen-Speech': '1' },
      body: command.action === 'restart' ? command.data : command.action === 'stop' ? JSON.stringify({ jobs: command.jobs })
        : command.action === 'retry' && command.confirm ? JSON.stringify(command.confirm) : undefined,
    }),
    onSuccess: state => client.setQueryData(speechKey, state),
    onSettled: () => { void client.invalidateQueries({ queryKey: speechKey }); void client.invalidateQueries({ queryKey: ['meetings'] }) },
  })
  return { status, control }
}

export function useSpeechJob(meetingId: string) {
  return useQuery({
    queryKey: [...speechKey, meetingId],
    queryFn: ({ signal }) => request<SpeechJob>(root + '/meetings/' + encodeURIComponent(meetingId), { signal, cache: 'no-store' }),
    enabled: speechEnabled(), retry: false, refetchOnMount: 'always',
    refetchInterval: query => query.state.status === 'error' || ['speech_failed', 'speech_cancelled', 'speech_complete'].includes(query.state.data?.stage ?? '') ? false : 1500,
  })
}

// The service can fail to start after a successful enqueue. Only an explicit
// refusal before enqueue rules out acceptance of the current upload.
export function uncertainUpload(error: unknown) {
  if (!(error instanceof ApiError)) return true
  if (error.status === 503 && error.message === 'speech_upload_rejected') return false
  return !error.status || error.status === 408 || error.status >= 500
}

export function recordingUpload(data: FormData, progress: (n: number) => void) {
  return new Promise<{ id: string }>((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open('POST', '/api/v1' + root + '/recordings')
    xhr.setRequestHeader('X-Meethen-Speech', '1')
    const processing = data.get('processing')
    const body = new FormData()
    data.forEach((value, key) => { if (key !== 'processing') body.append(key, value) })
    if (typeof processing === 'string') xhr.setRequestHeader('X-Meethen-Process', processing)
    xhr.responseType = 'json'
    xhr.upload.addEventListener('progress', event => {
      if (event.lengthComputable) progress(event.loaded / event.total)
    })
    xhr.addEventListener('load', () => {
      const id = xhr.response?.id
      if (xhr.status === 202 && typeof id === 'string' && /^[a-zA-Z0-9_-]+$/.test(id)) resolve({ id })
      else if (xhr.status >= 200 && xhr.status < 300) reject(new ApiError(0, 'speech_upload_unconfirmed'))
      else reject(new ApiError(xhr.status, xhr.response?.detail || 'speech_upload_failed'))
    })
    xhr.addEventListener('error', () => reject(new ApiError(0, 'speech_upload_failed')))
    xhr.addEventListener('abort', () => reject(new ApiError(0, 'speech_upload_failed')))
    xhr.addEventListener('timeout', () => reject(new ApiError(0, 'speech_upload_failed')))
    xhr.timeout = 20 * 60_000
    xhr.send(body)
  })
}

export async function findRecording(key: string) {
  const result = await request<{ id: string }>(root + '/jobs/' + encodeURIComponent(key), { cache: 'no-store' })
  if (!result?.id || !/^[a-zA-Z0-9_-]+$/.test(result.id)) throw new ApiError(0, 'speech_upload_unconfirmed')
  return result
}

export function speechLabel(job: SpeechJob, en: boolean) {
  const pct = job.progress > 0 ? ' · ' + Math.round(100 * job.progress) + '%' : ''
  switch (job.stage) {
    case 'speech_wait': return msg(en, 'speechClient.queuedForTranscription')
    case 'speech_paused': return (msg(en, 'speechClient.paused')) + pct
    case 'speech_cancelled': return msg(en, 'speechClient.cancelled')
    case 'speech_finishing': return msg(en, 'speechClient.transcriptSavedFinishingTranscription')
    case 'speech_complete': return msg(en, 'speechClient.transcriptReady')
    case 'speech_failed': return msg(en, 'speechClient.transcriptionPausedAfterAnError')
    case 'speech_decode': return (msg(en, 'speechClient.transcribing')) + pct
  }
}

export function timingLabel(model: Pick<ModelOption, 'capabilities'>, en: boolean) {
  if (model.capabilities.includes('timestamps')) return msg(en, 'speechClient.segmentTimestamps')
  if (model.capabilities.includes('words')) return msg(en, 'speechClient.wordTimesGroupedIntoPassages')
  return msg(en, 'speechClient.estimatedFromAudioActivityPlaybackAndSubtitle')
}

export function speechModelName(model: Pick<ModelOption, 'name' | 'id'>) {
  const native = model.id.slice(model.id.indexOf(':') + 1)
  return native === model.name ? native : model.name + ' (' + native + ')'
}
