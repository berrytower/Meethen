import { msg } from './messages'
import './styles.css'
import './appearance.css'
import { applyAppearance } from './appearance'
import i18n from './i18n'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { createBrowserRouter, RouterProvider } from 'react-router-dom'
import { DraftNavigation } from './components/DraftNavigation'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { preferenceQuery, preferencesEnabled } from './preferences'
import { App } from './App'
import { preparePage } from './routePages'

function setDeskTitle() {
  document.title = msg(i18n.language === 'en', 'main.meethenMeetingMinutesAndActionItems')
}

setDeskTitle()
i18n.on('languageChanged', setDeskTitle)
applyAppearance()
window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', applyAppearance)

const queryClient = new QueryClient({ defaultOptions: { queries: { retry: 1, staleTime: 3_000 } } })
const root = createRoot(document.getElementById('root')!)

async function start() {
  // Initialize a fresh desk before a later visit can change its first language.
  if (preferencesEnabled()) void queryClient.prefetchQuery(preferenceQuery)
  // Resolve the start page before navigation becomes interactive.
  if (window.location.pathname === '/') {
    window.history.replaceState(window.history.state, '', '/desk' + window.location.search + window.location.hash)
  }
  try {
    await preparePage(window.location.pathname)
  } catch {
    // The application shell can still display navigation and offer a retry.
  }
  const router = createBrowserRouter([{ path: '*', element: <DraftNavigation><App/></DraftNavigation> }])
  root.render(<StrictMode><QueryClientProvider client={queryClient}><RouterProvider router={router} useTransitions={false}/></QueryClientProvider></StrictMode>)
}
void start()
