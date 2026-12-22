import { msg } from '../messages'
import { ArrowDown, ArrowUp, Copy, Plus, Trash2 } from 'lucide-react'
import { writingChoices, type Preferences } from '../preferences'
import { Choice, ImportFile } from './PreferenceControls'
import { downloadSettings, validGlossary } from './preferenceFile'

type Props = { en:boolean; value:Preferences; change:(patch:Partial<Preferences>)=>void }

export function WritingControls({en, value:p, change}:Props) {
  const ai = p.ai
  const choices = writingChoices(en)
  function update(patch:Partial<Preferences['ai']>) { change({ai:{...ai,...patch}}) }
  const styles = [
    {label:msg(en, 'PreferenceAI.briefBullets'), tone:'natural', detail:'short', format:'bullet'},
    {label:msg(en, 'PreferenceAI.narrative'), tone:'natural', detail:'normal', format:'text'},
    {label:msg(en, 'PreferenceAI.formalMinutes'), tone:'formal', detail:'full', format:'group'},
  ] as const
  return <>
    <div className="pref-grid">
      <Choice label={msg(en, 'PreferenceAI.responseLanguage')} value={ai.language}
        options={choices.language}
        change={language=>update({language})}/>
      <Choice label={msg(en, 'PreferenceAI.tone')} value={ai.tone}
        options={choices.tone}
        change={tone=>update({tone})}/>
      <Choice label={msg(en, 'PreferenceAI.detail')} value={ai.detail}
        options={choices.detail}
        change={detail=>update({detail})}/>
      <Choice label={msg(en, 'PreferenceAI.format')} value={ai.format}
        options={choices.format}
        change={format=>update({format})}/>
    </div>
    <label className="pref-check"><input type="checkbox" checked={ai.conclusionFirst}
      onChange={e=>update({conclusionFirst:e.target.checked})}/>{msg(en, 'PreferenceAI.leadWithTheConclusion')}</label>
    <details><summary>{msg(en, 'PreferenceAI.writingStyleInstructions')}</summary>
      <div className="pref-stack">
        <div className="pref-buttons">{styles.map(({label,tone,detail,format})=>
          <button type="button" key={label} aria-pressed={ai.tone===tone && ai.detail===detail && ai.format===format}
            onClick={()=>update({tone,detail,format})}>{label}</button>)}</div>
        <div className="pref-grid">
          <Choice label={msg(en, 'PreferenceAI.terminology')} value={ai.terms}
            options={choices.terms} change={terms=>update({terms})}/>
        </div>
        <label className="pref-check"><input type="checkbox" checked={ai.timestamps}
          onChange={e=>update({timestamps:e.target.checked})}/>{msg(en, 'PreferenceAI.includeTimestampsWhenAvailable')}</label>
        <label>{msg(en, 'PreferenceAI.customInstructions')}<textarea rows={3} maxLength={2000} value={ai.instructions}
          placeholder={msg(en, 'PreferenceAI.keepProductNamesInEnglish')} onChange={e=>update({instructions:e.target.value})}/></label>
      </div>
    </details>
  </>
}

export function Glossary({en, value:p, change, error}:Props & {error:(message:string)=>void}) {
  const items = p.glossary
  return <>
    <div className="pref-buttons">
      <button type="button" disabled={items.length>=500} onClick={()=>change({glossary:[{name:'', category:'', note:''}, ...items]})}>
        <Plus size={16}/>{msg(en, 'PreferenceAI.addTerm')}</button>
      <ImportFile label={msg(en, 'PreferenceAI.importGlossary')} en={en} error={error} load={raw=>{
        const glossary = JSON.parse(raw)
        if (!validGlossary(glossary)) throw Error()
        if (!items.length || window.confirm(msg(en, 'PreferenceAI.replaceTheCurrentGlossary'))) change({glossary})
      }}/>
      <button type="button" disabled={!validGlossary(items)} onClick={()=>downloadSettings('glossary', items)}>{msg(en, 'PreferenceAI.exportGlossary')}</button>
    </div>
    <small>{msg(en, 'PreferenceAI.jSONUpTo500UniqueTermsReview')}</small>
    {items.map((item,i)=>{
      function patch(fields:Partial<typeof item>){change({glossary:items.map((row,n)=>i===n?{...row,...fields}:row)})}
      return <div key={i} className="pref-entry">
        <div className="pref-grid">
          <label>{msg(en, 'PreferenceAI.term')}<input value={item.name} maxLength={100} onChange={e=>patch({name:e.target.value})}/></label>
          <label>{msg(en, 'PreferenceAI.category')}<input value={item.category} maxLength={100} onChange={e=>patch({category:e.target.value})}/></label>
        </div>
        <div className="pref-row">
          <label>{msg(en, 'PreferenceAI.note')}<input value={item.note} maxLength={300} onChange={e=>patch({note:e.target.value})}/></label>
          <button type="button" aria-label={(msg(en, 'PreferenceAI.deleteTerm'))+item.name} onClick={()=>change({glossary:items.filter((_,n)=>i!==n)})}><Trash2 size={16}/></button>
        </div>
      </div>
    })}
  </>
}

