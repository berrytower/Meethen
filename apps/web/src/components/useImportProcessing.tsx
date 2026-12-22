import { uiLanguage } from '../languages'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { preferencesEnabled, readIntakeWorkflow } from '../preferences'
import { useProcessingTargets } from './useProcessingTargets'
import { useAudioProbe, initial } from './meetingProcessing'
import { Controls } from './Processing'


export function useImportProcessing(audio: boolean, active = true, sources: (File | undefined)[] = []) {
  const [value, change] = useState(() => {
    const workflow = preferencesEnabled() ? readIntakeWorkflow() : 'none'
    return workflow === 'none' ? initial : { ...initial, automatic:true, workflow, sync:workflow!=='review' }
  })
  // A file change also remounts the picker so a pending probe cannot authorize new audio.
  const [input, bind] = useState({ sources, revision: 0 })
  if (input.sources.length !== sources.length || sources.some((file,i) => input.sources[i] !== file)) {
    bind({sources,revision:input.revision+1})
    if (value.listen) change({...value, listen:false, full_audio:false, codex_audio:undefined,
      audio_model:undefined, audio_generation:undefined})
  }
  const en = useTranslation().i18n.resolvedLanguage === 'en'
  const enabled = preferencesEnabled()
  const targets = useProcessingTargets(value, true, enabled && active && value.automatic)
  const probing=useAudioProbe()
  const canStart = !enabled || !active || !value.automatic || (targets.ready && !probing)
  const encode = (hasAudio: boolean, automatic = value.automatic) => enabled && value !== initial
    ? encodeURIComponent(JSON.stringify({
      ...value, automatic, ui_language: uiLanguage(en), output_language: value.output_language ?? targets.draft.settings?.ai?.language,
      listen: automatic && value.workflow !== 'minutes' && value.listen && hasAudio,
      codex_audio: automatic && value.workflow !== 'minutes' && value.listen && hasAudio ? value.codex_audio : undefined,
    })) : ''
  const encoded = encode(audio)
  const headers: Record<string,string> = encoded ? { 'X-Meethen-Process': encoded } : {}
  return { headers, encoded, encode, value, canStart, controls: enabled && active && <Controls key={input.revision} {...{ value, change, audio, en, targets }}/> }
}
