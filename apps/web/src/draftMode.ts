import { preferencesEnabled } from './preferences'

// The launcher advertises its account API here. Sign-in and consent are checked separately.
export function subscriptionEnabled() {
  return document.querySelector('meta[name="meethen-drafts"]')?.getAttribute('content') === 'subscription'
}

export function draftsEnabled() {
  return preferencesEnabled() || subscriptionEnabled()
}
