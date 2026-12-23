import { failureMessage, msg } from '../messages'
import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { request } from '../api'
import { CaseSourceDefaults } from './CaseSourceDefaults'
import { fileSource, isWebUrl, type ImportedRecord } from './writtenFiles'
import { details, prepareRow, sourceFor, writtenPayload, type BatchRow } from './batchFiles'
import { meetingFileTypes } from './meetingFiles'
import { useBatchPreview } from './useBatchPreview'
import { useBatchSpeech } from './useBatchSpeech'
import { useImportProcessing } from './useImportProcessing'
import { useDraftLeave } from '../useDraftLeave'
import './written-record.css'

interface Draft extends BatchRow {
  result?: ImportedRecord
  error?: string
}

export function WrittenBatchForm({ files, initialCredit = '', initialFolder = '', filingCase, busy, onBusy, onImported, onBack, search }: {
  filingCase?: string; search?: boolean
  files: File[]; initialCredit?: string; initialFolder?: string
  busy: boolean; onBusy: (value: boolean) => void; onImported: (records: ImportedRecord[]) => void; onBack: () => void
}) {
  const { t, i18n } = useTranslation()
  const en = i18n.resolvedLanguage === 'en'
  const cache = useQueryClient()
  const [rows, setRows] = useState<Draft[]>([])
  const [credit, setCredit] = useState(initialCredit)
  const [folder, setFolder] = useState(initialFolder)
  const [reading, setReading] = useState(true)
  const [attempted, setAttempted] = useState(false)
  const [active, setActive] = useState(-1)
  const saving = useRef(false)
  const heading = useRef<HTMLHeadingElement>(null)
  const summary = useRef<HTMLParagraphElement>(null)
  const records = useMemo(() => rows.filter(row => !rows.some(other => other.media === row.file)), [rows])
  const pending = useMemo(() => records.filter(row => !row.result), [records])
  const done = records.length - pending.length
  const provenance = pending.some(row => row.kind !== 'recording')
  const validFolder = !provenance || fileSource(folder, 'record.md') !== null
  const validCredit = !provenance || credit.trim().length <= 4000
  const preview = useBatchPreview(pending, folder, credit, busy)
  const fresh = pending.filter(row => !row.readError && !preview.duplicates.has(row))
  const candidates = fresh.filter(row => row.kind !== 'minutes')
  const processing = useImportProcessing(candidates.some(row => row.kind === 'recording' || !!row.media), candidates.length > 0, rows.flatMap(row=>[row.file,row.media]))
  const recordings = fresh.filter(row => row.kind === 'recording')
  const checked = recordings.every(row => preview.data?.has(row))
  const speech = useBatchSpeech(en, processing.value.local_only, recordings.map(row => row.file), checked ? preview.data : undefined)
  const lookupOnly = !processing.canStart && recordings.some(row => speech.lookup(row.file))
  const canStart = processing.canStart || lookupOnly
  const count = (kind: Draft['kind']) => pending.filter(row => row.kind === kind).length
  const media = rows.filter(row => row.kind === 'recording' && !row.result)
  function message(key: string, kind: Draft['kind']) {
    if (key === 'written_import_ambiguous') return t('written.ambiguousImport')
    if (/^(?:written|captions)\.\w+$/.test(key) && i18n.exists(key)) return t(key)
    const fallback = kind === 'recording' ? 'workspace.uploadFailed' : kind === 'captions' ? 'captions.error' : 'written.error'
    return failureMessage(en, key, t(fallback))
  }
  useDraftLeave(busy, msg(en, 'WrittenBatchForm.importInProgress'))

  useEffect(() => {
    let live = true
    heading.current?.focus()
    async function prepare() {
      const drafts: Draft[] = []
      for (const file of files) {
        if (!live) return
        drafts.push(await prepareRow(file, files))
      }
      if (live) { setRows(drafts); setReading(false) }
    }
    void prepare()
    return () => { live = false }
  }, [files])

  function update(index: number, edits: Partial<Draft>) {
    setRows(current => current.map((row, i) => i === index ? { ...row, ...edits } : row))
  }

  async function replaceFile(index: number, file: File) {
    setReading(true)
    const row = rows[index]
    try {
      const replacement = await prepareRow(file, rows.map((item, position) => position === index ? file : item.file))
      const original = await prepareRow(row.file)
      const paired = replacement.media
      const eligible = paired && !rows.some(other => other !== row &&
        (other.media === paired || other.file === paired && !!other.result))
      update(index, { ...replacement, readError: replacement.readError, media: eligible ? paired : undefined,
        title: row.title === original.title || !row.title ? replacement.title : row.title,
        date: row.date === original.date ? replacement.date : row.date, error: undefined })
    } finally { setReading(false) }
  }

  function finish(drafts: Draft[]) {
    const unique = new Map<string, ImportedRecord>()
    for (const { result } of drafts) if (result && !unique.has(result.id)) unique.set(result.id, result)
    onImported([...unique.values()])
  }

  async function save(row: Draft) {
    const existing = preview.data?.get(row)?.existing
    if (existing) return existing
    if (!row.title.trim()) throw new Error('written.batchTitleNeeded')
    const encoded = processing.encode(row.kind === 'recording' || !!row.media, row.kind !== 'minutes' && processing.value.automatic)
    const headers: Record<string, string> = encoded ? { 'X-Meethen-Process': encoded } : {}
    if (row.kind === 'recording') return speech.upload(row, encoded)
    if (row.kind === 'captions') {
      const data = new FormData()
      for (const [name, value] of Object.entries(details(row, folder, credit))) if (value) data.set(name, value)
      data.set('captions', row.file)
      if (row.media) data.set('media', row.media)
      return request<ImportedRecord>('/caption-records', { method: 'POST', headers, body: data })
    }
    const payload = await writtenPayload(row, folder, credit)
    return request<ImportedRecord>('/written-records', {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(payload),
    })
  }

  async function importRows(event: FormEvent) {
    event.preventDefault()
    if (saving.current || reading || !canStart || !validFolder || !validCredit) return
    saving.current = true
    onBusy(true)
    const outcomes = [...rows]
    const submitted = new Map<string, Promise<ImportedRecord>>()
    try {
      for (const row of pending) {
        if (lookupOnly && !speech.lookup(row.file)) continue
        const i = rows.indexOf(row)
        setActive(i)
        const digest = preview.data?.get(row)?.digest
        try {
          const previous = digest ? submitted.get(digest) : undefined
          const attempt = previous ?? save(row)
          if (digest) submitted.set(digest, attempt)
          const result = previous ? { ...await attempt, existing: true } : await attempt
          outcomes[i] = { ...row, result, error: undefined }
        } catch (error) {
          outcomes[i] = { ...row, error: (error instanceof Error && error.message) || 'import_failed' }
        }
        setRows([...outcomes])
      }
      await Promise.all(['meetings', 'transcript-search', 'local-speech', 'record-links'].map(key => cache.invalidateQueries({ queryKey: [key] })))
      if (records.every(row => outcomes[rows.indexOf(row)].result)) finish(outcomes)
      else { setAttempted(true); requestAnimationFrame(() => summary.current?.focus()) }
    } finally { saving.current = false; setActive(-1); onBusy(false) }
  }

  const submit = busy ? t('written.busy') : lookupOnly ? (msg(en, 'WrittenBatchForm.checkPreviousImport')) : attempted ? t('written.batchRetry', { count: pending.length })
    : search ? (msg(en, 'WrittenBatchForm.addToSearch')) : t(filingCase ? 'written.fileBatch' : 'written.batchImport', { count: pending.length })
  return <form className="written-batch" noValidate onSubmit={event => void importRows(event)}>
    <h3 ref={heading} tabIndex={-1}>{t('written.batchHeading', { count: files.length })}</h3>
    <p className="wb-field-help">{media.length > 0 && count('captions') > 0 && t('written.pairing') + ' '}{t('written.batchIntro')}</p>
    {!reading && <p className="wb-field-help" aria-live="polite">
      {t('written.batchCounts', { minutes: count('minutes'), transcript: count('transcript'), captions: count('captions'), recording: speech.count })}
      {' · '}{preview.checking ? t('written.checking') : t('written.batchForecast', { duplicates: preview.duplicates.size,
        count: processing.value.automatic ? candidates.length : 0 })}
      {preview.incomplete && ' · ' + t('written.previewPartial')}
    </p>}
    <fieldset className="wb-upload-fields written-fields" disabled={busy || reading}>
      {recordings.length > 0 && speech.controls}
      {speech.remote && !checked && preview.incomplete && <p role="alert">
        {msg(en, 'WrittenBatchForm.checkForDuplicatesBeforeSendingRecordings')}
        <button type="button" className="wb-text-button" onClick={preview.recheck}>{msg(en, 'WrittenBatchForm.checkAgain')}</button>
      </p>}
      {!!candidates.length && processing.controls}
      {provenance && <>
        {filingCase && <CaseSourceDefaults caseId={filingCase} onApply={(previousFolder, previousCredit) => {
          if (previousFolder) setFolder(previousFolder)
          if (previousCredit) setCredit(previousCredit)
        }}/>}
        <label className="wb-title-field">{t('written.batchFolder')}<input type="url" value={folder} maxLength={2083} aria-describedby="batch-folder-hint"
          aria-invalid={!validFolder} onChange={e => setFolder(e.target.value)}/></label>
        <p className="wb-field-help" id="batch-folder-hint">{t('written.batchFolderHint')}</p>
        {!validFolder && <p className="wb-upload-error" role="alert">{t('written.batchBadFolder')}</p>}
        <label className="wb-title-field">{t('captions.attribution')}<textarea rows={3} value={credit} aria-invalid={!validCredit} onChange={e => setCredit(e.target.value)}/></label>
        {!validCredit && <p className="wb-upload-error" role="alert">{t('written.batchCreditLimit')}</p>}
        {count('captions') > 0 && credit.trim().length > 1000 && <p role="alert">{t('written.captionCredit')}</p>}
      </>}
      {done > 0 && <p className="wb-field-help">{t('written.batchRemaining')}</p>}
    </fieldset>
    {reading && <p role="status">{t('written.readingFile')}</p>}
    {records.map(row => {
      const i = rows.indexOf(row)
      const url = sourceFor(row, folder)
      const existing = row.result?.existing ? row.result : preview.data?.get(row)?.existing
      return <fieldset className="written-batch-row" key={i} disabled={busy || reading || !!row.result}>
        <legend>{row.file.name}</legend>
        {existing && row.kind === 'recording' && <a href={'/meetings/' + encodeURIComponent(existing.id)} target="_blank" rel="noreferrer">
          {msg(en, 'WrittenBatchForm.openOriginalMeeting')} · {existing.title}
        </a>}
        {row.result ? <p>{t(row.result.existing ? 'written.reused' : 'written.result')} · {row.result.title || row.title}</p> : <>
          {row.preview && <p className="wb-field-help">{row.preview}</p>}
          {preview.duplicates.has(row) && <strong>{preview.data?.get(row)?.existing ? t('written.reused') : t('written.inBatch')}</strong>}
          {row.kind === 'captions' || row.kind === 'recording' ? <strong>{t('written.' + row.kind)}</strong> :
            <label className="wb-title-field">{t('written.kind')}<select value={row.kind} onChange={e => update(i, { kind: e.target.value as Draft['kind'] })}>
              <option value="minutes">{t('written.minutes')}</option><option value="transcript">{t('written.transcript')}</option>
            </select></label>}
          {row.kind === 'captions' && media.length > 0 && <>
            <label className="wb-title-field">{t('written.pair')}<select value={media.findIndex(item => item.file === row.media)}
              onChange={e => update(i, { media: media[Number(e.target.value)]?.file })}>
              <option value={-1}>{t('written.unpaired')}</option>
              {media.map((item, j) => <option key={j} value={j} disabled={rows.some(other => other !== row && other.media === item.file)}>{item.file.name}</option>)}
            </select></label>
            {row.media && <p className="wb-field-help">{t('written.pairHint')}</p>}
          </>}
          <label className="wb-title-field">{t('written.title')}<input required value={row.title} maxLength={240} onChange={e => update(i, { title: e.target.value })}/></label>
          {row.kind !== 'recording' && <>
            <label className="wb-title-field">{t('written.date')}<input type="date" value={row.date} onChange={e => update(i, { date: e.target.value })}/></label>
            <label className="wb-title-field">{t('written.source')}<input type="url" value={url} maxLength={2083}
              aria-invalid={!!url && !isWebUrl(url)} onChange={e => update(i, { source: e.target.value })}/></label>
            {row.source != null && <button type="button" className="wb-text-button" onClick={() => update(i, { source: null })}>{t('written.batchResetSource')}</button>}
          </>}
          {(row.readError || row.error) && <label className="written-file">{t('written.batchReplace')}<input type="file" accept={meetingFileTypes} onChange={e => {
            const file = e.currentTarget.files?.[0]
            if (file) void replaceFile(i, file)
          }}/></label>}
          {(row.error || row.readError) && <p className="wb-upload-error">{message(row.error || (row.kind === 'captions' ? 'captions.invalid' : 'written.fileError'), row.kind)}</p>}
        </>}
      </fieldset>
    })}
    <p ref={summary} tabIndex={-1} role="status">{busy && active >= 0 ? t('written.batchSaving', { file: rows[active].file.name }) :
      attempted ? t('written.batchPartial', { done, total: records.length, left: pending.length }) : ''}</p>
    <footer>
      {!done && <button type="button" className="wb-secondary" disabled={busy} onClick={onBack}>{t('written.batchReselect')}</button>}
      {done > 0 && !busy && <button type="button" className="wb-secondary" onClick={() => finish(rows)}>{search ? t('written.searchReady') : t(filingCase ? 'written.fileCompleted' : 'written.batchUseCompleted', { count: done })}</button>}
      <button type="submit" className="wb-primary" disabled={busy || reading || !canStart || !validFolder || !validCredit || !pending.length}>{submit}</button>
    </footer>
  </form>
}
