import { ScriptChoice } from '../TranscriptScript'
import type { TranscriptScript } from '../preferences'
import { initialScript } from '../languages'
import { useEffect, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ArrowRight, ChevronDown, LockKeyhole, Upload, X } from 'lucide-react'
import { useNavigate } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import type { AnalysisProvider } from '../types'
import { AnalysisProviderField } from './AnalysisProviderField'
import { api } from '../api'
import { failureMessage } from '../messages'
import { filingPath } from '../caseFolders'
import type { FilingCase } from './upload-context'
import { isRecordingFile, mediaFileTypes } from './meetingFiles'
import '../workspace-pages.css'

export function UploadDialog({ initialFile, filingCase, onClose }: { initialFile: File; filingCase?: FilingCase; onClose: () => void }) {
  const { t, i18n } = useTranslation()
  const [spoken, setSpoken] = useState('auto')
  const [script, setScript] = useState<TranscriptScript>(initialScript)
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const dialogRef = useRef<HTMLDialogElement>(null)
  const advancedRef = useRef<HTMLDetailsElement>(null)
  const mediaInputRef = useRef<HTMLInputElement>(null)
  const teamsInputRef = useRef<HTMLInputElement>(null)
  const [file, setFile] = useState<File | null>(initialFile)
  const [teamsFile, setTeamsFile] = useState<File | null>(null)
  const [title, setTitle] = useState(() => initialFile.name.replace(/\.[^.]+$/, ''))
  const [provider, setProvider] = useState<AnalysisProvider>('local')
  const [speakerMode, setSpeakerMode] = useState('none')
  const [error, setError] = useState('')
  const models = useQuery({ queryKey: ['models'], queryFn: api.systemModels })
  const speakerConfigured = (models.data?.diarization as { configured?: boolean } | undefined)?.configured === true
  const mutation = useMutation({
    mutationFn: (form: FormData) => api.uploadMeeting(form),
    onSuccess: result => {
      void queryClient.invalidateQueries({ queryKey: ['meetings'] })
      void queryClient.invalidateQueries({ queryKey: ['actions'] })
      onClose()
      navigate(filingCase ? filingPath([result.id], filingCase.id) : `/meetings/${encodeURIComponent(result.id)}`)
    },
  })
  const { reset, isPending } = mutation

  useEffect(() => {
    const dialog = dialogRef.current
    dialog?.showModal()
    return () => { dialog?.close() }
  }, [])

  useEffect(() => {
    if (!isPending) return
    const warnOnExit = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = '' }
    window.addEventListener('beforeunload', warnOnExit)
    return () => window.removeEventListener('beforeunload', warnOnExit)
  }, [isPending])

  const dismiss = () => { if (!isPending) onClose() }

  return <dialog ref={dialogRef} className="wb-upload-dialog" aria-labelledby="wb-upload-title" aria-describedby="wb-upload-intro" onCancel={event => { event.preventDefault(); event.stopPropagation(); dismiss() }} onKeyDown={event => { if (event.key === 'Escape') event.stopPropagation() }}>
    <header><h2 id="wb-upload-title">{t('workspace.uploadTitle')}</h2><button type="button" className="wb-icon-button" aria-label={t('workspace.closeUpload')} onClick={dismiss} disabled={isPending}><X size={22}/></button></header>
    <p id="wb-upload-intro" className="wb-upload-intro">{t('workspace.uploadIntro')}</p>
    <form onSubmit={event => {
      event.preventDefault()
      if (isPending) return
      setError('')
      if (!file) { setError(t('workspace.chooseFileError')); mediaInputRef.current?.focus(); return }
      if (speakerMode === 'pyannote' && !teamsFile && !speakerConfigured) { setError(t('workspace.speakerUnavailable')); return }
      if (speakerMode === 'teams' && !teamsFile) {
        setError(t('workspace.teamsRequiredError'))
        if (advancedRef.current) advancedRef.current.open = true
        teamsInputRef.current?.focus()
        return
      }
      const form = new FormData(event.currentTarget)
      form.set('transcript_script', script)
      form.set('media', file)
      form.set('title', title.trim() || file.name.replace(/\.[^.]+$/, ''))
      form.set('speaker_mode', teamsFile ? 'teams' : speakerMode)
      form.set('glossary', JSON.stringify(String(form.get('glossary') ?? '').split(/[,，\n]/).map(value => value.trim()).filter(Boolean)))
      if (teamsFile) form.set('teams_transcript', teamsFile)
      else form.delete('teams_transcript')
      mutation.mutate(form)
    }} aria-busy={isPending}>
      <fieldset disabled={isPending} className="wb-upload-fields">
        <label className="wb-file-field intake-selected-file"><Upload size={20}/><strong>{file ? file.name : t('workspace.chooseRecording')}</strong><span>{t('intake.replace')}</span><input ref={mediaInputRef} name="media" type="file" required={!file} accept={mediaFileTypes} aria-label={t('workspace.mediaFileLabel')} onChange={event => {
          const selected = event.currentTarget.files?.[0] ?? null
          setError(''); reset()
          if (selected && (!isRecordingFile(selected) || selected.size === 0)) {
            event.currentTarget.value = ''; setFile(null)
            setError(t(selected.size === 0 ? 'workspace.emptyFileError' : 'workspace.invalidMediaError')); return
          }
          setFile(selected)
          if (selected) setTitle(selected.name.replace(/\.[^.]+$/, ''))
        }}/></label>
        <label className="wb-title-field">{t('workspace.meetingName')}<input name="title" value={title} onChange={event => setTitle(event.target.value)} placeholder={t('workspace.meetingNamePlaceholder')} maxLength={240}/></label>
        <AnalysisProviderField purpose="upload" value={provider} onChange={setProvider}/>
        <details ref={advancedRef} className="wb-upload-options"><summary>{t('workspace.uploadOptions')}<ChevronDown size={18}/></summary><div className="wb-upload-option-fields">
          <ScriptChoice en={i18n.resolvedLanguage==='en'} value={script} spoken={spoken} change={setScript}/>
          <label className="wb-title-field">{t('workspace.recordingLanguage')}<select name="language" value={spoken} onChange={e=>setSpoken(e.target.value)}><option value="auto">{t('workspace.languageAuto')}</option><option value="zh">{t('workspace.languageChinese')}</option><option value="en">{t('workspace.languageEnglish')}</option><option value="ja">{t('workspace.languageJapanese')}</option></select></label>
          <label className="wb-title-field">{t('workspace.speakerIdentification')}<select name="speaker_mode" value={teamsFile ? 'teams' : speakerMode} disabled={!!teamsFile} onChange={event => setSpeakerMode(event.target.value)}><option value="none">{t('workspace.speakersNone')}</option><option value="teams">{t('workspace.speakersTeams')}</option><option value="pyannote" disabled={!speakerConfigured}>{t('workspace.speakersAutomatic')}</option></select><span className="wb-field-help">{t(teamsFile ? 'workspace.teamsOverridesSpeakerMode' : models.isPending ? 'workspace.speakerChecking' : speakerConfigured ? 'workspace.speakerSetupHelp' : 'workspace.speakerUnavailable')}</span></label>
          <label className="wb-title-field">{t('workspace.teamsFile')}<input ref={teamsInputRef} type="file" name="teams_transcript" accept=".vtt,.docx" aria-describedby="wb-teams-help" onChange={event => {
            const selected = event.currentTarget.files?.[0] ?? null
            setError(''); reset()
            if (selected && (!/\.(vtt|docx)$/i.test(selected.name) || selected.size === 0)) {
              event.currentTarget.value = ''; setTeamsFile(null); setSpeakerMode('none'); setError(t('workspace.invalidTeamsError')); return
            }
            setTeamsFile(selected)
            if (selected) setSpeakerMode('teams')
          }}/><span className="wb-field-help" id="wb-teams-help">{t('workspace.teamsFileHelp')}</span></label>
          {teamsFile && <button type="button" className="wb-text-button" onClick={() => { setTeamsFile(null); setSpeakerMode('none'); if (teamsInputRef.current) teamsInputRef.current.value = '' }}>{t('workspace.removeTeamsFile')}</button>}
          <label className="wb-title-field">{t('workspace.glossary')}<input name="glossary" placeholder={t('workspace.glossaryPlaceholder')} aria-describedby="wb-glossary-help"/><span id="wb-glossary-help" className="wb-field-help">{t('workspace.glossaryHelp')}</span></label>
        </div></details>
      </fieldset>
      <p className="wb-upload-local-note"><LockKeyhole size={16}/>{t('workspace.localUploadNote')}</p>
      {error && <p className="wb-upload-error" role="alert">{error}</p>}
      {mutation.isError && <div className="wb-upload-error" role="alert">{failureMessage(i18n.resolvedLanguage === 'en', mutation.error.message, t('workspace.uploadFailed'))}</div>}
      {isPending && <p className="wb-upload-pending" role="status">{t('workspace.uploadPending')}</p>}
      <footer><button type="button" className="wb-secondary" onClick={dismiss} disabled={isPending}>{t('workspace.cancel')}</button><button type="submit" className="wb-primary" disabled={isPending || !file}>{t(isPending ? 'workspace.uploading' : provider === 'transcript' ? 'meeting.startTranscript' : 'workspace.startProcessing')}{!isPending && <ArrowRight size={18}/>}</button></footer>
    </form>
  </dialog>
}