export function Templates({en, value:p, change}:Props) {
  const items = p.templates
  const add = (item?:Preferences['templates'][number])=>{
    const base = item ? item.name.slice(0,80)+(msg(en, 'PreferenceAI.copy')) : msg(en, 'PreferenceAI.newTemplate')
    let name = base
    for (let i=2; items.some(t=>t.name===name); i++) name=base+' '+i
    const sections = item?.sections ?? (en?['Summary','Decisions','Actions']:['摘要','決議','待辦'])
    change({templates:[{name,sections,instructions:item?.instructions??''}, ...items]})
  }
  return <>
    <label>{msg(en, 'PreferenceAI.defaultTemplate')}<select value={p.ai.template} onChange={e=>change({ai:{...p.ai,template:e.target.value}})}>
      <option value="">{msg(en, 'PreferenceAI.none')}</option>
      {items.map((item,i)=><option key={i} value={item.name}>{item.name}</option>)}
    </select></label>
    <small>{msg(en, 'PreferenceAI.sectionOrderGuidesWritingRequiredFieldsStay')}</small>
    <div><button type="button" onClick={()=>add()} disabled={items.length>=50}><Plus size={15}/>{msg(en, 'PreferenceAI.addTemplate')}</button></div>
    {items.map((item,i)=>{
      const current = !!p.ai.template && item.name===p.ai.template
      function patch(fields:Partial<typeof item>) {
        change({templates:items.map((t,n)=>i===n?{...t,...fields}:t),
          ai:current && fields.name!==undefined ? {...p.ai,template:fields.name}:p.ai})
      }
      function move(index:number,delta:number) {
        const next = [...item.sections]
        next.splice(index+delta,0,...next.splice(index,1))
        patch({sections:next})
      }
      return <div key={i} className="pref-entry">
        <label>{msg(en, 'PreferenceAI.templateName')}<input value={item.name} maxLength={100} onChange={e=>patch({name:e.target.value})}/></label>
        {item.sections.map((section,n)=><div className="pref-row" key={n}>
          <input aria-label={(msg(en, 'PreferenceAI.section'))+(n+1)} value={section} maxLength={100}
            onChange={e=>patch({sections:item.sections.map((s,j)=>j===n?e.target.value:s)})}/>
          <button type="button" disabled={!n} aria-label={(msg(en, 'PreferenceAI.moveUp'))+section} onClick={()=>move(n,-1)}><ArrowUp size={15}/></button>
          <button type="button" disabled={n===item.sections.length-1} aria-label={(msg(en, 'PreferenceAI.moveDown'))+section} onClick={()=>move(n,1)}><ArrowDown size={15}/></button>
          <button type="button" disabled={item.sections.length===1} aria-label={(msg(en, 'PreferenceAI.removeSection'))+section}
            onClick={()=>patch({sections:item.sections.filter((_,j)=>n!==j)})}><Trash2 size={15}/></button>
        </div>)}
        <div><button type="button" disabled={item.sections.length>=20} onClick={()=>patch({sections:[...item.sections,'']})}>{msg(en, 'PreferenceAI.addSection')}</button></div>
        <label>{msg(en, 'PreferenceAI.writingPreferences')}<textarea rows={2} value={item.instructions} maxLength={2000}
          onChange={e=>patch({instructions:e.target.value})}/></label>
        <div className="pref-buttons">
          <button type="button" aria-pressed={current} disabled={!item.name} onClick={()=>change({ai:{...p.ai,template:current?'':item.name}})}>
            {current?(msg(en, 'PreferenceAI.default')):(msg(en, 'PreferenceAI.setAsDefault'))}</button>
          <button type="button" disabled={items.length>=50} onClick={()=>add(item)}><Copy size={15}/>{msg(en, 'PreferenceAI.duplicate')}</button>
          <button type="button" onClick={()=>change({templates:items.filter((_,n)=>n!==i),ai:current?{...p.ai,template:''}:p.ai})}>
            <Trash2 size={15}/>{msg(en, 'PreferenceAI.deleteTemplate')}</button>
        </div>
      </div>
    })}
  </>
}
