// node apps/web/qa/meeting-layout.mjs — in-memory bundle, synthetic meetings,
// no listening server, all requests handled inside the browser context.
import { chromium, expect } from '@playwright/test'
import { fileURLToPath } from 'node:url'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { build } from 'vite'
import { createFixtureState, interceptApi } from './fixture-api.mjs'
import { checkMarkdown, checkReading, checkNoteDuringStream } from './meeting-reading.mjs'

process.chdir(fileURLToPath(new URL('../', import.meta.url)))
const bundle = await build({ logLevel: 'error', build: { write: false } })
const assets = new Map([bundle].flat().flatMap(result => result.output.map(file => ['/' + file.fileName, file])))
const mime = { html: 'text/html', js: 'text/javascript', css: 'text/css', svg: 'image/svg+xml' }
const origin = 'http://127.0.0.1:8473'
const state = createFixtureState()
const account = { account_id: 'fixture', email: 'reader@example.invalid', model: 'sample',
  revision: 4, provider: 'ChatGPT', remote: true, tools: true, context: 8192 }
const rows = Array.from({ length: 99 }, (_, i) => ({
  id: 'p' + (i + 1), sequence: i, number: i + 1, locator: '第 ' + (i + 1) + ' 段',
  text: '第 ' + (i + 1) + ' 段。' + '這次先在兩家門市試辦，完成核對後再討論是否增加其他區域。'.repeat(3),
}))
const entry = {
  ...state.meetings[0], id: 'source', title: '北區門市試辦交接', speaker_mode: 'written',
  written_record: { kind: 'transcript' }, minutes_revision: 0, transcript_count: rows.length,
  media_available: false, media_filename: null, duration_ms: null, speakers: [], action_items: [], decisions: [], keywords: [], open_questions: [],
}
const audio = { ...entry, id: 'audio', title: '現場收音', speaker_mode: 'teams', written_record: null,
  transcript_count: 0, media_filename: 'qa.wav', media_available: true, duration_ms: 90000 }
const saved = { ...entry, id: 'saved', title: '前次試辦', minutes_revision: 1 }
const long = { ...saved, id: 'long', title: '複核範圍與回看' }
state.meetings = [entry, audio, saved, long]
const content = { summary: { text: '僅同意兩店試辦。', citations: ['p1'] }, actions: [], decisions: [], questions: [],
  highlights: rows.slice(0, 12).map(r => ({ text: r.text.repeat(2), citations: [r.id] })) }
const options = { channel: 'chrome', args: ['--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND'] }
const verified = { ...content,
  actions: [{ text: '怡君週五補上門市試辦數據。', citations: ['p42'] }],
  decisions: [{ text: '這次只核准兩間門市試辦，兩間門市合計預估二十萬元。', citations: ['p4', 'p5'] }],
  questions: [{ text: '何時決定增加區域？', citations: ['p5'] }],
}
const failures = []
let releases, requests = 0
async function screenshot(page, name) {
  if (process.argv.includes('--screenshots')) await page.screenshot({ path: 'qa/results/meeting-layout-' + name + '.png' })
}

async function checkModel(scope) {
  const trigger = scope.locator('.draft-model .model-trigger')
  await expect(trigger).toContainText('Sample model')
  await trigger.click()
  const popup = scope.locator('.model-popup')
  await expect(popup.locator('.model-item[aria-pressed=true]')).toContainText('Sample model')
  await expect(popup).toContainText(account.email)
  await trigger.page().keyboard.press('Escape')
}

