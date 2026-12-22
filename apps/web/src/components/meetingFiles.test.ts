import { expect, test } from 'vitest'
import { selectMeetingFiles } from './meetingFiles'

const file = (name: string) => new File(['data'], name)

test('recognizes caption/recording pairs in either order and keeps the complete written batch', () => {
  const captions = file('team.SRT')
  const media = file('team.MP4')
  for (const pair of [[captions, media], [media, captions]]) {
    expect(selectMeetingFiles(pair)).toEqual({ kind: 'captions', file: captions, media })
  }
  const notes = [file('one.MD'), file('two.txt')]
  expect(selectMeetingFiles(notes)).toEqual({ kind: 'written', files: notes })
  expect(selectMeetingFiles([media])).toEqual({ kind: 'recording', file: media })
})

test('never drops an unrelated, invalid or empty file from a multi-file selection', () => {
  for (const files of [[file('a.mp3'), file('b.wav')], [file('a.txt'), file('b.srt')], [file('a.vtt'), file('b.srt')],
    [file('a.mp3'), file('b.srt')], [file('a.mp3'), file('a.wav'), file('a.srt')]]) {
    expect(selectMeetingFiles(files)).toEqual({ kind: 'batch', files })
  }
  expect(selectMeetingFiles([file('a.txt'), file('b.exe')])).toEqual({ kind: 'error', message: 'intake.unsupported' })
  expect(selectMeetingFiles([file('a.md'), new File([], 'b.txt')])).toEqual({ kind: 'error', message: 'workspace.emptyFileError' })
  expect(selectMeetingFiles([file('one.pdf')])).toEqual({ kind: 'error', message: 'intake.unsupported' })
  expect(selectMeetingFiles(Array.from({ length: 81 }, () => file('a.md')))).toEqual({ kind: 'error', message: 'written.batchLimit' })
})

test('accepts captions alone and matches basenames case-insensitively', () => {
  const captions = file('talk.srt')
  const media = file('TaLk.wav')
  expect(selectMeetingFiles([captions])).toEqual({ kind: 'captions', file: captions })
  expect(selectMeetingFiles([captions, media])).toEqual({ kind: 'captions', file: captions, media })
})
