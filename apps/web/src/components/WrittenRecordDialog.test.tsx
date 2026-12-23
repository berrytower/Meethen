import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, within } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import i18n from '../i18n'
import { fileSource } from './writtenFiles'
import type { WrittenRecordInput } from './writtenRecord'
import { WrittenRecordDialog } from './WrittenRecordDialog'
import { defaultPreferences } from '../preferences'

beforeEach(async () => {
  await i18n.changeLanguage('en')
  Object.defineProperty(HTMLDialogElement.prototype, 'showModal', { configurable: true, value(this: HTMLDialogElement) { this.open = true } })
  Object.defineProperty(HTMLDialogElement.prototype, 'close', { configurable: true, value(this: HTMLDialogElement) { this.open = false } })
})
afterEach(() => vi.unstubAllGlobals())

function Location() {
  const { pathname, search } = useLocation()
  return <output aria-label="Destination">{pathname}{search}</output>
}
function start(initialFiles?: File[]) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(<QueryClientProvider client={client}><MemoryRouter initialEntries={['/import']}><Routes>
    <Route path="/import" element={<WrittenRecordDialog initialFiles={initialFiles} onClose={() => {}}/>}/><Route path="*" element={<Location/>}/>
  </Routes></MemoryRouter></QueryClientProvider>)
  return screen.getByLabelText('Read a text file')
}
function makeFile(name: string, content: string) {
  const file = new File([content], name)
  Object.defineProperty(file, 'arrayBuffer', { value: async () => new TextEncoder().encode(content).buffer })
  return file
}
const folder = 'https://github.com/owner/repo/tree/feature/ref/meeting%20notes?tab=readme#folder'
test('constructs source links from a folder and encodes each filename once', () => {
  expect(fileSource(folder, '會議 #10%?.md')).toBe('https://github.com/owner/repo/blob/feature/ref/meeting%20notes/%E6%9C%83%E8%AD%B0%20%2310%25%3F.md')
  expect(fileSource('https://example.org/notes/', 'a/b.md')).toBe('https://example.org/notes/a%2Fb.md')
  expect(fileSource('', 'x')).toBe('')
  expect(fileSource('javascript:alert(1)', 'x')).toBeNull()
  expect(fileSource('https://github.com/o/r/blob/main/doc.md', 'x')).toBeNull()
})
test('the drop zone file stays visible until another file is read and hand edits survive replacement', async () => {
  const picker = start([makeFile('notes.txt', 'First passage')])
  expect(await screen.findByText('notes.txt')).toBeVisible()
  expect(picker).not.toBeVisible()
  const change = screen.getByRole('button', { name: 'Change file', description: /notes\.txt/ })
  const open = vi.spyOn(picker, 'click')
  fireEvent.click(change)
  expect(open).toHaveBeenCalledOnce()
  fireEvent.change(screen.getByLabelText('Meeting name'), { target: { value: 'Keep my title' } })
  fireEvent.change(picker, { target: { files: [makeFile('update.txt', 'Second passage')] } })
  expect(await screen.findByText('update.txt')).toBeVisible()
  expect(screen.queryByText('notes.txt')).not.toBeInTheDocument()
  expect(screen.getByDisplayValue('Second passage')).toBeVisible()
  expect(screen.getByLabelText('Meeting name')).toHaveValue('Keep my title')
  expect(screen.getByRole('button', { name: 'Import record' })).toBeEnabled()
})