async function fixture(context) {
  await interceptApi(context, () => state)
  const page = await context.newPage()
  page.on('dialog', dialog => dialog.accept())
  page.on('pageerror', error => failures.push(error.message))
  await page.routeWebSocket('**/*', ws => { failures.push('WebSocket'); ws.close() })
  await page.route('**/*', async route => {
    const request = route.request()
    const { pathname, origin: host, searchParams } = new URL(request.url())
    if (host === origin && pathname.startsWith('/api/v1/')) {
      const path = pathname.slice('/api/v1'.length)
      const json = data => route.fulfill({ json: data })
      if (path === '/system/chatgpt') return json({ status: 'connected', ...account })
      if (path === '/system/chatgpt/models') return json([{ id: 'sample', name: 'Sample model', is_default: true, tools: true, context: 8192 }])
      if (path === '/workspace/models' || path === '/assistant/reminders') return json([])
      if (path === '/workspace/preferences') return json({
        revision: 4, llm: 'sample', organize_llm: '', extend: false, preload: false, voice: '', spoken: 'auto',
        ai: { language: 'ui', tone: 'natural', detail: 'normal', format: 'group', conclusionFirst: true,
          timestamps: true, terms: 'keep', reasoning: 'auto', organize_reasoning: 'auto', instructions: '', template: '' },
        glossary: [], templates: [], favorites: [], recent: [],
      })
      if (path.startsWith('/assistant/history/')) return json({ turns: [] })
      if (request.method()==='GET' && /^\/meetings\/(saved|source|long)\/processing$/.test(path))
        return json({ version:'test',status:'idle',stage:'',job_id:'',options:{model:'',local_only:false,automatic:false,listen:false},
          review:{},suggestions:[],coverage:{available:rows.map((_,i)=>i+1),reviewed:[],changed:[],total:rows.length} })
      if (request.method()==='GET' && /^\/meetings\/(saved|source|long)\/review-candidates$/.test(path))
        return json({version:'test',total:0,scanned:rows.length,items:[]})
      if (path.endsWith('/listening-chapters')) return json([])
      if (path.endsWith('/reading-position')) {
        const meeting = state.meetings.find(m => m.id === path.split('/')[2])
        const row = rows.find(r => r.id === searchParams.get('segment_id'))
        return meeting && (row || meeting.media_available) ? json({ title: meeting.title, locator: row?.locator, start_ms: null })
          : route.fulfill({ status: 404 })
      }
      if (path.endsWith('/transcript-window')) {
        const i = rows.findIndex(r => r.id === searchParams.get('focus'))
        const page = i < 0 ? Number(searchParams.get('page') || 1) : Math.floor(i / 40) + 1
        return json({ page, total: rows.length, anchors: ['1', '41', '81'], rows: rows.slice((page - 1) * 40, page * 40) })
      }
      if (path === '/meetings/saved/minutes') return json({ sources: rows, content, first: 1, last: 99, total: 99,
        revision: saved.minutes_revision, edited: true, stale: false })
      if (path === '/meetings/long/minutes') return json({ sources: rows, content: verified, first: 1, last: 99, total: 99,
        revision: 1, edited: true, stale: false })
      if (path === '/workspace/ai/minutes/preview') {
        const { first, last } = request.postDataJSON()
        return json({ first, last, revision: 0, total: 99, subscription: account, token: 'qa', sources: rows.slice(first - 1, last) })
      }
      if (path === '/workspace/ai/minutes/generate') {
        requests++
        await new Promise(resolve => { releases = resolve })
        return json({ content })
      }
      return route.fallback()
    }
    if (host === origin && request.method() === 'GET') {
      const asset = assets.get(/^\/(desk|meetings)(\/[^/]+)?$/.test(pathname) ? '/index.html' : pathname)
      if (asset) {
        let body = asset.type === 'asset' ? Buffer.from(asset.source) : asset.code
        if (asset.fileName === 'index.html') body = body.toString().replace('<head>',
          '<head><meta name="meethen-mode" content="text"><meta name="meethen-drafts" content="subscription"><meta name="meethen-preferences" content="1">')
        return route.fulfill({ body, contentType: mime[asset.fileName.split('.').pop()] })
      }
      if (/^\/fonts\/ibm-plex-sans-latin-(400|500|600)-normal\.woff2$/.test(pathname))
        return route.fulfill({ path: 'public' + pathname, contentType: 'font/woff2' })
    }
    failures.push(request.method() + ' ' + pathname)
    return route.abort()
  })
  await page.addInitScript(() => localStorage.setItem('meethen-language', 'zh-TW'))
  return page
}

