import { copyKey } from '../languages'
import { useImportProcessing } from './useImportProcessing'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { Paperclip, Plus, X } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { ApiError, request } from '../api'
import { recordLinksCopy } from '../locales/recordLinks'
import { exceedsWrittenLimit, readWrittenFile, writtenKind, writtenPassages, type ImportedRecord } from './writtenFiles'
import { prepareRow, type BatchRow } from './batchFiles'
import { meetingFileTypes } from './meetingFiles'
import { useBatchPreview } from './useBatchPreview'
import { WrittenBatchForm } from './WrittenBatchForm'
import { markdownDetails } from './writtenMarkdown'
import { readWrittenTurns } from './writtenTurns'
import type { WrittenRecordInput } from './writtenRecord'
import './workspace-intake.css'

const copy = {
  zh: {
    paste: '貼上紀錄', hint: '貼上聊天或會議紀錄，每位講者可另起一行，例如「採購：能全店上線嗎？」',
    files: '選取檔案', replace: '替換檔案', remove: '取消選取', conversation: '聊天紀錄',
    keep: '文字存入本機會議庫，可從會議紀錄刪除。',
    rename: '同名且內容不同的檔案會分開保留。可先改名，方便辨認。',
    add: '加入並查找', retry: '只重試失敗項目', retryFile: '重試這份',
    limit: '每批最多 80 份檔案，可分批加入同一案件夾。', ready: (n: number) => '本次加入 ' + n + ' 份可查紀錄',
    failed: (n: number) => n + ' 份加入失敗，可重試或替換檔案。',
  },
  cn: {
    paste: '粘贴记录', hint: '粘贴聊天或会议记录，每位发言人可另起一行，例如「采购：能全店上线吗？」',
    files: '选取文件', replace: '替换文件', remove: '取消选取', conversation: '聊天记录',
    keep: '文字存入本地会议库，可从会议记录删除。',
    rename: '同名且内容不同的文件会分开保留。可先改名，方便辨认。',
    add: '加入并查找', retry: '只重试失败项目', retryFile: '重试这份',
    limit: '每批最多 80 份文件，可分批加入同一案件夹。', ready: (n: number) => '本次加入 ' + n + ' 份可查记录',
    failed: (n: number) => n + ' 份加入失败，可重试或替换文件。',
  },
  en: {
    paste: 'Paste a conversation', hint: 'Paste a chat or meeting record. Start each turn on a new line, e.g. “Sam: All stores?”',
    files: 'Choose files', replace: 'Replace file', remove: 'Remove', conversation: 'Conversation',
    keep: 'Text is saved in the local archive. You can delete it from Meetings.',
    rename: 'Files with the same name and different contents are kept separately. Rename them to tell them apart.',
    add: 'Add to search', retry: 'Retry failed', retryFile: 'Retry file',
    limit: 'Choose up to 80 files per batch. You can add more batches to the same folder.', ready: (n: number) => 'Last import · ' + n + ' ready to search',
    failed: (n: number) => n + ' failed. Retry or replace the affected files.',
  },
}

type Draft = BatchRow & {
  slot: string
  kind: WrittenRecordInput['kind']
  revisionOf?: string
  error?: string
  retry?: boolean
}

async function prepare(file: File, slot: string): Promise<Draft> {
  const row = await prepareRow(file)
  const invalid = row.readError || row.kind === 'captions' || row.kind === 'recording'
  return { ...row, slot, kind: row.kind === 'transcript' ? row.kind : 'minutes', error: invalid ? 'written.fileError' : undefined }
}

async function save(headers: Record<string, string>, input: WrittenRecordInput & { revision_of?: string }) {
  return request<ImportedRecord>('/written-records', {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(input),
  })
}

type IntakeProps = {
  onImported: (records: { id: string; title: string }[]) => void
  onComplete?: () => void
  collapsed?: boolean
  recordCount: number
  catalog?: { id: string; title: string; created_at: string }[]
}

