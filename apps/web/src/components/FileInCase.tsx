import { msg, type MessageKey } from '../messages'
import { useQueryClient } from '@tanstack/react-query'
import { useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router-dom'
import { caseFolders, type CaseDetail } from '../caseFolders'
import { FollowupDialog } from './FollowupDialog'

type FileOption = { id: string; title: string }
export type Filing = { id: string; options: FileOption[]; folder: CaseDetail }

export function FileInCase({ filing, close }: { filing: Filing; close: () => void }) {
  const { id, folder, options } = filing
  const query = useQueryClient()
  const { i18n } = useTranslation()
  const t = (key: MessageKey) => msg(i18n.resolvedLanguage === 'en', key)
  const [selected, choose] = useState([id])
  const [busy, setBusy] = useState(false)
  const [uncertain, setUncertain] = useState(false)
  const active = useRef(false)

  function update(saved: CaseDetail) {
    query.setQueryData(['case', saved.id], saved)
    for (const key of ['cases', 'desk-search', 'followups', 'transcript-search', 'related-work']) void query.invalidateQueries({ queryKey: [key] })
  }
  async function submit() {
    if (!selected.length || active.current || uncertain) return
    active.current = true
    setBusy(true)
    try {
      // Keep the exact folder version and selection shown at confirmation.
      const saved = await caseFolders.file(folder.id, folder.version, selected)
      if (saved.id !== folder.id || !selected.every(key => saved.meetings.some(m => m.id === key))) throw Error()
      update(saved)
      close()
    } catch {
      // A lost response may follow a successful write. Only read back, never replay.
      try {
        const latest = await caseFolders.detail(folder.id)
        if (latest.id === folder.id) {
          update(latest)
          if (selected.every(key => latest.meetings.some(m => m.id === key))) { close(); return }
        }
      } catch { /* The draft stays available even if the case is offline. */ }
      setUncertain(true)
    } finally { active.current = false; setBusy(false) }
  }

  return <FollowupDialog title={t('FileInCase.fileInThisCase')} busy={busy} close={close}>
    <p><strong>{folder.title}</strong></p>
    <p>{t('FileInCase.includeEachCheckedRecordInFullFor')}</p>
    <div className="verify-filing-list">
      {options.map(item => <label key={item.id}>
        <input type="checkbox" disabled={busy || uncertain} checked={selected.includes(item.id)} onChange={event =>
          choose(event.target.checked ? [...selected, item.id] : selected.filter(key => key !== item.id))}/>
        <span>{item.title}<br/><Link to={'/meetings/' + encodeURIComponent(item.id)} target="_blank" rel="noreferrer">
          {t('FileInCase.readFullRecord')} ↗</Link></span>
      </label>)}
    </div>
    {uncertain && <p role="alert">{t('FileInCase.filingIsUnconfirmedCheckTheCaseBefore')}</p>}
    <div className="case-tools">
      {!uncertain && <button className="wb-primary" disabled={busy || !selected.length} onClick={() => void submit()}>
        {t('FileInCase.addToThisCase')} · {selected.length}</button>}
      <button className="wb-secondary" disabled={busy} onClick={close}>{t('FileInCase.backToSources')}</button>
    </div>
  </FollowupDialog>
}
