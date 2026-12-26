import { msg } from '../messages'
import { uiLanguage } from '../languages'
import { useId, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { draftCopy } from '../locales/draftAssistant'
import type { DraftDestination } from './draftRequest'
import type { useDraftModel } from './useDraftModel'
import { DraftModelPicker, ModelDestination } from './DraftModelPicker'

export function DraftConsent({ destination, choice, ready, review, send, children }: {
  destination?: DraftDestination
  children: ReactNode
  choice: ReturnType<typeof useDraftModel>
  ready: boolean
  review: () => void
  send: () => void
}) {
  const { i18n } = useTranslation()
  const en = i18n.resolvedLanguage === 'en'
  const c = draftCopy[uiLanguage(en)]
  const id = useId()
  const matches = destination && choice.matches(destination)
  return <div className="da-account">
    <ModelDestination choice={choice} en={en}/>
    <div className="da-actions">
      <DraftModelPicker choice={choice} thinking/>
      {!destination ? children : matches ? <button type="button" className="wb-primary" aria-describedby={id}
        disabled={!ready || choice.loading} onClick={send}>{c.generate}</button>
        : choice.ready && <button type="button" className="wb-secondary" disabled={choice.loading}
          onClick={review}>{c.review}</button>}
    </div>
    {destination && !matches && choice.ready && <p role="status">{destination.subscription_error === 'models_unavailable'
      ? c.modelsUnavailable : c.accountChanged}</p>}
    {matches && <details className="da-muted">
      <summary id={id}>{msg(en, 'DraftConsent.whatWillReceive', { service: choice.service })}</summary>
      <p>{msg(en, 'DraftConsent.yourQuestionSelectedQuotesWithMeetingDates')}</p>
      {choice.workspace && <p>{msg(en, 'AssistantActivity.mayIncludeWritingPreferencesTemplateAndGlossary')}</p>}
      {!choice.workspace && <a href="/system" className="wb-text-button" target="_blank" rel="noreferrer">
        {msg(en, 'DraftConsent.manageAccountNewTab')}
      </a>}
    </details>}
  </div>
}
