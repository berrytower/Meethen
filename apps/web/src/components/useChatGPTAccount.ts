import { useSyncExternalStore } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { api } from '../api'
import { preferencesEnabled } from '../preferences'

const accountKey = ['chatgpt-account'] as const

const changed = 'meethen:chatgpt-model'
function subscribeModel(notify: () => void) {
  window.addEventListener('storage', notify)
  window.addEventListener(changed, notify)
  return () => {
    window.removeEventListener('storage', notify)
    window.removeEventListener(changed, notify)
  }
}

export function useChatGPTAccount(enabled = true, { loadModels = true } = {}) {
  const client = useQueryClient()
  const action = useMutation({
    mutationFn: api.changeChatGPTAccount,
    onMutate: () => client.cancelQueries({ queryKey: accountKey }),
    onSuccess: state => {
      client.setQueryData(accountKey, state)
      if (state.status !== 'connected') client.removeQueries({ queryKey: ['chatgpt-models'] })
    },
    onError: () => client.invalidateQueries({ queryKey: accountKey }),
  })
  const query = useQuery({
    queryKey: accountKey,
    queryFn: ({ signal }) => api.chatgptAccount(signal),
    enabled: enabled && !action.isPending,
    refetchOnMount: loadModels ? true : 'always',
    staleTime: 5_000,
    refetchOnWindowFocus: 'always',
    refetchInterval: current => current.state.data?.status === 'pending' ? 2_000 : false,
    retry: false,
  })
  const connected = query.isSuccess && query.data.status === 'connected' && !action.isPending
  const accountId = query.data?.account_id ?? query.data?.email ?? ''
  const models = useQuery({
    queryKey: ['chatgpt-models', accountId],
    queryFn: async ({ signal }) => {
      try { return await api.chatgptModels(signal) }
      catch (error) {
        if (!signal.aborted) void client.invalidateQueries({ queryKey: accountKey })
        throw error
      }
    },
    enabled: enabled && loadModels && connected, staleTime: 30_000, retry: false,
  })
  const storageKey = `meethen.chatgpt.model.${accountId}`
  const sessionKey = ['chatgpt-model-session', accountId]
  // Subscribe synchronously so the previous preview becomes unusable in the
  // same event that changes the select, including on other mounted panels.
  const preference = useSyncExternalStore(subscribeModel, () => {
    if (!enabled || !loadModels || !connected || !accountId) return null
    if (preferencesEnabled()) return query.data?.preferred_model ?? null
    const temporary = client.getQueryData<string | null>(sessionKey)
    if (temporary) return temporary
    try { return localStorage.getItem(storageKey) } catch { return null }
  })
  const setDefaultModel = (model: string) => {
    try {
      localStorage.setItem(storageKey, model)
      client.setQueryData(sessionKey, null)
    } catch {
      client.setQueryData(sessionKey, model)
    }
    window.dispatchEvent(new Event(changed))
  }
  const catalog = connected && models.isSuccess ? models.data : []
  const defaultModel = catalog.find(model => model.id === preference)
    ?? catalog.find(model => model.is_default) ?? catalog[0]
  const resolveModel = (selection?: string | null) => selection
    ? catalog.find(model => model.id === selection)?.id ?? '' : defaultModel?.id ?? ''
  return { query, action, connected, models, resolveModel, setDefaultModel, preference }
}
