import { msg } from '../messages'
import { useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { Check, ChevronDown, ChevronLeft, ChevronRight } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { availableFirst, unavailable } from '../modelStatus'
import { effortNames, supportedEfforts, type Effort } from '../preferences'
import './draftModel.css'

type Item = {
  id:string; name:string; provider:string; available:boolean
  thinking?:string[]; remote?:boolean; host?:string; status?:string
}
type Props = {
  model:string; models:Item[]; choose:(model:string)=>void
  effort?:Effort; changeEffort?:(value:Effort)=>void
  label?:string; disabled?:boolean; restore?:()=>void; children?:ReactNode
}

export function ModelPicker({ model, models, choose, effort='auto', changeEffort, label, disabled, restore, children }: Props) {
  const en = useTranslation().i18n.resolvedLanguage === 'en'
  const id = useId()
  const trigger = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const [page, show] = useState<'models'|'effort'>()
  const current = models.find(m=>m.id===model)
  const levels = supportedEfforts(current)
  const selected = levels.includes(effort) ? effort : 'auto'
  const adjustable = !!changeEffort && levels.length > 1
  const list = page === 'models' || !adjustable
  const title = current?.name || model || (msg(en, 'ModelPicker.selectAModel'))
  const name = label || (msg(en, 'ModelPicker.aIModel'))
  const toggle = msg(en, 'ModelPicker.switchModel')
  const thinking = msg(en, 'ModelPicker.thinking')
  const expanded = !!page && !disabled

  function close() {
    show(undefined)
    trigger.current?.focus({ preventScroll:true })
  }

  useLayoutEffect(() => {
    const popup = panel.current, button = trigger.current
    if (!expanded || !popup || !button) return
    // Keep the popup in the active dialog and tab order, above clipping scroll containers.
    popup.showPopover?.()
    function place() {
      if (!button || !popup) return
      const r = button.getBoundingClientRect()
      const anchor = button.closest('.mr-composer')?.getBoundingClientRect() ?? r
      const w = popup.offsetWidth, h = popup.offsetHeight
      const above = anchor.top - h - 6
      const y = (anchor !== r || r.bottom + h + 16 > innerHeight) && above >= 10 ? above : r.bottom + 6
      popup.style.left = Math.max(10,Math.min(innerWidth-w-10,r.left))+'px'
      popup.style.top = Math.max(10,Math.min(innerHeight-h-10,y))+'px'
    }
    function outside(event:Event) {
      if (event.target instanceof Node && !popup?.contains(event.target) && !button?.contains(event.target)) show(undefined)
    }
    place()
    const focus = popup.querySelector<HTMLElement>('[aria-checked=true],button[aria-pressed=true]:enabled')
      ?? popup.querySelector<HTMLElement>('button:enabled') ?? popup
    focus.focus({ preventScroll:true })
    if (list) focus.scrollIntoView?.({ block:'nearest' })
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(place)
    observer?.observe(popup)
    window.addEventListener('resize',place)
    window.addEventListener('scroll',place,true)
    document.addEventListener('pointerdown',outside)
    document.addEventListener('focusin',outside)
    return () => {
      observer?.disconnect()
      window.removeEventListener('resize',place)
      window.removeEventListener('scroll',place,true)
      document.removeEventListener('pointerdown',outside)
      document.removeEventListener('focusin',outside)
      if (popup.isConnected) popup.hidePopover?.()
    }
  },[expanded,list,model])

  function apply(level:Effort) {
    changeEffort?.(level)
    close()
  }
  const radio = (level:Effort) => <button key={level} type="button" role="radio"
    aria-checked={selected===level} tabIndex={selected===level?0:-1} onClick={()=>apply(level)}>
    {effortNames[level]}
  </button>
  return <>
    <button className="model-trigger" type="button" ref={trigger} disabled={disabled}
      title={[current?.provider,title,adjustable?thinking:toggle].filter(Boolean).join(' · ')}
      aria-label={[name,title,adjustable && thinking+' '+effortNames[selected]].filter(Boolean).join(' · ')}
      aria-haspopup="dialog" aria-expanded={expanded} aria-controls={expanded?id:undefined}
      onClick={()=>expanded?close():show('effort')}>
      <bdi>{title}</bdi>{adjustable && <span>{effortNames[selected]}</span>}<ChevronDown size={15} aria-hidden="true"/>
    </button>
    {expanded && <div className="model-popup" ref={panel} popover="manual" role="dialog" id={id} aria-label={name}
      tabIndex={-1} onKeyDown={event=>{
        if (event.nativeEvent.isComposing) return
        if (event.key==='Escape') {
          event.preventDefault()
          event.stopPropagation()
          if (list && adjustable) show('effort')
          else close()
          return
        }
        if (!(event.target instanceof HTMLElement) || !event.target.matches('[role=radio],.model-item')) return
        const options = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role=radio],.model-item:enabled'))
        const index = options.indexOf(event.target as HTMLButtonElement)
        const next:Record<string,number> = {ArrowLeft:index-1,ArrowUp:index-1,ArrowDown:index+1,ArrowRight:index+1,Home:0,End:options.length-1}
        if (!Object.hasOwn(next,event.key)) return
        event.preventDefault()
        event.stopPropagation()
        const i = (next[event.key]+options.length)%options.length
        options[i].focus()
        if (!list) changeEffort?.(levels[i])
      }}>
      {list ? <>
        <button className="model-back" type="button" onClick={()=>adjustable?show('effort'):close()}>
          <ChevronLeft size={16} aria-hidden="true"/>{toggle}
        </button>
        <div className="model-list">
          {!models.length && <p role="status">{msg(en, 'ModelPicker.noModelsAvailable')}</p>}
          {[...models].sort(availableFirst).map(item=><button type="button" className="model-item" disabled={!item.available}
            key={item.id} aria-pressed={item.id===model} onClick={()=>{
              choose(item.id)
              if (changeEffort && supportedEfforts(item).length>1) show('effort')
              else close()
            }}>
            <span><bdi>{item.name || item.id}</bdi>
              <small>{[item.provider,item.remote===false && (msg(en, 'ModelPicker.local')),item.host,
                !item.available && unavailable(item,en)].filter(Boolean).join(' · ')}</small>
            </span>
            {item.id===model && <Check size={16} aria-hidden="true"/>}
          </button>)}
        </div>
      </> : <>
        <button type="button" className="model-switch" aria-label={toggle} onClick={()=>show('models')}>
          <bdi>{title}</bdi><span>{toggle}<ChevronRight size={16} aria-hidden="true"/></span>
        </button>
        <div className="model-levels" role="radiogroup" aria-label={thinking}>
          <div>{thinking}{radio('auto')}</div>
          <div>{levels.slice(1).map(radio)}</div>
        </div>
      </>}
      {restore && <button className="model-reset" type="button" onClick={()=>{restore(); close()}}>{msg(en, 'ModelPicker.restoreDefault')}</button>}
      {children}
    </div>}
  </>
}
