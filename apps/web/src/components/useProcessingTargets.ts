import type { Options } from './meetingProcessing'
import { useDraftModel } from './useDraftModel'

// The summary and submit guard must agree, including a separate shared minutes model.
export function useProcessingTargets(value: Options, intake: boolean, enabled: boolean) {
  const review = !intake || value.workflow !== 'minutes'
  const organize = !intake || value.workflow !== 'review'
  const draft = useDraftModel(enabled, !review, { meetingModel: value.model, localOnly: value.local_only })
  const catalog = !value.local_only && draft.account.connected ? draft.account.models.data ?? [] : []
  const models = [
    ...catalog.map(m => ({ ...m, name:m.name || m.id, provider:'ChatGPT', source:'subscription', available:true, remote:true })),
    ...(draft.available ?? []),
  ]
  const key = value.model || draft.selected || draft.model
  const minutes = value.model || draft.settings?.organize_llm || key
  const target = models.find(m => m.id === key)
  const separate = review && organize && minutes !== key
  const second = separate ? draft.available?.find(m => m.id === minutes) : target
  const blocked = value.local_only && (target?.remote !== false || second?.remote !== false)
  const loading = draft.loading || draft.refreshing
  const ready = !loading && !blocked && draft.ready && !draft.failed && !!target?.available &&
    (!separate || !!second?.available && 'generation' in second && !!second.generation)
  return { draft, review, organize, models, key, minutes, target, separate, second, blocked, loading, ready }
}
