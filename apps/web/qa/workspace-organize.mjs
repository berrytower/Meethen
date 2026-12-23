// .venv/Scripts/python.exe apps/web/qa/workspace_scenarios.py --organize --port 8496 --screenshots
// Only the account and remote generator are fixtures. The pages, proof tokens and writes are real.
import { chromium, expect, request } from '@playwright/test'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { recording } from './fixture-api.mjs'
import { baseURL, button, screenshots, stories, suite } from './workspace-session.mjs'

const apiRoot = '/api/v1/'
const endpoint = apiRoot + 'workspace/ai/minutes/'
const question = '全店都可以嗎？'
const reply = '只同意兩店試辦，晚間結果待補。'
const personal = '手寫交接備忘，先等晚班窗口回電。'
const revised = '兩店先行，晚間數據到齊再評估。'
const stale = '另一分頁還在編輯的說明。'
const [silent, failed, plain] = stories
const widths = process.env.MEETHEN_QA_DESKTOP === '1' ? [1280] : [390, 1280]

async function json(response) {
  expect(response.ok(), await response.text()).toBe(true)
  return response.json()
}

async function seed(api, width) {
  const passages = Array.from({ length: 99 }, (_, i) => ({
    locator: '交接單第 ' + (i + 1) + ' 段',
    text: [question, reply][i - 40] ?? '其他排程 ' + width + ' 第 ' + (i + 1) + ' 項，待覆核。',
  }))
  const title = (width === 390 ? '南區' : '北區') + '門市試行範圍與晚間補件交接'
  const written = await json(await api.post(apiRoot + 'written-records', {
    data: { title, kind: 'transcript', passages },
  }))
  const cues = ['WEBVTT', '', '00:00:00.000 --> 00:00:02.000', question, '',
    '00:00:02.000 --> 00:00:0' + (width === 390 ? 5 : 7) + '.000', reply, ''].join('\n')
  const captions = await json(await api.post(apiRoot + 'caption-records', { multipart: {
    title: title + '（附時間字幕）',
    media: { name: 'meeting.wav', mimeType: 'audio/wav', buffer: recording() },
    captions: { name: 'meeting.vtt', mimeType: 'text/vtt', buffer: Buffer.from(cues) },
  } }))
  const record = async (meeting, length) => {
    expect(meeting.existing).toBe(false)
    const path = 'meetings/' + meeting.id
    const source = await json(await api.get(apiRoot + path + '/transcript'))
    expect(source).toHaveLength(length)
    const first = length === 99 ? 41 : 1
    const pair = source.slice(first - 1, first + 1)
    expect(pair.map(s => s.text)).toEqual([question, reply])
    return { path, pair, first, total: length, id: meeting.id }
  }
  return { text: await record(written, 99), timed: await record(captions, 2) }
}

async function session(browser, width) {
  const context = await browser.newContext({
    baseURL, serviceWorkers: 'block', locale: 'zh-TW', timezoneId: 'Asia/Taipei',
    viewport: { width, height: 800 },
  })
  const requests = [], blocked = []
  context.setDefaultTimeout(10_000)
  context.on('page', page => page.on('pageerror', error => blocked.push(error.message)))
  await context.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: async text => { window.localCopy = text } },
    })
  })
  await context.routeWebSocket('**/*', socket => { blocked.push('WebSocket'); socket.close() })
  await context.route('**/*', async route => {
    const req = route.request()
    const { origin, pathname } = new URL(req.url())
    const get = req.method() === 'GET' && /^\/(?:desk|meetings|assets|fonts|api\/v1\/(?:meetings|record-links|system\/chatgpt|cases|action-items|decisions))(?:\/|$)/.test(pathname)
    const draft = req.method() === 'POST' && (['preview', 'generate', 'save'].some(action => pathname === endpoint + action) || pathname === apiRoot + 'workspace/ai/proofread')
    const manual = req.method() === 'PATCH' && /^\/api\/v1\/meetings\/[\da-f-]+$/.test(pathname)
    const localEdit = req.method() === 'POST' && /^\/api\/v1\/meetings\/[\da-f-]+\/(minutes|transcript-edits|processing|review-candidates\/confirm)$/.test(pathname)
    if (origin !== baseURL || !(get || draft || manual || localEdit)) {
      blocked.push(req.method() + ' ' + pathname)
      return route.abort()
    }
    if (!get) requests.push({
      name: manual ? 'manual' : localEdit ? 'localEdit' : pathname.split('/').at(-1),
      body: req.postDataJSON(),
    })
    // The local test server can reset a connection during parallel chunk loads.
    // Retry only static assets on ECONNRESET. Never replay an API request.
    const maxRetries = get && pathname.startsWith('/assets/') ? 2 : 0
    const response = await route.fetch({ maxRedirects: 0, maxRetries })
    if (response.status() >= 300 && response.status() < 400) {
      blocked.push('Unexpected redirect from ' + pathname)
      return route.abort()
    }
    return route.fulfill({ response })
  })
  return { context, requests, blocked }
}

