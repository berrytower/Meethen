import { useTranslation } from 'react-i18next'
import { ChevronLeft, ChevronRight } from 'lucide-react'
import type { TranscriptPageAnchor } from '../types'
import { captionTime } from './mediaTime'

export const transcriptPageSize = 40

export function TranscriptPager({ anchors, total, page, onPage, bottom = false }: {
  anchors: TranscriptPageAnchor[]
  total: number
  bottom?: boolean
  page: number
  onPage: (page: number) => void
}) {
  const { t } = useTranslation()
  const pages = anchors.length
  if (pages < 2) return null
  return <nav className="transcript-pager" aria-label={t(bottom ? 'written.paragraphNavBottom' : 'written.paragraphNav')}>
    <button type="button" className="wb-secondary" disabled={page === 0} onClick={() => onPage(page - 1)}><ChevronLeft size={16}/>{t('written.previousPage')}</button>
    {bottom ? <span>{page + 1} / {pages}</span> : <select aria-label={t('written.rangeSelect')} value={page} onChange={e => onPage(Number(e.target.value))}>
      {anchors.map((anchor, i) => {
        const start = i * transcriptPageSize
        const end = Math.min(start + transcriptPageSize, total) - 1
        return <option key={i} value={i}>{start + 1}–{end + 1} · {typeof anchor === 'string' ? anchor : captionTime(anchor)}</option>
      })}
    </select>}
    <button type="button" className="wb-secondary" disabled={page + 1 === pages} onClick={() => onPage(page + 1)}>{t('written.nextPage')}<ChevronRight size={16}/></button>
  </nav>
}
