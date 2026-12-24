import { msg } from '../messages'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useQueryClient } from '@tanstack/react-query'
import { BookOpen, Boxes, FileText, Palette, Sparkles } from 'lucide-react'
import { Link } from 'react-router-dom'
import { defaultAppearance, navigationChanged, readAppearance, saveAppearance, validAppearance } from '../appearance'
import { ApiError } from '../api'
import type { ChatGPTAccount } from '../types'
import { useChatGPTAccount } from '../components/useChatGPTAccount'
import { subscriptionEnabled } from '../draftMode'
import {
  defaultPreferences, intakeWorkflows, preferencesEnabled, readIntakeWorkflow, recordingVoice,
  saveIntakeWorkflow, savePreferences, useModels, usePreferences, type Preferences,
} from '../preferences'
import { useDraftLeave } from '../useDraftLeave'
import { AppearanceControls, Choice, ImportFile, ModelControls, type Model } from './PreferenceControls'
import { Glossary, Templates, WritingControls } from './PreferenceAI'
import { LearnedTerms } from './LearnedTerms'
import { PreferencePreview } from './PreferencePreview'
import { downloadSettings, encodeSettings, parseSettings, validGlossary, validTemplates, type Settings } from './preferenceFile'
import './preferences.css'

export default function PreferencesPage() {
  const {i18n} = useTranslation()
  const en = i18n.resolvedLanguage==='en'
  const query = usePreferences()
  if (!preferencesEnabled()) return <Link to="/desk">{msg(en, 'PreferencesPage.backToWorkspace')}</Link>
  if (!query.data) return query.isError ? <div role="alert">
    {msg(en, 'PreferencesPage.couldNotLoadPreferences')}
    <button className="wb-secondary" onClick={()=>void query.refetch()}>{msg(en, 'PreferencesPage.retry')}</button>
  </div> : <p role="status">{msg(en, 'PreferencesPage.loadingPreferences')}</p>
  return <Editor en={en} saved={query.data}/>
}

