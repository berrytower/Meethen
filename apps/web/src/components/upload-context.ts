import { createContext, useContext } from 'react'

export type FilingCase = { id: string; title: string }
export const UploadContext = createContext<{ openUpload: (filingCase?: FilingCase) => void } | null>(null)

export function useUpload() {
  const context = useContext(UploadContext)
  if (!context) throw new Error('useUpload must be used within Layout')
  return context
}