// Run the native zoom check with a disposable
// profile for each physical window. No change to a user's running browser.
async function atDoubleZoom(width, height) {
  mkdirSync('../../.cache', { recursive: true })
  const cache = realpathSync('../../.cache')
  const dir = mkdtempSync(join(cache, 'qa-reading-zoom-'))
  try {
    mkdirSync(join(dir, 'Default'))
    const prefs = { partition: { default_zoom_level: { x: Math.log(2) / Math.log(1.2) } } }
    writeFileSync(join(dir, 'Default', 'Preferences'), JSON.stringify(prefs))
    const profile = await chromium.launchPersistentContext(dir, {
      ...options, viewport: null, serviceWorkers: 'block',
      args: [...options.args, '--window-size=' + width + ',' + height, '--force-device-scale-factor=1'],
    })
    try {
      const page = await fixture(profile)
      await page.goto(origin + '/meetings/source')
      const geo = await page.evaluate(() => [outerWidth, innerWidth, devicePixelRatio, visualViewport.scale])
      expect(geo[0]).toBe(width)
      expect(Math.abs(geo[0] - 2 * geo[1])).toBeLessThanOrEqual(32)
      expect(geo.slice(2)).toEqual([2, 1])
      await expect(page.locator('.wb-rail-resize')).toBeHidden()
      const focus = page.locator('.wb-focus-reading:visible')
      await focus.press('Enter')
      await expect(page.locator('.meeting-tools')).toBeHidden()
      await focus.press('Enter')
      await page.locator('.meeting-tools [aria-controls=meeting-minutes]').click()
      await expect(page.locator('.begin-minutes')).toBeEnabled()
      await checkModel(page.locator('.minutes-setup'))
      await expect(page.locator('.scope-label')).toContainText('99')
      await page.locator('.minutes-scope .more-options').press('Enter')
      await expect(page.getByRole('spinbutton')).toHaveCount(2)
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
      await screenshot(page, width + '-zoom')
      await page.goto(origin + '/meetings/long?tab=minutes')
      const preview = page.locator('.reading-layer[data-panel=evidence]')
      await page.locator('[data-item=decisions0] mark').filter({ hasText: '二十萬元' }).click()
      await expect(preview).toBeVisible()
      const filters = page.locator('.mr-links > button')
      await expect(filters).toHaveCount(5)
      const filterEnd = await filters.last().evaluate(button => button.getBoundingClientRect().right)
      expect(filterEnd).toBeLessThanOrEqual((await preview.boundingBox()).x)
      expect(await preview.evaluate(pane => pane.scrollWidth <= pane.clientWidth + 1)).toBe(true)
      await filters.filter({ hasText: '決議' }).click()
      await expect(preview.locator('.reading-context strong')).toHaveText('二十萬元')
      await filters.filter({ hasText: '待辦' }).click()
      await expect(preview).toHaveCount(0)
      await expect(page.locator('[data-item=actions0]')).toBeVisible()
      await page.goto(origin + '/meetings/saved?tab=minutes')
      const item = page.locator('[data-item=highlights5] > .mr-text')
      await expect(item).toBeVisible()
      await page.evaluate(() => document.fonts.ready)
      const panel = page.locator('#meeting-assistant')
      const input = panel.locator('.mr-composer textarea')
      for (const focused of [false, true]) {
        if (focused) await focus.press('Enter')
        await item.evaluate(el => el.scrollIntoView({ block: 'center' }))
        const before = await item.boundingBox()
        await item.press('Enter')
        await expect(panel).toHaveCSS('position', 'fixed')
        await expect(panel.locator('.mr-composer .model-trigger')).toContainText('Sample model')
        await expect(input).toBeInViewport({ ratio: 1 })
        await expect(panel.getByRole('button', { name: '關閉會議對話' })).toBeInViewport({ ratio: 1 })
        const box = await panel.boundingBox()
        expect(Math.abs(geo[1] - box.x - box.width)).toBeLessThan(80)
        expect(await item.boundingBox()).toEqual(before)
        await input.press('Escape')
        await expect(panel).toHaveCount(0)
        await expect(item).toBeFocused()
        expect(await item.boundingBox()).toEqual(before)
      }
      console.log('PASS native 200% zoom [outer, inner, DPR, scale]', geo)
    } finally { await profile.close() }
  } finally {
    if (realpathSync(dir) !== dir || dirname(dir) !== cache) throw Error('Unexpected Chrome profile path.')
    rmSync(dir, { recursive: true, maxRetries: 5 })
  }
}