function minutesItems({ summary, highlights, decisions, actions, questions }) {
  return [summary, ...highlights, ...decisions, ...actions, ...questions]
}

function organize(page) {
  const panel = page.locator('.meeting-organize')
  const action = name => button(panel, name)
  const review = panel.locator('.minutes-review')
  const field = name => panel.getByLabel(name, { exact: true })
  const first = field('起始段落'), last = field('結束段落')
  const submit = panel.getByRole('button',{name:/^開始整理(?: \d+ 段)?$/})
  const summary = field('整理摘要')
  const response = name => page.waitForResponse(res => res.url() === baseURL + endpoint + name)
  const preview = async (name, data, start = 1, end = data.total) => {
    const pending = response('preview')
    if (name) await action(name).click()
    const result = await json(await pending)
    expect(result).toMatchObject({ first: start, last: end, total: data.total })
    expect(result.sources).toHaveLength(end - start + 1)
    expect(result.sources.filter(s => [question, reply].includes(s.text))).toMatchObject(
      data.pair.map(({ id, text }, i) => ({ id, number: data.first + i, text })))
    await expect(submit).toBeEnabled()
    return result
  }
  const choose = async data => {
    await preview('整理會議紀錄', data)
    if (data.total === 2) return
    await action('整理選項').click()
    await first.fill('41')
    await last.fill('42')
    await expect(submit).toHaveCount(0)
    await preview('套用選項', data, 41, 42)
    await expect(panel).not.toContainText('其他排程')
  }
  const generate = async () => {
    const pending = response('generate')
    await submit.click()
    const { content } = await json(await pending)
    for (const entry of minutesItems(content)) {
      await expect(review).toContainText(entry.text)
    }
    return content
  }
  const edit = async text => {
    await action('編輯整理稿').click()
    await summary.fill(text)
  }
  return { panel, action, review, field, first, last, submit, summary, response, preview, choose, generate, edit }
}

async function screenshot(page, label) {
  await page.evaluate(() => document.fonts.ready)
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), label).toBeLessThanOrEqual(1)
  if (screenshots) await page.screenshot({
    path: fileURLToPath(new URL('./results/organize-' + label + '-' + page.viewportSize().width + 'x' + page.viewportSize().height + '.png', import.meta.url)),
    animations: 'disabled',
  })
}

async function openFromList(page, data, saved = false) {
  await page.goto('/meetings')
  const row = page.locator('.wb-archive-link[href="/' + data.path + '"], .wb-archive-link[href^="/' + data.path + '?"]')
  await expect(row).toContainText('原文 ' + data.total + ' 段')
  await expect(row.locator('..')).toContainText(saved ? '有整理稿' : '整理會議紀錄')
  if (saved) await row.locator('..').getByRole('link', { name: /^查看整理結果/ }).click()
  else await row.click()
  await expect(page.locator('.meeting-organize')).toBeVisible()
}

async function fromDesk(page, data, saved = false) {
  await page.goto('/desk')
  const home = page.locator('.meeting-home')
  const title = home.locator('h2 a[href="/' + data.path + '"]')
  const entry = home.locator('a[href="/' + data.path + '?tab=minutes"]')
  await expect(button(home, '最近會議')).toHaveAttribute('aria-pressed', 'true')
  await expect(entry).toHaveText(saved ? '查看整理結果' : '整理會議紀錄')
  if (!saved) {
    await expect(entry).toBeInViewport({ ratio: 1 })
    await screenshot(page, 'home')
    await title.click()
    await expect(page).toHaveURL(baseURL + '/' + data.path)
    await expect(organize(page).action('整理會議紀錄')).toBeVisible()
    await page.goBack()
  }
  await home.getByRole('button', { name: saved ? /^有整理稿/ : /^待整理/ }).click()
  await expect(home.locator('h2 a[href="/meetings/' + silent.id + '"]')).toHaveCount(0)
  await entry.click()
  await expect(page).toHaveURL(baseURL + '/' + data.path + '?tab=minutes')
  if (saved) await expect(organize(page).review).toContainText(revised)
  else {
    await expect(organize(page).submit).toBeEnabled()
    await expect(organize(page).submit).toBeInViewport({ ratio: 1 })
  }
}

