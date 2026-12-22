import { labelColumn } from '../languages'
import { msg } from '../messages'
import { useMutation } from '@tanstack/react-query'
import { request } from '../api'
import { type CodexAudio, codexAvailable, probeKey, codexMessages } from './meetingProcessing'

type Catalog = { status: string; email: string; models: CodexAudio[] }

type Props = {
  en: boolean
  listen: boolean
  full?: boolean
  count?: number
  codex?: CodexAudio
  native: boolean
  local?: boolean
  singleScope?: boolean
  set: (enabled: boolean, full: boolean, codex?: CodexAudio) => void
}

export function AudioOption({ en, listen, full = false, set, count, codex, native, local, singleScope }: Props) {
  const probe = useMutation({
    mutationKey: probeKey, retry: false, gcTime: 0,
    mutationFn: () => request<Catalog>('/workspace/ai/codex-audio', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Meethen-Draft': '1' }, body: '{}',
    }),
  })
  const available = !local && codexAvailable()
  if (!native && !available) return <small>{msg(en, 'AudioOption.textOnly')}</small>
  const models = probe.data?.models ?? []
  const failure = probe.isError ? 'codex_unavailable' : probe.data?.status
  const active = codex && available ? codex : undefined
  const showCodex = available && (singleScope || !native || !listen || active)
  return <div className="review-listen">
    {native && !active && <label>
      <input type="checkbox" disabled={probe.isPending} checked={listen} onChange={e => set(e.target.checked, false)} />
      {singleScope ? msg(en, 'AudioOption.useTheSelectedConnectionForAudio') : msg(en, 'AudioOption.reviewAudioIfNeeded')}
    </label>}
    {showCodex && !active && <>
      <button type="button" className="wb-text-button" disabled={probe.isPending}
        onClick={() => {
          if (singleScope) set(false, false)
          probe.mutate(undefined, { onSuccess: data => {
            if (data.status === 'ready' && data.models[0]) set(true, false, data.models[0])
          } })
        }}>
        {probe.isPending ? msg(en, 'AudioOption.checkingCodex')
          : msg(en, 'AudioOption.useCodexForAudioReview')}
      </button>
      {failure && failure !== 'ready' && <small role="status">
        {(codexMessages[failure] ?? codexMessages.codex_unavailable)[labelColumn(en)]}
      </small>}
    </>}
    {active && <>
      <label><input type="checkbox" checked onChange={() => set(false, false)} />
        {msg(en, 'AudioOption.reviewAudioWithCodex')}</label>
      {models.length > 1 ? <label>{msg(en, 'AudioOption.audioModel')}
        <select value={active.model} onChange={e => set(true, full, models.find(m => m.model === e.target.value))}>
          {models.map(m => <option key={m.model} value={m.model}>{m.model}</option>)}
        </select>
      </label> : <small>{active.model}</small>}
      <small>{probe.data?.email} · {msg(en, 'AudioOption.codexSendsAudioAndTranscriptTextTo')}</small>
    </>}
    {listen && !singleScope && <>
      <label>{msg(en, 'AudioOption.audioCoverage')}
        <select value={full?'full':'smart'} onChange={e=>set(true,e.target.value==='full',active)}>
          <option value="smart">{msg(en, 'AudioOption.smartSelection')}</option>
          <option value="full">{msg(en, 'AudioOption.allEligiblePassages')}</option>
        </select>
      </label>
      <small>{full?(msg(en, 'AudioOption.sendAllEligibleAudioInThisRange'))
        :(msg(en, 'AudioOption.automaticallyReviewAllFlaggedClipsInThis'))}
        {full && !!count && (msg(en, 'AudioOption.selectedPassages', { count }))}
        {msg(en, 'AudioOption.eachClipIsAtMost30Seconds')}</small>
    </>}
    {listen && <small>{msg(en, 'AudioOption.onlyTargetClipsIncludeAudioEachIncludes')}</small>}
  </div>
}
