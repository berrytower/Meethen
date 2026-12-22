import { useEffect, useState, type ReactNode } from 'react'
import { useBlocker } from 'react-router-dom'
import { DraftWarnings } from '../useDraftLeave'
import { meetingCaseId } from '../readingPlace'
import { atTools } from '../deskView'

// One router blocker covers links, shortcuts and browser history, including Back on mobile.
export function DraftNavigation({ children }: { children: ReactNode }) {
  const [warnings] = useState(() => new Map<symbol, string>())
  const blocker = useBlocker(({ currentLocation, nextLocation }) => {
    if (!warnings.size) return false
    if (currentLocation.pathname !== nextLocation.pathname) return true
    if (currentLocation.pathname === '/desk') return atTools(currentLocation) !== atTools(nextLocation)
    if (currentLocation.pathname.startsWith('/meetings/'))
      return meetingCaseId(currentLocation) !== meetingCaseId(nextLocation)
    const current = new URLSearchParams(currentLocation.search)
    const next = new URLSearchParams(nextLocation.search)
    if (currentLocation.pathname === '/cases/new') return ['meeting', 'meetings'].some(key => current.get(key) !== next.get(key))
    return currentLocation.pathname === '/workspace' && current.get('case') !== next.get('case')
  })
  useEffect(() => {
    if (blocker.state !== 'blocked') return
    const message = Array.from(warnings.values()).join('\n')
    if (!message || window.confirm(message)) blocker.proceed()
    else blocker.reset()
  }, [blocker, warnings])
  return <DraftWarnings.Provider value={warnings}>{children}</DraftWarnings.Provider>
}
