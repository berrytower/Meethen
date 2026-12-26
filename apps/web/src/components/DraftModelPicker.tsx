import { languages, uiLanguage, type OutputLanguage } from '../languages'
import { msg } from '../messages'
import { useTranslation } from 'react-i18next'
import { writingChoices, type Preferences } from '../preferences'
import { ChatGPTAccountControls } from './ChatGPTAccountControls'
import type { useDraftModel } from './useDraftModel'
import { ModelPicker } from './ModelPicker'
import './draftModel.css'

export { ModelPicker }

type Choice = ReturnType<typeof useDraftModel>

export function ModelDestination({choice,en}:{choice:Choice;en:boolean}) {
  if (!choice.ready || !choice.workspace) return null
  if (choice.delegated) return <span className="model-notice">
    {choice.service} · <bdi>{choice.option?.email}</bdi> · {msg(en, 'MinutesClients.notTested')}
  </span>
  return <span className="model-notice">
    {choice.option?.remote === false ? (msg(en, 'DraftModelPicker.local')) : (msg(en, 'DraftModelPicker.remote'))} · <bdi>{choice.option?.host || choice.service}</bdi>
  </span>
}

export function OutputChoice({ en, saved, value, change, disabled }: {
  en: boolean; saved: OutputLanguage; value?: OutputLanguage; disabled?: boolean
  change: (next?: OutputLanguage) => void
}) {
  const labels = writingChoices(en).language
  const current = uiLanguage(en)
  const name = (key: OutputLanguage) => key === 'ui' ? labels.ui + ' · ' + languages[current].name : labels[key]
  return <label className="task-language">{msg(en, 'PreferenceAI.responseLanguage')}
    <select disabled={disabled} value={value ?? ''} onChange={e => change((e.target.value || undefined) as OutputLanguage | undefined)}>
      <option value="">{msg(en, 'DraftModelPicker.defaultLanguage')} · {name(saved)}</option>
      {(Object.keys(labels) as OutputLanguage[]).map(key => <option key={key} value={key}>{name(key)}</option>)}
    </select>
  </label>
}

export function IncludedPreferences({ settings, en, output }: { settings: Preferences; en:boolean; output?: OutputLanguage }) {
  const { ai, glossary } = settings
  const template = settings.templates.find(item => item.name === ai.template)
  const labels = writingChoices(en)
  return <details className="draft-outbound">
    <summary>{msg(en, 'DraftModelPicker.includedPreferences')}{template && ' · ' + template.name}
      {!!glossary.length && (msg(en, 'DraftModelPicker.glossary')) + glossary.length}
      {ai.instructions && (msg(en, 'DraftModelPicker.customInstructions'))}</summary>
    <div>
      <p>{[labels.language[output ?? ai.language],labels.tone[ai.tone],labels.detail[ai.detail],labels.format[ai.format]].join(' · ')}</p>
      <p>{[ai.conclusionFirst && (msg(en, 'DraftModelPicker.conclusionFirst')),ai.timestamps && (msg(en, 'DraftModelPicker.includeTimestampsWhenAvailable')),
        (msg(en, 'DraftModelPicker.terms'))+labels.terms[ai.terms]].filter(Boolean).join(' · ')}</p>
      {ai.instructions && <p>{ai.instructions}</p>}
      {template && <p>{template.sections.join(' · ')}{'\n'}{template.instructions}</p>}
      {glossary.map((term, i) => <p key={i}>{[term.category,term.name,term.note].filter(Boolean).join(' · ')}</p>)}
    </div>
  </details>
}

export function DraftModelPicker({ choice, disabled = false, thinking = false, writing = true }: {
  choice: Choice
  disabled?: boolean
  thinking?: boolean
  writing?: boolean
}) {
  const { t, i18n } = useTranslation()
  const en = i18n.resolvedLanguage === 'en'
  const { account, model, accountId } = choice
  const { models } = account
  if (choice.workspace) {
    const { settings, subscription, option, available, temporary, choose, failed } = choice
    const catalog = subscription && account.connected ? models.data ?? [] : []
    const list: React.ComponentProps<typeof ModelPicker>['models'] = [
      ...catalog.map(m=>({...m,provider:'ChatGPT',remote:true,available:true})), ...available,
    ]
    const visible = model || choice.selected
    if (visible && !list.some(item=>item.id===visible)) {
      list.unshift({id:visible, name:visible, provider:choice.service, available:false})
    }
    const restore = temporary || choice.override || choice.output ? () => { choose(undefined); choice.changeEffort(undefined); choice.changeOutput(undefined) } : undefined
    return <div className="draft-model">
      <ModelPicker model={visible} models={list} choose={choose} effort={choice.effort} disabled={disabled || !settings}
        changeEffort={thinking ? choice.changeEffort : undefined} restore={restore}>
        {choice.ready && <div className="model-destination">
          {option ? <>{option.remote ? (msg(en, 'DraftModelPicker.remote')) : (msg(en, 'DraftModelPicker.local'))} · {option.provider}{option.host && <> · <bdi>{option.host}</bdi></>}</>
            : <>ChatGPT · <bdi>{account.query.data?.email || accountId}</bdi></>}
        </div>}
        {writing && settings && choice.ready && <>
          <OutputChoice en={en} saved={settings.ai.language} value={choice.output} disabled={disabled} change={choice.changeOutput}/>
          <IncludedPreferences en={en} settings={settings} output={choice.output}/>
        </>}
      </ModelPicker>
      {!choice.loading && (failed || !choice.ready) && <>
        <span role="status">{failed ? (msg(en, 'DraftModelPicker.cannotLoadAISettings')) :
          (msg(en, 'DraftModelPicker.selectAnAvailableModelOrConnectA'))}</span>
        <button type="button" className="wb-text-button" disabled={disabled} onClick={choice.reload}>{msg(en, 'DraftModelPicker.retry')}</button>
        <a href="/system#providers" target="_blank" rel="noreferrer">{msg(en, 'DraftModelPicker.aISettings')}</a>
      </>}
    </div>
  }
  if (!account.connected) return <ChatGPTAccountControls account={account}/>
  if (choice.loading) return <span role="status">{t('meeting.modelsLoading')}</span>
  if (!accountId || models.isError || !models.data?.length) return <div className="draft-model">
    <span role="status">{t(models.isError ? 'meeting.modelsError' : 'meeting.modelsEmpty')}</span>
    <button className="wb-secondary" type="button" disabled={disabled || models.isFetching}
      onClick={() => { void account.query.refetch(); void models.refetch() }}>{t('meeting.reloadModels')}</button>
  </div>
  return <div className="draft-model">
    <span className="draft-model-label" aria-hidden="true">{msg(en, 'DraftModelPicker.aIModel')}</span>
    <select aria-label={msg(en, 'DraftModelPicker.aIModel')} value={model} disabled={disabled}
      title={msg(en, 'DraftModelPicker.rememberedForThisAccount')}
      onChange={e => account.setDefaultModel(e.target.value)}>
      {!model && <option disabled value="">{msg(en, 'DraftModelPicker.chooseAnotherModel')}</option>}
      {models.data.map(item => <option key={item.id} value={item.id}>{item.name || item.id}</option>)}
    </select>
    <span>ChatGPT · <bdi>{account.query.data?.email || accountId}</bdi></span>
    {!model && <span role="status">{msg(en, 'DraftModelPicker.previousModelUnavailable')}</span>}
  </div>
}
