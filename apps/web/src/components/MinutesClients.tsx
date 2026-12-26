import { useMutation } from '@tanstack/react-query'
import { ApiError, request } from '../api'
import { failureMessage, msg } from '../messages'
import { useMinutesClients, useSearchNotice, type ModelOption } from '../preferences'

const clients = {
  claude_code: {
    name: 'Claude Code', command: 'claude auth login', url: 'https://code.claude.com/docs/en/setup',
    guide: 'MinutesClients.claudeLogin', terms: 'MinutesClients.claudeUsage',
  },
  antigravity: {
    name: 'Gemini · Google Antigravity', command: 'agy login', url: 'https://antigravity.google/docs/install/?tab=cli',
    guide: 'MinutesClients.googleLogin', terms: 'MinutesClients.googleUsage',
  },
} as const

function ClientRow({ en, source, current, reload, loading }: {
  en: boolean; source: keyof typeof clients; current?: ModelOption; reload: () => Promise<unknown>; loading: boolean
}) {
  const config = clients[source]
  const notice = useSearchNotice(source)
  const change = useMutation({
    mutationFn: (enabled: boolean) => request('/workspace/minutes-clients/' + source, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled, generation: current?.generation ?? '' }),
    }),
    retry: false, onSettled: async () => { await reload() },
  })
  const busy = loading || change.isPending
  const error = change.error instanceof ApiError ? change.error.message : null
  return <div className="pm-item pm-client" data-client={source}>
    <div className="pm-line">
      <div>
        <h3>{config.name}</h3>
        <small role="status">{current ? <bdi>{current.email}</bdi> : msg(en, config.guide)}</small>
      </div>
      <div className="pm-actions" role="group" aria-label={config.name}>
        <button type="button" className="wb-secondary" onClick={() => change.mutate(true)} disabled={busy}>
          {change.isPending ? msg(en, 'MinutesClients.checking') : current ? msg(en, 'MinutesClients.reconnect') : msg(en, 'MinutesClients.connect')}
        </button>
        {current && <button type="button" className="wb-text-button" onClick={() => change.mutate(false)} disabled={busy}>
          {msg(en, 'MinutesClients.disconnect')}
        </button>}
      </div>
    </div>
    {change.isError && <p role="alert">{failureMessage(en, error, msg(en, 'error.client_failed'))}</p>}
    {(notice.compact || notice.failed) && <button type="button" className="wb-text-button" onClick={() => notice.setCompact(false)}>
      {msg(en, 'MinutesClients.restoreSearchNotice', { provider:config.name })}
    </button>}
    {notice.failed && <p role="alert">{msg(en, 'MinutesClients.noticeSaveFailed')}</p>}
    <details>
      <summary>{msg(en, 'MinutesClients.instructions')}</summary>
      <ol>
        <li><a href={config.url} target="_blank" rel="noreferrer">{msg(en, 'MinutesClients.install')}</a></li>
        <li>{msg(en, 'MinutesClients.run')} <code>{config.command}</code></li>
        <li>{msg(en, 'MinutesClients.return')}</li>
      </ol>
      <small>{msg(en, config.terms)}</small>
    </details>
  </div>
}

export function MinutesClients({ en }: { en: boolean }) {
  const models = useMinutesClients()
  return <>
    <small>{msg(en, 'MinutesClients.manual')}</small>
    {models.isError && <p role="alert">{msg(en, 'DraftModelPicker.cannotLoadAISettings')} <button type="button" className="wb-text-button"
      onClick={() => void models.refetch()}>{msg(en, 'DraftModelPicker.retry')}</button></p>}
    {(['claude_code', 'antigravity'] as const).map(source => <ClientRow key={source} en={en} source={source}
      current={models.data?.find(option => option.source === source)} reload={models.refetch} loading={models.isFetching || models.isError}/>)}
  </>
}