export function WorkspaceIntake({ onImported, onComplete, collapsed, recordCount, catalog = [] }: IntakeProps) {
  const { t, i18n } = useTranslation()
  const c = copy[copyKey()]
  const links = recordLinksCopy[copyKey()]
  const cache = useQueryClient()
  const [body, setBody] = useState('')
  const [title, setTitle] = useState('')
  const [pasteError, setPasteError] = useState('')
  const [pasteRevision, setPasteRevision] = useState('')
  const [manualKind, setManualKind] = useState<WrittenRecordInput['kind']>()
  const [batch, setBatch] = useState<File[]>()
  const [batchBusy, setBatchBusy] = useState(false)
  const slot = useRef(0)
  const [rows, setRows] = useState<Draft[]>([])
  const [saved, setSaved] = useState<ImportedRecord[]>([])
  const [progress, setProgress] = useState('')
  const [limit, setLimit] = useState(false)
  const failed = rows.filter(row => row.retry && row.error).length + Number(!!pasteError)
  const busy = useRef(false)
  const hasBody = !!body.trim()
  const metadata = useMemo(() => markdownDetails(body, ''), [body])
  const pasteKind = useMemo(() => manualKind ?? writtenKind(body), [body, manualKind])
  const preview = useBatchPreview(rows, '', '', !!progress || !!batch)
  const transcripts = rows.filter(row => row.kind === 'transcript').length + Number(hasBody && pasteKind === 'transcript')
  const candidates = transcripts - rows.filter(row => row.kind === 'transcript' && preview.duplicates.has(row)).length
  const processing = useImportProcessing(false, candidates > 0 && !batch)
  const readyFor = (row: Draft) => row.kind === 'minutes' || preview.duplicates.has(row) || processing.canStart
  const pasteTitle = useMemo(() => readWrittenTurns(body)?.title || metadata.title || c.conversation, [body, metadata.title, c.conversation])
  const sameName = rows.some((row, i) => rows.slice(0, i).some(other =>
    other.title.trim() === row.title.trim() || other.file.name === row.file.name))
  const retry = (!!rows.length || hasBody) && rows.every(row => row.retry) && (!hasBody || !!pasteError)

  // The first existing record replaces the empty intake. Never fold an unfinished import.
  const previousCount = useRef(recordCount)
  useEffect(() => {
    const firstRecord = previousCount.current === 0 && recordCount > 0
    previousCount.current = recordCount
    if (firstRecord && !batch && !collapsed && !busy.current && !body && !title && !rows.length && !limit && !pasteError) {
      onComplete?.()
    }
  }, [recordCount, collapsed, body, title, rows.length, limit, pasteError, onComplete, batch])

  async function choose(files: File[], replace?: number) {
    if (!files.length || busy.current) return
    const tooMany = replace === undefined && rows.length + files.length > 80
    setLimit(tooMany)
    if (tooMany) return
    if (replace === undefined && files.some(file => !/\.(txt|md|markdown)$/i.test(file.name))) {
      setBatch(files)
      return
    }
    busy.current = true
    setProgress(t('written.readingFile'))
    try {
      const next = [...rows]
      // Read one file at a time. Keep only the preview until the user confirms the import.
      for (const file of files) {
        const draft = await prepare(file, 'queue:' + ++slot.current)
        if (replace === undefined) next.push(draft)
        else next[replace] = { ...draft, retry: next[replace].retry }
      }
      setRows(next)
    } finally { busy.current = false; setProgress('') }
  }

  async function submit(onlyFile?: number) {
    if (busy.current || (!hasBody && !rows.length)) return
    if (onlyFile === undefined ? !processing.canStart : !readyFor(rows[onlyFile])) return
    busy.current = true
    const completed = new Map<string, ImportedRecord>()
    const pending: Draft[] = []
    let pastePending = hasBody
    const resolved = new Map<string, string>()
    async function add(text: string, name: string, kind: WrittenRecordInput['kind'], markdown: boolean, date: string, source?: string, key?: string) {
      if (text.length > 1_000_000) return 'written.tooLong'
      const previous = source?.startsWith('queue:') ? resolved.get(source) : source
      if (source && !previous) return links.pending
      const turns = readWrittenTurns(text)
      const passages = writtenPassages(text, kind, '', markdown)
      if (!passages.length) return 'written.batchEmpty'
      if (exceedsWrittenLimit(text, passages)) return 'written.tooLong'
      try {
        const headers = processing.canStart && candidates > 0 ? processing.headers : {}
        const record = await save(headers, { title: name, kind, passages, meeting_date: date || turns?.date || undefined,
          revision_of: previous || undefined })
        if (key) resolved.set(key, record.id)
        if (!completed.has(record.id)) completed.set(record.id, record)
        return ''
      } catch (error) {
        if (error instanceof ApiError) {
          if (error.message === 'revision_existing_record') return links.existing
          if (error.message === 'revision_source_has_newer') return links.hasNewer
          if (error.message === 'revision_source_unavailable') return links.sourceMissing
        }
        return 'written.error'
      }
    }
    try {
      if (hasBody && onlyFile === undefined) {
        setProgress(t('written.busy'))
        const error = await add(body, title.trim() || pasteTitle, pasteKind, !!metadata.title, metadata.date, pasteRevision)
        setPasteError(error)
        pastePending = !!error
        if (!error) { setBody(''); setTitle(''); setPasteRevision(''); setManualKind(undefined) }
      }
      for (const [index, row] of rows.entries()) {
        if (onlyFile !== undefined && index !== onlyFile) { pending.push(row); continue }
        setProgress((index + 1) + ' / ' + rows.length + ' · ' + t('written.batchSaving', { file: row.file.name }))
        const input = await readWrittenFile(row.file).catch(() => null)
        const error = input
          ? await add(input.text, row.title.trim() || input.title || row.file.name, row.kind, input.markdown, input.date, row.revisionOf, row.slot)
          : 'written.fileError'
        if (error) pending.push({ ...row, error, retry: true })
      }
      setRows(pending.map(row => row.revisionOf && resolved.has(row.revisionOf)
        ? { ...row, revisionOf: resolved.get(row.revisionOf) } : row))
      setLimit(false)
      const records = [...completed.values()]
      setSaved(records)
      if (records.length) {
        onImported(records.map(({ id, title }) => ({ id, title })))
        if (!pending.length && !pastePending) onComplete?.()
        for (const key of ['meetings', 'transcript-search', 'record-links']) {
          void cache.invalidateQueries({ queryKey: [key] })
        }
      }
    } finally { busy.current = false; setProgress('') }
  }

  function picker(index?: number) {
    const label = index === undefined ? c.files : c.replace
    return <label className="wb-secondary intake-picker">
      <Paperclip size={16} aria-hidden="true"/>{label}
      <input type="file" aria-label={label} accept={index === undefined ? meetingFileTypes : '.txt,.md,.markdown'} multiple={index === undefined}
        disabled={!!progress} onChange={event => {
          const files = Array.from(event.currentTarget.files ?? [])
          event.currentTarget.value = ''
          void choose(files, index)
        }}/>
    </label>
  }

  function versionPicker(name: string, selected: string, set: (id: string) => void, index = 0) {
    const byTitle = (value: string) => value.trim().toLocaleLowerCase() === name.trim().toLocaleLowerCase()
    const recent = rows.slice(0, index).filter(row => byTitle(row.title) || row.slot === selected)
    const old = catalog.filter(row => byTitle(row.title) || row.id === selected)
    if (!recent.length && !old.length && !selected) return null
    const queued = recent.some(row => row.slot === selected)
    const prior = old.find(row => row.id === selected)
    return <div className="intake-versions">
      <label>{links.revision}
        <select aria-label={links.revision + ' · ' + name} value={selected} disabled={!!progress} onChange={e => set(e.target.value)}>
          <option value="">{links.independent}</option>
          {recent.map(row => <option key={row.slot} value={row.slot}>{row.file.name} · {row.preview.slice(0, 45)}</option>)}
          {old.map(row => <option key={row.id} value={row.id}>
            {row.title} · {new Date(row.created_at).toLocaleDateString(i18n.resolvedLanguage)} · {row.id.slice(0, 8)}
          </option>)}
          {!!selected && !prior && !queued && <option disabled value={selected}>{links.sourceMissing}</option>}
        </select>
      </label>
      {prior && <a target="_blank" rel="noreferrer" href={'/meetings/' + encodeURIComponent(prior.id)}>{links.review}</a>}
      <small>{links.revisionHint}</small>
    </div>
  }
  const message = (key: string) => key.startsWith('written.') ? t(key) : key
  function kindPicker(name: string, kind: Draft['kind'], change: (value: Draft['kind']) => void) {
    return <select aria-label={t('written.kind') + ' · ' + name} value={kind} disabled={!!progress}
      onChange={e => change(e.target.value as Draft['kind'])}>
      <option value="minutes">{t('written.minutes')}</option><option value="transcript">{t('written.transcript')}</option>
    </select>
  }
  const receipt = !!saved.length && <details className="intake-result">
    <summary>{c.ready(saved.length)}</summary>
    <ul>{saved.map(row => <li key={row.id}>
      <a href={'/meetings/' + encodeURIComponent(row.id)} target="_blank" rel="noreferrer">{row.title}</a>
      {' · '}{t(row.existing ? 'written.reused' : 'written.result')}
    </li>)}</ul>
  </details>
  if (collapsed) return receipt ? <div role="status" className="workspace-intake intake-receipt">
    {receipt}
  </div> : null
  if (batch) return <div className="workspace-intake"><WrittenBatchForm files={batch} busy={batchBusy} onBusy={setBatchBusy}
    search onBack={() => setBatch(undefined)} onImported={records => {
      setBatch(undefined)
      setSaved(records)
      onImported(records.map(({ id, title }) => ({ id, title })))
      if (!rows.length && !hasBody) onComplete?.()
    }}/></div>
  return <div className="workspace-intake">
    <textarea rows={2} aria-label={c.paste} placeholder={c.hint} value={body} disabled={!!progress}
      onChange={event => { setBody(event.target.value); setPasteError(''); if (!event.target.value.trim()) { setPasteRevision(''); setManualKind(undefined) } }}/>
    {hasBody && <input type="text" aria-label={t('written.title')} placeholder={pasteTitle}
      value={title} maxLength={240} disabled={!!progress} onChange={event => { setTitle(event.target.value) }}/>}
    {hasBody && versionPicker(title.trim() || pasteTitle, pasteRevision, setPasteRevision)}
    {hasBody && kindPicker(title.trim() || pasteTitle, pasteKind, setManualKind)}
    {pasteError && <p className="wb-error" role="alert">{message(pasteError)}</p>}
    {sameName && <small>{c.rename}</small>}
    {!!rows.length && <ul className="intake-queue">{rows.map((row, index) =>
      <li className="intake-row" key={row.slot}>
        <div>{row.file.name}<small>{row.preview}</small>
          {preview.duplicates.has(row) && <small>{preview.data?.get(row)?.existing ? t('written.reused') : t('written.inBatch')}</small>}
          {kindPicker(row.file.name, row.kind, kind => setRows(rows.map(r => r === row ? { ...r, kind } : r)))}
        </div>
        <input type="text" maxLength={240} aria-label={t('written.title') + ' · ' + row.file.name} value={row.title}
          disabled={!!progress} onChange={event => setRows(rows.map((r, i) => i === index ? { ...r, title: event.target.value } : r))}/>
        <button type="button" className="wb-icon-button" aria-label={c.remove + ' · ' + row.file.name} disabled={!!progress}
          onClick={() => { setRows(rows.filter((_, i) => i !== index)); setLimit(false) }}><X size={18}/></button>
        {versionPicker(row.title, row.revisionOf ?? '', id =>
          setRows(rows.map((item, i) => i === index ? { ...item, revisionOf: id } : item)), index)}
        {(row.error || (row.retry && rows.length > 1)) && <div className="intake-tools">
          {row.error && <><p>{message(row.error)}</p>{picker(index)}</>}
          {row.retry && rows.length > 1 && <button type="button" className="wb-text-button"
            disabled={!!progress || !readyFor(row)} aria-label={c.retryFile + ' · ' + row.file.name}
            onClick={() => void submit(index)}>{c.retryFile}</button>}
        </div>}
      </li>)}</ul>}
    {!!rows.length && <small>{t('written.batchCounts', { transcript: transcripts, minutes: rows.length + Number(hasBody) - transcripts, captions: 0, recording: 0 })}
      {' · '}{preview.checking ? t('written.checking') : t('written.batchForecast', { duplicates: preview.duplicates.size, count: processing.value.automatic ? candidates : 0 })}
      {preview.incomplete && ' · ' + t('written.previewPartial')}</small>}
    {candidates > 0 && processing.controls}
    <div className="intake-tools">
      <p>{c.keep}</p>
      {picker()}<small>{t('written.chooseMultiple')}</small>
      <button type="button" className="wb-primary" onClick={() => void submit()}
        disabled={!!progress || !processing.canStart || !hasBody && !rows.length}>
        <Plus size={16} aria-hidden="true"/>{retry ? c.retry : c.add}
      </button>
    </div>
    {limit && <p role="alert" className="wb-error">{c.limit}</p>}

    <div role="status" aria-live="polite">
      {progress || <>
        {receipt}
        {failed > 0 && <p className="wb-error">{c.failed(failed)}</p>}
      </>}
    </div>
  </div>
}
