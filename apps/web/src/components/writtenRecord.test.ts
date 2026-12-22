import { describe, expect, it } from 'vitest'
import { splitWrittenRecord } from './writtenRecord'

describe('written record paragraphs', () => {
  it('keeps a separate page label with the next turn and treats an original URL as text', () => {
    expect(splitWrittenRecord('[p. 7]\n\nAda: Release the draft.\nhttps://example.org/source', 'transcript'))
      .toEqual([{ locator: 'p. 7', speaker: 'Ada', text: 'Release the draft.\nhttps://example.org/source' }])
  })
  it('preserves headings in notes, soft line breaks and numbered items', () => {
    expect(splitWrittenRecord('\uFEFF狀態：待確認\r\n保留內文\r\n\r\n[第 5 頁] 1. 不設期限\n2. 另約時間', 'minutes'))
      .toEqual([{ text: '狀態：待確認\n保留內文' }, { locator: '第 5 頁', text: '1. 不設期限' }, { text: '2. 另約時間' }])
  })
  it('retains speaker turns only for transcripts', () => {
    expect(splitWrittenRecord('李先生：先試辦。\n  延用原標準。\nAda: Can we revisit?', 'transcript'))
      .toEqual([{ speaker: '李先生', text: '先試辦。\n延用原標準。' }, { speaker: 'Ada', text: 'Can we revisit?' }])
  })
})
