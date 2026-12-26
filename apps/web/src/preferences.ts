import { msg } from './messages'
import { type OutputLanguage, initialScript, outputs, languages } from './languages'
import { queryOptions, useQuery } from '@tanstack/react-query'
import { useSyncExternalStore } from 'react'
import { request } from './api'

export const effortNames = {
  auto:'Auto', none:'None', minimal:'Minimal', low:'Low', medium:'Medium', high:'High',
  xhigh:'Extra High', max:'Max', off:'Off', on:'On',
} as const
export type Effort = keyof typeof effortNames
const workflowKey = 'meethen.intake.workflow'
type IntakeWorkflow = 'none' | 'review' | 'minutes' | 'both'
export function intakeWorkflows(en:boolean): Record<IntakeWorkflow,string> {
  return {
    none: msg(en, 'preferences.keepTranscriptOnly'),
    review: msg(en, 'preferences.proofreadOnly'),
    minutes: msg(en, 'preferences.organizeAndSave'),
    both: msg(en, 'preferences.proofreadOrganizeAndSave'),
  }
}
export function readIntakeWorkflow(): IntakeWorkflow {
  try {
    const value = localStorage.getItem(workflowKey)
    if (value === 'review' || value === 'minutes' || value === 'both') return value
  } catch { /* Storage is optional. Never opt into processing on a read error. */ }
  return 'none'
}
export function saveIntakeWorkflow(value: IntakeWorkflow) {
  localStorage.setItem(workflowKey, value)
}
export const efforts = Object.keys(effortNames) as Effort[]
export type Capabilities = { thinking?: string[] }

export function canListen(target?: { capabilities?: string[]; source?: string }) {
  return !!target && target.source !== 'subscription' && !!target.capabilities?.includes('audio_review')
}

export function writingChoices(en:boolean) {
  return {
    language:{ui:msg(en, 'preferences.interfaceLanguage'),auto:msg(en, 'preferences.matchSource'),...Object.fromEntries(outputs.map(key => [key,languages[key].name])) as Record<keyof typeof languages,string>},
    tone:{natural:msg(en, 'preferences.natural'),formal:msg(en, 'preferences.formal'),professional:msg(en, 'preferences.professional')},
    detail:{short:msg(en, 'preferences.brief'),normal:msg(en, 'preferences.balanced'),full:msg(en, 'preferences.detailed')},
    format:{bullet:msg(en, 'preferences.bullets'),text:msg(en, 'preferences.paragraphs'),group:msg(en, 'preferences.byTopic')},
    terms:{keep:msg(en, 'preferences.keepOriginals'),translate:msg(en, 'preferences.translate')},
  }
}

export function supportedEfforts(model?: Capabilities) {
  const choices = new Set<Effort>(['auto'])
  for (const level of model?.thinking ?? []) {
    if (Object.hasOwn(effortNames, level)) choices.add(level as Effort)
  }
  return [...choices]
}
export type TranscriptScript = 'original' | 'zh-TW' | 'zh-CN'
export type Preferences = {
  transcript_script?: TranscriptScript | null
  organize_llm: string; extend: boolean; preload: boolean
  revision: number; llm: string; voice: string; spoken: 'auto'|'zh'|'en'|'ja'
  ai: {
    language: OutputLanguage; tone: 'natural'|'formal'|'professional'
    detail: 'short'|'normal'|'full'; format: 'bullet'|'text'|'group'
    conclusionFirst: boolean; timestamps: boolean; terms: 'keep'|'translate'
    reasoning: Effort; organize_reasoning: Effort; instructions: string; template: string
  }
  glossary: {name:string; note:string; category:string}[]
  templates: {name:string; sections:string[]; instructions:string}[]
  favorites: string[]; recent: string[]
}
export type ModelOption = {
  thinking?:string[]; context?:number; tools?:boolean; email?:string
  id:string; name:string; provider:string; host:string; kind:'llm'|'speech'; source:string
  status:string; available:boolean; capabilities:string[]; remote:boolean; generation:string
}
export const manualClient = (model?: ModelOption) => !!model?.capabilities?.includes('manual_meeting')

