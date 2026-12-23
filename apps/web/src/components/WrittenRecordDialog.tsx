import { uiLanguage } from '../languages'
import { useImportProcessing } from './useImportProcessing'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { ChevronDown, FileText, X } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Link, useNavigate } from 'react-router-dom'
import { filingPath } from '../caseFolders'
import { request } from '../api'
import { failureMessage } from '../messages'
import type { WrittenRecordInput } from './writtenRecord'
import { exceedsWrittenLimit, readWrittenFile, writtenKind, writtenPassages, type ImportedRecord } from './writtenFiles'
import { readWrittenTurns } from './writtenTurns'
import { meetingFileTypes } from './meetingFiles'
import { ImportFilePicker } from './ImportFilePicker'
import { WrittenBatchForm } from './WrittenBatchForm'
import './written-record.css'

export function WrittenRecordDialog({ onClose, filingCase, initialFiles }: { onClose: () => void; filingCase?: { id: string; title: string }; initialFiles?: File[] }) {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const cache = useQueryClient()
  const dialog = useRef<HTMLDialogElement>(null)
  const [title, setTitle] = useState('')
  const [body, setBody] = useState('')
  const [manualKind, setKind] = useState<WrittenRecordInput['kind']>()
  const kind = useMemo(() => manualKind ?? writtenKind(body), [manualKind, body])
  const [date, setDate] = useState('')
  const [url, setUrl] = useState('')
  const [attribution, setAttribution] = useState('')
  const [markdownFile, setMarkdownFile] = useState(false)
  const [reading, setReading] = useState(false)
  const previousMetadata = useRef({ title: '', date: '' })
  const [fileError, setFileError] = useState(false)
  const [batchFiles, setBatchFiles] = useState<File[] | null>(null)
  const processing = useImportProcessing(false, !batchFiles && kind === 'transcript')
  const [batchBusy, setBatchBusy] = useState(false)
  const [batchLimitError, setBatchLimitError] = useState(false)
  const picker = useRef<HTMLButtonElement>(null)
  const [fileName, setFileName] = useState('')
  const [sampleRows, setSampleRows] = useState<ImportedRecord[]>([])
  const fileRead = useRef(0)
  const paragraphs = useMemo(() => writtenPassages(body, kind, url, markdownFile), [body, kind, markdownFile, url])
  const tooLong = exceedsWrittenLimit(body, paragraphs)
  const save = useMutation({
    mutationFn: async (sample: boolean) => {
      if (sample) return request<ImportedRecord[]>('/written-records/samples/store-pilot?language=' + uiLanguage(), { method: 'POST' })
      const payload: WrittenRecordInput = { title: title.trim(), kind, passages: paragraphs }
      if (date) payload.meeting_date = date
      if (attribution.trim()) payload.attribution = attribution.trim()
      if (url.trim()) payload.source_url = url.trim()
      const record = await request<ImportedRecord>('/written-records', { method: 'POST', headers: { 'Content-Type': 'application/json', ...(kind === 'transcript' ? processing.headers : {}) }, body: JSON.stringify(payload) })
      return [record]
    },
    onSuccess: async (rows, sample) => {
      await Promise.all(['meetings', 'transcript-search'].map(key => cache.invalidateQueries({ queryKey: [key] })))
      if (filingCase) { onClose(); navigate(filingPath(rows.map(row => row.id), filingCase.id)) }
      else if (sample) setSampleRows(rows)
      else { onClose(); navigate(`/meetings/${encodeURIComponent(rows[0].id)}?tab=transcript`) }
    },
  })
  useEffect(() => {
    const element = dialog.current
    const trigger = document.activeElement
    element?.showModal()
    return () => { element?.close(); if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus() }
  }, [])
  const selectFiles = useCallback(async (files: File[]) => {
    const token = ++fileRead.current
    setReading(false)
    setBatchLimitError(files.length > 80)
    setFileError(false)
    if (!files.length || files.length > 80) return
    if (files.length > 1 || filingCase || !/\.(txt|md|markdown)$/i.test(files[0].name)) { setBatchFiles(files); return }
    setReading(true)
    try {
      const input = await readWrittenFile(files[0])
      const { text, markdown } = input
      const turns = readWrittenTurns(text)
      const title = turns?.title || input.title
      const date = input.date || turns?.date || ''
      if (token !== fileRead.current) return
      const previous = previousMetadata.current
      setTitle(current => !current || current === previous.title ? title : current)
      setDate(current => !current || current === previous.date ? date : current)
      previousMetadata.current = { title, date }
      setFileName(files[0].name)
      setFileError(false); setBody(text); setMarkdownFile(markdown)
    } catch { if (token === fileRead.current) setFileError(true) }
    finally { if (token === fileRead.current) setReading(false) }
  }, [filingCase])
  useEffect(() => {
    if (initialFiles?.length) void selectFiles(initialFiles)
  }, [initialFiles, selectFiles])
  return <dialog ref={dialog} className="wb-upload-dialog written-dialog" aria-labelledby="written-import-title"
    onCancel={event => { event.preventDefault(); if (!save.isPending && !batchBusy) onClose() }}>
    <header><h2 id="written-import-title">{t(batchFiles ? 'intake.title' : 'written.heading')}</h2><button type="button" className="wb-icon-button" aria-label={t('written.close')} disabled={save.isPending || batchBusy} onClick={onClose}><X size={20}/></button></header>
    {filingCase && <p className="wb-field-help">{t('written.targetCase', { title: filingCase.title })}</p>}
    {batchFiles ? <WrittenBatchForm filingCase={filingCase?.id} files={batchFiles} initialCredit={attribution} initialFolder={url}
      onImported={records => {
        const ids = records.map(row => row.id)
        onClose()
        navigate(filingCase ? filingPath(ids, filingCase.id) : '/cases/new?' + new URLSearchParams({ meetings: ids.join(',') }))
      }}
      busy={batchBusy} onBusy={setBatchBusy} onBack={() => { setBatchFiles(null); requestAnimationFrame(() => picker.current?.focus()) }}/>
    : sampleRows.length > 0 ? <section className="written-import-result"><p role="status">{t('written.sampleImported')}</p>
      {sampleRows.map(row => <Link key={row.id} to={`/meetings/${row.id}?tab=transcript`} onClick={onClose}><FileText size={18}/><span>{row.title}<small>{t(row.existing ? 'written.reused' : 'written.result')}</small></span></Link>)}</section>
    : <form className="written-single" onSubmit={event => { event.preventDefault(); if (processing.canStart && !save.isPending && !reading && !fileError && !batchLimitError && !tooLong && paragraphs.length && title.trim()) save.mutate(false) }}>
      <fieldset disabled={save.isPending} className="wb-upload-fields written-fields">
        <div className="written-basics">
          <label className="wb-title-field">{t('written.title')}<input required maxLength={240} value={title} placeholder={t('written.titleHint')} onChange={e => setTitle(e.target.value)}/></label>
          <label className="wb-title-field">{t('written.kind')}<select value={kind} onChange={e => setKind(e.target.value as WrittenRecordInput['kind'])}><option value="minutes">{t('written.minutes')}</option><option value="transcript">{t('written.transcript')}</option></select></label>
        </div>
    {kind === 'transcript' && processing.controls}
        <label className="wb-title-field">{t('written.body')}<textarea value={body} rows={5} required aria-describedby="written-body-help" onChange={e => { fileRead.current++; setReading(false); setBatchLimitError(false); setFileError(false); setBody(e.target.value) }}/></label>
        <p id="written-body-help">{t('written.bodyHint')} {kind === 'transcript' && t('written.transcriptHint')}</p>
        <ImportFilePicker buttonRef={picker} label={t('written.pickFile')} fileName={fileName} multiple
          accept={meetingFileTypes} helpId="written-file-help" onChoose={files => void selectFiles(files)}/>
        <p className="wb-field-help" id="written-file-help">{t('written.chooseMultiple')}</p>
        {batchLimitError && <p role="alert">{t('written.batchLimit')}</p>}
        {reading && <p role="status">{t('written.readingFile')}</p>}
        {fileError && <p role="alert">{t('written.fileError')}</p>}
        {paragraphs.length > 0 && <details className="written-preview"><summary>{t('written.preview')} · {t('written.count', { count: paragraphs.length })}</summary><ol>{paragraphs.slice(0, 4).map((p, i) => <li key={i}><b>{p.locator ?? `§ ${i+1}`}{p.speaker && ` · ${p.speaker}`}</b><p>{p.text}</p></li>)}</ol></details>}
        <details className="wb-upload-options"><summary>{t('written.optional')}<ChevronDown size={16}/></summary><div className="wb-upload-option-fields">
          <label className="wb-title-field">{t('written.date')}<input type="date" value={date} onChange={e => setDate(e.target.value)}/></label>
          <label className="wb-title-field">{t('written.source')}<input type="url" placeholder="https://" maxLength={2083} value={url} onChange={e => setUrl(e.target.value)}/></label>
          <label className="wb-title-field">{t('captions.attribution')}<textarea rows={2} maxLength={4000} value={attribution} onChange={e => setAttribution(e.target.value)}/></label>
        </div></details>
        {tooLong && <p role="alert">{t('written.tooLong')}</p>}
      </fieldset>
      <footer><button type="button" className="wb-secondary" disabled={save.isPending} onClick={onClose}>{t('workspace.cancel')}</button><button className="wb-primary" disabled={!processing.canStart || save.isPending || reading || fileError || batchLimitError || !paragraphs.length || !title.trim() || tooLong}>{t(save.isPending ? 'written.busy' : 'written.import')}</button></footer>
      <details className="written-sample"><summary>{t('written.sample')}</summary><strong>{t('written.sampleTitle')}</strong><p>{t('written.sampleInfo')}</p><button type="button" className="wb-secondary" disabled={save.isPending} onClick={() => save.mutate(true)}>{t('written.loadSample')}</button></details>
    </form>}
    {!batchFiles && save.isError && <p role="alert" className="wb-upload-error">{save.error.message === 'written_import_ambiguous'
      ? t('written.ambiguousImport') : failureMessage(uiLanguage(), save.error.message, t('written.error'))}</p>}
  </dialog>
}
