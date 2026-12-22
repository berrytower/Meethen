import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createMemoryRouter, Link, RouterProvider, useNavigate } from 'react-router-dom'
import { expect, test, vi } from 'vitest'
import { useDraftLeave } from '../useDraftLeave'
import { DraftNavigation } from './DraftNavigation'

function Editor() {
  const navigate = useNavigate()
  useDraftLeave(true, 'Leave?')
  return <><button onClick={() => void navigate(-1)}>Back</button><Link to="?q=text">Search</Link>
    <Link to="?case=two">Next case</Link></>
}

test('guards a pending draft on return from case tools to meetings but allows a search', async () => {
  vi.stubGlobal('Request', class extends Request {
    constructor(input: RequestInfo | URL, init?: RequestInit) {
      super(input, { ...init, signal: undefined })
    }
  })
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
  const router = createMemoryRouter([{
    path: '/desk', element: <DraftNavigation><Editor/><Link to="/desk">Home</Link></DraftNavigation>,
  }], { initialEntries: ['/desk?view=work'] })
  try {
    render(<RouterProvider router={router} useTransitions={false}/>)
    fireEvent.click(screen.getByText('Search'))
    await waitFor(() => expect(router.state.location.search).toBe('?q=text'))
    expect(confirm).not.toHaveBeenCalled()
    fireEvent.click(screen.getByText('Home'))
    await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1))
    expect(router.state.location.search).toBe('?q=text')
  } finally {
    confirm.mockRestore()
    vi.unstubAllGlobals()
    router.dispose()
  }
})

test('keeps the editor on cancelled Back, permits same-page search and allows explicit departure', async () => {
  // Node's Request rejects jsdom's AbortSignal. These memory routes have no loaders.
  vi.stubGlobal('Request', class extends Request {
    constructor(input: RequestInfo | URL, init?: RequestInit) {
      super(input, { ...init, signal: undefined })
    }
  })
  const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(false).mockReturnValueOnce(true)
  const router = createMemoryRouter([
    { path: '/', element: <p>Home</p> },
    { path: '/workspace', element: <DraftNavigation><Editor/></DraftNavigation> },
  ], { initialEntries: ['/', '/workspace'] })
  try {
    render(<RouterProvider router={router} useTransitions={false}/>)
    fireEvent.click(screen.getByText('Back'))
    await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1))
    expect(screen.getByText('Back')).toBeVisible()
    fireEvent.click(screen.getByText('Search'))
    await waitFor(() => expect(router.state.location.search).toBe('?q=text'))
    expect(confirm).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByText('Next case'))
    await waitFor(() => expect(confirm).toHaveBeenCalledTimes(2))
    expect(router.state.location.search).toBe('?q=text')
    fireEvent.click(screen.getByText('Back'))
    await waitFor(() => expect(router.state.location.search).toBe(''))
    fireEvent.click(screen.getByText('Back'))
    expect(await screen.findByText('Home')).toBeVisible()
    expect(confirm).toHaveBeenCalledTimes(3)
  } finally {
    confirm.mockRestore()
    vi.unstubAllGlobals()
    router.dispose()
  }
})