test('single file keeps original text editable and opens its transcript', async () => {
  const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ id: 'one', title: 'Edited', existing: false })))
  vi.stubGlobal('fetch', fetch)
  const picker = start()
  fireEvent.change(picker, { target: { files: [makeFile('2024-03-05.md', '# Minutes\n\nA quotation.')] } })
  expect(await screen.findByDisplayValue('Minutes')).toBeVisible()
  fireEvent.change(screen.getByLabelText('Meeting name'), { target: { value: 'Edited' } })
  fireEvent.click(screen.getByRole('button', { name: 'Import record' }))
  expect(await screen.findByLabelText('Destination')).toHaveTextContent('/meetings/one?tab=transcript')
  expect(JSON.parse(fetch.mock.calls[0][1].body)).toMatchObject({ title: 'Edited', meeting_date: '2024-03-05',
    passages: [{ text: '# Minutes' }, { text: 'A quotation.' }] })
})
test('shared provenance, per-file overrides and an isolated retry lead to the ordinary case editor', async () => {
  const sent: WrittenRecordInput[] = []
  let fail = true
  vi.stubGlobal('fetch', vi.fn(async (_: string, init: RequestInit) => {
    if (_.endsWith('/imports/preview')) return Response.json({ digest: init.body, existing: null })
    const row: WrittenRecordInput = JSON.parse(init.body as string)
    sent.push(row)
    if (row.title === 'Second' && fail) {
      fail = false
      return new Response(JSON.stringify({ detail: 'Connection lost.' }), { status: 503 })
    }
    return new Response(JSON.stringify({ id: row.title.toLowerCase(), title: row.title, existing: row.title === 'Third' }))
  }))
  const picker = start()
  expect(picker).toHaveAttribute('multiple')
  fireEvent.change(picker, { target: { files: [
    makeFile('2024-03-05 #1.md', '# First\n\nSource text.'), makeFile('draft.md', '# Draft\n\nSecond source.'),
    makeFile('third.md', '# Third\n\nLast source.'),
  ] } })
  const second = within(await screen.findByRole('group', { name: 'draft.md' }))
  fireEvent.change(screen.getByLabelText('Shared source folder URL (optional)'), { target: { value: folder } })
  const license = 'Copyright 2024, Authors\n\nTerms and conditions.\nFull warranty disclaimer.'
  fireEvent.change(screen.getByLabelText('Credit and license'), { target: { value: license } })
  fireEvent.change(second.getByLabelText('Meeting name'), { target: { value: 'Second' } })
  fireEvent.change(second.getByLabelText('Meeting date'), { target: { value: '2024-05-28' } })
  fireEvent.change(second.getByLabelText('Source URL'), { target: { value: 'https://example.org/elsewhere' } })
  fireEvent.click(screen.getByRole('button', { name: 'Import 3 records and create a case' }))
  const retry = await screen.findByRole('button', { name: 'Retry 1 remaining' })
  expect(screen.getByText('Import failed. Your text is still here.')).toBeVisible()
  expect(screen.queryByText('Connection lost.')).not.toBeInTheDocument()
  expect(screen.getByText('Already in your archive · Third')).toBeVisible()
  expect(sent.map(row => row.title)).toEqual(['First', 'Second', 'Third'])
  expect(sent.every(row => row.attribution === license)).toBe(true)
  expect(sent[0]).toMatchObject({ meeting_date: '2024-03-05', source_url: fileSource(folder, '2024-03-05 #1.md') })
  expect(sent[0].passages[1].source_url).toBe(fileSource(folder, '2024-03-05 #1.md') + '?plain=1#L3')
  expect(sent[1]).toMatchObject({ source_url: 'https://example.org/elsewhere', meeting_date: '2024-05-28' })
  fireEvent.click(retry)
  expect(await screen.findByLabelText('Destination')).toHaveTextContent('/cases/new?meetings=first%2Csecond%2Cthird')
  expect(sent[3]).toEqual(sent[1])
  expect(sent).toHaveLength(4)
})
test('repairs an unreadable row without losing a completed import and deduplicates repeated IDs', async () => {
  const sent: string[] = []
  vi.stubGlobal('fetch', vi.fn(async (_: string, init: RequestInit) => {
    if (_.endsWith('/imports/preview')) return Response.json({ digest: init.body, existing: null })
    sent.push(JSON.parse(init.body as string).title)
    return new Response(JSON.stringify({ id: 'same', existing: sent.length > 1 }))
  }))
  const picker = start()
  fireEvent.change(picker, { target: { files: [makeFile('unreadable.zip', 'bad'), makeFile('good.md', '# Good')] } })
  await screen.findByRole('group', { name: 'good.md' })
  fireEvent.click(screen.getByRole('button', { name: 'Import 2 records and create a case' }))
  await screen.findByRole('button', { name: 'Retry 1 remaining' })
  fireEvent.change(screen.getByLabelText('Replace this file'), { target: { files: [makeFile('duplicate.md', '# Good')] } })
  await screen.findByRole('group', { name: 'duplicate.md' })
  fireEvent.click(screen.getByRole('button', { name: 'Retry 1 remaining' }))
  expect(await screen.findByLabelText('Destination')).toHaveTextContent('/cases/new?meetings=same')
  expect(sent).toEqual(['Good', 'Good'])
})

