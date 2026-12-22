import { chinese } from '../languages'
import { msg } from '../messages'
import { useEffect, useRef, useState } from 'react'
import { ClipboardPaste, FileUp, X } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { CaptionImportDialog } from './CaptionImportDialog'
import { UploadDialog } from './UploadDialog'
import { WrittenRecordDialog } from './WrittenRecordDialog'
import { meetingFileTypes, selectMeetingFiles, type MeetingFiles } from './meetingFiles'
import type { FilingCase } from './upload-context'
import { textOnly } from '../textMode'
import { speechEnabled } from './speechClient'
import { RecordingDialog } from './RecordingDialog'
import './meeting-intake.css'

export default function MeetingIntake({ onClose, filingCase }: { onClose: () => void; filingCase?: FilingCase }) {
  const { t, i18n } = useTranslation()
  const en = i18n.resolvedLanguage === 'en'
  const [needsCaption, setNeedsCaption] = useState(false)
  const [selection, setSelection] = useState<MeetingFiles>()
  const [dragging, setDragging] = useState(false)
  const dialog = useRef<HTMLDialogElement>(null)
  const picker = useRef<HTMLInputElement>(null)
  const choosing = !selection || selection.kind === 'error'
  useEffect(() => {
    if (!choosing) return
    const element = dialog.current
    element?.showModal()
    return () => { element?.close() }
  }, [choosing])

  if (selection?.kind === 'written' || selection?.kind === 'batch') return <WrittenRecordDialog initialFiles={selection.files} filingCase={filingCase} onClose={onClose}/>
  if (selection?.kind === 'captions') return <CaptionImportDialog initialFile={selection.file} initialMedia={selection.media} filingCase={filingCase} onClose={onClose}/>
  if (selection?.kind === 'recording') return speechEnabled()
    ? <RecordingDialog file={selection.file} filingCase={filingCase} onClose={onClose} chooseFile={() => setSelection(undefined)}
      pairCaptions={() => setSelection({ kind: 'captions', media: selection.file })}/>
    : <UploadDialog initialFile={selection.file} filingCase={filingCase} onClose={onClose}/>

  function accept(files: FileList | null) {
    if (files?.length) {
      const next = selectMeetingFiles(Array.from(files))
      const unsupported = textOnly && !speechEnabled() && next.kind === 'recording'
      setNeedsCaption(unsupported)
      setSelection(unsupported ? undefined : next)
    }
    if (picker.current) picker.current.value = ''
  }
  return <dialog ref={dialog} className="wb-upload-dialog meeting-intake" aria-labelledby="meeting-intake-title"
    onCancel={event => { event.preventDefault(); event.stopPropagation(); onClose() }}>
    <header><h2 id="meeting-intake-title">{t('intake.title')}</h2><button type="button" className="wb-icon-button" aria-label={t('workspace.cancel')} onClick={onClose}><X size={20}/></button></header>
    {filingCase && <p className="wb-field-help">{t('written.targetCase', { title: filingCase.title })}</p>}
    <label className={'intake-drop' + (dragging ? ' is-dragging' : '')}
      onDragOver={event => { event.preventDefault(); event.dataTransfer.dropEffect = 'copy'; setDragging(true) }}
      onDragLeave={event => { if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setDragging(false) }}
      onDrop={event => { event.preventDefault(); setDragging(false); accept(event.dataTransfer.files) }}>
      <FileUp size={24} aria-hidden="true"/>
      <strong>{t('intake.choose')}</strong><span id="intake-formats">{speechEnabled() ? (en
        ? 'Mix TXT, Markdown, VTT, SRT and recordings. ' + t('written.pairing')
        : chinese('可混合選取 TXT、Markdown、VTT、SRT 和影音。', '可混合选取 TXT、Markdown、VTT、SRT 和影音。') + t('written.pairing')) : textOnly ? (msg(en, 'MeetingIntake.tXTMarkdownVTTOrSRTYouCan')) : t('intake.formats')}</span>
      <input ref={picker} type="file" multiple accept={meetingFileTypes} aria-label={t('intake.choose')} aria-describedby="intake-formats"
        onChange={event => accept(event.currentTarget.files)}/>
    </label>
    {needsCaption && <p role="alert" className="wb-upload-error">{msg(en, 'MeetingIntake.transcriptionIsOffNoRecordingWasSaved')}</p>}
    {selection?.kind === 'error' && <p role="alert" className="wb-upload-error">{t(selection.message)}</p>}
    <button type="button" className="intake-paste wb-text-button" onClick={() => setSelection({ kind: 'written', files: [] })}>
      <ClipboardPaste size={17} aria-hidden="true"/>{t('intake.paste')}
    </button>
  </dialog>
}