async function readPages(page, data) {
  const rows = page.locator('article.wb-utterance')
  const pageRange = page.locator('.transcript-pager select')
  await expect(rows).toHaveCount(40)
  const firstY = Math.round((await rows.first().boundingBox()).y)
  await pageRange.selectOption('1')
  await expect(rows.first()).toContainText(question)
  await expect(rows).toHaveCount(40)
  await pageRange.selectOption('2')
  await expect(rows).toHaveCount(19)
  await page.locator('.wb-meeting-search input').fill('兩店試辦')
  await expect(rows).toHaveCount(1)
  await expect(rows.first()).toHaveId('transcript-' + data.pair[1].id)
  await button(page, '清除搜尋').click()
  await expect(rows).toHaveCount(40)
  return firstY
}

async function locateQuote(page, data) {
  const { review } = organize(page)
  const before = page.url()
  const show = review.locator('[data-item=summary0] summary[title="查看原話"]')
  await show.click()
  const preview = page.getByRole('complementary', { name: '原話預覽' })
  await expect(preview).toContainText(reply)
  const locate = button(preview, '定位第 ' + (data.first + 1) + ' 段')
  await locate.click()
  const anchor = page.locator('#transcript-' + data.pair[1].id)
  await expect(anchor).toContainText(reply)
  await expect(anchor).toBeInViewport()
  await screenshot(page, data.total === 2 ? 'timed' : 'source')
  await button(page, '回到整理結果').click()
  await expect(page).toHaveURL(before)
  await expect(locate).toBeFocused()
  await expect(locate).toBeInViewport()
  await locate.press('Escape')
  await expect(show).toBeFocused()
}

async function downloadMarkdown(page, name = '匯出會議紀錄 Markdown') {
  const menu = page.locator('.wb-export-details')
  await menu.locator('summary').click()
  const [download] = await Promise.all([page.waitForEvent('download'), button(menu, name).click()])
  try {
    expect(download.suggestedFilename()).toMatch(/\.md$/)
    return await readFile(await download.path(), 'utf8')
  } finally { await download.delete() }
}

async function checkMinutesDownload(page, saved, ...excluded) {
  const markdown = await downloadMarkdown(page)
  for (const item of minutesItems(saved.content)) {
    const refs = item.citations.map(id => saved.sources.find(source => source.id === id).number)
    expect(markdown).toContain(item.text + ' [第 ' + refs.join(', ') + ' 段]')
  }
  expect(markdown).toContain('第 ' + saved.revision + ' 版')
  expect(markdown).toContain('第 41–42 段，共 99 段')
  for (const value of ['其他排程', personal, stale, ...excluded]) expect(markdown).not.toContain(value)
}

async function newRevision(page, text, saved, original) {
  const { action, edit, generate, preview, response, review } = organize(page)
  const second = '兩店試辦。晚間結果仍待補。'
  const scope = await preview('重新產生整理稿', text, 41, 42)
  expect(scope.revision).toBe(1)
  await generate()
  await edit(second)
  await action('採用並儲存').click()
  await action('取消').click()
  expect(await saved(text)).toEqual(original)
  await action('採用並儲存').click()
  const pending = response('save')
  await action('確認儲存新版').click()
  const latest = await json(await pending)
  expect(latest).toMatchObject({ revision: 2, content: { summary: { text: second } } })
  await action('上一版').click()
  await expect(review).toContainText(revised)
  await expect(action('修改整理稿')).toHaveCount(0)
  await checkMinutesDownload(page, original, second)
  await screenshot(page, 'previous')
  await action('下一版').click()
  await expect(review).toContainText(second)
  expect(await saved(text)).toEqual(latest)
  return latest
}

