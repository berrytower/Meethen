import { chinese } from '../languages'
import { msg } from '../messages'
import { ScriptChoice } from '../TranscriptScript'
import { InterfaceLanguage } from '../InterfaceLanguage'
import { useId, useRef, useState } from 'react'
import { ChevronDown, ChevronRight, Monitor, Moon, Star, Sun } from 'lucide-react'
import { Link } from 'react-router-dom'
import { colors, palette, railLimits, validAppearance, type Appearance } from '../appearance'
import { serviceName } from '../serviceName'
import { availableFirst, unavailable } from '../modelStatus'
import { ThinkingControl } from '../components/ThinkingControl'
import { scriptFor, supportedEfforts, type ModelOption, type Preferences, type Effort } from '../preferences'

export function Choice<T extends string>({ label, value, options, change }: {
  label: string; value: T; options: Record<T, string>; change: (value:T) => void
}) {
  return <label>{label}<select value={value} onChange={e => change(e.target.value as T)}>
    {(Object.keys(options) as T[]).map(key => <option value={key} key={key}>{options[key]}</option>)}
  </select></label>
}

export function ImportFile({ en, label, load, error }: {
  en: boolean; label: string; load: (raw:string) => void; error: (message:string) => void
}) {
  const file = useRef<HTMLInputElement>(null)
  return <>
    <button type="button" onClick={() => file.current?.click()}>{label}</button>
    <input hidden type="file" ref={file} aria-label={label} accept=".json,application/json" onChange={async event => {
      const chosen = event.target.files?.[0]
      if (!chosen) return
      event.target.value = ''
      try {
        if (chosen.size > 4_000_000) throw Error()
        load(await chosen.text())
      } catch { error(msg(en, 'PreferenceControls.checkTheFileFormatAndSizeJSON')) }
    }}/>
  </>
}

function ColorField({ label, hexLabel, value, preset, color, change }: {
  label: string; hexLabel: string; value: string; preset: string; color: string; change: (value:string) => void
}) {
  const id = useId()
  return <div className="pref-color">
    <label htmlFor={id}>{label}</label>
    <span>
      <input id={id} type="color" value={color} onChange={e=>change(e.target.value)}/>
      <ChevronDown size={15} aria-hidden="true"/>
    </span>
    <input aria-label={hexLabel} value={value} maxLength={7} placeholder={preset} spellCheck={false}
      aria-invalid={!!value && color !== value} onChange={e=>change(e.target.value)}/>
  </div>
}

