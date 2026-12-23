import { describe, expect, test } from 'vitest'
import { browserLanguage, interfaces, taskLanguage } from './languages'
import { resources } from './locales/base'
import { failureMessage, messages, msg } from './messages'
import { speakerName } from './components/mediaTime'
import { sensitiveChanges } from './components/revisionText'
import { minutesMarkdown, type SavedMinutes } from './components/meetingMinutes'
import i18n from './i18n'

function signature(locale: object, prefix = ''): string[] {
  return Object.entries(locale).flatMap(([key, value]): string[] => {
    const path = prefix + key
    if (typeof value === 'string') {
      const variables = (value.match(/\{\{[^}]+\}\}/g) ?? []).sort()
      return [path + ':' + variables.join(',')]
    }
    return signature(value, path + '.')
  }).sort()
}

describe('desk languages', () => {
  test('caption errors keep cue numbers and never echo untrusted error text', () => {
    expect(failureMessage('en', 'caption_duration:27')).toBe('Cue 27 must end after it starts.')
    expect(failureMessage('zh-TW', 'caption_duration:27')).toContain('第 27 段字幕的結束時間')
    expect(failureMessage('zh-CN', 'caption_duration:27')).toContain('第 27 段字幕的结束时间')
    for (const code of ['caption_duration', 'caption_empty:0', 'caption_speaker:1 raw error', 'server response']) {
      expect(failureMessage('en', code, 'Import failed')).toBe('Import failed')
    }
  })

  test('only the system placeholder uses the translated speaker fallback', () => {
    const speaker = { id: 'a', label: '未辨識講者', display_name: null, source: 'manual' }
    expect(speakerName({ ...speaker, unidentified: true }, 'Unidentified speaker')).toBe('Unidentified speaker')
    expect(speakerName({ ...speaker, source: 'captions', unidentified: false })).toBe(speaker.label)
    expect(speakerName({ ...speaker, display_name: 'Lin' })).toBe('Lin')
    expect(speakerName(null)).toBe('')
  })

  test('script wins over region, user preference order and leaf fallback', () => {
    expect(browserLanguage(['bad@tag', 'ja', 'zh-Hans-HK'])).toBe('zh-CN')
    expect(browserLanguage(['zh-Hant-CN', 'en'])).toBe('zh-TW')
    expect(browserLanguage(['zh-SG'])).toBe('zh-CN')
    expect(browserLanguage(['zh-HK'])).toBe('zh-TW')
    expect(browserLanguage(['zh'])).toBe('zh-TW')
    expect(browserLanguage(['fr'])).toBe('en')
    expect(taskLanguage('en','zh-CN')).toBe('zh-CN')
    expect(taskLanguage('zh-CN','auto')).toBe('zh-CN')
  })

  test('all locales supply the same controls and interpolations', () => {
    expect(Object.keys(resources).sort()).toEqual([...interfaces].sort())
    for (const locale of interfaces) expect(signature(resources[locale])).toEqual(signature(resources.en))
    for (const [key, row] of Object.entries(messages)) {
      expect(row.length, key).toBe(interfaces.length)
      for (const value of row) {
        expect(value.trim().length, key).toBeGreaterThan(0)
        expect(signature({ value }), key).toEqual(signature({ value: row[0] }))
      }
    }
  })

  test('display known error codes in the current language without echoing provider text', () => {
    expect(failureMessage('en', 'speech_unknown')).toContain('did not retry')
    expect(failureMessage('zh-CN', 'speech_remove_pending')).toContain('尚未删除')
    expect(failureMessage('zh-TW', 'unknown')).toBe(failureMessage('zh-TW', 'processing_failed'))
  })

  test('Chinese risk warnings cover both scripts', () => {
    expect(sensitiveChanges('没有批准', '批准')).toContain('negation')
    expect(sensitiveChanges('只批准两店试点', '只批准全店试点')).toContain('number')
    expect(sensitiveChanges('已批准', '已撤销')).toContain('commitment')
  })

  test('export language only formats labels, never the cited content', async () => {
    await i18n.changeLanguage('en')
    const row: SavedMinutes = {
      revision: 3, stale: false, edited: true, first: 1, last: 1, total: 1,
      sources: [{ id: 'A', number: 1, text: '試點' }],
      content: { summary: { text: '試點 · Exact Words', citations: ['A'] },
        decisions: [{ text: '保留原字', citations: ['A'] }], actions: [], highlights: [], questions: [] },
    }
    const text = minutesMarkdown('試點', row, 'zh-CN', [])
    expect(text).toContain('## 决议')
    expect(text).toContain('全场共 1 段')
    expect(text).toContain('試點 · Exact Words [第 1 段]')
    expect(msg('zh-CN', 'PreferenceAI.responseLanguage')).toBe('回复语言')
    expect(i18n.resolvedLanguage).toBe('en')
  })
})
