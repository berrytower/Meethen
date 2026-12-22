import { chromium, expect } from '@playwright/test'
import { createServer } from 'vite'
import { createFixtureState, interceptApi } from './fixture-api.mjs'

// Vite and every API response live inside this process. No persistent meeting data is used.
const server = await createServer({ logLevel: 'error', server: { host: '127.0.0.1', port: 0 }, cacheDir: '.cache/reading-place-vite' })
let browser
const key = 'meethen.reading-place.v1'
try {
  await server.listen()
  const base = 'http://127.0.0.1:' + server.httpServer.address().port
  browser = await chromium.launch({ channel: 'chrome', headless: true })
  const state = createFixtureState()
  const baseMeeting = state.meetings[0]
  const written = { ...baseMeeting, id: 'written', title: 'Workshop minutes', written_record: { kind: 'minutes' },
    media_filename: null, media_available: false, transcript_available: true, transcript_count: 90 }
  const audio = { ...baseMeeting, id: 'recording', title: 'Debrief recording', media_available: true, transcript_available: false, status: 'failed' }
  state.meetings = [written]
  const rows = Array.from({ length: 90 }, (_, i) => ({
    ...state.transcript[0], id: 'p' + (i + 1), sequence: i, text: 'Fixture original paragraph ' + (i + 1),
    locator: '§' + (i + 1), start_ms: null, end_ms: null,
  }))
  async function context(options = {}) {
    const ctx = await browser.newContext(options)
    await interceptApi(ctx, () => state)
    await ctx.route('**/api/v1/**', async route => {
      const url = new URL(route.request().url())
      const path = url.pathname.replace('/api/v1/', '')
      const json = value => route.fulfill({ json: value })
      if (path === 'cases') return json([])
      if (path.endsWith('/listening-chapters')) return json([{ start_ms: 7000, title: 'Chapter remains readable', note: '', revision: 'first' }])
      if (path === 'work') return json({ items: [], has_more: false })
      if (path.endsWith('/reading-position')) {
        const id = path.split('/')[1]
        const item = state.meetings.find(m => m.id === id)
        const segment = url.searchParams.get('segment_id')
        const row = segment && id === 'written' ? rows.find(r => r.id === segment) : null
        return item && (segment ? row : item.media_available)
          ? json({ title: item.title, locator: row?.locator ?? null, start_ms: null })
          : route.fulfill({ status: 404 })
      }
      if (path === 'meetings/written/transcript-window') {
        const matches = rows.filter(row => row.text.includes(url.searchParams.get('q') ?? ''))
        const i = matches.findIndex(row => row.id === url.searchParams.get('focus'))
        const page = i >= 0 ? Math.floor(i / 40) + 1 : Number(url.searchParams.get('page') || 1)
        return json({ page, total: matches.length, rows: matches.slice((page - 1) * 40, page * 40),
          anchors: matches.filter((_, j) => j % 40 === 0).map(row => row.locator) })
      }
      if (route.request().method() === 'DELETE' && path === 'meetings/written/permanent') {
        state.meetings = state.meetings.filter(item => item.id !== written.id)
        return route.fulfill({ status: 204 })
      }
      if (route.request().method() === 'DELETE' && path === 'meetings/recording/media') {
        audio.media_available = false
        audio.media_deleted_at = new Date().toISOString()
        return route.fulfill({ status: 204 })
      }
      return route.fallback()
    })
    return ctx
  }
  const ctx = await context({ viewport: { width: 1280, height: 800 } })
  await ctx.addInitScript(() => localStorage.setItem('meethen-language', 'en'))
  const reader = await ctx.newPage()
  const desk = await ctx.newPage()
  const place = page => page.evaluate(key => JSON.parse(localStorage.getItem(key)), key)
  const resume = page => page.locator('.continue-reading a')
  const clear = page => page.getByRole('button', { name: /Clear position|清除位置/ })
  const deskLink = page => page.locator('.wb-sidebar nav a[href="/desk"]')
  const focused = page => page.evaluate(() => document.activeElement?.id)
  const errors = []
  for (const page of [reader, desk]) page.on('pageerror', error => errors.push(error.message))
  await desk.goto(base + '/desk')
  await reader.goto(base + '/meetings/written')
  await expect(reader.locator('#transcript-p1')).toBeAttached()
  expect(await place(reader)).toBeNull()
  await expect(resume(desk)).toHaveCount(0)
  await reader.mouse.move(800, 560)
  await reader.mouse.wheel(0, 1700)
  await expect.poll(async () => (await place(reader))?.number).toBeGreaterThan(1)
  const scrolled = await place(reader)
  expect(Object.keys(scrolled).sort()).toEqual(['kind', 'meetingId', 'number', 'segmentId'])
  await expect(resume(desk)).toContainText('§' + scrolled.number)
  await deskLink(reader).click()
  await resume(reader).click()
  await expect.poll(() => focused(reader)).toBe('transcript-' + scrolled.segmentId)
  await reader.getByRole('combobox', { name: 'Jump to a passage range' }).selectOption('1')
  await expect.poll(() => focused(reader)).toBe('transcript-p41')
  await expect(resume(desk)).toContainText('§41')
  await reader.getByRole('button', { name: 'Go to §48', exact: true }).click()
  await expect(resume(desk)).toContainText('§48')
  await desk.reload()
  await expect(resume(desk)).toContainText('§48')
  await reader.goto(base + '/meetings/written?tab=transcript&segment=p83')
  await expect.poll(() => focused(reader)).toBe('transcript-p83')
  await expect(resume(desk)).toContainText('§83')
  await clear(desk).click()
  await expect.poll(() => place(reader)).toBeNull()
  console.log('PASS passive opening, genuine scroll, second-page anchor, explicit source, exact resume, reload and cross-tab clearance')

  // The desk tab still has the older meeting list when this recording arrives in a different tab.
  state.meetings.push(audio)
  await reader.goto(base + '/meetings/recording?tab=transcript')
  const player = reader.locator('audio')
  async function openSharedAudio(ms) {
    await reader.goto(base + '/meetings/recording?tab=transcript&at=' + ms)
    await expect.poll(() => player.evaluate(a => a.currentTime)).toBeGreaterThanOrEqual(ms / 1000)
    // A pasted URL can lack user activation. The native player is positioned in either case.
    if (await player.evaluate(a => a.paused)) await player.click({ position: { x: 25, y: 25 } })
    await expect.poll(async () => (await place(desk))?.ms ?? -1).toBeGreaterThan(ms)
  }
  await expect(reader.getByRole('heading', { name: 'Original recording' })).toBeVisible()
  await expect(reader.getByRole('heading', { name: 'Transcript', exact: true })).toHaveCount(0)
  await expect(reader.getByRole('textbox', { name: 'Search transcript' })).toHaveCount(0)
  await expect.poll(() => player.evaluate(a => a.readyState)).toBeGreaterThan(0)
  await player.evaluate(a => { a.currentTime = 13 })
  await expect.poll(() => player.evaluate(a => a.seeking)).toBe(false)
  expect(await place(reader)).toBeNull()
  // The click is a real user activation. The audio runs on Chrome's native playback clock.
  await player.click({ position: { x: 25, y: 25 } })
  await expect.poll(() => player.evaluate(a => a.currentTime)).toBeGreaterThan(14.15)
  await player.evaluate(a => a.pause())
  const paused = await player.evaluate(a => Math.round(a.currentTime * 1000))
  await expect.poll(async () => (await place(reader))?.ms).toBe(paused)
  await expect(resume(desk)).toHaveAttribute('href', '/meetings/recording?tab=transcript&at=' + paused)
  await deskLink(reader).click()
  await resume(reader).click()
  await expect.poll(() => player.evaluate(a => a.currentTime)).toBeGreaterThanOrEqual(paused / 1000)
  await expect.poll(() => player.evaluate(a => a.paused)).toBe(false)
  await expect.poll(async () => (await place(desk))?.ms).toBeGreaterThan(paused)
  await player.evaluate(a => { window.departingPlayer = a })
  await deskLink(reader).click()
  await expect(resume(reader)).toBeVisible()
  const interrupted = await place(reader)
  const departed = await reader.evaluate(() => Math.round(window.departingPlayer.currentTime * 1000))
  expect(interrupted.kind).toBe('audio')
  expect(Math.abs(interrupted.ms - departed)).toBeLessThan(100)
  await resume(reader).click()
  await expect.poll(async () => (await place(desk))?.ms).toBeGreaterThan(interrupted.ms)
  await clear(desk).click()
  await player.evaluate(a => a.pause())
  expect(await place(reader)).toBeNull()
  await openSharedAudio(36000)
  await clear(desk).click()
  await reader.goto(base + '/desk')
  expect(await place(reader)).toBeNull()
  console.log('PASS audio-only playback, pause at ' + paused + ' ms, interrupted at ' + interrupted.ms + ' ms, one-click playback, shared time, and cross-tab clear before pause and pagehide')

  const mobile = await context({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })
  await mobile.addInitScript(() => Object.defineProperty(window, 'localStorage', {
    configurable: true, get() { throw new DOMException('Storage unavailable', 'SecurityError') },
  }))
  const phone = await mobile.newPage()
  phone.on('pageerror', error => errors.push(error.message))
  await phone.goto(base + '/meetings/written?tab=transcript&segment=p56')
  await expect.poll(() => focused(phone)).toBe('transcript-p56')
  const navigation = phone.getByRole('button', { name: '開啟導覽', exact: true })
  await navigation.click()
  await phone.locator('dialog[open] nav a[href="/desk"]').click()
  await expect(resume(phone)).toContainText('§56')
  await expect(resume(phone)).toContainText('此分頁')
  expect(await phone.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  await resume(phone).click()
  await expect.poll(() => focused(phone)).toBe('transcript-p56')
  const input = await mobile.newCDPSession(phone)
  await input.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 220, y: 650 }] })
  for (const y of [585, 500, 410, 320, 230, 140]) {
    await input.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: 220, y }] })
  }
  await input.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
  await expect.poll(() => phone.evaluate(() => {
    const row = [...document.querySelectorAll('.wb-utterance')].find(el => el.getBoundingClientRect().bottom > innerHeight / 3)
    return Number(row?.id.replace('transcript-p', ''))
  })).toBeGreaterThan(56)
  await navigation.click()
  await phone.locator('dialog[open] nav a[href="/desk"]').click()
  const touchHref = await resume(phone).getAttribute('href')
  expect(Number(new URL(touchHref, base).searchParams.get('segment').slice(1))).toBeGreaterThan(56)
  await phone.goto(base + '/desk')
  await expect(resume(phone)).toHaveCount(0)
  await mobile.close()
  console.log('PASS 390px layout, touch scrolling, single-tap resume and per-tab fallback with unavailable localStorage')

  await openSharedAudio(12000)
  await reader.locator('.wb-meeting-extras > summary').click()
  await reader.getByRole('button', { name: 'Delete original recording' }).click()
  await reader.getByRole('button', { name: 'Delete recording', exact: true }).click()
  await expect(player).toHaveCount(0)
  await expect(reader.getByText('Chapter remains readable')).toBeVisible()
  await expect.poll(() => place(reader)).toBeNull()
  await expect(resume(desk)).toHaveCount(0)
  await reader.goto(base + '/meetings/written?tab=transcript&segment=p73')
  await expect(resume(desk)).toContainText('§73')
  rows.splice(rows.findIndex(row => row.id === 'p73'), 1)
  await reader.reload()
  await expect.poll(() => place(reader)).toBeNull()
  await expect(resume(desk)).toHaveCount(0)
  console.log('PASS removed audio and replaced transcript sources release their stale positions')

  await reader.goto(base + '/meetings/written?tab=transcript&segment=p22')
  await expect(resume(desk)).toContainText('§22')
  await reader.locator('.wb-sidebar .wb-recent-delete').first().click()
  await reader.locator('dialog[open] .wb-permanent-delete').click()
  await expect.poll(() => place(reader)).toBeNull()
  await expect(resume(desk)).toHaveCount(0)
  expect(state.unexpected).toEqual([])
  expect(errors).toEqual([])
  console.log('PASS deleting the meeting removes its position in both tabs')
} finally {
  await browser?.close()
  await server.close()
}
