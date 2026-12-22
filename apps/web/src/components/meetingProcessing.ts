import type { OutputLanguage } from '../languages'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useIsMutating, useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { caseQuery, request } from '../api'
import type { Effort } from '../preferences'
import { draftsEnabled } from '../draftMode'

export function codexAvailable() {
  return !!document.querySelector('meta[name="meethen-codex-audio"][content="installed"]')
}

export const probeKey = ['codex-audio']
export function useAudioProbe() {
  return useIsMutating({ mutationKey: probeKey }) > 0
}

export const codexMessages: Record<string, [string, string, string]> = {
  codex_missing: ['找不到 Codex，仍可使用文字校對。', 'Codex not found. Text review is still available.', '找不到 Codex，仍可使用文字校对。'],
  codex_login: ['請先在 Codex 登入 ChatGPT。', 'Sign in to ChatGPT in Codex first.', '请先在 Codex 登录 ChatGPT。'],
  codex_unsupported: ['這個版本或帳號沒有支援音訊的模型。', 'No audio models for this version or account.', '这个版本或账号没有支持音频的模型。'],
  codex_changed: ['Codex 登入、版本或模型已變更，請重新選擇。', 'Codex sign-in, version or model changed. Select it again.', 'Codex 登录、版本或模型已变更，请重新选择。'],
  codex_unavailable: ['無法連線至 Codex，仍可使用文字校對。', 'Cannot reach Codex. Text review is still available.', '无法连接至 Codex，仍可使用文字校对。'],
}

// Bind the recording choice to the source and destination shown when it was made.
export function useRecordingChoice(key: string, nativeDefault = false) {
  const initial = { key, listen: nativeDefault, full: false }
  const [selection, select] = useState<typeof initial & {codex?: CodexAudio}>(initial)
  if (selection.key !== key) select({ ...initial, listen: false })
  const set = (listen: boolean, full: boolean, codex?: CodexAudio) => select({ key, listen, full, codex })
  return { ...selection, set }
}

type Workflow = "review" | "minutes" | "both"
export type CodexAudio = { model:string; generation:string }
export type Options = { output_language?:OutputLanguage; codex_audio?:CodexAudio; full_audio?:boolean; audio_context?:boolean; audio_model?:string; audio_generation?:string; workflow?:Workflow; sync?:boolean|null; effort?:Effort|null; model: string; automatic: boolean; local_only: boolean; listen: boolean }
export type Finding = { audio?:string; hide?:boolean; id?:string; priority?:number; number?:number; start_ms?:number|null; end_ms?:number|null; segment_id: string; quote: string; reason: string; replacement: string; before?:string; revision?:string|null }

export type ReviewPanel = 'ai' | 'minutes' | null
type MinuteCheck = { id:string; location:string; citations:string[]; unresolved?:string[] }
export type ReviewActivity = {
  phase:'preparing'|'text'|'receiving'|'verify'|'audio_prepare'|'audio'|'saving'
  elapsed_ms:number
  first?:number|null
  last?:number|null
  done?:number
  total?:number
  received?:number
}
export type State = {
  activity?:ReviewActivity
  syncing?:boolean
  pending?: (MinuteCheck & {text:string})[]
  version?:string
  coverage?: { available: number[]; reviewed:number[]; changed:number[]; total:number }
  progress?: {text:number;audio:number;minutes:number}
  status: string; stage: string; options: Options; job_id: string
  review: { recording?:{codex_models?:string[];total:number;done:number;unclear:number;failed:number;deferred:number;skipped:number;reasons:string[]}; id?:string; effort?:Effort; listen?:boolean; findings?: Finding[]; audio?: string; model?: string }
  suggestions: (MinuteCheck & { previous:string; text:string; stale?:boolean })[]
}
export const initial: Options = { model: '', automatic: false, listen: false, local_only: false }
export const url = (id: string, caseId?: string) => '/meetings/' + encodeURIComponent(id) + '/processing' + caseQuery(caseId)

export function useStateQuery(id: string, caseId?: string, checking = false) {
  return useQuery({
    queryKey: ['processing', id, caseId], enabled: !!id && draftsEnabled(), staleTime: 5000, retry: false,
    queryFn: ({ signal }) => request<State>(url(id, caseId), { signal }),
    refetchInterval: query => {
      if (checking || query.state.data?.status === 'running' && query.state.data.stage === 'review') return 1000
      return ['running','queued','transcribing'].includes(query.state.data?.status ?? '') ? 1800 : false
    },
  })
}

export function useMeetingOptions(id: string, caseId?: string | null) {
  return useStateQuery(id, caseId ?? undefined).data?.options
}

type Choice = {accountId:string; revision?:number; model:string; effort:Effort}
type Scope = {codex_audio?:CodexAudio;review_id?:string;audio_action?:"single"|"retry"|"more";full_audio?:boolean;first?:number;last?:number;changed_only?:boolean;reuse?:boolean}
type Job = Scope & {version:string;choice:Choice;listen:boolean;after?:(signal:AbortSignal)=>Promise<void>}

export function useProofread(id:string,caseId?:string) {
  const cache=useQueryClient()
  const active=useRef<AbortController|null>(null)
  useEffect(()=>()=>active.current?.abort(),[id,caseId])
  const check=useMutation({
    retry:false,
    mutationFn:async({choice,version,listen,after,...scope}:Job)=>{
      const controller=new AbortController()
      active.current=controller
      const signal=controller.signal
      try {
        const result=await request('/workspace/ai/proofread',{
          signal,method:'POST',headers:{'Content-Type':'application/json','X-Meethen-Draft':'1'},
          body:JSON.stringify({meeting_id:id,case_id:caseId,version,account_id:choice.accountId,
            revision:choice.revision,model:choice.model,effort:choice.effort,listen:listen||undefined,audio_context:listen||undefined,...scope})
        },async response=>{
          const rows=await response.json()
          return {count:rows.length as number,audio:response.headers.get('X-Meethen-Audio')}
        })
        await cache.invalidateQueries({queryKey:['processing',id]})
        signal.throwIfAborted()
        if(after) await after(signal)
        return result as {count:number;audio:string|null}
      } finally {if(active.current===controller)active.current=null}
    }
  })
  const cancel=useCallback(()=>active.current?.abort(),[])
  return {...check,cancel}
}
