import { ArrowRight, ArrowUpRight } from 'lucide-react'
import type { ReactNode } from 'react'
import { Link, useLocation } from 'react-router-dom'

export function PassageLink({ to, children, newTabLabel, keepEditor }: { keepEditor?: boolean; to: string; children: ReactNode; newTabLabel?: string }) {
  const { state } = useLocation()
  const origin = state?.caseReturn
  if (!keepEditor && origin && new URLSearchParams(origin.search).has('q')) {
    return <Link to={to} state={{ caseReturn: origin }}>{children}<ArrowRight size={14} aria-hidden="true"/></Link>
  }
  return <Link to={to} target="_blank" rel="noreferrer" title={newTabLabel}>
    {children}<ArrowUpRight size={14} aria-hidden="true"/>{newTabLabel && <span className="sr-only"> ({newTabLabel})</span>}
  </Link>
}
