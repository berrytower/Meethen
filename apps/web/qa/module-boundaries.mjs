// Keep dependencies on feature internals explicit, including type and lazy imports.
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { posix } from 'node:path'
import { strict as assert } from 'node:assert'
import ts from 'typescript'

const root = new URL('../src/', import.meta.url)
const allowed = new URL('./module-edges.json', import.meta.url)
const features = new Set(['pages'])
const layer = name => name.includes('/') ? name.split('/')[0] : 'shared'

// Public entry points can be composed freely. Imports of another feature's
// internals need review even when both files live in components/.
const areas = {
  people: { entry: ['PeopleDialog','useVoiceHints'], internal: [] },
  reading: {
    entry: ['ContinueReading', 'ResumeMeetingLink', 'ReadingLayer', 'PassageControl', 'TranscriptProgress', 'TranscriptPager'],
    internal: ['meetingReading', 'useReadingPlace', 'useReadingPosition', 'useTranscriptPage'],
  },
  minutes: {
    entry: ['MeetingOrganize', 'MeetingExport', 'MinutesClients'],
    internal: ['MinutesRange', 'MinutesReview', 'ParagraphEditor', 'ReadingOutline', 'LiveMinutes',
      'meetingMinutes', 'minutesJobs', 'minutesReading', 'MeetingAssistant', 'AssistantActivity', 'assistantRequest', 'useAssistantTask'],
  },
  editing: {
    entry: ['RevisionDiff', 'RevisionCompare', 'RevisionChanges'],
    internal: ['minutesRevisions', 'useRevisionHistory', 'revisionText'],
  },
  comparison: {
    entry: ['LocalReview', 'PreviousEvidence'],
    internal: ['LocalReviewAI', 'LocalReviewItems', 'LocalReviewScope',
      'localReviewApi', 'ReviewRelations', 'sourcePassages', 'comparisonRequest'],
  },
  drafting: {
    entry: ['DraftAssistant', 'DraftModelPicker', 'ThinkingControl', 'AiMarkdown', 'ConversationUpdates', 'livePreview', 'useConversation', 'TranscriptReview', 'Processing','Proofreading','AudioOption', 'useImportProcessing'],
    internal: ['ModelPicker', 'ProcessingReview', 'ReviewProgress','DraftConsent', 'DraftQuotes', 'useDraftModel', 'useDraftRequest', 'draftRequest', 'conversationMemory', 'useProcessingTargets'],
  },
  reminders: { entry: ['PrivateReminders', 'reminders'], internal: [] },
  speech: {
    entry: ['SpeechPanel', 'MeetingIntake', 'useBatchSpeech'],
    internal: ['speechClient', 'RecordingDialog', 'RecordingSetup', 'SpeechRestart'],
  },
  intake: {
    entry: ['WorkspaceIntake', 'WrittenRecordDialog', 'useBatchPreview'],
    internal: ['WrittenBatchForm', 'batchFiles'],
  },
}
const owner = new Map()
for (const [area, { entry, internal }] of Object.entries(areas)) {
  for (const name of [...entry, ...internal]) {
    const key = 'components/' + name
    assert(!owner.has(key), 'Duplicate feature owner: ' + key)
    owner.set(key, { area, internal: internal.includes(name) })
  }
}
const moduleName = name => name.replace(/\.(tsx?|jsx?)$/, '')
function needsReview(name, path) {
  const from = layer(name), to = layer(path)
  const target = owner.get(path)
  if (target?.internal && target.area !== owner.get(moduleName(name))?.area) return true
  return from !== to && (features.has(to) || from === 'locales' || (from === 'shared' && to === 'components'))
}

function typeOnly(node) {
  if (ts.isImportTypeNode(node) || node.isTypeOnly || node.importClause?.isTypeOnly) return true
  const bindings = node.importClause?.namedBindings ?? node.exportClause
  return !node.importClause?.name && bindings?.elements?.length > 0 && bindings.elements.every(e => e.isTypeOnly)
}

function specifier(node) {
  if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return node.moduleSpecifier
  if (ts.isImportTypeNode(node)) return node.argument.literal
  if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
    return node.moduleReference.expression
  }
  if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
    (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) return node.arguments[0]
}

