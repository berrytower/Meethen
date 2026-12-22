import { chinese } from '../languages'
import { msg } from '../messages'
import { useEffect, useState } from 'react'
import { Clock3, Pause, Play, Square } from 'lucide-react'
import { formatTimestamp } from './mediaTime'
import type { ReviewActivity, State } from './meetingProcessing'
import './reviewProgress.css'

function Elapsed({ start, en }: {start:number; en:boolean}) {
  const [elapsed, setElapsed] = useState(0)
  useEffect(() => {
    const tick = () => setElapsed(Date.now() - start)
    tick()
    const timer = window.setInterval(tick, 1000)
    return () => window.clearInterval(timer)
  }, [start])
  return <time role="timer"><Clock3 size={15} aria-hidden="true"/>
    {msg(en, 'ReviewProgress.elapsed')} {formatTimestamp(elapsed)}
  </time>
}

function phaseText(phase: ReviewActivity['phase'], en: boolean) {
  switch (phase) {
    case 'text': return msg(en, 'ReviewProgress.waitingForAIToReviewTheText')
    case 'receiving': return msg(en, 'ReviewProgress.receivingAISuggestions')
    case 'verify': return msg(en, 'ReviewProgress.checkingSuggestionsAgainstTheTranscript')
    case 'audio_prepare': return msg(en, 'ReviewProgress.preparingAudioClips')
    case 'audio': return msg(en, 'ReviewProgress.checkingAudioAgainstTheTranscript')
    case 'saving': return msg(en, 'ReviewProgress.savingSuggestions')
    default: return msg(en, 'ReviewProgress.preparingTranscript')
  }
}

function savedSteps(progress: State['progress'], en: boolean) {
  if (!progress) return ''
  const parts = [
    progress.text && (msg(en, 'ReviewProgress.textBatches', { text: progress.text })),
    progress.audio && (msg(en, 'ReviewProgress.audioClips', { audio: progress.audio })),
    progress.minutes && (msg(en, 'ReviewProgress.minutesBatches', { minutes: progress.minutes })),
  ].filter(Boolean)
  return parts.length ? (msg(en, 'ReviewProgress.saved')) + parts.join(' · ') : ''
}

type Props = {
  en:boolean
  activity?:ReviewActivity
  start?:number
  action: 'pause'|'resume'|'stop'
  onAction:()=>void
  disabled?:boolean
  status?:string
  progress?:State['progress']
  offline?:boolean
}

export function ReviewProgress({ en, activity, start, action, onAction, disabled, status, progress, offline }: Props) {
  const { phase, first, last, done=0, total=0, received=0 } = activity ?? {}
  const audio = phase === 'audio'
  const running = action !== 'resume'
  const button = action === 'pause' ? msg(en, 'ReviewProgress.pause') : action === 'resume' ? msg(en, 'ReviewProgress.resume') : msg(en, 'ReviewProgress.stop')
  const Icon = action === 'pause' ? Pause : action === 'resume' ? Play : Square
  const label = offline ? msg(en, 'ReviewProgress.reconnectingForProgress')
    : phase ? phaseText(phase, en) : status || phaseText('preparing', en)
  const range = first === last ? first : first+'–'+last
  const tally = done+' / '+total
  const count = audio ? msg(en, 'ReviewProgress.clipsProcessed', { tally })
    : msg(en, 'ReviewProgress.passagesChecked', { tally })
  const saved = !phase ? savedSteps(progress, en) : ''
  return <div className="review-progress">
    <div className="review-step">
      <strong role="status">{label}</strong>
      {running && !!start && <Elapsed start={start} en={en}/>}
    </div>
    {!offline && (!!first || !!total || !!saved) && <div className="review-details">
      {!!first && <span>{msg(en, 'ReviewProgress.passage', { range })}</span>}
      {!!total && <span>{count}</span>}
      {phase==='receiving' && !!received && <span>{en?received.toLocaleString()+' characters received':'已接收 '+received.toLocaleString()+chinese(' 字元', ' 字符')}</span>}
      {saved && <span>{saved}</span>}
    </div>}
    {running && !offline && <div className="review-meter" role="progressbar" aria-label={label}
      aria-valuemin={0} aria-valuemax={total || undefined} aria-valuenow={total && done ? done : undefined}
      aria-valuetext={total ? count : undefined}>
      <div style={total && done ? {width:(done / total * 100)+'%'} : undefined}/>
    </div>}
    <button type="button" className="wb-secondary" disabled={disabled} onClick={onAction}>
      <Icon size={15} aria-hidden="true"/>{button}
    </button>
  </div>
}
