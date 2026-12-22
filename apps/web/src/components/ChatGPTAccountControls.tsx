import { useTranslation } from 'react-i18next'
import { useState } from 'react'
import type { useChatGPTAccount } from './useChatGPTAccount'

export function ChatGPTAccountControls({ account, manage = false, connectLabel }: {
  account: ReturnType<typeof useChatGPTAccount>
  manage?: boolean
  connectLabel?: string
}) {
  const { t } = useTranslation()
  const { query, action } = account
  const [selected, setSelected] = useState<string>()
  const state = query.data
  const profile = selected ?? state?.account_id ?? state?.profiles?.[0]?.id ?? ''
  const checking = query.isPending || action.isPending
  const unavailable = query.isError || state?.status === 'unavailable'
  const refresh = () => { action.reset(); void query.refetch() }

  return <div className="wb-chatgpt-account">
    <p role="status">{t(checking ? 'meeting.accountChecking' : unavailable ? 'meeting.accountUnavailable'
      : state?.status === 'connected' ? 'meeting.accountConnected'
      : state?.status === 'pending' ? 'meeting.accountPending' : 'meeting.accountDisconnected')}
      {!checking && !unavailable && state?.status === 'connected' && <span> · {[state.email || state.account_id, state.plan].filter(Boolean).join(' · ')}</span>}
    </p>
    {action.isError && <p role="alert">{t('meeting.accountActionError')}</p>}
    {unavailable ? <>
      <p>{t('meeting.accountError')}</p>
      <button type="button" className="wb-secondary" onClick={refresh} disabled={query.isFetching || action.isPending}>{t('meeting.accountCheck')}</button>
    </> : state?.status === 'pending' ? <>
      <p>{t('meeting.accountInstructions')}</p>
      <div className="wb-account-actions">
        <a href={state.verification_url ?? undefined} target="_blank" rel="noreferrer" className="wb-secondary">{t('meeting.accountAuthorize')}</a>
        <button type="button" className="wb-text-button" disabled={action.isPending} onClick={() => action.mutate('cancel')}>{t('meeting.accountCancel')}</button>
      </div>
    </> : state?.status === 'connected' ? manage &&
      <button type="button" className="wb-secondary" disabled={action.isPending} onClick={() => action.mutate('logout')}>{t('meeting.accountLogout')}</button>
      : state?.status === 'disconnected' && <>
        {state.problem === 'login_failed' && <p role="alert">{t('meeting.accountExpired')}</p>}
        {state.problem === 'plan_disabled' && <p role="alert">{t('meeting.planDisabled')}</p>}
        {state.problem === 'revocation_unconfirmed' && <p role="status">{t('meeting.revokeOffline')}</p>}
        {!!state.profiles?.length && <label className="wb-title-field">{t('meeting.savedAccount')}
          <select value={profile} onChange={event => setSelected(event.target.value)}>
            {state.profiles.map(p => <option key={p.id} value={p.id}>{p.email} · {p.id.slice(-6)}</option>)}
            <option value="">{t('meeting.otherAccount')}</option>
          </select>
        </label>}
        <button type="button" className="wb-secondary" disabled={action.isPending} onClick={() => action.mutate(profile ? {profile} : 'login')}>{connectLabel||t('meeting.accountLogin')}</button>
        {manage && state.account_id && <button type="button" className="wb-text-button" disabled={action.isPending} onClick={() => action.mutate('logout')}>{t('meeting.accountLogout')}</button>}
      </>}
  </div>
}
