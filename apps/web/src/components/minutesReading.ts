import type { Language } from './draftRequest'
import { groups, type MinutesContent, type MinutesItem } from './meetingMinutes'

export type Target = { field: keyof MinutesContent; index: number }
export type Selection = Target & { focus: string; editAt?: number }
export type Patch = Target & { text: string }

export function patch(content: MinutesContent, { field, index, text }: Patch): MinutesContent {
  const update = (item: MinutesItem) => ({ ...item, text })
  return field === 'summary' ? { ...content, summary: update(content.summary) }
    : { ...content, [field]: content[field].map((item, i) => i === index ? update(item) : item) }
}

// Deterministic reading aids. Do not modify the draft, call a model, or infer a decision.
const common = new Set(('目前 已經 可以 一個 沒有 還是 是否 如何 確認 相關 說明 問題 需要 可能 繼續 提出 ' +
  '討論 要求 建議 會議 表示 認為 成員 團隊 提到 考慮 目標 結果 規劃 進行 項目 設計 產品 使用 ' +
  '方式 包括 必須 工作 提供 進一步 決定 部分 不同 其他 透過 以及 仍然 原本 確定 例如 將會 計畫 ' +
  '應該 這個 各種 完成 一致 後續 同意 採用 主要 情況 例如 下次 之後 以下 針對 由於 避免 ' +
  '到達 改為 採取 明確 限制 改善 處理 支援 影響 作為 參考 調整 問題 下列 同時 內容 達到 ' +
  '開始 符合 執行 小組 議題 先前 下方 相關 代表 預計 處理 其中 如此 指出 更多 所有 採用 已有 ' +
  '新的 收到 才能 最佳 降低 重複 已經 根據 針對 可以 改善 需要 關於 可以 做到 功能 ' +
  'the for also who was will with are that this have not from and into how our what can would whether ' +
  'their they about could should its these one which after been has had were but only may use ' +
  'team meeting agreed before still new any more all next').split(' '))

export function topics(content: MinutesContent, language: Language) {
  if (typeof Intl.Segmenter !== 'function') return []
  const segmenter = new Intl.Segmenter(language, { granularity: 'word' })
  const rows = [content.summary, ...groups.flatMap(k => content[k])]
  const words = new Map<string, number>()
  for (const { text } of rows) {
    const candidates = new Set<string>()
    let previous = ''
    const plain = text.replace(/[A-Za-z]+(?:[.-][A-Za-z]+)+/g, word => {
      if (word.length <= 24) candidates.add(word)
      return ' '
    })
    for (const { segment, isWordLike } of segmenter.segment(plain)) {
      const chinese = /^\p{Script=Han}{2,5}$/u.test(segment)
      if (isWordLike && !common.has(segment.toLowerCase()) && segment.length <= 18 &&
        (chinese || /^(?:[A-Z]{2,}|[a-zA-Z][\w.-]{2,})$/.test(segment))) {
        candidates.add(segment)
        if (previous && chinese) candidates.add(previous + segment)
        previous = chinese ? segment : ''
      } else previous = ''
    }
    for (const word of candidates) words.set(word, (words.get(word) ?? 0) + 1)
  }
  const weight = ([word, count]: [string, number]) =>
    count + (content.summary.text.includes(word) ? 1 : 0) + (word.length >= 4 ? 1.2 : 0)
  const selected: string[] = []
  for (const [word, count] of [...words].sort((a, b) => weight(b) - weight(a))) {
    if (count < 2 || count >= rows.length || selected.some(other => other.includes(word) || word.includes(other))) continue
    selected.push(word)
    if (selected.length === 4) break
  }
  return selected
}

const number = /(?:民國\s*)?(?:\d{2,4}\s*年\s*)?\d{1,2}\s*月\s*\d{1,2}\s*[日號]|(?:本|上|下|下下|這)?(?:週|星期|禮拜)[一二三四五六日天]|(?:下|本|這)(?:週|個月|月底)|(?:[一二兩三四五六七八九十百千萬億零〇]+)(?:美金|美元|歐元|元|間|家|位|人|天|週|個月|小時|分鐘)|(?:(?:NT|US)?[$€£]|民國\s*)?\d+(?:[.,:/-]\d+)*(?:\s*(?:年|月|日|萬(?:元|美元)?|億(?:元|美元)?|%|％|元|歐元|美元|分鐘|小時|天|班|人|件|處|家|間|名|hours?|minutes?|euros?|USD))?/gi
const condition = /尚未(?:確認|定案|決定)?|未(?:正式)?(?:定案|確認|形成|載明|決定|通過)|仍待(?:釐清|確認)?|前提|暫時假設|暫定|預估|有條件|不予修正|維持不開放|已確認|已決定|待釐清|\b(?:pending|not yet|unconfirmed|estimated|subject to|approved)\b/gi

export function markings(text: string, tags: string[], interactive = false) {
  // A reference can name several paragraphs or a range. Ignore the whole
  // locator, including values which do not immediately follow 第.
  const locators = [...text.matchAll(/(?:第\s*)?\d+(?:\s*[-–—－~～、，,與及和至到]\s*(?:第\s*)?\d+)*\s*段/g)]
  const terms = tags.map(t => t.replace(/[.*+?^$()|[\]\\]/g, '\\$&'))
  const rules = [number, condition, ...(terms.length ? [new RegExp(terms.join('|'), 'g')] : [])]
  const kinds = ['number', 'condition', 'topic']
  const hits = rules.flatMap((rule, i) => [...text.matchAll(rule)].map(m => ({
    start: m.index!, end: m.index! + m[0].length, kind: kinds[i],
  })))
  // Qualifiers and measured values outrank topic repetitions and item numbers.
  function priority(hit: typeof hits[number]) {
    if (hit.kind === 'condition') return 0
    if (hit.kind === 'topic') return 3
    const value = text.slice(hit.start, hit.end)
    if (/^\d+$/.test(value)) return 4
    return /[$€£元美金年月日週]|星期|禮拜|euros?|USD/i.test(value) ? 1 : 2
  }
  const result: typeof hits = []
  const emphasized = new Set<string>()
  const counts = new Map<string, number>()
  for (const hit of hits.sort((a, b) => priority(a) - priority(b) || a.start - b.start)) {
    if (hit.kind === 'number' && locators.some(m => hit.start >= m.index && hit.end <= m.index + m[0].length)) continue
    if (result.some(existing => existing.start < hit.end && hit.start < existing.end)) continue
    if (priority(hit) === 4 && (/(?:[A-Za-z]|第\s*)$/.test(text.slice(0, hit.start)) ||
      /[A-Za-z]/.test(text[hit.end] ?? ''))) continue
    // Keep the visual highlighter sparse without disabling source inspection
    // on the third amount or a repeated date in the same sentence.
    const value = text.slice(hit.start, hit.end)
    const count = counts.get(hit.kind) ?? 0
    if (emphasized.size < 3 && !emphasized.has(value) && count < (hit.kind === 'number' ? 2 : 1)) {
      result.push(hit)
      emphasized.add(value)
      counts.set(hit.kind, count + 1)
    } else if (interactive && hit.kind !== 'topic') {
      result.push({ ...hit, kind: 'detail' })
    }
  }
  return result.sort((a, b) => a.start - b.start)
}
