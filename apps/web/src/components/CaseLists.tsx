import { useLayoutEffect, useRef, useState } from 'react'
import { FolderOpen } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router-dom'
import { casePath, type CaseSummary } from '../caseFolders'
import '../pages/cases.css'

function useRevealFocus(count: number) {
  const list = useRef<HTMLUListElement>(null)
  const next = useRef<number | null>(null)
  useLayoutEffect(() => {
    if (next.current === null || count <= next.current) return
    list.current?.children[next.current]?.querySelector('a')?.focus()
    next.current = null
  }, [count])
  return { list, remember: () => { next.current = count } }
}

export function CaseList({ cases }: { cases: CaseSummary[] }) {
  const { t } = useTranslation()
  const [limit, setLimit] = useState(5)
  const reveal = useRevealFocus(Math.min(limit, cases.length))
  return <>
    <ul ref={reveal.list} className="case-list">{cases.slice(0, limit).map(folder =>
      <li key={folder.id}><Link className="case-row" to={casePath(folder.id)}>
        <FolderOpen className="case-row-icon" size={19} aria-hidden="true"/>
        <span><strong>{folder.title}</strong><small className="case-summary"><span>{t('desk.count', { count: folder.meeting_count })}</span>
          {folder.return_note && <span className="case-preview">{folder.return_note}</span>}</small></span>
      </Link></li>
    )}</ul>
    {limit < cases.length && <button className="wb-text-button" onClick={() => { reveal.remember(); setLimit(limit + 10) }}>{t('desk.moreCases')}</button>}
  </>
}
