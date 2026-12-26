import type { OutputLanguage } from '../languages'
import { useState } from 'react'
import { subscriptionEnabled } from '../draftMode'
import { canListen, manualClient, preferencesEnabled, useMinutesClients, useModels, usePreferences, supportedEfforts, type Effort } from '../preferences'
import type { DraftDestination } from './draftRequest'
import { useChatGPTAccount } from './useChatGPTAccount'

export function useDraftModel(enabled: boolean, organize = false, initial?: { output?: OutputLanguage; model?: string; reasoning?: Effort; meetingModel?: string; localOnly?: boolean; manualClient?: boolean }) {
  const workspace = preferencesEnabled()
  const subscription = !initial?.localOnly && (!workspace || subscriptionEnabled())
  const account = useChatGPTAccount(enabled && subscription)
  const preferences = usePreferences()
  const models = useModels({ enabled })
  const manual = enabled && workspace && !!initial?.manualClient && !initial.localOnly
  const clients = useMinutesClients(manual)
  const [output, changeOutput] = useState<OutputLanguage | undefined>(initial?.output)
  const [temporary, choose] = useState<string | undefined>(initial?.model)
  const current = account.query.data
  const settings = workspace ? preferences.data : undefined
  const available = workspace ? (models.data ?? []).filter(m => m.kind === 'llm') : []
  if (manual && clients.isSuccess && Array.isArray(clients.data)) available.push(...clients.data.filter(manualClient))
  const selected = temporary ?? (initial?.meetingModel || (organize && settings?.organize_llm) || settings?.llm)
  const external = !!selected?.includes(':')
  const option = available.find(m => m.id === selected && (!manualClient(m) || temporary === m.id))
  const accountId = external ? option?.generation ?? '' : subscription && account.connected ? current?.account_id ?? '' : ''
  // A saved choice no longer offered by the subscription needs an explicit replacement.
  const model = external ? option?.id ?? '' : subscription ? account.resolveModel(selected || account.preference) : ''
  const currentModel = option ?? account.models.data?.find(item => item.id === model)
  const name = currentModel?.name || model
  const [override, changeEffort] = useState<Effort | undefined>(initial?.reasoning)
  const preferred = override ?? (organize ? settings?.ai.organize_reasoning : settings?.ai.reasoning) ?? 'auto'
  const effort: Effort = supportedEfforts(currentModel).includes(preferred) ? preferred : 'auto'
  const loading = workspace && (models.isPending || preferences.isPending) ||
    !external && subscription && (account.query.isPending || account.action.isPending || account.connected && account.models.isPending)
  const ready = enabled && !!accountId && !!model && !loading &&
    (!workspace || preferences.isSuccess && (!external || models.isSuccess && !!option?.available))
  const refreshing = workspace && (models.isFetching || preferences.isFetching) ||
    !external && subscription && (account.query.isFetching || account.models.isFetching)
  const revision = settings?.revision
  function matches({ subscription: target, subscription_error }: DraftDestination) {
    if (!ready || subscription_error || !target || target.account_id !== accountId || target.model !== model ||
      target.revision !== revision || target.effort !== undefined && (target.effort ?? 'auto') !== effort) return false
    if (option) return target.generation === option.generation && target.provider === option.provider &&
      target.host === option.host && target.remote === option.remote && (!manualClient(option) || !!option.email && target.email === option.email)
    return !current?.email || !target.email || current.email === target.email
  }
  function reload() {
    if (manual) void clients.refetch()
    if (workspace) { void preferences.refetch(); void models.refetch() }
    if (subscription) {
      void account.query.refetch()
      if (account.connected) void account.models.refetch()
    }
  }
  const service = option?.provider ?? (subscription && !external ? 'ChatGPT' : 'AI')
  return { output, changeOutput, account, accountId, model, selected: selected || (!external && account.preference) || '', name, ready, loading, matches, reload, currentModel, effort, changeEffort,
    workspace, settings, revision, subscription, available, option, temporary, choose, external, refreshing,
    failed: workspace && (preferences.isError || models.isError),
    service, delegated: manualClient(option), canListen: ready && canListen(option), override }
}