const searchNoticeChanged = 'meethen:search-notice'
const unsavedNotices = new Set<string>()
function watchSearchNotice(notify: () => void) {
  window.addEventListener('storage', notify)
  window.addEventListener(searchNoticeChanged, notify)
  return () => {
    window.removeEventListener('storage', notify)
    window.removeEventListener(searchNoticeChanged, notify)
  }
}

// Only the display preference persists. No account identity, meeting list or approval token.
export function useSearchNotice(source?: string) {
  const key = source === 'claude_code' || source === 'antigravity' ? 'meethen.search-notice.v1.' + source : ''
  const mode = useSyncExternalStore(watchSearchNotice, () => {
    if (unsavedNotices.has(key)) return 'failed'
    try { return key && localStorage.getItem(key) === 'compact' ? 'compact' : 'full' } catch { return 'full' }
  })
  function setCompact(value: boolean) {
    if (!key) return
    try {
      if (value) localStorage.setItem(key, 'compact')
      else localStorage.removeItem(key)
      unsavedNotices.delete(key)
    } catch {
      // A failed restore must still turn off direct sends throughout this tab.
      unsavedNotices.add(key)
    }
    window.dispatchEvent(new Event(searchNoticeChanged))
  }
  return { compact: mode === 'compact', setCompact, failed: mode === 'failed' }
}

export const defaultPreferences: Preferences = {
  transcript_script:null, revision:0, llm:'', organize_llm:'', extend:false, preload:false, voice:'', spoken:'auto',
  ai:{language:'ui', tone:'natural', detail:'normal', format:'group', conclusionFirst:true,
    timestamps:true, terms:'keep', reasoning:'auto', organize_reasoning:'auto', instructions:'', template:''},
  glossary:[], templates:[], favorites:[], recent:[],
}
export const runtimeCommand = './scripts/wslc.ps1 runtime'

// An explicit choice stays put even when unavailable. Auto never picks a user-configured endpoint.
export function recordingVoice(models:ModelOption[], preferred:string) {
  if (preferred) return preferred
  const local=models.filter(m=>m.kind==='speech' && m.source==='managed' && m.remote===false && m.available)
  return local.find(m=>m.id==='managed:openai/whisper-large-v3-turbo')?.id ?? local[0]?.id ?? ''
}

export const preferencesEnabled = () => !!document.querySelector('meta[name="meethen-preferences"]')
export const savePreferences = (value:Preferences, subscription_choice?:{account:string;model:string}) => request<Preferences>('/workspace/preferences',
  {method:'PUT', headers:{'Content-Type':'application/json'}, body: JSON.stringify({...value,subscription_choice})})
export const preferenceQuery = queryOptions({
  queryKey: ['preferences'], retry: false,
  queryFn: ({ signal }) => request<Preferences>('/workspace/preferences', { signal, cache: 'no-store' }, response => {
    if (!response.headers.has('X-Meethen-Initialize-Script')) return response.json()
    return request<Preferences>('/workspace/preferences/initial-script?script=' + initialScript, { method: 'POST', signal })
  }),
  staleTime: 3000,
  refetchOnWindowFocus: 'always',
})

export function usePreferences() {
  return useQuery({ ...preferenceQuery, enabled: preferencesEnabled() })
}
export function useModels({ refreshOnOpen = false, enabled = true } = {}) {
  return useQuery({queryKey:['workspace-models'], enabled:enabled && preferencesEnabled(), retry:false,
    queryFn:({signal})=>request<ModelOption[]>('/workspace/models',{signal,cache:'no-store'}), staleTime:refreshOnOpen ? 0 : 5000,
    refetchOnWindowFocus:'always'})
}

export function useMinutesClients(enabled = true) {
  return useQuery({queryKey:['minutes-clients'], enabled:enabled && preferencesEnabled(), retry:false,
    queryFn:({signal})=>request<ModelOption[]>('/workspace/minutes-clients',{signal,cache:'no-store'}),
    refetchOnWindowFocus:'always'})
}

export function scriptFor(settings?: Preferences): TranscriptScript {
  return settings?.transcript_script ?? 'zh-TW'
}
