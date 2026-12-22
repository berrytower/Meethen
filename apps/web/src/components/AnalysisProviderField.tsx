import { useTranslation } from 'react-i18next'
import type { AnalysisProvider } from '../types'
import { ChatGPTAccountControls } from './ChatGPTAccountControls'
import { AnalysisModelField } from './AnalysisModelField'
import type { useChatGPTAccount } from './useChatGPTAccount'

type Props = {
  value: AnalysisProvider
  onChange: (provider: AnalysisProvider) => void
} & ({ purpose: 'upload' } | {
  purpose: 'retry' | 'analyze'
  account: ReturnType<typeof useChatGPTAccount>
  model?: string | null
  onModelChange: (model: string) => void
})

export function AnalysisProviderField(props: Props) {
  const { purpose, value, onChange } = props
  const { t } = useTranslation()
  return <div><label className="wb-title-field">{t('meeting.analysisService')}
    <select name="analysis_provider" value={value} onChange={event => onChange(event.target.value as AnalysisProvider)}>
      <option value="local">{t('meeting.localAnalysis')}</option>
      {purpose !== 'analyze' && <option value="transcript">{t('meeting.transcriptOnly')}</option>}
      {purpose === 'analyze' && <option value="codex">{t('meeting.subscriptionProvider')}</option>}
    </select>
  </label>
    {purpose !== 'analyze' && <p className="wb-field-help">{t('meeting.transcriptOnlyHelp')}</p>}
    {purpose === 'analyze' && value === 'codex' && <>
      <p className="wb-field-help">{t('meeting.subscriptionDisclosure')}</p>
      <ChatGPTAccountControls account={props.account}/>
      <AnalysisModelField account={props.account} selection={props.model} onChange={props.onModelChange}/>
    </>}
  </div>
}
