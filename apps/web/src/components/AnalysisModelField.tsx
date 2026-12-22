import { useTranslation } from 'react-i18next'
import type { useChatGPTAccount } from './useChatGPTAccount'

export function AnalysisModelField({ account, selection, onChange, defaultSetting = false, label }: {
  account: ReturnType<typeof useChatGPTAccount>
  selection?: string | null
  onChange: (model: string) => void
  defaultSetting?: boolean
  label?: string
}) {
  const { t } = useTranslation()
  const { models } = account
  if (!account.connected) return null
  if (models.isPending) return <p role="status">{t('meeting.modelsLoading')}</p>
  if (models.isError || !models.data?.length) return <div>
    <p role="status">{t(models.isError ? 'meeting.modelsError' : 'meeting.modelsEmpty')}</p>
    <button className="wb-secondary" type="button" disabled={models.isFetching} onClick={() => void models.refetch()}>{t('meeting.reloadModels')}</button>
  </div>
  const value = account.resolveModel(selection)
  return <label className="wb-title-field">{label ?? t(defaultSetting ? 'meeting.defaultModel' : 'meeting.analysisModel')}
    <select name="analysis_model" value={value} onChange={event => onChange(event.target.value)}>
      {!value && <option value="" disabled>{t('meeting.modelUnavailable', { model: selection })}</option>}
      {models.data.map(model => <option key={model.id} value={model.id}>{model.name}</option>)}
    </select>
  </label>
}