async function correctOneWord(page, text, read, previous, requests) {
  const { action, review, summary } = organize(page)
  const before = requests.length
  const corrected = previous.content.summary.text.replace('仍', '尚')
  expect(corrected).not.toBe(previous.content.summary.text)
  await action('修改整理稿').click()
  await expect(summary).toBeFocused()
  await expect(action('儲存新版')).toBeDisabled()
  await summary.fill(corrected)
  await checkMinutesDownload(page, previous, revised, corrected)
  await action('取消修改').click()
  await action('取消').click()
  await expect(summary).toHaveValue(corrected)
  await action('儲存新版').click()
  await expect(action('確認儲存新版')).toBeFocused()
  await screenshot(page, 'manual')
  const pending = page.waitForResponse(res =>
    res.url() === baseURL + apiRoot + text.path + '/minutes' && res.request().method() === 'POST')
  await action('確認儲存新版').click()
  const next = await json(await pending)
  const content = { ...previous.content, summary: { ...previous.content.summary, text: corrected } }
  expect(next).toMatchObject({ revision: 3, edited: true, content, sources: previous.sources })
  expect(await read(text)).toMatchObject({ summary: personal, minutes_revision: 3, action_items: [], decisions: [] })
  await action('上一版').click()
  await expect(review).toContainText(previous.content.summary.text)
  await expect(action('修改整理稿')).toHaveCount(0)
  expect(await read(text, '/minutes?revision=2')).toEqual(previous)
  await page.reload()
  await expect(review).toContainText(corrected)
  await checkMinutesDownload(page, next, revised, previous.content.summary.text)
  expect(requests.slice(before)).toEqual([{ name: 'localEdit', body: { expected_revision: 2, content } }])
}

async function noteConflict(context, page, width) {
  const other = await context.newPage()
  const update = '原文保留，晚間再聯絡。' + width
  const label = width === widths[0] ? '自己寫筆記' : '修改筆記'
  const edit = async view => {
    await view.goto('/meetings/' + plain.id)
    await organize(view).action(label).click()
    return view.getByRole('textbox', { name: '會議摘要', exact: true })
  }
  const manual = await edit(page)
  await manual.fill(update)
  const pending = await edit(other)
  await pending.fill(stale)
  await button(page, '儲存修改').click()
  await expect(page.locator('.wb-summary-text')).toHaveText(update)
  await button(other, '儲存修改').click()
  await expect(pending).toHaveValue(stale)
  await expect(other.locator('.minutes-note-conflict')).toContainText(update)
  await expect(button(other, '儲存修改')).toBeDisabled()
  await other.close()
}

async function checkTranscriptPlayer(page) {
  const player = page.locator('audio').first()
  const lines = page.locator('.wb-utterance .passage-content')
  await expect.poll(() => player.evaluate(a => a.readyState)).toBeGreaterThan(0)
  await player.evaluate(a => { a.playbackRate = 0.75 })
  await lines.first().click()
  await expect.poll(() => player.evaluate(a => !a.paused && a.currentTime < 1.5)).toBe(true)
  await lines.last().click()
  await expect.poll(() => player.evaluate(a => !a.paused && a.currentTime >= 2 && a.currentTime < 3)).toBe(true)
  await lines.last().click()
  await expect.poll(() => player.evaluate(a => a.paused && a.currentTime < 4)).toBe(true)
  await player.evaluate(a => { a.playbackRate = 2 })
  await lines.first().click()
  await expect.poll(() => player.evaluate(a => !a.paused && a.currentTime < 1.8)).toBe(true)
  await expect.poll(() => player.evaluate(a => a.paused && a.currentTime >= 1.98 && a.currentTime < 2.5)).toBe(true)
  await button(page, '標記此刻').click()
  await page.getByLabel('章名', {exact:true}).fill('交接重點')
  await page.getByLabel('說明（選填）').fill('等數據')
  const time = await page.locator('.listening-chapters form').innerText()
  await page.locator('#meeting-notes-tab').click()
  await page.locator('#meeting-transcript-tab').click()
  await expect(page.getByLabel('章名', {exact:true})).toHaveValue('交接重點')
  await expect(page.getByLabel('說明（選填）')).toHaveValue('等數據')
  expect(await page.locator('.listening-chapters form').innerText()).toBe(time)
  await button(page.locator('.listening-chapters'), '取消').click()
}

async function listenOnce(page,scope,end) {
  const player = page.locator('audio').first()
  await player.evaluate(node=>{ node.playbackRate=1; node.currentTime=0 })
  const url=page.url()
  await button(scope,'回聽').first().click()
  await expect.poll(()=>player.evaluate(node=>!node.paused && node.currentTime>=2 && node.currentTime<3.5)).toBe(true)
  await player.evaluate(node=>{node.playbackRate=3})
  await expect.poll(()=>player.evaluate(node=>node.paused?node.currentTime:0)).toBeGreaterThanOrEqual(end-0.02)
  expect(await player.evaluate(node=>node.currentTime)).toBeLessThan(end+0.55)
  expect(page.url()).toBe(url)
}

