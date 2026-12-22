import { useEffect, useRef, useState } from 'react'
import { Copy } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import './copy-passage.css'

interface PassageProps {
  text: string
  meetingTitle: string
  recordDate: string
  speaker: string
  time: string
  sourceUrl?: string | null
  attribution?: string | null
}

export function CopyPassage({ text, meetingTitle, recordDate, speaker, time, sourceUrl, attribution }: PassageProps) {
  const { t } = useTranslation()
  const [status, setStatus] = useState<'idle' | 'copying' | 'copied' | 'manual'>('idle')
  const manual = useRef<HTMLTextAreaElement>(null)
  const citation = [meetingTitle, t('meeting.recordDate', { date: recordDate }), speaker, time].filter(Boolean).join(' · ')
  const sourceLine = [`— ${citation}`, attribution, sourceUrl].filter(Boolean).join('\n')
  const quote = `${text}\n${sourceLine}`
  useEffect(() => {
    if (status === 'manual') {
      manual.current?.focus()
      manual.current?.select()
    }
    if (status === 'copied') {
      const timer = window.setTimeout(() => setStatus('idle'), 3000)
      return () => window.clearTimeout(timer)
    }
  }, [status])

  async function copy() {
    if (status === 'copying') return
    setStatus('copying')
    try {
      await navigator.clipboard.writeText(quote)
      setStatus('copied')
    } catch {
      setStatus('manual')
    }
  }

  return <div className="wb-copy-passage">
    <button type="button" className="wb-text-button" aria-busy={status === 'copying'} onClick={copy}>
      <Copy size={15} aria-hidden="true"/>{t('meeting.copyPassage')}
    </button>
    <span role="status">{status === 'copied' && t('meeting.passageCopied')}{status === 'manual' && t('meeting.passageManual')}</span>
    {status === 'manual' && <textarea ref={manual} aria-label={t('meeting.passageWithSource')} rows={3} readOnly value={quote}/>}
  </div>
}