export function AppearanceControls({ en, value: a, darkSystem, change }: {
  en: boolean; value: Appearance; darkSystem: boolean; change: (patch:Partial<Appearance>) => void
}) {
  const { index, ratio, accent, background, text, presetAccent, presetBackground, presetText } = colors(a, darkSystem)
  const names = en ? { pine:'Pine', indigo:'Indigo', amber:'Amber', wisteria:'Wisteria' }
    : { pine:chinese('松綠', '松绿'), indigo:chinese('靛藍', '靛蓝'), amber:'琥珀', wisteria:'紫藤' }
  const modes = [{ id:'auto', label:msg(en, 'PreferenceControls.system'), Icon:Monitor }, { id:'light', label:msg(en, 'PreferenceControls.light'), Icon:Sun },
    { id:'dark', label:msg(en, 'PreferenceControls.dark'), Icon:Moon }] as const
  return <>
    <div className="pref-row">{msg(en, 'PreferenceControls.mode')}
      <div className="pref-buttons" role="group" aria-label={msg(en, 'PreferenceControls.mode')}>
        {modes.map(({id, label, Icon}) => <button type="button" key={id} aria-pressed={a.mode === id}
          onClick={() => change({mode:id})}><Icon size={16}/>{label}</button>)}
      </div>
    </div>
    <div className="pref-row">{msg(en, 'PreferenceControls.presetAccent')}
      <div className="pref-swatches" role="group" aria-label={msg(en, 'PreferenceControls.presetAccent')}>
        {!a.accent && <span>{names[a.color]}</span>}
        {(Object.keys(palette) as Appearance['color'][]).map(color =>
          <button key={color} type="button" title={names[color]} aria-label={names[color]}
            aria-pressed={!a.accent && a.color === color} style={{backgroundColor:palette[color][index]}}
            onClick={() => change({color, accent:''})}/>)}
      </div>
    </div>
    <div className="pref-colors">
      <ColorField label={msg(en, 'PreferenceControls.customAccent')} hexLabel={msg(en, 'PreferenceControls.accentHEX')}
        value={a.accent} preset={presetAccent} color={accent} change={accent=>change({accent})}/>
      <ColorField label={msg(en, 'PreferenceControls.customBackground')} hexLabel={msg(en, 'PreferenceControls.backgroundHEX')}
        value={a.background} preset={presetBackground} color={background} change={background=>change({background})}/>
      <ColorField label={msg(en, 'PreferenceControls.customText')} hexLabel={msg(en, 'PreferenceControls.textHEX')}
        value={a.text} preset={presetText} color={text} change={text=>change({text})}/>
    </div>
    <div className="pref-row">
      {validAppearance(a) ? <small>{msg(en, 'PreferenceControls.contrast')} {ratio.toFixed(2)}:1</small>
        : <p role="alert">{msg(en, 'PreferenceControls.invalidHex')}</p>}
      {(a.accent || a.background || a.text) && <button type="button" className="pref-reset"
        onClick={()=>change({accent:'',background:'',text:''})}>{msg(en, 'PreferenceControls.resetColors')}</button>}
    </div>
    <div className="pref-grid">
      <InterfaceLanguage/>
      <Choice label={msg(en, 'PreferenceControls.bodySize')} value={String(a.size)}
        options={{16:'16 px',18:'18 px',20:'20 px',22:'22 px'}} change={v => change({size:Number(v) as Appearance['size']})}/>
      <Choice label={msg(en, 'PreferenceControls.paragraphSpacing')} value={a.spacing}
        options={{compact:msg(en, 'PreferenceControls.compact'),normal:msg(en, 'PreferenceControls.standard'),loose:msg(en, 'PreferenceControls.loose')}} change={spacing => change({spacing})}/>
      <Choice label={msg(en, 'PreferenceControls.typeface')} value={a.font}
        options={{sans:msg(en, 'PreferenceControls.sansSerif'),serif:msg(en, 'PreferenceControls.serif'),system:msg(en, 'PreferenceControls.system')}} change={font => change({font})}/>
      <Choice label={msg(en, 'PreferenceControls.readingWidth')} value={a.measure}
        options={{narrow:msg(en, 'PreferenceControls.narrow'),standard:msg(en, 'PreferenceControls.standard'),wide:msg(en, 'PreferenceControls.wide')}} change={measure => change({measure})}/>
      <Choice label={msg(en, 'PreferenceControls.interfaceDensity')} value={a.density}
        options={{compact:msg(en, 'PreferenceControls.compact'),comfortable:msg(en, 'PreferenceControls.comfortable')}} change={density => change({density})}/>
      <Choice label={msg(en, 'PreferenceControls.navigation')} value={a.compact?'collapsed':'expanded'}
        options={{collapsed:msg(en, 'PreferenceControls.collapsed'),expanded:msg(en, 'PreferenceControls.expanded')}} change={v => change({compact:v === 'collapsed'})}/>
    </div>
    <div className="pref-row">
      <label>{msg(en, 'PreferenceControls.rightPanelWidth')} · {a.rail ? a.rail + ' px' : msg(en, 'PreferenceControls.auto')}
        <input type="range" min={railLimits.min} max={railLimits.max} value={a.rail ?? 420} onChange={e=>change({rail:Number(e.target.value)})}/>
      </label>
      <button type="button" onClick={()=>change({rail:null})}>{msg(en, 'PreferenceControls.autoWidth')}</button>
    </div>
    <small>{msg(en, 'PreferenceControls.savedInThisBrowserTheNavigationAnd')}</small>
  </>
}

export type Model = Pick<ModelOption,'id'|'kind'|'provider'|'remote'|'name'|'available'|'status'|'host'>
  & Partial<Pick<ModelOption,'source'|'capabilities'|'context'|'thinking'|'tools'>>

