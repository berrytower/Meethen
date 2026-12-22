type Piece = { before: string; after: string }

const graphemes = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null
function tokens(text: string) {
  // Keep words, measured values and emoji intact. Han characters can change within a word.
  const result: string[] = []
  for (const token of text.matchAll(/\p{N}+(?:[.,:/-]\p{N}+)*|[\p{Script=Latin}\p{M}]+(?:['’][\p{Script=Latin}\p{M}]+)*|[^\p{N}\p{Script=Latin}]+/gu)) {
    const value = token[0]
    if (/^[\p{N}\p{Script=Latin}]/u.test(value)) result.push(value)
    else result.push(...(graphemes ? Array.from(graphemes.segment(value), s => s.segment) : Array.from(value)))
  }
  return result
}

export function changesInText(before: string, after: string): Piece[] {
  // Invalid pasted text can be much longer than a saved paragraph. Never allocate a
  // quadratic table for it. The full text remains visible for manual correction.
  if (!before || !after || before === after || before.length > 2400 || after.length > 2400)
    return [{ before, after }]
  const a = tokens(before), b = tokens(after)
  if (a.length > 1200 || b.length > 1200) return [{ before, after }]
  const row = b.length + 1
  const lengths = new Uint16Array((a.length + 1) * row)
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      const pos = i * row + j
      lengths[pos] = a[i] === b[j] ? lengths[pos + row + 1] + 1
        : Math.max(lengths[pos + row], lengths[pos + 1])
    }
  }
  const parts: Piece[] = []
  let i = 0, j = 0
  while (i < a.length || j < b.length) {
    const same = a[i] === b[j]
    const last = parts.at(-1)
    if (!last || same !== (last.before === last.after)) parts.push({ before: '', after: '' })
    const part = parts[parts.length - 1]
    if (same) {
      part.before += a[i++]
      part.after += b[j++]
    } else if (j >= b.length || (i < a.length && lengths[(i + 1) * row + j] >= lengths[i * row + j + 1]))
      part.before += a[i++]
    else part.after += b[j++]
  }
  return parts
}

const sensitive = {
  number: /[+-]?\p{N}+(?:[.,:/-]\p{N}+)*(?:\s*(?:%|％|元|萬|万|億|亿|人|次|件|天|小時|小时|分鐘|分钟|美元|USD|[門门]?店|間|家))?|[零〇一二兩两三四五六七八九十百千萬万億亿]+(?=[門门]?店|[間间位種种人家個个件日號号年月元天次])/giu,
  date: /(?:\p{N}{2,4}\s*年\s*)?\p{N}{1,2}\s*月(?:\s*\p{N}{1,2}\s*[日號号]?)?|\p{N}{1,4}[-/]\p{N}{1,2}(?:[-/]\p{N}{1,4})?|(?:上|本|這|这|下|下下)?(?:星期|週|周|禮拜|礼拜)[一二三四五六日天]?|[昨今明後后][天日]|[上本下這这][月季年]|\b(?:today|tomorrow|yesterday|(?:next|this|last)\s+(?:week|month|year)|(?:mon|tues|wednes|thurs|fri|satur|sun)day|january|february|march|april|may(?=\s+\d)|june|july|august|september|october|november|december)\b/giu,
  negation: /尚未|未曾|未(?![來来])|不|無|无|沒|没|否|禁止|取消|撤銷|撤销|撤回|拒絕|拒绝|\b(?:not|never|no|none|without|cannot|[\w]+n['’]t)\b/gi,
  commitment: /承諾|承诺|同意|保證|保证|核准|批准|(?:已|尚未|未)?(?:確定|确定|確認|确认|定案|決議|决议|決定|决定)|必須|必须|務必|务必|負責|负责|將會?|将会?|預計|预计|暫定|暂定|可能|建議|建议|考慮|考虑|預估|预估|仍待|\b(?:will|must|shall|might|may|should|confirm(?:ed)?|approved?|commit(?:ted)?|promised?|agreed?|pending|proposed?|tentative)\b/gi,
}
export function sensitiveChanges(before: string, after: string) {
  if (before === after) return []
  return (Object.keys(sensitive) as (keyof typeof sensitive)[]).filter(key => {
    // “不” can move to a different clause without changing the list of
    // negations. Compare its immediate predicate as well as the marker.
    const values = (text: string) => [...text.matchAll(sensitive[key])].map(hit => {
      if (key !== 'negation') return hit[0]
      const predicate = text.slice(hit.index + hit[0].length).trimStart().match(/^(?:[a-z]+|[\p{Script=Han}]{1,2})/iu)
      return hit[0] + (predicate?.[0] ?? '')
    }).join('\n')
    const prior = values(before)
    if (prior !== values(after)) return true
    // Identical predicates may apply to different people or stores. Catch
    // a deleted and reinserted marker even when its wording stays the same.
    return key === 'negation' && !!prior && changesInText(before, after).some(part =>
      part.before !== part.after && (!!part.before.match(sensitive.negation) || !!part.after.match(sensitive.negation)))
  })
}
