import { msg } from '../messages'
export function RecordingSetup({ en, pair }: { en: boolean; pair?: () => void }) {
  return <div className="tr-links">
    <a href="/system#providers" target="_blank" rel="noreferrer">
      {msg(en, 'RecordingSetup.connectAnExistingService')}
    </a>
    <a href="/system#models" target="_blank" rel="noreferrer">
      {msg(en, 'RecordingSetup.setUpALocalModel')}
    </a>
    {pair && <button type="button" className="wb-text-button" onClick={pair}>
      {msg(en, 'RecordingSetup.pairWithCaptions')}
    </button>}
  </div>
}
