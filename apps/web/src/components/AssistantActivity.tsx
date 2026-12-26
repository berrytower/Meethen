import { msg } from '../messages'
import { chinese, uiLanguage } from '../languages'
import type { Activity } from './livePreview'
import { reminderScope, type Approval, type Task } from './assistantRequest'

export function ActivityLog({ items, en, active = false }: { items: Activity[]; en: boolean; active?: boolean }) {
  if (!items?.length) return null
  const names:Record<string, string> = en ? {
    list:'List', read:'Read', search:'Search', edit:'Edit', create:'Create', thinking:'Thinking',
    summary:'Thinking summary', queue:'Queued', batch:'Batch',
  } : {
    list:'列出', read:chinese('讀取', '读取'), search:chinese('搜尋', '搜索'), edit:'修改', create:chinese('新增', '添加'), thinking:'思考中',
    summary:'思考摘要', queue:chinese('排隊中', '排队中'), batch:chinese('批次', '批量'),
  }
  const rows = items.map(({ name, data }) => [
    names[name] || (msg(en, 'AssistantActivity.activity')),
    typeof data.label === 'string' && data.label,
    typeof data.count === 'number' && data.count > 0 && String(data.count),
    typeof data.current === 'number' && typeof data.total === 'number' && data.current + ' / ' + data.total,
    typeof data.round === 'number' && (msg(en, 'AssistantActivity.round', { round: data.round })),
  ].filter(Boolean).join(' · '))
  return <details className="assistant-activity">
    <summary>{active && items.at(-1)?.name !== 'summary' ? rows.at(-1) : (msg(en, 'AssistantActivity.activity2')) + ' · ' + rows.length}</summary>
    <ol>{rows.map((row, i) => <li key={i}>{row}</li>)}</ol>
  </details>
}

export function TokenUse({ used, context, en }: { used?: number; context: number; en: boolean }) {
  if (!context) return null
  const locale = uiLanguage(en)
  return <span className="assistant-tokens" title={msg(en, 'AssistantActivity.estimatedTokensContextWindow')}>
    {used != null ? (msg(en, 'AssistantActivity.est')) + used.toLocaleString(locale) + ' / ' : ''}{context.toLocaleString(locale)} tokens
  </span>
}

export function ApprovalDetails({ task, data, en }: { task: Task; data: Approval; en: boolean }) {
  const destination = data.subscription
  const indexing = task.mode.startsWith('index')
  const extras = en
    ? [task.draft && 'open draft', task.notes && 'saved notes', task.history && 'prior replies in scope']
    : [task.draft && chinese('目前開啟的整理稿', '目前打开的整理稿'), task.notes && chinese('已存筆記', '已存笔记'), task.history && chinese('範圍內的先前問答', '范围内的先前问答')]
  return <>
    <strong>{msg(en, 'AssistantActivity.confirmThisExternalTask')}</strong>
    <p>{[destination?.provider || 'ChatGPT', destination?.host, destination?.email || ((!destination?.provider || destination.provider === 'ChatGPT') && destination?.account_id),
      destination?.model_name || destination?.model].filter(Boolean).join(' · ')}</p>
    <p>{task.mode === 'extend' ? (msg(en, 'AssistantActivity.compareMeetings')) : indexing
      ? (task.mode === 'index_all' ? (msg(en, 'AssistantActivity.rebuildFullIndex')) : (msg(en, 'AssistantActivity.updateIndex'))) : task.question}</p>
    <details open={data.meetings <= 3}><summary>{task.case_id ? (msg(en, 'AssistantActivity.meetingsInThisCase')) : (msg(en, 'AssistantActivity.meetingsInScope'))} · {data.meetings}</summary>
      <ul>{data.sources.map(source => <li key={source.id}>{source.title}{source.revision > 0 &&
        (msg(en, 'AssistantActivity.revision', { revision: source.revision }))}</li>)}</ul>
    </details>
    {task.focus && <div>
      <strong>{msg(en, 'AssistantActivity.selectionAndRelatedTranscriptPassagesInThis')}</strong>
      <blockquote className="mr-selection" tabIndex={0}>{task.focus}</blockquote>
    </div>}
    <p>{indexing ? (msg(en, 'AssistantActivity.savedMinutesAndIndexingInstructions'))
      : (msg(en, 'AssistantActivity.mayIncludeTitlesDatesSpeakersTimestampsTranscripts'))}
      {extras.filter(Boolean).join(en ? ', ' : '、')}</p>
    <p>{msg(en, 'AssistantActivity.mayIncludeWritingPreferencesTemplateAndGlossary')}
      {data.tools && <> {msg(en, 'AssistantActivity.toolCalls')}</>}</p>
    {task.remind && <p>{reminderScope(en,task.scope === 'workspace',task.case_id)} {task.direct_reminder
      ? (msg(en, 'AssistantActivity.newRemindersCanBeSavedImmediatelyChanges'))
      : (msg(en, 'AssistantActivity.reviewBeforeSaving'))}</p>}
    <TokenUse en={en} used={data.used} context={data.context}/>
  </>
}