test('previews mixed types, corrects one row, reuses duplicates and reviews only new transcripts and paired captions', async () => {
  const marker = document.createElement('meta')
  marker.name = 'meethen-preferences'
  document.head.append(marker)
  const subscription=document.createElement('meta')
  subscription.name='meethen-drafts'
  subscription.content='subscription'
  document.head.append(subscription)
  const sent: { title: string; automatic: boolean; listen: boolean }[] = []
  const pair = makeFile('team.wav', 'synthetic recording')
  let attached: File | null = null
  vi.stubGlobal('fetch', vi.fn(async (path: string, init: RequestInit) => {
    if(path.endsWith('/system/chatgpt'))return Response.json({status:'connected',account_id:'demo'})
    if(path.endsWith('/system/chatgpt/models'))return Response.json([{id:'gpt-6.3-astra',name:'Astra',is_default:true}])
    if (path.endsWith('/workspace/preferences')) return Response.json({...defaultPreferences,llm:'local:voice'})
    if (path.endsWith('/workspace/models')) return Response.json([{id:'local:voice',provider:'Local',source:'compatible',kind:'llm',name:'Voice',host:'localhost',available:true,remote:false,generation:'gen',capabilities:['audio_review']}])
    if (path.endsWith('/imports/digest')) return Response.json('b'.repeat(64))
    if (path.endsWith('/imports/preview')) {
      const { title } = JSON.parse(init.body as string)
      return Response.json({ digest: title, existing: title === 'known' ? { title, id: 'known', existing: true } : null })
    }
    const headers = new Headers(init.headers)
    const options = JSON.parse(decodeURIComponent(headers.get('X-Meethen-Process') || '{}'))
    const body = init.body
    if (body instanceof FormData) attached = body.get('media') as File
    const title = body instanceof FormData ? body.get('title') : JSON.parse(body as string).title
    sent.push({ title, automatic: options.automatic, listen: options.listen })
    return Response.json({ id: title, title, existing: false })
  }))
  try {
    fireEvent.change(start(), { target: { files: [
      makeFile('talk.txt', '甲：可以嗎？\n乙：可以。'), makeFile('notes.md', '決議：不發布。'),
      makeFile('known.txt', 'Speaker 1: Yes.'), makeFile('talk.txt', '甲：可以嗎？\n乙：可以。'),
      makeFile('unknown.txt', 'unsure'), makeFile('team.srt', '1\n00:00:00,000 --> 00:00:01,000\nHello'), pair,
    ] } })
    await screen.findByText(/Duplicates 2 · AI review and notes planned for 0/)
    expect(screen.getByText('Duplicate in this batch')).toBeVisible()
    expect(screen.getByText('Already in your archive')).toBeVisible()
    fireEvent.change(screen.getByLabelText('After import'),{target:{value:'both'}})
    fireEvent.click(await screen.findByLabelText(/Review audio if needed/))
    expect(screen.getByText(/Duplicates 2 · AI review and notes planned for 2/)).toBeVisible()
    fireEvent.change(within(screen.getByRole('group', { name: 'unknown.txt' })).getByLabelText('Source type'), { target: { value: 'transcript' } })
    await screen.findByText(/Duplicates 2 · AI review and notes planned for 3/)
    fireEvent.click(screen.getByRole('button', { name: 'Import 6 records and create a case' }))
    expect(await screen.findByLabelText('Destination')).toHaveTextContent('/cases/new?meetings=talk%2Cnotes%2Cknown%2Cunknown%2Cteam')
    expect(attached).toBe(pair)
    expect(sent).toEqual([
      { title: 'talk', automatic: true, listen: false }, { title: 'notes', automatic: false, listen: false },
      { title: 'unknown', automatic: true, listen: false }, { title: 'team', automatic: true, listen: true },
    ])
  } finally { marker.remove(); subscription.remove() }
})