function Editor({en,saved}:{en:boolean;saved:Preferences}) {
  const client = useQueryClient()
  const catalog = useModels({refreshOnOpen:true})
  const subscription = subscriptionEnabled()
  const account = useChatGPTAccount(subscription)
  const [darkSystem,setDark] = useState(()=>window.matchMedia?.('(prefers-color-scheme: dark)').matches??false)
  useEffect(()=>{
    const media = window.matchMedia?.('(prefers-color-scheme: dark)')
    const check = ()=>setDark(media.matches)
    media?.addEventListener('change',check)
    return ()=>media?.removeEventListener('change',check)
  },[])
  const [appearance,setAppearance] = useState(readAppearance)
  const [savedWorkflow,setSavedWorkflow] = useState(readIntakeWorkflow)
  const [workflow,setWorkflow] = useState(savedWorkflow)
  const workflowChanged = workflow !== savedWorkflow
  const [draft,setDraft] = useState<Settings>()
  useEffect(()=>{
    // The shell toggle applies immediately, even while editing other fields.
    function syncNavigation(event:Event) {
      const compact = (event as CustomEvent<boolean>).detail
      setAppearance(current=>({...current,compact}))
      setDraft(current=>current && {...current,appearance:{...current.appearance,compact}})
    }
    window.addEventListener(navigationChanged,syncNavigation)
    return ()=>window.removeEventListener(navigationChanged,syncNavigation)
  },[])
  const [subscriptionChoice,setSubscriptionChoice] = useState<{account:string;model:string}>()
  const previousField = useRef<HTMLElement | null>(null)
  const jump = useRef<HTMLButtonElement>(null)
  const [notice,setNotice] = useState('')
  const [error,setError] = useState('')
  const [saving,setSaving] = useState(false)
  const value = draft ?? {preferences:saved,appearance}
  // Recent activity is maintained independently and can change without a new revision.
  const p = {...value.preferences,recent:saved.recent}
  const stale = saved.revision!==p.revision
  const accountId = account.query.data?.account_id ?? account.query.data?.email ?? ''
  const defaultModel = subscription ? account.preference || account.resolveModel() : ''
  const workspaceChanged = !!draft && JSON.stringify(p)!==JSON.stringify(saved)
  const appearanceChanged = !!draft && JSON.stringify(value.appearance)!==JSON.stringify(appearance)
  const dirty = workflowChanged || workspaceChanged || appearanceChanged || (!!subscriptionChoice && subscriptionChoice.model!==defaultModel)
  const all = catalog.data ?? []
  const resolvedVoice = recordingVoice(all,p.voice)
  const models:Model[] = [
    ...(subscription && account.connected?account.models.data??[]:[]).map(m=>({
      id:m.id,thinking:m.thinking,tools:m.tools,context:m.context,kind:'llm' as const,provider:'ChatGPT',host:account.query.data?.email??'',name:m.name||m.id,available:true,status:'',remote:true,source:'subscription',capabilities:['structured','stream'],
    })),
    ...all,
  ]
  const selected = p.llm || subscriptionChoice?.model || defaultModel
  const invalid = subscriptionChoice && (!account.connected || subscriptionChoice.account!==accountId
    || !account.resolveModel(subscriptionChoice.model)) ? (msg(en, 'PreferencesPage.accountChangedSelectAModelAgain'))
    : !validAppearance(value.appearance) ? (msg(en, 'PreferencesPage.checkAppearanceColors'))
    : !validGlossary(p.glossary) ? (msg(en, 'PreferencesPage.enterUniqueGlossaryNames'))
    : !validTemplates(p.templates) ? (msg(en, 'PreferencesPage.enterUniqueTemplateAndSectionNames')) : ''
  useDraftLeave(dirty,msg(en, 'PreferencesPage.leaveAndDiscardUnsavedPreferences'))

  function update(next?:Settings) {
    if (!next) {
      setSubscriptionChoice(undefined)
      const current = readIntakeWorkflow()
      setWorkflow(current)
      setSavedWorkflow(current)
    }
    setError('')
    setNotice('')
    setDraft(next)
  }
  function change(patch:Partial<Preferences>){
    // Subscription model IDs are valid only in the connected account.
    if (patch.llm!==undefined) {
      if (patch.llm && !patch.llm.includes(':')) {
        setSubscriptionChoice({account:accountId,model:patch.llm})
        patch = {...patch,llm:''}
      } else setSubscriptionChoice(undefined)
    }
    update({...value,preferences:{...p,...patch}})
  }
  const props = {en,value:p,change}
  function reset(label:string,run:()=>void) {
    return <button type="button" className="pref-reset" aria-label={(msg(en, 'PreferencesPage.reset'))+label} onClick={run}>{msg(en, 'PreferencesPage.reset2')}</button>
  }
  async function save() {
    if (invalid || !dirty || stale || saving) return
    setSaving(true)
    setError('')
    setNotice('')
    let stored = false
    try {
      if (workflowChanged && readIntakeWorkflow() !== savedWorkflow) {
        setError(msg(en, 'PreferencesPage.importDefaultsChangedInAnotherTabCancel'))
        return
      }
      if (workspaceChanged || subscriptionChoice) {
        const result = await savePreferences(p,subscriptionChoice)
        stored = true
        if (subscriptionChoice) {
          await client.cancelQueries({queryKey:['chatgpt-account']})
          client.setQueryData<ChatGPTAccount>(['chatgpt-account'],current =>
            current?.account_id===subscriptionChoice.account ? {...current,preferred_model:subscriptionChoice.model} : current)
        }
        await client.cancelQueries({queryKey:['preferences']})
        client.setQueryData(['preferences'],result)
        setDraft({...value,preferences:result})
        setSubscriptionChoice(undefined)
      }
      if (appearanceChanged) {
        saveAppearance(value.appearance)
        setAppearance(value.appearance)
      }
      if (workflowChanged) {
        saveIntakeWorkflow(workflow)
        setSavedWorkflow(workflow)
      }
      setDraft(undefined)
      setNotice(msg(en, 'PreferencesPage.saved'))
    } catch (err) {
      if (err instanceof ApiError && err.status===409) {
        setError(msg(en, 'PreferencesPage.preferencesChangedElsewhereCancelToReload'))
        void client.invalidateQueries({queryKey:['preferences']})
      } else if (stored) setError(msg(en, 'PreferencesPage.workspaceSavedCheckBrowserStorageAndRetry'))
      else setError(msg(en, 'PreferencesPage.couldNotSaveCheckSettingsAndTry'))
    } finally {setSaving(false)}
  }
  const modelsTitle = msg(en, 'PreferencesPage.modelsAI')
  const writing = msg(en, 'PreferencesPage.responsesMinutes')
  const look = msg(en, 'PreferencesPage.appearanceReading')
  const glossary = msg(en, 'PreferencesPage.glossaryCorrections')
  const templates = msg(en, 'PreferencesPage.minutesTemplates')
  const modelChanged = !!(p.llm || p.organize_llm || p.voice || p.favorites.length ||
    p.spoken!=='auto' || p.ai.reasoning!=='auto' || p.ai.organize_reasoning!=='auto' ||
    (subscriptionChoice && subscriptionChoice.model!==defaultModel))
  const defaultWriting = {...defaultPreferences.ai,template:p.ai.template,reasoning:p.ai.reasoning,organize_reasoning:p.ai.organize_reasoning}
  const writingChanged = workflow!=='none' || p.extend || (Object.keys(defaultWriting) as (keyof typeof defaultWriting)[]).some(key=>p.ai[key]!==defaultWriting[key])
  const customAppearance = (Object.keys(defaultAppearance) as (keyof typeof defaultAppearance)[]).some(key=>value.appearance[key]!==defaultAppearance[key])
  const message = error || invalid || (stale?(msg(en, 'PreferencesPage.changedInAnotherTabCancelToReload')):'')
  return <section className="preferences">
    <header>
      <h1>{msg(en, 'PreferencesPage.preferences')}</h1>
      <span role={message?'alert':'status'}>{message || notice || (dirty?(msg(en, 'PreferencesPage.unsavedChanges')):'')}</span>
      <button type="button" className="pref-jump" ref={jump} onClick={()=>{
        const preview = document.getElementById('pref-preview')
        preview?.focus()
        preview?.scrollIntoView()
      }}>{msg(en, 'PreferencesPage.preview')}</button>
      <button type="button" disabled={saving || !dirty} onClick={()=>{update();setAppearance(readAppearance())}}>{msg(en, 'PreferencesPage.cancel')}</button>
      <button type="button" className="pref-save" disabled={saving || !dirty || !!invalid || stale} onClick={()=>void save()}>
        {saving?(msg(en, 'PreferencesPage.saving')):(msg(en, 'PreferencesPage.save'))}</button>
    </header>
    <div className="pref-columns">
      <fieldset disabled={saving} className="pref-settings" onFocus={event=>{previousField.current=event.target}}>
        <section>
          <h2><Boxes size={18}/>{modelsTitle}{modelChanged && reset(modelsTitle,()=>change({llm:'',organize_llm:'',ai:{...p.ai,reasoning:'auto',organize_reasoning:'auto'},voice:defaultPreferences.voice,spoken:'auto',favorites:[]}))}</h2>
          <ModelControls {...props} models={models} selected={selected} resolvedVoice={resolvedVoice}/>
          {catalog.isError && <button type="button" onClick={()=>void catalog.refetch()}>{msg(en, 'PreferencesPage.retryLoadingModels')}</button>}
        </section>
        <section>
          <h2><Sparkles size={18}/>{writing}{writingChanged && reset(writing,()=>{
            setWorkflow('none')
            change({ai:defaultWriting,extend:false})
          })}</h2>
          <Choice label={msg(en, 'PreferencesPage.defaultAfterImport')} value={workflow}
            options={intakeWorkflows(en)} change={next=>{setWorkflow(next);setError('');setNotice('')}}/>
          <small>{msg(en, 'PreferencesPage.thisBrowserOnlyReviewEachImportBefore')}</small>
          <label className="pref-check"><input type="checkbox" checked={p.extend} onChange={e=>change({extend:e.target.checked})}/>
            {msg(en, 'PreferencesPage.afterOrganizingCompareWithOtherMeetingsConfirm')}</label>
          <WritingControls {...props}/>
        </section>
        <section>
          <h2><Palette size={18}/>{look}{customAppearance && reset(look,()=>update({...value,appearance:defaultAppearance}))}</h2>
          <AppearanceControls en={en} value={value.appearance} darkSystem={darkSystem} change={patch=>update({...value,appearance:{...value.appearance,...patch}})}/>
        </section>
        <section>
          <h2><BookOpen size={18}/>{glossary}{p.glossary.length>0 && <> · {p.glossary.length}{reset(glossary,()=>change({glossary:[]}))}</>}</h2>
          <Glossary {...props} error={setError}/>
          <LearnedTerms en={en} terms={p.glossary} add={name => change({ glossary: [...p.glossary, { name, category:'', note:'' }] })}/>
        </section>
        <section>
          <h2><FileText size={18}/>{templates}{p.templates.length>0 && reset(templates,()=>change({templates:[],ai:{...p.ai,template:''}}))}</h2>
          <Templates {...props}/>
        </section>
        <section>
          <h2>{msg(en, 'PreferencesPage.managePreferences')}</h2>
          <small>{msg(en, 'PreferencesPage.exportsIncludeInstructionsTermsAndTemplatesChatGPT')}</small>
          <div className="pref-buttons">
            <ImportFile label={msg(en, 'PreferencesPage.importSettings')} en={en} error={setError} load={raw=>{
              const data = parseSettings(raw,p.revision)
              if (window.confirm(msg(en, 'PreferencesPage.replaceTheCurrentDraftReviewItBefore'))) {
                setSubscriptionChoice(undefined)
                update({...data,preferences:{...data.preferences,recent:p.recent,preload:p.preload}})
              }
            }}/>
            <button type="button" disabled={!!invalid} onClick={()=>downloadSettings('preferences',encodeSettings(value))}>{msg(en, 'PreferencesPage.exportSettings')}</button>
            <button type="button" onClick={()=>{
              if (window.confirm(msg(en, 'PreferencesPage.resetAllPreferencesIncludingTermsAndTemplates'))) {
                setSubscriptionChoice(undefined)
                setWorkflow('none')
                update({preferences:{...defaultPreferences,revision:p.revision,recent:p.recent,preload:p.preload},appearance:defaultAppearance})
              }
            }}>{msg(en, 'PreferencesPage.resetAll')}</button>
          </div>
        </section>
      </fieldset>
      <PreferencePreview en={en} value={{...value,preferences:{...p,voice:resolvedVoice}}} darkSystem={darkSystem} models={models} selected={selected}
        back={()=>{
          const field = previousField.current?.isConnected ? previousField.current : jump.current
          field?.focus()
          field?.scrollIntoView({block:'center'})
        }}/>
    </div>
  </section>
}