async function checkFocusedDiscussion(page, width) {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.goto(origin + '/meetings/saved?tab=minutes')
  const focus = page.locator('.wb-sidebar .wb-focus-reading')
  const review = page.locator('.minutes-review')
  const selected = review.locator('[data-item=highlights5] > .mr-text')
  const following = review.locator('[data-item=highlights6] > .mr-text')
  const panel = page.locator('#meeting-assistant')
  const input = panel.locator('.mr-composer textarea')
  const geometry = async () => {
    // Closing the discussion returns focus on the next frame.
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
    return { scroll: await page.evaluate(() => scrollY), article: await review.boundingBox(),
      selected: await selected.boundingBox(), following: await following.boundingBox() }
  }
  await expect(selected).toBeVisible()
  await page.evaluate(() => document.fonts.ready)
  await focus.click()
  await expect(focus).toHaveAttribute('aria-pressed', 'true')
  await selected.evaluate(el => el.scrollIntoView({ block: 'center' }))
  await expect(following).toBeInViewport()
  const before = await geometry()
  expect(before.scroll).toBeGreaterThan(0)
  await selected.click({ position: { x: 8, y: 12 } })
  await expect(input).toBeVisible()
  expect(await geometry()).toEqual(before)
  const dock = await panel.boundingBox()
  expect(dock.x).toBeGreaterThanOrEqual(before.article.x + before.article.width)
  await expect(panel).toBeInViewport({ ratio: 1 })
  await expect(input).toBeInViewport({ ratio: 1 })
  await screenshot(page, 'focus-discussion-' + width)

  // Continue reading past the selected paragraph, then dismiss without jumping back.
  await page.evaluate(() => window.scrollBy(0, innerHeight))
  await expect(selected).not.toBeInViewport()
  const afterScroll = await geometry()
  expect(afterScroll.scroll).toBeGreaterThan(before.scroll)
  expect(await panel.boundingBox()).toEqual(dock)
  await expect(input).toBeInViewport({ ratio: 1 })
  await panel.getByRole('button', { name: '關閉會議對話' }).click()
  await expect(panel).toBeHidden()
  await expect(focus).toHaveAttribute('aria-pressed', 'true')
  expect(await geometry()).toEqual(afterScroll)

  // Reopening an edited paragraph must not remove its undo row or move the next one.
  await selected.evaluate(el => el.scrollIntoView({ block: 'center' }))
  await review.locator('[data-item=highlights5] .mr-edit-here').click()
  const editor = review.locator('.mr-panel textarea')
  await editor.fill((await editor.inputValue()) + '。')
  await review.getByRole('button', { name: '套用到草稿' }).click()
  const undo = page.getByRole('button', { name: '復原這段修改' })
  await expect(undo).toBeEnabled()
  for (const focused of [true, false]) {
    if (!focused) await focus.click()
    await selected.evaluate(el => el.scrollIntoView({ block: 'center' }))
    const edited = await geometry()
    await selected.press('Enter')
    await expect(input).toBeVisible()
    await expect(undo).toBeVisible()
    expect(await geometry()).toEqual(edited)
    await input.press('Escape')
    await expect(panel).toHaveCount(0)
    expect(await geometry()).toEqual(edited)
  }
  console.log('PASS', width, 'fixed discussion and stable paragraphs through scroll, close and reopening edits')
}