async function exercise(browser, api, width) {
  const { context, requests, blocked } = await session(browser, width)
  const { text, timed } = await seed(api, width)
  const page = await context.newPage()
  const current = organize(page)
  const { panel, action, response } = current
  const read = async (data, suffix = '') => json(await api.get(apiRoot + data.path + suffix))
  const saved = data => read(data, '/minutes')
  const journal = () => requests.map(req => req.name)

  try {
    await openFromList(page, text)
    const start = action('整理會議紀錄')
    await expect(start).toBeInViewport({ ratio: 1 })
    const launchY = Math.round((await start.boundingBox()).y)
    await screenshot(page, 'entry')
    const firstY = await readPages(page, text)
    expect(firstY).toBeLessThan(800)
    expect(journal()).toEqual([])
    expect(await saved(text)).toBeNull()

    await action('自己寫筆記').click()
    const manual = page.getByRole('textbox', { name: '會議摘要', exact: true })
    await manual.fill(personal)
    await button(page, '儲存修改').click()
    await expect(page.locator('.wb-summary-text')).toHaveText(personal)
    await expect(page.locator('.wb-summary-source')).toHaveText('使用者筆記')
    expect(requests).toEqual([{ name: 'manual', body: { summary: personal, expected_summary: null } }])
    const notes = await downloadMarkdown(page)
    expect(notes).toContain(personal)
    expect(notes).not.toContain('其他排程')

    await current.choose(text)
    expect(journal()).toEqual(['manual', 'preview', 'preview'])
    expect(requests[2].body).toEqual({ meeting_id: text.id, first: 41, last: 42, language: 'zh-TW', model: 'qa-only' })
    await expect(panel).toContainText('synthesized.account+minutes@example.invalid')
    const quotes = panel.locator('.minutes-sources')
    await action('整理選項').click()
    await action('核對使用內容 · 2 段').click()
    await expect(quotes.locator('li')).toHaveText([question, reply])
    await screenshot(page, 'preview')
    await action('返回選項').click()
    await action('套用選項').click()
    const content = await current.generate()
    expect(journal()).toEqual(['manual', 'preview', 'preview', 'generate'])
    expect(Object.keys(requests.at(-1).body)).toEqual(['token'])
    expect(await saved(text)).toBeNull()
    await screenshot(page, 'review')
    await locateQuote(page, text)
    await current.edit(revised)
    await panel.getByRole('button', { name: /^移除\s*待辦 1$/ }).click()
    await panel.getByRole('button', { name: /^復原\s*待辦 1$/ }).click()
    await expect(current.field('待辦 1')).toHaveValue(content.actions[0].text)

    // A colleague opens the same empty revision, generates and edits their own copy.
    const otherPage = await context.newPage()
    await openFromList(otherPage, text)
    const colleague = organize(otherPage)
    await colleague.choose(text)
    await colleague.generate()
    await colleague.edit(stale)
    expect(await saved(text)).toBeNull()
    const accepted = response('save')
    await action('採用並儲存').click()
    const original = await json(await accepted)
    expect(original).toMatchObject({
      revision: 1, first: 41, last: 42, total: 99, stale: false, edited: true,
      content: { ...content, summary: { text: revised, citations: text.pair.map(s => s.id) } },
    })
    expect(original.sources.map(s => s.id)).toEqual(text.pair.map(s => s.id))
    const conflict = colleague.response('save')
    await colleague.action('採用並儲存').click()
    expect((await conflict).status()).toBe(409)
    await expect(colleague.summary).toHaveValue(stale)
    await expect(colleague.panel.getByRole('alert')).toBeVisible()
    await screenshot(otherPage, 'conflict')
    await otherPage.close()
    expect(await saved(text)).toEqual(original)
    expect(await read(text)).toMatchObject({
      summary: personal, minutes_revision: 1, transcript_count: 99, decisions: [], action_items: [],
    })

    // Fresh navigation must use the saved version. No automatic re-generation.
    const before = journal()
    await openFromList(page, text, true)
    await expect(action('收合整理')).toBeVisible()
    await expect(current.review).toContainText(revised)
    await action('複製整理結果').click()
    const copy = await page.evaluate(() => window.localCopy)
    expect(copy).toContain(revised + ' [第 41, 42 段]')
    expect(copy).toContain('AI 起草，經人工修改。')
    expect(copy).not.toContain(personal)
    await checkMinutesDownload(page, original, content.summary.text)
    expect(await downloadMarkdown(page, '另存筆記 Markdown')).toEqual(notes)
    await screenshot(page, 'saved')
    await locateQuote(page, text)
    await fromDesk(page, text, true)
    expect(journal()).toEqual(before)
    expect(await saved(timed)).toBeNull()

    // Same wording, different meeting and time-based anchors. Discard this one.
    await fromDesk(page, timed)
    expect(journal()).toEqual([...before, 'preview'])
    expect(requests.at(-1).body).toEqual({ meeting_id: timed.id, first: 1, last: 2, language: 'zh-TW', model: 'qa-only' })
    await panel.getByLabel('整理前先校對').check()
    const generating = response('generate')
    await action('開始校對並整理').click()
    await expect(panel.getByRole('progressbar',{name:'正在接收 AI 回覆'})).toBeVisible()
    await json(await generating)
    await expect(current.review).toContainText('【待確認】')
    await button(panel,'查看 AI 校對建議 · 2').click()
    await expect(page.locator('.tr-results')).toBeInViewport()
    const sourceUrl=page.url()
    await button(page.locator('.tr-results'),'查看前後文').first().click()
    await expect(page.locator('.tr-evidence')).toContainText(question)
    expect(page.url()).toBe(sourceUrl)
    await button(page,'返回整理稿').click()
    await locateQuote(page, timed)
    await current.edit('捨棄這句，保留原場結果。')
    await action('捨棄草稿').click()
    await action('取消').click()
    await expect(current.summary).toHaveValue('捨棄這句，保留原場結果。')
    await action('捨棄草稿').click()
    await action('確認捨棄').click()
    await expect(current.review).toHaveCount(0)
    expect(await saved(timed)).toBeNull()
    expect(await saved(text)).toEqual(original)
    expect(journal().filter(name => name === 'save')).toHaveLength(2)
    await fromDesk(page, text, true)
    const previous = await newRevision(page, text, saved, original)
    await correctOneWord(page, text, read, previous, requests)
    expect(await read(text)).toMatchObject({ summary: personal, decisions: [], action_items: [] })

    await page.goto('/meetings/' + silent.id)
    await expect(page.getByRole('heading', { name: silent.title, exact: true })).toBeVisible()
    await expect(panel).toContainText('尚無原文')
    await expect(page.getByRole('button', { name: '整理會議紀錄', exact: true, disabled: false })).toHaveCount(0)
    await screenshot(page, 'silent')
    const interrupted = { ...failed, path: 'meetings/' + failed.id, first: 1, total: 2 }
    interrupted.pair = await read(interrupted, '/transcript')
    await page.goto('/' + interrupted.path)
    await expect(page.getByRole('heading', { name: failed.title, exact: true })).toBeVisible()
    await expect(start).toBeInViewport()
    await current.choose(interrupted)
    expect(await read(interrupted)).toMatchObject({ status: 'failed', summary: '中斷前已存的筆記。' })
    expect(await saved(interrupted)).toBeNull()
    await noteConflict(context, page, width)
    await page.goto('/' + timed.path + '?tab=transcript')
    await checkTranscriptPlayer(page)
    await page.locator('.tr-main').click()
    const queue = page.locator('.tr-review')
    await expect(queue).toContainText(reply)
    await page.emulateMedia({colorScheme:'dark'})
    await queue.scrollIntoViewIfNeeded()
    await screenshot(page,'priority-review')
    await listenOnce(page,queue,width===390?5:7)
    await button(queue, '校正原句').first().click()
    const editor = page.getByRole('dialog', { name: /校正原句/ })
    await editor.getByRole('textbox').fill('不同意兩店試辦。')
    await button(editor, '儲存校正').click()
    await expect(editor).toHaveCount(0)
    await expect(page.locator('.passage-content').last()).toHaveText('不同意兩店試辦。')
    await expect(queue.getByText('不同意兩店試辦。')).toHaveCount(0)
    await page.reload()
    await page.locator('.tr-main').click()
    await expect(queue.getByText('不同意兩店試辦。')).toHaveCount(0)
    const lastRow = page.locator('.wb-utterance').last()
    await lastRow.locator('.wb-passage-toggle').click()
    await button(lastRow,'校正原句').click()
    await editor.locator('summary').click()
    await button(editor, '還原這版文字').click()
    await expect(editor.getByRole('textbox')).toHaveValue(reply)
    await button(editor, '儲存校正').click()
    await expect(editor).toHaveCount(0)
    await expect(page.locator('.passage-content').last()).toHaveText(reply)
    await button(lastRow,'隱藏這段').click()
    await button(page.getByRole('dialog',{name:/隱藏這段/}),'確認隱藏').click()
    await expect(page.locator('.passage-content')).toHaveCount(1)
    await page.reload()
    await button(queue,'已隱藏 · 1').click()
    await expect(queue).toContainText(reply)
    await button(queue,'還原這段').click()
    await expect(page.locator('.passage-content').last()).toHaveText(reply)
    const background = await context.newPage()
    await background.goto('/' + timed.path + '?tab=transcript')
    const beforeSettings=journal().length
    await background.locator('.wb-export-details > summary').first().click()
    await button(background,'會議 AI 設定').click()
    const settings=background.getByRole('dialog',{name:'本場 AI 設定'})
    await expect(settings).toBeVisible()
    await expect(button(settings,'校對並整理')).toHaveCount(0)
    await button(settings,'關閉').click()
    expect(journal()).toHaveLength(beforeSettings)
    await background.close()
    await page.locator('.tr-main').click()
    await button(queue, 'AI 校對…').click()
    expect(journal()).toHaveLength(beforeSettings)
    await page.route('**/api/v1/workspace/ai/codex-audio', route => {
      expect(route.request().postDataJSON()).toEqual({})
      return route.fulfill({ json: { status:'ready',email:'demo@example.test',
        models:[{ model:'test-voice',generation:'a'.repeat(64) }] } })
    })
    await button(queue, '使用 Codex 核對原音…').click()
    await expect(queue).toContainText('demo@example.test')
    await expect(queue).toContainText('test-voice')
    await expect(queue).toContainText('自動分批核對')
    await expect(queue).toContainText('前後各最多 5 句文字')
    await queue.getByLabel('複聽範圍').selectOption('full')
    await queue.locator('.review-listen').scrollIntoViewIfNeeded()
    await screenshot(page,'codex')
    await queue.getByLabel('使用 Codex 核對原音').click()
    await expect(queue.getByLabel('複聽範圍')).toHaveCount(0)
    expect(journal()).toHaveLength(beforeSettings)
    const recheck=queue.getByLabel('重新校對已核對的段落')
    if(await recheck.count())await recheck.check()
    await button(queue,'開始校對').click()
    const running=queue.locator('.review-setup .review-progress')
    await expect(running).toContainText('已接收 13 字元')
    await expect(running.getByRole('timer')).toHaveText(/已用時 00:0[12]/)
    await expect(button(running,'停止')).toBeEnabled()
    await running.scrollIntoViewIfNeeded()
    await screenshot(page,'proofreading')
    await expect(running).toHaveCount(0)
    const reviewState=page.locator('.meeting-processing')
    await expect(reviewState).toContainText('AI 校對建議 · 2')
    expect(await saved(timed)).toBeNull()
    await page.reload()
    await button(reviewState,'AI 校對建議 · 2').click()
    await listenOnce(page,reviewState,width===390?5:7)
    await screenshot(page,'ai')
    await expect(reviewState.getByRole('checkbox')).toHaveCount(2)
    await action('整理會議紀錄').click()
    await expect(panel).toContainText('已校對，沿用結果')
    await current.generate()
    await expect(current.review).toContainText('【待確認】')
    const adopting=response('save')
    await action('採用並儲存').click()
    await json(await adopting)
    const checks=reviewState.getByRole('button',{name:/整理稿待確認/})
    await checks.click()
    await button(reviewState,'查看引用原句 · 2').first().click()
    await expect(reviewState.locator('.tr-evidence')).toContainText(reply)
    await screenshot(page,'checks')
    const originalSummary=(await saved(timed)).content.summary.text
    expect(originalSummary).toContain('【待確認】')
    await button(reviewState,'確認現稿並移除待確認').first().click()
    await expect.poll(async()=>(await saved(timed)).content.summary.text).toBe(originalSummary.replaceAll('【待確認】',''))
    await expect(reviewState.getByRole('alert')).toHaveCount(0)
    await button(reviewState,'AI 校對建議 · 2').click()
    await reviewState.getByRole('checkbox').first().check()
    await button(reviewState,'套用所選修正 · 1').click()
    await expect(page.locator('.passage-content').last()).toHaveText(reply.replace('只同意', '不同意'))
    await expect(reviewState).toContainText('AI 校對建議 · 1')
    await expect(reviewState).not.toContainText('原句已變更')
    await expect(reviewState).toContainText('核對店數')
    await button(reviewState,'保留原文').first().click()
    await expect(reviewState).toContainText('目前沒有待處理的 AI 校對建議')
    expect(journal().filter(name=>name==='proofread')).toHaveLength(2)
    expect(journal().filter(name => name === 'generate')).toHaveLength(5)
    expect(journal().filter(name => name === 'save')).toHaveLength(4)
    // A local decision never edits the transcript and survives a reload.
    await page.goto('/'+text.path+'?tab=transcript')
    await page.locator('.tr-main').click()
    const candidate = queue.locator('li').filter({hasText:reply})
    await button(candidate,'原句正確').click()
    await expect(candidate).toHaveCount(0)
    await page.reload()
    await page.locator('.tr-main').click()
    await expect(queue).toContainText('目前沒有需要優先核對的段落')
    expect((await read(text,'/transcript')).some(p=>p.text===reply)).toBe(true)
    const promo='歡迎按讚訂閱測試頻道'
    const noisy=await json(await api.post(apiRoot+'written-records',{data:{
      title:'門市交接與口播 '+width,kind:'transcript',passages:[promo,'下次會議改在門市舉行。',promo].map((text,i)=>({text,locator:'段落 '+i}))
    }}))
    await page.goto('/meetings/'+noisy.id+'?tab=transcript')
    await page.locator('.tr-main').click()
    await expect(queue.locator('li').filter({hasText:'疑似無關口播'})).toHaveCount(2)
    await button(queue,'AI 校對…').click()
    await button(queue,'開始校對').click()
    await expect(reviewState).toContainText('建議隱藏 · 2')
    await expect(page.locator('.passage-content')).toHaveCount(3)
    await expect(reviewState.getByRole('checkbox')).toHaveCount(2)
    await screenshot(page,'suggested-hides')
    await reviewState.getByRole('checkbox').last().uncheck()
    await button(reviewState,'隱藏所選 (1)').click()
    await expect(page.locator('.passage-content')).toHaveCount(2)
    await button(reviewState,'保留所選').click()
    await expect(reviewState).toContainText('目前沒有待處理的 AI 校對建議')
    await page.reload()
    await button(queue,'已隱藏 · 1').click()
    await button(queue,'還原這段').click()
    await expect(page.locator('.passage-content')).toHaveCount(3)
    // Run the real polling path on a separate disposable automatic job.
    const auto=await json(await api.post(apiRoot+'written-records',{
      headers:{Origin:baseURL,'X-Meethen-Process':JSON.stringify({automatic:true,workflow:'review'})},
      data:{title:'自動校對 '+width,kind:'transcript',
        passages:[question,reply,...Array.from({length:41},(_,i)=>'測試提案 '+i+' 交接 '+width)].map(text=>({text}))},
    }))
    await page.goto('/meetings/'+auto.id+'?tab=transcript')
    const live=queue.locator('.meeting-processing .review-progress')
    await expect(live).toContainText('正在接收 AI 回覆')
    await expect(live).toContainText('第 1–43 句')
    await expect(live.getByRole('timer')).toBeVisible()
    await expect(button(live,'暫停')).toBeEnabled()
    await live.scrollIntoViewIfNeeded()
    await screenshot(page,'automatic')
    await expect(live).toHaveCount(0)
    await expect(queue).toContainText('AI 校對建議 · 2')
    await page.waitForLoadState('networkidle')
    expect(blocked).toEqual([])
    console.log(JSON.stringify({ width, launchY, firstY, selected: [41, 42], revision: (await saved(text)).revision, requests: journal() }))
  } finally {
    if (blocked.length) console.error('Unexpected browser requests/errors', blocked)
    await context.close()
  }
}

if (suite !== 'organize' || !silent?.id || !failed?.id || !plain?.id) throw new Error('Use --organize with the disposable QA launcher.')
const api = await request.newContext({ baseURL, maxRedirects: 0 })
try {
  const records = await json(await api.get(apiRoot + 'meetings?include_archived=true'))
  expect(records).toHaveLength(3)
  expect(records.find(row => row.id === silent.id)).toMatchObject({ ...silent, transcript_count: 0, minutes_revision: 0 })
  expect(records.find(row => row.id === failed.id)).toMatchObject({ ...failed, transcript_count: 2, minutes_revision: 0 })
  const browser = await chromium.launch({ channel: 'chrome', args: ['--disable-background-networking'] })
  try {
    for (const width of widths) await exercise(browser, api, width)
  } finally { await browser.close() }
} finally { await api.dispose() }
