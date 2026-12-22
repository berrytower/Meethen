import { chinese, uiLanguage } from '../languages'
import { AudioLines, PanelsTopLeft, ShieldCheck, Sparkles } from 'lucide-react'
import { appearanceStyle } from '../appearance'
import type { Model } from './PreferenceControls'
import type { Settings } from './preferenceFile'

function sample(ai:Settings['preferences']['ai'],en:boolean) {
  const language = ai.language === 'ui' ? (uiLanguage(en)) : ai.language
  const full = ai.detail==='full', short=ai.detail==='short'
  if (language==='en' || (language==='auto' && en)) return [
    ['Decision', { natural:'We’ll start with two stores.', formal:'A two-store pilot was approved.', professional:'Approved scope — two pilot stores.' }[ai.tone]],
    ['Follow-up', short?'Review on Friday.':'On Friday, Mei will review '+(ai.terms==='keep'?'門市回饋':'store feedback')+'.'],
    ...(full?[['Scope','Expanding the pilot still needs approval.']]:[]),
  ]
  if (language==='ja') return [
    ['決定', {natural:'まずは2店舗で試します。',formal:'2店舗での試行が承認されました。',professional:'承認範囲は2店舗での試行に限ります。'}[ai.tone]],
    ['次の対応',short?'金曜日に確認します。':'金曜日にメイが'+(ai.terms==='keep'?'「門市回饋」':'店舗の意見')+'を確認します。'],
    ...(full?[['範囲','対象店舗の拡大は未承認です。']]:[]),
  ]
  if (language==='zh-CN' || (language==='auto' && uiLanguage(en)==='zh-CN')) return [
    ['决议',{natural:'这次先在两家门店试点。',formal:'本次会议决定在两家门店开展试点。',professional:'批准范围限两家试点门店。'}[ai.tone]],
    ['跟进',short?'周五复核。':'周五由小美核对门店反馈。'],
    ...(full?[['范围','扩大试点尚未获批。']]:[]),
  ]
  return [
    ['決議',{natural:'這次先在兩家門市試辦。',formal:'本次會議決議於兩家門市進行試辦。',professional:'核准範圍限兩家試辦門市。'}[ai.tone]],
    ['待辦',short?'週五彙整回饋。':'小美會在週五整理門市回饋與'+(ai.terms==='keep'?' KPI':'關鍵績效指標')+'。'],
    ...(full?[['範圍','擴大試辦仍是提議，尚未核准。']]:[]),
  ]
}

export function PreferencePreview({en, value, darkSystem, models, selected, back}:{
  en:boolean; value:Settings; darkSystem:boolean; models:Model[]; selected:string; back:()=>void
}) {
  const {appearance:a, preferences:p} = value
  const ai = p.ai
  const template = p.templates.find(t=>t.name===ai.template && ai.template)
  const rows = sample(ai,en).map(([title,text],i)=>({title,text,time:['00:08','00:22','00:31'][i]}))
  if (!ai.conclusionFirst) rows.unshift(rows.splice(1,1)[0])
  function route(id:string) {
    const model = models.find(m=>m.id===id)
    if (!model) return en?'Unavailable':'目前不可用'
    return [model.provider, model.name, model.host, model.remote?(en?'Remote':chinese('外部服務', '外部服务')):(en?'Local':chinese('本機', '本地')),
      model.available?'':en?'Unavailable':'不可用'].filter(Boolean).join(' · ')
  }
  return <aside className="pref-preview" id="pref-preview" tabIndex={-1} aria-label={en?'Meeting preview':chinese('會議預覽', '会议预览')} style={appearanceStyle(a,darkSystem)}
    data-measure={a.measure} data-density={a.density}>
    <h2><PanelsTopLeft size={18}/>{en?'Meeting preview':chinese('會議預覽', '会议预览')}<small>{en?'Sample text · No AI call':chinese('範例文字 · 未呼叫 AI', '示例文字 · 未调用 AI')}</small>
      <button type="button" className="pref-jump" onClick={back}>{en?'Back to settings':chinese('返回設定', '返回设置')}</button></h2>
    <article>
      <div>
        <h3>{en?'Store pilot weekly meeting':chinese('門市試辦週會', '门店试点周会')}</h3>
        <h4><AudioLines size={17}/>{en?'Original':'原文'}<small>00:08 – 00:31</small></h4>
        <div className="pref-copy">{en ? 'We’ll start with two stores. Mei, please collect store feedback and KPIs on Friday. We’ll discuss expansion next time.' : chinese('這次先讓兩家門市試辦。小美，週五再麻煩妳整理門市回饋和 KPI。至於要不要多開幾家，下次再討論。', '这次先让两家门店试点。小美，周五再麻烦妳整理门店反馈和 KPI。至于要不要多开几家，下次再讨论。')}</div>
      </div>
      <div>
        <h4><Sparkles size={17}/>{en?'Sample minutes':'整理稿示意'}<small>{a.size} px</small></h4>
        <div className="pref-copy" aria-live="polite">
          {rows.map(row=><p key={row.title}>
            {ai.format==='bullet'?'• ':ai.format==='group'?<strong>{row.title}</strong>:null}
            {row.text}{ai.timestamps && <time> {row.time}</time>}
          </p>)}
        </div>
      </div>
      {(ai.instructions || template) && <div className="pref-guidance">
        <h4>{en?'Instructions included with the next request':chinese('下次請求附加的寫作指令', '下次请求附加的写作指令')}</h4>
        {ai.instructions && <p>{ai.instructions}</p>}
        {template && <><b>{template.name}</b><p>{template.sections.join(' → ')}</p><p>{template.instructions}</p></>}
      </div>}
    </article>
    <section>
      <h2><ShieldCheck size={18}/>{en?'Data processing':chinese('資料處理方式', '数据处理方式')}<small>{en?'After saving':chinese('套用後', '应用后')}</small></h2>
      <dl>
        <dt>{en?'Audio':chinese('錄音', '录音')}</dt><dd>{route(p.voice)}</dd>
        <dt>{en?'Chat':chinese('對話', '对话')}</dt><dd>{route(selected)}</dd>
        <dt>{en?'Minutes':'整理'}</dt><dd>{route(p.organize_llm || selected)}</dd>
      </dl>
      <small>{en?'AI requests may include your instructions, default template and entire glossary. Review these before sending.':
        chinese('AI 請求可能附上自訂指令、預設模板與完整詞庫，送出前請確認內容。', 'AI 请求可能附上自定义指令、默认模板与完整词库，送出前请确认内容。')}</small>
    </section>
  </aside>
}
