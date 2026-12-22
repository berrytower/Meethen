import { expect, test } from 'vitest'
import { readWrittenTurns } from './writtenTurns'

const title = '圖書館　協調會'
const header = title + '\n2028 年 2 月 29 日\n'
const turn = '小青　借閱室 14:30 會開嗎？'
const answer = '陳先生　只開一樓，別忘了「借書證」。'

test('extracts the dated title, distinct names and original line numbers without editing a quotation', () => {
  const result = readWrittenTurns('\uFEFF\r\n' + header.replaceAll('\n', '\r\n') + '\r\n' + turn + '\r\n\r\n' + answer)
  expect(result).toEqual({
    title, date: '2028-02-29', kind: 'transcript',
    passages: [
      { speaker: '小青', text: '借閱室 14:30 會開嗎？', locator: 'L5' },
      { speaker: '陳先生', text: '只開一樓，別忘了「借書證」。', locator: 'L7' },
    ],
  })
  expect(readWrittenTurns(header + turn + '\n' + answer)?.passages[1].locator).toBe('L4')
})

test('keeps the chat time, sender and quotation together', () => {
  const message = '「第二批 16:00 送達。\n第一批時間未定。」'
  expect(readWrittenTurns('2028年12月1日　09:02\n運送組的小史傳來訊息\n' + message)).toEqual({
    kind: 'transcript', title: '運送組的小史傳來訊息', date: '2028-12-01',
    passages: [{ text: message, speaker: '運送組的小史', locator: '09:02' }],
  })
})

test.each([
  '2028 年 2 月 1 日\n' + turn + '\n' + answer,
  header.replace('2028', '2027') + turn + '\n' + answer,
  header + turn + '\n' + turn,
  header + turn + '\n' + answer + '\n待確認的事',
  header + '桌數　50\n椅子　60',
  '項目清單\n2028年2月1日\n' + turn + '\n' + answer,
  '2028年2月1日　25:00\n小藍傳來訊息\n「待查。」',
  '2028年2月1日　13:50\n小青傳來訊息\n「有空」\n另有一件事',
  '2028年2月1日　13:50\n小青傳來訊息\n「有空」\n2028年2月1日　14:01\n小藍傳來訊息\n「很好」',
  '2028年2月1日　13:50\n小青傳來訊息\n「  」',
  '窗口：有更新？\n採購：無。',
])('leaves ambiguous input to the standard importer (%#)', value => {
  expect(readWrittenTurns(value)).toBeUndefined()
})
