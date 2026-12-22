import { canSave, groups, headings, validText, type MinutesContent, type MinutesItem, type MinutesScope, type SavedMinutes } from './meetingMinutes'
import { patch, type Target } from './minutesReading'
import type { Language } from './draftRequest'

export type RevisionSnapshot = { draft: MinutesContent; omitted: Set<MinutesItem> }
export type LocalChange = Target & { original: MinutesItem; current: MinutesItem; removed: boolean }
export type RevisionSeed = { current: RevisionSnapshot; retained: LocalChange[]; assistant?: boolean }
type Field = keyof MinutesContent
const fields = ['summary', ...groups] as const
const items = (content: MinutesContent, field: Field) => field === 'summary' ? [content.summary] : content[field]
const sameCitations = (a: MinutesItem, b: MinutesItem) =>
  a.citations.length === b.citations.length && a.citations.every((id, i) => id === b.citations[i])
const sameItem = (a: MinutesItem, b: MinutesItem) => a.text === b.text && sameCitations(a, b)

export function targetLabel({ field, index }: Target, language: Language) {
  return headings[language][field] + (field === 'summary' ? '' : ' ' + (index + 1))
}

// A reorder or merge changes the meaning of the row indices. These edits
// have document-level undo and cannot be individually replayed on a newer revision.
export function changedStructure(base: MinutesContent, draft: MinutesContent) {
  return fields.some(field => {
    const rows = items(base, field)
    const next = items(draft, field)
    return rows.length !== next.length || rows.some((item, index) => !sameCitations(item, next[index]))
  })
}

export function localChanges(base: MinutesContent, { draft, omitted }: RevisionSnapshot) {
  const changes: LocalChange[] = []
  for (const field of fields) {
    const currentItems = items(draft, field)
    items(base, field).forEach((original, index) => {
      const current = currentItems[index] ?? original
      const removed = !currentItems[index] || omitted.has(current)
      if (removed || !sameCitations(original, current) || current.text.trim() !== original.text.trim())
        changes.push({ field, index, original, current, removed })
    })
  }
  return changes
}

export function restoreChange(snapshot: RevisionSnapshot, change: LocalChange): RevisionSnapshot {
  const omitted = new Set(snapshot.omitted)
  omitted.delete(change.current)
  return { draft: patch(snapshot.draft, { ...change, text: change.original.text }), omitted }
}

type ComparisonRow = {
  field: Field
  before?: MinutesItem
  after?: MinutesItem
  kind: 'added' | 'removed' | 'changed' | 'same'
}

function unique(list: MinutesItem[], target: MinutesItem, same: typeof sameItem) {
  const index = list.findIndex(item => same(item, target))
  return index >= 0 && list.every((item, i) => i === index || !same(item, target)) ? index : undefined
}

export function compareRows(before: MinutesContent, after: MinutesContent, positional = false): ComparisonRow[] {
  const rows: ComparisonRow[] = []
  for (const field of fields) {
    const left = items(before, field), right = items(after, field)
    if (positional) {
      for (let i = 0; i < Math.max(left.length, right.length); i++) {
        rows.push({ field, before:left[i], after:right[i], kind: !left[i] ? 'added' : !right[i] ? 'removed'
          : sameItem(left[i], right[i]) ? 'same' : 'changed' })
      }
      continue
    }
    const pairs = new Map<number, number>()
    const taken = new Set<number>()
    // Summary is a single named field. Lists have no stable paragraph IDs. Match
    // identical rows first, then only unambiguous wording or citation sets.
    if (field === 'summary') { pairs.set(0, 0); taken.add(0) }
    const byText = (a: MinutesItem, b: MinutesItem) => a.text === b.text
    for (const same of [sameItem, byText, sameCitations]) {
      left.forEach((item, i) => {
        if (pairs.has(i)) return
        if (same !== sameItem && unique(left, item, same) === undefined) return
        const j = same === sameItem
          ? right.findIndex((other, k) => !taken.has(k) && same(item, other))
          : unique(right, item, same)
        if (j === undefined || j === -1 || taken.has(j)) return
        pairs.set(i, j)
        taken.add(j)
      })
    }
    left.forEach((item, i) => {
      const j = pairs.get(i)
      if (j === undefined) rows.push({ field, before: item, kind: 'removed' })
      else rows.push({ field, before: item, after: right[j], kind: sameItem(item, right[j]) ? 'same' : 'changed' })
    })
    right.forEach((item, i) => { if (!taken.has(i)) rows.push({ field, after: item, kind: 'added' }) })
  }
  return rows
}

function sameSources(base: MinutesScope, remote: SavedMinutes) {
  return !remote.stale && remote.revision > base.revision &&
    base.first === remote.first && base.last === remote.last && base.total === remote.total &&
    base.sources.length === base.last - base.first + 1 && base.sources.length === remote.sources.length &&
    base.sources.every(({ id, number, text }, i) => {
      const source = remote.sources[i]
      return number === base.first + i && id === source.id && number === source.number && text === source.text
    })
}

export function prepareRebase(base: MinutesScope, content: MinutesContent, local: RevisionSnapshot, remote: SavedMinutes) {
  const changes = localChanges(content, local)
  const compatible = !changedStructure(content, local.draft) && sameSources(base, remote) && canSave(remote.content, remote.sources)
  // Human-readable pairings are insufficient for writing. Require a unique,
  // unchanged original in the same section on both sides, including references.
  const targets = changes.map(({ field, index, original, current, removed }): Target | undefined => {
    if (!compatible || !sameCitations(original, current) || (!removed && !validText(current.text))) return
    if (unique(items(content, field), original, sameItem) !== index) return
    const position = unique(items(remote.content, field), original, sameItem)
    return position === undefined ? undefined : { field, index: position }
  })
  function select(checked: ReadonlySet<number>): RevisionSeed {
    let draft = remote.content
    const omitted = new Set<MinutesItem>()
    const retained: LocalChange[] = []
    changes.forEach((change, i) => {
      const target = targets[i]
      if (!target || !checked.has(i)) { retained.push(change); return }
      // Removal is reversible until save. Preserve any text edited before
      // removal so restoring on top of the newer revision recovers that text.
      if (change.current.text !== change.original.text)
        draft = patch(draft, { ...target, text: change.current.text })
      if (change.removed) omitted.add(items(draft, target.field)[target.index])
    })
    return { current: { draft, omitted }, retained }
  }
  return { changes, targets, select, compatible }
}
