import { msg } from '../messages'
import { uiLanguage } from '../languages'
import { Link } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { ChatGPTAccountControls } from '../components/ChatGPTAccountControls'
import { AnalysisModelField } from '../components/AnalysisModelField'
import { useChatGPTAccount } from '../components/useChatGPTAccount'
import { api } from '../api'
import { textOnly } from '../textMode'
import { subscriptionEnabled } from '../draftMode'
import { preferencesEnabled } from '../preferences'
import { LocalModelSettings } from '../components/LocalModels'
import { subscriptionName } from '../serviceName'
import { ProviderManager } from '../components/ProviderManager'
import { MinutesClients } from '../components/MinutesClients'
import { speechEnabled } from '../components/speechClient'
import { SpeechControl } from '../components/SpeechPanel'
import '../workspace-pages.css'

interface ModelHealth { model?: string; healthy?: boolean; base_url?: string }

export function SystemPage() {
  const { t, i18n } = useTranslation()
  const subscription = subscriptionEnabled()
  const account = useChatGPTAccount(!textOnly || subscription)
  const models = useQuery({ queryKey: ['models'], queryFn: api.systemModels, enabled: !textOnly, refetchInterval: 10_000 })
  if (textOnly) {
    const en = i18n.resolvedLanguage === 'en'
    const settings = preferencesEnabled()
    const chatGPT = subscription && <div className={settings?'pm-item pm-subscription':'wb-system-note'}>
        {settings ? <>
          <div className="pm-line">
            <div>
              <h3>{subscriptionName(en)}</h3>
              <small>{msg(en, 'SystemPage.recommendedForCloudProofreadingMinutesAndChat')}</small>
            </div>
            <ChatGPTAccountControls account={account} manage connectLabel={msg(en, 'SystemPage.connectChatGPTSubscription')}/>
          </div>
          {account.connected && <div className="pm-actions">
            <Link to="/preferences">{msg(en, 'SystemPage.manageChatGPTModels')}</Link>
            <small>{account.models.isError ? (msg(en, 'SystemPage.couldNotLoadModels')) :
              account.models.data?.map(m=>m.name || m.id).join(' · ')}</small>
          </div>}
        </> : <>
          <h2>{subscriptionName(en)}</h2>
          <ChatGPTAccountControls account={account} manage/>
        </>}
        {!settings && <>
        <AnalysisModelField label={msg(en, 'SystemPage.defaultModel')} account={account} selection={account.preference} onChange={account.setDefaultModel} defaultSetting/>
        <p>{msg(en, 'SystemPage.thisBrowserRemembersTheDefaultChatGPTModel')}</p>
        </>}
        <details className="wb-service-details">
          <summary>{msg(en, 'SystemPage.whatDoesChatGPTReceive')}</summary>
          <p>{msg(en, 'SystemPage.meetingChatSendsYourQuestionAndSelection')}</p>
          <p>{msg(en, 'SystemPage.minutesUseTheSelectedPassagesDraftsUse')}</p>
        </details>
    </div>
    return <div className="wb-system-desk">
      <header className="wb-page-header"><h1>{t('shell.systemData')}</h1></header>
      {speechEnabled() && <SpeechControl/>}
      {settings ? <ProviderManager en={en} subscription={<>
        <small>{msg(en, 'MinutesClients.untested')}</small>
        {chatGPT}
        <MinutesClients en={en}/>
      </>}/> : chatGPT}
      <section className="wb-system-note">
        <h2>{msg(en, 'SystemPage.dataManagement')}</h2>
        <p>{msg(en, 'SystemPage.meetingsFoldersSavedNotesMinutesMeetingChats')}</p>
        <details className="wb-service-details">
          <summary>{msg(en, 'SystemPage.backupRestore')}</summary>
          <p>{msg(en, 'SystemPage.saveYourEditsAndStopTheWorkspace')}</p>
          <p>{msg(en, 'SystemPage.fromTheProjectDirectorySee')} <code>docs/zh-TW/guide/backup.md</code></p>
        </details>
        <details className="wb-service-details">
          <summary>{msg(en, 'SystemPage.workspaceDetails')}</summary>
          <p>Meethen · {window.location.origin}</p>
          <p>{msg(en, 'SystemPage.theStartupTerminalShowsThePathTo')}</p>
          <p>{speechEnabled() ? (msg(en, 'SystemPage.importAudioVideoTXTMarkdownVTTOr'))
            : msg(en, 'SystemPage.importTXTMarkdownVTTOrSRTInclude')}</p>
        </details>
      </section>
      {settings && <LocalModelSettings en={en}/>}
    </div>
  }
  const speakers = models.data?.diarization as { model?: string; installed?: boolean; configured?: boolean } | undefined
  const services = [{ key: 'asr', title: 'workspace.transcriptionService', description: 'workspace.transcriptionServiceIntro' }, { key: 'agent', title: 'workspace.notesService', description: 'workspace.notesServiceIntro' }] as const
  return <>
    <header className="wb-page-header"><div className="wb-title-row"><h1>{t('workspace.systemTitle')}</h1><button className="wb-secondary" onClick={() => { void models.refetch(); void account.query.refetch() }} disabled={models.isFetching}>{t(models.isFetching ? 'workspace.checkingServices' : 'workspace.refreshServices')}</button></div><p className="wb-page-meta">{t('workspace.systemIntro')}</p></header>
    <section className="wb-system-section" aria-label={t('workspace.systemTitle')}>
      <article className="wb-system-service"><header><h2>{t('meeting.accountTitle')}</h2></header>
        <ChatGPTAccountControls account={account} manage/>
        <AnalysisModelField account={account} onChange={account.setDefaultModel} defaultSetting/>
      </article>
      {models.isPending && <div className="wb-page-state" role="status"><p>{t('workspace.loadingServices')}</p></div>}
      {models.isError && <div className="wb-page-state wb-request-error" role="alert"><h2>{t('workspace.servicesLoadError')}</h2><p>{t('workspace.servicesRetryIntro')}</p></div>}
      {models.data && services.map(service => {
        const model = models.data[service.key] as ModelHealth | undefined
        return <article className="wb-system-service" key={service.key}><header><h2>{t(service.title)}</h2><span className={`wb-service-state ${model?.healthy === true ? 'wb-service-online' : ''}`}>{t(model?.healthy === true ? 'workspace.serviceOnline' : model?.healthy === false ? 'workspace.serviceOffline' : 'workspace.serviceUnknown')}</span></header><p>{t(service.description)}</p>{model?.healthy === false && <p className="wb-service-help">{t('workspace.serviceOfflineHelp')}</p>}<dl><div><dt>{t('workspace.modelName')}</dt><dd>{model?.model || t('workspace.serviceUnknown')}</dd></div></dl><details className="wb-service-details"><summary>{t('workspace.connectionDetails')}</summary><dl><div><dt>{t('workspace.serviceAddress')}</dt><dd>{model?.base_url || '—'}</dd></div></dl></details></article>
      })}
      {speakers && <article className="wb-system-service"><header><h2>{t('workspace.speakerIdentification')}</h2><span className={`wb-service-state ${speakers.configured ? 'wb-service-online' : ''}`}>{t(speakers.configured ? 'workspace.speakerConfigured' : speakers.installed ? 'workspace.speakerNeedsAccess' : 'workspace.speakerNeedsInstall')}</span></header><p>{t('workspace.speakerServiceIntro')}</p><dl><div><dt>{t('workspace.modelName')}</dt><dd>{speakers.model}</dd></div></dl><details className="wb-service-details" open={!speakers.configured}><summary>{t('workspace.speakerSetupTitle')}</summary><p>{t('workspace.speakerSetupInstructions')}</p><p><a href="https://huggingface.co/pyannote/speaker-diarization-community-1" target="_blank" rel="noreferrer">{t('workspace.speakerModelAccess')}</a>{' · '}<a href="https://huggingface.co/settings/tokens" target="_blank" rel="noreferrer">{t('workspace.speakerCreateToken')}</a></p><p><code>./scripts/configure-speakers.ps1</code></p><p>{t('workspace.speakerTokenHelp')}</p></details></article>}
      {!!models.dataUpdatedAt && <p className="wb-system-updated">{t('workspace.servicesLastChecked', { time: new Date(models.dataUpdatedAt).toLocaleTimeString(uiLanguage(), { hour: '2-digit', minute: '2-digit', second: '2-digit' }) })}</p>}
    </section>
    <section className="wb-system-note"><h2>{t('workspace.storageTitle')}</h2><p>{t('workspace.storageIntro')}</p></section>
  </>
}