function modelDetails(m:Model,en:boolean) {
  const capabilities:Record<string,string>=en
    ? {stream:'Streaming',structured:'Structured output',reasoning:'Reasoning',timestamps:'Segments',words:'Words',estimated:'Estimated timing',speakers:'Speakers',glossary:'Glossary'}
    : {stream:'串流',structured:chinese('結構化輸出', '结构化输出'),reasoning:chinese('推理強度', '推理强度'),timestamps:chinese('段落時間', '段落时间'),words:chinese('逐字時間', '逐字时间'),estimated:chinese('分段估時', '分段估时'),speakers:chinese('講者區分', '发言人区分'),glossary:chinese('詞庫', '词库')}
  const billing=m.source==='subscription'?(msg(en, 'PreferenceControls.subscription'))
    :m.source==='managed'?(msg(en, 'PreferenceControls.local'))
    :m.source==='vllm'||m.source==='compatible'?(msg(en, 'PreferenceControls.endpointBilling')):'API'
  return [billing, m.context && m.context.toLocaleString() + ' tokens',
    m.tools ? (msg(en, 'PreferenceControls.tools')) : '', m.status==='loaded'?(msg(en, 'PreferenceControls.loaded')):'',...m.capabilities?.map(c=>capabilities[c]??c)??[]].filter(Boolean).join(' · ')
}