async function checkDesktopReading(browser) {
  for (const [width, height] of [[1366, 768], [1920, 1080]]) {
    const context = await browser.newContext({ viewport: { width, height }, serviceWorkers: 'block' })
    try {
      await checkFocusedDiscussion(await fixture(context), width)
      await checkReading({ page: await fixture(context), origin, rows, account, width, screenshot })
      await checkNoteDuringStream({ page: await fixture(context), origin, width, content })
      await checkMarkdown({ page: await fixture(context), origin, width, screenshot })
    } finally { await context.close() }
  }
}

async function checkLayoutAndNavigation(browser) {
  const context = await browser.newContext({ viewport: { width: 1366, height: 768 }, serviceWorkers: 'block', reducedMotion: 'reduce' })
  const page = await fixture(context)
  const goto = path => page.goto(origin + path)
  const tools = page.locator('.meeting-tools')
  const divider = page.locator('.wb-rail-resize')
  const toggle = page.locator('.wb-sidebar .wb-nav-heading button')
  const focus = page.locator('.wb-sidebar .wb-focus-reading')
  const body = page.locator('.wb-utterance').first()
  const link = (region, id) => page.locator(region + ' a[href^="/meetings/' + id + '"]').first()
  const place = () => page.evaluate(() => JSON.parse(localStorage.getItem('meethen.reading-place.v1')))
  const noOverflow = async () => {
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    if (await tools.isVisible()) expect(await tools.evaluate(t => t.scrollWidth <= t.clientWidth + 1)).toBe(true)
    if (await toggle.isVisible()) expect(await toggle.evaluate(t => {
      const bar = t.closest('.wb-sidebar')
      return bar.scrollWidth <= bar.clientWidth + 1
    })).toBe(true)
  }
  const size = async (width, height) => {
    await page.setViewportSize({ width, height })
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
    await noOverflow()
  }
  const widths = async () => {
    const main = await body.boundingBox(), right = await tools.boundingBox()
    expect(right.x - main.width - main.x).toBeGreaterThanOrEqual(20)
    expect(main.width).toBeGreaterThanOrEqual(544)
    expect(right.width).toBe(Number(await divider.getAttribute('aria-valuenow')))
    return [main.width, right.width]
  }
  await goto('/meetings/source')
  await expect(body).toBeVisible()
  await page.evaluate(() => document.fonts.ready)
  for (const [w, h] of [[1180, 720], [1366, 768], [1920, 1080]]) {
    await size(w, h)
    const initial = await widths()
    await screenshot(page, w)
    const measure = await body.locator('p').first().evaluate(p => p.getBoundingClientRect().width)
    expect(measure).toBeLessThanOrEqual(792)
    const rect = await divider.boundingBox()
    await page.mouse.move(rect.x + rect.width / 2, h / 2)
    await page.mouse.down()
    await page.mouse.move(rect.x + 29, h / 2, { steps: 3 })
    await page.mouse.up()
    expect((await widths())[1]).toBe(initial[1] - 20)
    await divider.press('End')
    const maximum = await widths()
    await divider.press('Home')
    expect((await widths())[1]).toBe(320)
    await divider.press('Enter')
    expect(await widths()).toEqual(initial)
    await toggle.click()
    await expect(page.locator('.wb-sidebar nav a').first()).toHaveAccessibleName('我的工作台')
    const collapsed = await widths()
    if (w === 1366) await screenshot(page, 'compact')
    await toggle.click()
    expect(await widths()).toEqual(initial)
    console.log('viewport, text measure, [body, tools] in default, widest and compact layout', w, measure, initial, maximum, collapsed)
  }
  await size(1366, 768)
  await divider.press('ArrowLeft')
  await toggle.click()
  await page.reload()
  await expect(body).toBeVisible()
  expect((await widths())[1]).toBe(422)
  expect((await page.locator('.wb-sidebar').boundingBox()).width).toBe(72)
  await size(1180, 720)
  await toggle.click()
  await widths()
  await size(1366, 768)
  expect((await widths())[1]).toBe(422)
  await divider.dblclick()
  expect((await widths())[1]).toBe(410)
  await page.mouse.move(630, 400)
  await page.mouse.wheel(0, 2100)
  await expect.poll(async () => (await place())?.kind).toBe('passage')
  const first = await place()
  const passage = page.locator('#transcript-' + first.segmentId)
  const before = await passage.boundingBox()
  const selectedText = await passage.locator('p').evaluate(node => {
    const range = document.createRange()
    range.selectNodeContents(node)
    getSelection().removeAllRanges()
    getSelection().addRange(range)
    return getSelection().toString()
  })
  await focus.click()
  expect(await page.evaluate(() => getSelection().toString())).toBe(selectedText)
  await screenshot(page, 'focus')
  await expect(tools).toBeHidden()
  await expect(divider).toBeHidden()
  await expect(passage).toBeInViewport()
  await page.keyboard.press('Escape')
  await expect(divider).toBeVisible()
  expect(await page.evaluate(() => getSelection().toString())).toBe(selectedText)
  await page.evaluate(() => getSelection().removeAllRanges())
  expect(Math.abs((await passage.boundingBox()).y - before.y)).toBeLessThan(36)
  await tools.locator('[aria-controls=meeting-minutes]').click()
  await expect(tools.locator('.begin-minutes')).toBeEnabled()
  await focus.click()
  await checkModel(tools)
  await expect(tools.locator('.scope-label')).toContainText('99')
  expect(requests).toBe(0)
  await focus.click()
  for (const [w, h] of [[590, 360], [683, 384], [960, 540]]) {
    await size(w, h)
    await expect(divider).toBeHidden()
    await expect(tools.locator('.begin-minutes')).toBeEnabled()
    if (w <= 850) {
      await page.locator('.wb-mobile-bar button[aria-haspopup=dialog]').last().click()
      await expect(page.locator('.wb-navigation-dialog .wb-recent')).toBeVisible()
      await page.keyboard.press('Escape')
    }
  }
  await size(1366, 768)
  await tools.locator('.begin-minutes').click()
  await expect(page.locator('.meethen-live')).toBeVisible()
  await expect.poll(() => requests).toBe(1)
  const live = await page.locator('.meethen-live').elementHandle()
  await focus.click()
  await focus.click()
  expect(await live.evaluate(node => node.isConnected)).toBe(true)
  releases()
  await expect(page.locator('.minutes-draft')).toBeVisible()
  expect(requests).toBe(1)
  await page.locator('.wb-sidebar nav a[href="/desk"]').click()
  const task = page.locator('.wb-background > button')
  await expect(task).toBeVisible()
  await toggle.click()
  expect((await task.boundingBox()).width).toBeLessThan(66)
  await task.click()
  await page.locator('.wb-background a').first().click()
  await expect(page.locator('.minutes-draft')).toBeVisible()
  await toggle.click()
  console.log('PASS drag, restore, reload, focus, context, pending generation and 200% equivalent widths')

  await page.goto(origin + '/meetings/saved?tab=minutes')
  await expect(page.locator('[data-item=highlights8]')).toBeVisible()
  await page.mouse.move(580, 460)
  await page.mouse.wheel(0, 1720)
  await expect.poll(async () => (await place())?.kind).toBe('minutes')
  const minutes = await place()
  await goto('/desk')
  await expect(page.locator('.continue-reading a')).toContainText(saved.title)
  await link('.meeting-home h2', saved.id).click()
  const selected = page.locator('[data-item=' + minutes.item + '] > .mr-text')
  await expect(selected).toBeFocused()
  await expect(selected).toBeInViewport()
  await screenshot(page, 'minutes')
  await selected.click()
  const chat = page.locator('.mr-composer textarea')
  await chat.fill('尚未送出的草稿')
  await page.locator('.wb-document').evaluate(root => {
    const extra = document.createElement('section')
    extra.className = 'meeting-rail-panel'
    extra.id = 'fixture-rail'
    root.append(extra)
  })
  await expect(page.locator('#meeting-assistant')).toBeHidden()
  await expect(tools).toBeHidden()
  expect((await page.locator('#fixture-rail').boundingBox()).width).toBe(410)
  await page.locator('#fixture-rail').evaluate(node => node.remove())
  await expect(chat).toBeVisible()
  await focus.click()
  await expect(chat).toHaveValue('尚未送出的草稿')
  await expect(page.locator('.mr-composer .model-trigger')).toContainText('Sample model')
  await screenshot(page, 'focus-chat')
  await focus.click()
  await expect(chat).toHaveValue('尚未送出的草稿')
  await chat.fill('')
  await divider.press('Home')
  await noOverflow()
  expect(await page.locator('#meeting-assistant').evaluate(node => node.scrollWidth <= node.clientWidth + 1)).toBe(true)
  await divider.press('Enter')
  expect(await place()).toEqual(minutes)
  await link('.wb-sidebar .wb-recent', entry.id).click()
  await expect(passage).toBeFocused()
  await goto('/meetings/source?tab=transcript&segment=p83')
  await expect(page.locator('#transcript-p83')).toBeFocused()
  await goto('/meetings?q=' + encodeURIComponent('北區'))
  await link('.wb-archive-item', entry.id).click()
  await expect(page.locator('#transcript-p83')).toBeFocused()
  await page.locator('.wb-meeting-heading .wb-back').click()
  expect(new URL(page.url()).searchParams.get('q')).toBe('北區')
  await goto('/meetings/audio?tab=transcript')
  const player = page.locator('audio')
  await expect.poll(() => player.evaluate(a => a.readyState)).toBeGreaterThan(0)
  await player.evaluate(async a => { a.currentTime = 22; await a.play() })
  await expect.poll(async () => (await place())?.ms ?? 0).toBeGreaterThan(22000)
  await player.evaluate(a => a.pause())
  const paused = await place()
  await goto('/desk')
  await link('.meeting-home h2', audio.id).click()
  await expect.poll(() => player.evaluate(a => Math.round(a.currentTime * 1000))).toBe(paused.ms)
  expect(await player.evaluate(a => a.paused)).toBe(true)
  await goto('/desk')
  await link('.meeting-home h2', saved.id).click()
  await expect(selected).toBeFocused()
  saved.minutes_revision++
  await page.reload()
  await expect(page.locator('.minutes-review')).toBeVisible()
  await goto('/desk')
  await expect(link('.meeting-home h2', saved.id)).toHaveAttribute('href', '/meetings/saved')
  expect(await page.evaluate(() => Object.entries(localStorage).filter(([key]) =>
    key.startsWith('meethen.reading-place')).some(([, value]) => value.includes('"meetingId":"saved"')))).toBe(false)
  console.log('PASS saved minutes, unsent question, recent, archived search return, paused audio, deep links and revision expiry')
  await context.close()
}

const zoomOnly = process.argv.includes('--zoom-only')
const readingOnly = process.argv.includes('--reading-only')
if (zoomOnly && readingOnly) throw Error('Choose one of --zoom-only or --reading-only.')
if (!zoomOnly) {
  const browser = await chromium.launch(options)
  try {
    await checkDesktopReading(browser)
    if (!readingOnly) await checkLayoutAndNavigation(browser)
  } finally {
    releases?.()
    await browser.close()
  }
}
if (!readingOnly)
  for (const [width, height] of [[1180, 720], [1366, 768], [1920, 1080]]) await atDoubleZoom(width, height)
expect(failures).toEqual([])
expect(state.unexpected).toEqual([])
