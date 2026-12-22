import { msg } from '../messages'
import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { api } from '../api'
import type { TranscriptSegment } from '../types'
import { sourcePosition } from './mediaTime'

export type PlaybackFor = (row:TranscriptSegment)=>{playing:boolean; toggle:()=>void} | undefined

export function Listen({row,en,playback}:{row:TranscriptSegment; en:boolean; playback?:PlaybackFor}) {
  const clip=playback?.(row)
  if (!clip) return null
  return <button className="wb-text-button" type="button" onClick={clip.toggle}>
    {clip.playing ? msg(en, 'ReviewSources.pause') : msg(en, 'ReviewSources.listen')}
  </button>
}

export function Context({id,row,en}:{id:string;row:TranscriptSegment;en:boolean}) {
  const [show,set]=useState(false)
  const near=useQuery({
    queryKey:['review-context',id,row.id], enabled:show, retry:false,
    queryFn:({signal})=>api.passageContext(id,row.id,signal),
  })
  return <div className="tr-context">
    <button type="button" className="wb-text-button" aria-expanded={show} onClick={()=>set(!show)}>
      {show ? msg(en, 'ReviewSources.hideContext') : msg(en, 'ReviewSources.viewContext')}
    </button>
    {show && <div className="tr-evidence">
      {near.isError ? <button type="button" className="wb-text-button" onClick={()=>void near.refetch()}>{msg(en, 'ReviewSources.retry')}</button>
        : !near.data ? <small role="status">{msg(en, 'ReviewSources.loading')}</small> :
        [...near.data.before,row,...near.data.after].map(line=><p key={line.id} data-current={line.id===row.id || undefined}>
          <small>{line.id===row.id ? (msg(en, 'ReviewSources.original')):''}{sourcePosition(line)}</small> {line.text}
        </p>)}
    </div>}
  </div>
}

export function Citations({id,refs,en,playback}:{id:string;refs:string[];en:boolean;playback?:PlaybackFor}){
  const [show,set]=useState(false)
  const sources=useQuery({
    queryKey:['review-citations',id,refs],enabled:show,retry:false,
    queryFn:({signal})=>api.transcriptSegments(id,refs,signal),
  })
  if(!refs.length)return null
  return <div>
    <button type="button" className="wb-text-button" aria-expanded={show} onClick={()=>set(!show)}>
      {show ? msg(en, 'ReviewSources.hideSources') : msg(en, 'ReviewSources.viewSources')} · {refs.length}
    </button>
    {show && <div className="tr-evidence">
      {sources.isError ? <button type="button" className="wb-text-button" onClick={()=>void sources.refetch()}>{msg(en, 'ReviewSources.retry')}</button>
        : !sources.data ? <small role="status">{msg(en, 'ReviewSources.loading')}</small>
        : refs.map(ref=>{
          const row=sources.data.find(r=>r.id===ref)
          return row?.text ? <div key={ref}>
            <small>{en?'Passage '+(row.sequence+1):'第 '+(row.sequence+1)+' 句'} · {sourcePosition(row)}</small>
            <p>{row.text}</p>
            <Listen row={row} en={en} playback={playback}/>
          </div> : <p key={ref}>{msg(en, 'ReviewSources.sourceUnavailable')}</p>
        })}
    </div>}
  </div>
}
