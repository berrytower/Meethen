// This marker is emitted only by the loopback text-only server. Server checks
// independently reject processing and account requests from stale browser tabs.
export const textOnly = document.querySelector('meta[name="meethen-mode"]')?.getAttribute('content') === 'text'
