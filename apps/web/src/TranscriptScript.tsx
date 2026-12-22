import { languages } from './languages'
import { msg } from './messages'
import type { TranscriptScript } from './preferences'

export function ScriptChoice({ en, value, change, spoken }: {
  en: boolean; value: TranscriptScript; spoken: string; change: (script: TranscriptScript) => void
}) {
  if (spoken !== 'auto' && spoken !== 'zh') return null
  return <label>{msg(en, 'script.label')}
    <select name="transcript_script" value={value} onChange={e => change(e.target.value as TranscriptScript)}>
      <option value="original">{msg(en, 'script.original')}</option>
      <option value="zh-TW">{languages['zh-TW'].name}</option>
      <option value="zh-CN">{languages['zh-CN'].name}</option>
    </select>
  </label>
}
