import { expect, test } from 'vitest'
import { pairedRecording } from './meetingFiles'
import { writtenKind } from './writtenFiles'

test('saves uncertain text and structured notes, recognizes clear turns', () => {
  for (const text of [
    '決議：不發布。', '採購會議\n日期：2026-06-20\n決議：延期\n待辦：下週確認。',
    '# Report\n## Decisions\nLee: approved\nSam: pending', 'Project: drafted', '集合時間 14:30',
    'https://example.org\nhttps://example.org/path', '未知格式',
  ]) expect(writtenKind(text)).toBe('minutes')
  for (const text of [
    '採購：全店？\n窗口：只有兩家。', '[12:30] 王怡君：不同意。', 'Speaker 2: Yes', '講者 2：好。',
  ]) expect(writtenKind(text)).toBe('transcript')
})

test('only pairs unambiguous captions and media with the same basename', () => {
  const files = ['Talk.srt', 'talk.MP4', 'notes.md', 'other.wav'].map(name => new File(['test'], name))
  expect(pairedRecording(files[0], files)).toBe(files[1])
  expect(pairedRecording(files[0], [...files, new File(['test'], 'talk.wav')])).toBeUndefined()
  expect(pairedRecording(files[0], [...files, new File(['test'], 'talk.vtt')])).toBeUndefined()
})
