import { useEffect, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ApiError, request } from '../api'

import type { Text } from './serviceControls'
type Host = {
  state: 'running' | 'stopped' | 'unsupported' | 'unknown'
  ram: number | null
  distros: string[] | null
  sessions: string[] | null
}
type Review = Host & {
  token: string
  containers: Record<string, {id: string; name: string}[] | null>
  models: Record<string, string>
}
type Approval = {wsl: boolean; wslc: boolean; token: string}
const endpoint = '/workspace/hardware/wsl'
const active = (host: Host) => host.state === 'running' || !!host.distros?.length

function Confirmation({ t, view, cancel, submit }: {
  t: Text; view: Review; cancel: () => void; submit: (approval: Approval) => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const dismiss = useRef<HTMLButtonElement>(null)
  const canStopWsl = active(view) && view.distros !== null
  const canStopSessions = !!view.sessions?.length && view.sessions.every(name => Array.isArray(view.containers[name]))
  const [wsl, chooseWsl] = useState(canStopWsl)
  const [wslc, chooseSessions] = useState(false)
  useEffect(() => {
    const element = dialog.current
    element?.showModal()
    dismiss.current?.focus()
    return () => element?.close()
  }, [])
  return <dialog ref={dialog} className="wb-delete-meeting-dialog pm-wsl-dialog"
    aria-labelledby="wsl-title" aria-describedby="wsl-impact"
    onCancel={event => { event.preventDefault(); cancel() }}>
    <h2 id="wsl-title">{t('WslControl.reviewEnvironmentsToShutDown')}</h2>
    <p id="wsl-impact">{t('WslControl.allWorkInTheSelectedEnvironmentsWill')}</p>
    {(active(view) || view.distros === null) && <>
      <label><input type="checkbox" checked={wsl} disabled={!canStopWsl} onChange={event => chooseWsl(event.target.checked)}/>
        {t('WslControl.wSLAndAllRunningDistributions')}</label>
      <small>{view.distros?.join('、') || (view.distros ? t('WslControl.wSL2VMIsStillRunning') : t('WslControl.distributionListUnavailableRefreshAndRetry'))}</small>
    </>}
    {!!view.sessions?.length && <>
      <label><input type="checkbox" checked={wslc} disabled={!canStopSessions} onChange={event => chooseSessions(event.target.checked)}/>
        {t('WslControl.listedWSLCSessionsAndAllTheirContainers')}</label>
      {view.sessions.map(name => {
        const rows = view.containers[name]
        return <small key={name}>{name} · {rows ? rows.map(row => row.name).join('、') || t('WslControl.noRunningContainers') : t('WslControl.cannotInspectContainersRefreshAndRetry')}</small>
      })}
      {Object.keys(view.models).length > 0 && <small>{t('WslControl.workspaceModelsUnloadedIfWSLCIsSelected')} · {Object.keys(view.models).join('、')}</small>}
    </>}
    {view.sessions === null && <small>{t('WslControl.wSLCInventoryUnavailableNoSessionShutdownWill')}</small>}
    {!active(view) && view.distros && !view.sessions?.length && <p>{t('WslControl.noEnvironmentsAvailableToShutDown')}</p>}
    <footer>
      <button type="button" ref={dismiss} onClick={cancel}>{t('WslControl.cancel')}</button>
      <button type="button" className="wb-permanent-delete" disabled={!wsl && !wslc}
        onClick={() => submit({token:view.token, wsl, wslc})}>{t('WslControl.shutDownSelectedEnvironments')}</button>
    </footer>
  </dialog>
}

export function WslControl({t, busy}: {t: Text; busy: boolean}) {
  const client = useQueryClient()
  const [review, setReview] = useState<Review>()
  const [notice, setNotice] = useState('')
  const host = useQuery({queryKey:['hardware','wsl'], queryFn:({signal}) => request<Host>(endpoint,{signal}), retry:false})
  const refresh = () => {
    for (const key of ['hardware','local-models','workspace-models']) void client.invalidateQueries({queryKey:[key]})
  }
  const action = useMutation({
    retry:false,
    mutationFn:async (approval?: Approval) => {
      if (!approval) return request<Review>(endpoint+'/preview',{method:'POST'})
      await request<Host>(endpoint+'/shutdown',{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({...approval,confirmed:true})})
    },
    onSuccess: (result, approval) => {
      if (result) setReview(result)
      else if (approval) {
        const scope = [approval.wsl && 'WSL',approval.wslc && 'WSLC'].filter(Boolean).join(' + ')
        setNotice(scope+t('WslControl.shutdownConfirmed'))
        refresh()
      }
    },
    onError:refresh,
  })
  const info = host.data
  if (info?.state === 'unsupported') return null
  const canReview = !!info && !host.isError && (active(info) || !!info.sessions?.length)
  const error = action.error instanceof ApiError ? action.error.message : ''
  const reason = error === 'model_busy' ? t('WslControl.waitForModelWorkToFinishAnd')
    : error === 'wsl_changed' ? t('WslControl.stateChangedOrConfirmationExpiredReviewRemaining')
    : t('WslControl.resultUnknownRefreshToCheckWhichEnvironments')
  const state = !info || host.isError ? t('WslControl.statusUnavailableRefreshToRetry')
    : active(info) ? t('WslControl.running') : info.state === 'stopped' && info.distros !== null ? t('WslControl.stopped') : t('WslControl.unknown')
  return <div className="pm-line pm-item">
    <div>
      <strong>WSL · {host.isPending ? t('WslControl.checking') : state}</strong>
      {info && !host.isError && <small>
        {info.ram != null && info.state==='running' && 'VmmemWSL '+(info.ram/1073741824).toFixed(2)+' GiB · '}
        {t('WslControl.wSLCSessions')} {info.sessions?.length ?? t('WslControl.unknown2')}
      </small>}
      <small>{t('WslControl.freeMemoryManuallyReviewAffectedEnvironmentsBefore')}</small>
      {action.isError && <p role="alert">{reason}</p>}
      {notice && <p role="status">{notice}</p>}
    </div>
    <button type="button" disabled={busy || !canReview || action.isPending || host.isFetching}
      onClick={() => {setNotice('');action.mutate(undefined)}}>
      {action.isPending ? t('WslControl.working') : info && !active(info) && !!info.sessions?.length
        ? t('WslControl.shutDownWSLC') : t('WslControl.shutDownWSL')}
    </button>
    {review && <Confirmation t={t} view={review} cancel={() => setReview(undefined)}
      submit={approval=>{setReview(undefined); action.mutate(approval)}}/>}
  </div>
}