export function ModelControls({ en, value:p, change, models, selected, resolvedVoice }: {
  en:boolean; value:Preferences; change:(patch:Partial<Preferences>) => void; models:Model[]; selected:string; resolvedVoice:string
}) {
  const [search, setSearch] = useState('')
  const [filter, setFilter] = useState<'all'|'favorite'|'recent'>('all')
  const [filtering,setFiltering] = useState(false)
  const chat = models.find(m=>m.id===selected)
  const minutes = models.find(m=>m.id===(p.organize_llm||selected))
  const voice = models.find(m=>m.id===resolvedVoice)
  function supported(id:string,level:Effort) {
    return supportedEfforts(models.find(m=>m.id===id)).includes(level) ? level : 'auto'
  }
  function selectChat(llm:string) {
    change({llm,ai:{...p.ai,reasoning:supported(llm,p.ai.reasoning),
      organize_reasoning:p.organize_llm?p.ai.organize_reasoning:supported(llm,p.ai.organize_reasoning)}})
  }
  const list = models.filter(m => [m.name,m.id,m.provider].join(' ').toLowerCase().includes(search.toLowerCase().trim()))
    .filter(m=>filter==='all' || (filter==='favorite'?p.favorites:p.recent).includes(m.id))
  if (filter==='recent') list.sort((a,b)=>p.recent.indexOf(a.id)-p.recent.indexOf(b.id))
  list.sort(availableFirst)
  function pick(kind:Model['kind'], id:string) {
    const label = kind==='llm' ? msg(en, 'PreferenceControls.textModelLLM') : msg(en, 'PreferenceControls.speechModelASR')
    const auto = msg(en, 'PreferenceControls.autoSelectAWorkspaceManagedModel')
    const automatic = kind==='speech' && !id
    const current = models.find(item=>item.id===(automatic?resolvedVoice:id) && item.kind===kind)
    const choices = list.filter(item=>item.kind===kind)
    const favorite = p.favorites.includes(id)
    const star = favorite ? msg(en, 'PreferenceControls.removeFavorite') : msg(en, 'PreferenceControls.addFavorite')
    const title = automatic ? auto : current?.name || id || (msg(en, 'PreferenceControls.chooseAModel'))
    return <div>
      <div className="pref-model">
        <label>{label}<select value={id} title={title} onChange={e=>kind==='llm'?selectChat(e.target.value):change({voice:e.target.value})}>
          {kind==='speech' ? <option value="">{auto}</option> : !id && <option value="" disabled>{title}</option>}
          {id && !choices.some(m=>m.id===id) && <option value={id} disabled>{title}</option>}
          {choices.map(m=><option key={m.id} value={m.id} disabled={!m.available}>
            {p.favorites.includes(m.id)?'★ ':''}{m.name}{m.id!==id && ' · '+m.provider}{!m.available && ' · '+unavailable(m,en)}
          </option>)}
        </select></label>
        {filtering && <button type="button" aria-label={star+' '+title} title={star} aria-pressed={favorite}
          disabled={!id || (!favorite && p.favorites.length>=100)}
          onClick={()=>change({favorites:favorite?p.favorites.filter(x=>x!==id):[...p.favorites,id]})}>
          <Star size={16} fill={favorite?'currentColor':'none'}/>
        </button>}
      </div>
      <small>{automatic ? current?.name || (msg(en, 'PreferenceControls.noManagedSpeechModelAvailable'))
        : current?.available?serviceName(current,en):unavailable(current,en)}</small>
    </div>
  }
  return <>
    <div className="pref-row">
      <button type="button" className="pref-disclosure" aria-expanded={filtering} onClick={()=>{
        setFiltering(!filtering)
        setSearch('')
        setFilter('all')
      }}>{filtering?<ChevronDown size={16}/>:<ChevronRight size={16}/>}{msg(en, 'PreferenceControls.searchModelsFavoritesRecent')}</button>
      <Link to="/system#providers">{msg(en, 'PreferenceControls.connectAnExistingService')}</Link>
      <Link to="/system#models">{msg(en, 'PreferenceControls.setUpLocalModels')}</Link>
    </div>
    {filtering && <>
      <label>{msg(en, 'PreferenceControls.searchModels')}<input type="search" value={search} placeholder={msg(en, 'PreferenceControls.nameOrProvider')} onChange={e=>setSearch(e.target.value)}/></label>
      <div className="pref-buttons">{(['all','favorite','recent'] as const).map((item,i)=>
        <button type="button" key={item} aria-pressed={filter===item} onClick={()=>setFilter(item)}>
          {(en?['All','Favorites','Recent']:['全部','收藏','最近使用'])[i]}</button>)}</div>
      {(search || filter!=='all') && <small role="status">{list.length} {msg(en, 'PreferenceControls.matchesCurrentChoicesStayVisible')}</small>}
    </>}
    <div className="pref-grid pref-model-pair">
      {pick('llm',selected)}
      <ThinkingControl value={p.ai.reasoning} label={msg(en, 'PreferenceControls.chatThinking')} model={chat}
        change={reasoning=>change({ai:{...p.ai,reasoning}})}/>
    </div>
    <div className="pref-grid pref-model-pair">
      <label>{msg(en, 'PreferenceControls.minutesModel')}<select value={p.organize_llm} onChange={event=>change({organize_llm:event.target.value,
        ai:{...p.ai,organize_reasoning:supported(event.target.value||selected,p.ai.organize_reasoning)}})}>
        <option value="">{msg(en, 'PreferenceControls.useChatDefaultIncludingChatGPT')}</option>
        {p.organize_llm && !list.some(m=>m.id===p.organize_llm) && <option value={p.organize_llm} disabled>{p.organize_llm}</option>}
        {list.filter(m=>m.kind==='llm' && m.id.includes(':')).map(m=><option key={m.id} value={m.id} disabled={!m.available}>{m.provider} · {m.name}{!m.available && ' · '+unavailable(m,en)}</option>)}
      </select></label>
      <ThinkingControl value={p.ai.organize_reasoning} label={msg(en, 'PreferenceControls.minutesThinking')} model={minutes}
        change={organize_reasoning=>change({ai:{...p.ai,organize_reasoning}})}/>
    </div>
    {p.organize_llm && !minutes?.available && <small>{msg(en, 'PreferenceControls.minutesModel')} · {unavailable(minutes,en)}</small>}
    <div className="pref-grid pref-model-pair">
      {pick('speech',p.voice)}
      <Choice label={msg(en, 'PreferenceControls.recordingLanguage')} value={p.spoken}
        options={{auto:msg(en, 'PreferenceControls.detectAutomatically'),zh:msg(en, 'PreferenceControls.chinese'),en:msg(en, 'PreferenceControls.english'),ja:msg(en, 'PreferenceControls.japanese')}}
        change={spoken=>change({spoken})}/>
      <ScriptChoice en={en} spoken={p.spoken} value={scriptFor(p)} change={transcript_script=>change({transcript_script})}/>
    </div>
    {!models.some(m=>m.kind==='speech' && m.available) && <small>{msg(en, 'PreferenceControls.noSpeechModelAvailableImportATranscript')}</small>}
    <details>
      <summary>{msg(en, 'PreferenceControls.modelDetails')}</summary>
      <div className="pref-stack">
        {[chat,minutes!==chat?minutes:undefined,voice].map(m=>m&&<small key={m.id}>{m.name} · {modelDetails(m,en)}</small>)}
        {chat?.source==='subscription' && <small>{msg(en, 'PreferenceControls.theWorkspaceSavesYourChatGPTModelFor')}</small>}
        <small>{msg(en, 'PreferenceControls.startupPreloading')} · {p.preload?(msg(en, 'PreferenceControls.on')):(msg(en, 'PreferenceControls.off'))} · <Link to="/system#models">{msg(en, 'PreferenceControls.advancedSettings')}</Link></small>
      </div>
    </details>
  </>
}
