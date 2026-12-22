import { expect, test } from 'vitest'
import { compareRows, localChanges, prepareRebase, type RevisionSnapshot } from './minutesRevisions'
import type { MinutesContent, SavedMinutes } from './meetingMinutes'
import { patch } from './minutesReading'

const item = (text: string, ref: string) => ({ text, citations: [ref] })
const a = item('先看甲', 'a'), b = item('先看乙', 'b'), c = item('最後是丙', 'c')
const content: MinutesContent = {
  summary: item('摘要相同', 'a'), highlights: [], decisions: [], questions: [], actions: [a, b, c],
}
const base: SavedMinutes = {
  content, edited: false, stale: false, revision: 2, first: 1, last: 3, total: 3,
  sources: [a, b, c].map(({ text, citations }, i) => ({ text, number: i + 1, id: citations[0] })),
}
const latest = { ...base, revision: 3 }
const local: RevisionSnapshot = {
  draft: patch(content, { field: 'actions', index: 1, text: '本地乙' }), omitted: new Set([a]),
}

test('pair by wording and citations, never zip positions when a paragraph disappears', () => {
  const pairs = compareRows(content, { ...content, actions: [item('插入丁', 'd'), item('改過的丙', 'c'), item('先看乙', 'x')] })
  expect(pairs.filter(row => row.field === 'actions').map(row => [
    row.before?.text, row.after?.text, row.kind,
  ])).toEqual(expect.arrayContaining([
    ['先看甲', undefined, 'removed'], ['先看乙', '先看乙', 'changed'],
    ['最後是丙', '改過的丙', 'changed'], [undefined, '插入丁', 'added'],
  ]))
  const unrelated = compareRows({ ...content, actions: [a, item('也在甲', 'a')] },
    { ...content, actions: [item('另一句', 'a')] })
  expect(unrelated.some(row => row.kind === 'changed')).toBe(false)
})

test('selected omissions and patches apply to the matched position, preserving remote wording and references', () => {
  const remote = { ...latest, content: { ...content, actions: [b, item('新版丙', 'c'), a] } }
  const changes = localChanges(content, local)
  const merge = prepareRebase(base, content, local, remote)
  expect(merge.targets.map(t => t?.index)).toEqual([2, 0])
  const seed = merge.select(new Set([0, 1]))
  expect(seed.current.draft.actions[0]).toEqual(item('本地乙', 'b'))
  expect(seed.current.draft.actions[1]).toEqual(item('新版丙', 'c'))
  expect(seed.current.omitted.has(seed.current.draft.actions[2])).toBe(true)
  expect(merge.select(new Set([0])).retained).toEqual([changes[1]])
  expect(remote.content.actions[0]).toBe(b)
})

test('reapplying a removal keeps the preceding edit available for restoration', () => {
  const remote = { ...latest, content: { ...content, actions: [b, c, a] } }
  const draft = patch(content, { field: 'actions', index: 0, text: '先改再刪' })
  const snapshot = { draft, omitted: new Set([draft.actions[0]]) }
  const seed = prepareRebase(base, content, snapshot, remote).select(new Set([0]))
  const changed = seed.current.draft.actions[2]
  expect(changed).toEqual(item('先改再刪', 'a'))
  expect(seed.current.omitted.has(changed)).toBe(true)
  expect(remote.content.actions[2]).toBe(a)
})

test('reapplying is blocked for stale or mismatched sources, ambiguous repeated targets and invalid text', () => {
  for (const remote of [
    { ...latest, stale: true }, { ...latest, total: 4 }, { ...latest, first: 2 },
    { ...latest, sources: latest.sources.map(s => ({ ...s, text: s.text + '改' })) },
    { ...latest, sources: latest.sources.slice(1) }, base,
  ]) {
    const merge = prepareRebase(base, content, local, remote)
    expect(merge.targets).toEqual([undefined, undefined])
    expect(merge.select(new Set([0, 1])).current.draft).toBe(remote.content)
  }
  const duplicate = { ...content, actions: [a, b, b] }
  expect(prepareRebase(base, content, local, { ...latest, content: duplicate }).targets[1]).toBeUndefined()
  const unsafe = { draft: { ...local.draft, actions: [a, item('本地乙', 'a'), c] }, omitted: local.omitted }
  expect(prepareRebase(base, content, unsafe, latest).targets[1]).toBeUndefined()
  const empty = { ...local, draft: patch(content, { field: 'actions', index: 1, text: '  ' }) }
  expect(prepareRebase(base, content, empty, latest).targets[1]).toBeUndefined()
})