function edges(name, source) {
  const runtime = new Set(), review = new Set()
  const file = ts.createSourceFile(name, source, ts.ScriptTarget.Latest, true)
  function visit(node) {
    const spec = specifier(node)
    if (spec && ts.isStringLiteralLike(spec) && spec.text.startsWith('.')) {
      const path = moduleName(posix.join(posix.dirname(name), spec.text))
      if (needsReview(name, path)) review.add(path)
      if (!typeOnly(node)) runtime.add(path)
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
  // A type-only exception must not silently become a runtime dependency.
  const labels = [...review].map(path => name + ' -> ' + path + (runtime.has(path) ? '' : ' [type]'))
  return { review: labels, runtime }
}

function checkCycles(graph) {
  const checked = new Set(), visiting = new Set()
  function visit(name) {
    if (checked.has(name)) return
    if (visiting.has(name)) {
      const path = [...visiting]
      throw new Error('Circular dependency: ' + [...path.slice(path.indexOf(name)), name].join(' -> '))
    }
    visiting.add(name)
    for (const target of graph.get(name)) {
      if (graph.has(target)) visit(target)
      else {
        const index = posix.join(target, 'index')
        if (graph.has(index)) visit(index)
      }
    }
    visiting.delete(name)
    checked.add(name)
  }
  for (const name of graph.keys()) visit(name)
}

assert.deepEqual(edges('components/Text.tsx', "import type { A } from '../pages/internal'; export * from '../pages/private'; import('../pages/Admin')").review, [
  'components/Text.tsx -> pages/internal [type]', 'components/Text.tsx -> pages/private', 'components/Text.tsx -> pages/Admin',
])
assert.deepEqual(edges('pages/Review.tsx', "import './local'; import '../types'").review, [])
const sample = edges('components/MinutesReview.tsx', `
  import { type Excerpt } from './sourcePassages'
  export type { ReviewItem } from './localReviewApi'
  import { read, type Content } from './meetingMinutes'
  import('./RecordingDialog.tsx')
  import('./LocalReview')
`)
assert.deepEqual(sample.review, [
  'components/MinutesReview.tsx -> components/sourcePassages [type]',
  'components/MinutesReview.tsx -> components/localReviewApi [type]',
  'components/MinutesReview.tsx -> components/RecordingDialog',
])
assert.deepEqual([...sample.runtime], ['components/meetingMinutes', 'components/RecordingDialog', 'components/LocalReview'])
assert.deepEqual(edges('components/MinutesReview.tsx', `
  import type { Excerpt } from './sourcePassages'
  import { excerpts } from './sourcePassages'
`).review, ['components/MinutesReview.tsx -> components/sourcePassages'])
const cycle = new Map([
  ['a', edges('a.ts', "export * from './b'").runtime],
  ['b/index', edges('b/index.ts', "import type { A } from '../a'").runtime],
])
checkCycles(cycle)
cycle.set('b/index', edges('b/index.ts', "import('../a.js')").runtime)
assert.throws(() => checkCycles(cycle), /a -> b\/index -> a/)
cycle.set('a', edges('a.ts', "import './b/'").runtime)
assert.throws(() => checkCycles(cycle), /a -> b\/index -> a/)
for (const path of ['.', './']) {
  const self = edges('index.ts', "import '" + path + "'").runtime
  assert.throws(() => checkCycles(new Map([['index', self]])), /index -> index/)
}

const graph = new Map()
const current = readdirSync(root, { recursive: true })
  .map(name => name.replaceAll('\\', '/'))
  .filter(name => /\.tsx?$/.test(name) && !/(\.(test|spec|d)\.|^test\/)/.test(name))
  .flatMap(name => {
    const { review, runtime } = edges(name, readFileSync(new URL(name, root), 'utf8'))
    graph.set(moduleName(name), runtime)
    return review
  })
  .sort()
checkCycles(graph)
for (const name of owner.keys()) assert(graph.has(name), 'Remove or rename stale feature owner: ' + name)
if (process.argv.includes('--write')) {
  writeFileSync(allowed, JSON.stringify(current, null, 2) + '\n')
} else {
  const expected = JSON.parse(readFileSync(allowed, 'utf8'))
  for (const entry of current.filter(edge => !expected.includes(edge))) {
    console.error('Review new cross-feature dependency:', entry)
    process.exitCode = 1
  }
  for (const entry of expected.filter(edge => !current.includes(edge))) {
    console.error('Remove obsolete exception:', entry)
    process.exitCode = 1
  }
}
console.log('Reviewed feature imports:', current.length)
