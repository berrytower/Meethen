import { createContext, useContext, useLayoutEffect } from 'react'

export const DraftWarnings = createContext<Map<symbol, string> | null>(null)

export function useDraftLeave(active: boolean, message: string, tabOnly = false) {
  const warnings = useContext(DraftWarnings)
  useLayoutEffect(() => {
    if (!active) return
    const key = Symbol()
    if (!tabOnly) warnings?.set(key, message)
    function beforeUnload(event: BeforeUnloadEvent) {
      event.preventDefault()
      event.returnValue = true
    }
    window.addEventListener('beforeunload', beforeUnload)
    return () => {
      warnings?.delete(key)
      window.removeEventListener('beforeunload', beforeUnload)
    }
  }, [warnings, active, message, tabOnly])
}
