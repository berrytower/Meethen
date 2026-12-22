import { useId, useRef, type Ref } from 'react'
import { Paperclip } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import './written-record.css'

type Props = {
  label: string
  accept: string
  fileName?: string
  multiple?: boolean
  helpId?: string
  buttonRef?: Ref<HTMLButtonElement>
  onChoose: (files: File[]) => void
}

// Files may arrive from the drop zone. The native picker only replaces the current selection.
export function ImportFilePicker({ label, accept, fileName, multiple, helpId, buttonRef, onChoose }: Props) {
  const { t } = useTranslation()
  const picker = useRef<HTMLInputElement>(null)
  const id = useId()
  return <div className="import-file">
    {fileName && <span id={id}><small>{label}</small><bdi>{fileName}</bdi></span>}
    <button type="button" ref={buttonRef} className="wb-secondary"
      aria-describedby={fileName ? [id, helpId].filter(Boolean).join(' ') : helpId}
      onClick={() => picker.current?.click()}>
      <Paperclip size={16} aria-hidden="true"/>{fileName ? t('intake.replace') : label}
    </button>
    <input ref={picker} type="file" hidden aria-label={label} accept={accept} multiple={multiple}
      onChange={event => {
        const files = Array.from(event.currentTarget.files ?? [])
        event.currentTarget.value = ''
        if (files.length) onChoose(files)
      }}/>
  </div>
}
