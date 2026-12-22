// Run via workspace_scenarios.py with a fresh store and fictional records.
import { chromium, expect, request } from '@playwright/test'
import { fileURLToPath } from 'node:url'
import { baseURL, button, screenshots, stories, suite, verifyEmpty } from './workspace-session.mjs'

if (suite !== 'scenarios') throw Error('Use the disposable launcher.')
await verifyEmpty()
const api = await request.newContext({ baseURL, maxRedirects: 0 })
async function create(path, data) {
  const response = await api.post('/api/v1/' + path, { data })
  expect(response.ok(), path + ' ' + response.status()).toBeTruthy()
  return response.json()
}

async function seed() {
  const { records } = stories.find(s => s.code === 'A')
  const ids = []
  for (const record of records.slice(1, 4)) {
    const [title, date, ...lines] = record.split('\n')
    const [year, month, day] = date.match(/\d+/g)
    const passages = lines.filter(Boolean).map((line, i) => {
      const [speaker, text] = line.split('　')
      return { text, speaker, locator: 'L' + (i + 1) }
    })
    const row = await create('written-records', {
      title, kind: 'transcript', passages,
      meeting_date: [year, month.padStart(2, '0'), day.padStart(2, '0')].join('-'),
    })
    ids.push(row.id)
  }
  const folder = await create('cases', { title: '排練區', meeting_ids: ids.slice(0, 2) })
  return { folder, ids }
}

async function task(page, scope, label) {
  await button(scope, '建立待辦').click()
  const dialog = page.getByRole('dialog')
  await dialog.locator('textarea').fill(label)
  await button(dialog, '確認建立正式待辦').click()
  await expect(dialog.getByRole('status')).toContainText(label)
}

async function exercise(browser, folder, ids) {
  const context = await browser.newContext({
    baseURL, locale: 'zh-TW', viewport: { width: 1280, height: 800 }, serviceWorkers: 'block',
  })
  const failures = []
  context.setDefaultTimeout(8000)
  await context.routeWebSocket('**/*', socket => { failures.push('WebSocket'); socket.close() })
  await context.route('**/*', async route => {
    const req = route.request()
    const { origin, pathname } = new URL(req.url())
    const allowed = {
      GET: /^\/(?:assets|fonts|desk|followups|meetings|workspace|api\/v1\/(?:cases|meetings|record-links|action-items|decisions|system\/chatgpt))(?:\/|$)/,
      POST: /^\/api\/v1\/(?:workspace\/search|action-items(?:\/from-passage|\/[\da-f-]+\/progress)?)$/,
      PATCH: /^\/api\/v1\/action-items\/[\da-f-]+$/,
    }
    const removeOwn = req.method() === 'DELETE' && ids.some(id => pathname === '/api/v1/meetings/' + id + '/permanent')
    if (origin !== baseURL || !(removeOwn || allowed[req.method()]?.test(pathname))) {
      failures.push(req.method() + ' ' + pathname)
      return route.abort()
    }
    const response = await route.fetch({ maxRedirects: 0 })
    if (response.status() >= 300) {
      failures.push(response.status() + ' ' + pathname)
      return route.abort()
    }
    return route.fulfill({ response })
  })
  const page = await context.newPage()
  page.on('pageerror', error => failures.push(error.message))
  const name = '確認四樓排班表'
  const personal = '週五前詢問報價'
  const progress = '已詢問總務，等回覆。'
  const query = '?case=' + folder.id
  const search = async (scope, count) => {
    await page.goto('/workspace' + scope)
    const field = page.getByRole('searchbox', { name: '搜尋這批紀錄' })
    await field.fill('晚班交接表')
    await field.press('Enter')
    await expect(page.locator('.verify-results article')).toHaveCount(count)
  }
  try {
    await search('', 3)
    await search(query, 2)
    await expect(page.locator('.verify-results')).not.toContainText('展演廳')
    await expect(page.locator('.verify-scope a[href^="/meetings/' + ids[1] + '"]').first()).toHaveAttribute('href', '/meetings/' + ids[1] + query)
    const quote = page.locator('blockquote').filter({ hasText: '改由盧苡安' })
    await expect(quote.locator('a[href*="segment="]').first()).toHaveAttribute('href', new RegExp(ids[1]))
    await expect(quote.locator('a[href*="segment="]').first()).toHaveAttribute('href', new RegExp('case=' + folder.id))
    await task(page, quote, name)
    const [detail] = await Promise.all([
      page.waitForResponse(r => new URL(r.url()).pathname === '/api/v1/meetings/' + ids[1]),
      page.goto('/meetings/' + ids[1] + query),
    ])
    expect(new URL(detail.url()).searchParams.get('case_id')).toBe(folder.id)
    expect((await detail.json()).action_items.map(item => item.task)).toContain(name)
    await page.goto('/followups')
    await task(page, page, personal)
    await page.goto('/followups' + query)
    const row = page.getByRole('article').filter({ hasText: name })
    await expect(row).toBeVisible()
    await expect(page.locator('main')).not.toContainText(personal)
    await row.locator('.fu-progress summary').click()
    await row.locator('.fu-progress textarea').fill(progress)
    await button(row, '儲存進度').click()
    await expect(row.locator('.fu-note')).toHaveText(progress)
    await button(row, '標為完成').click()
    await expect(page.locator('.fu-complete')).toContainText(name)
    await page.reload()
    await page.locator('.fu-complete > summary').click()
    await button(row, '重開這筆').click()
    await expect(button(row, '標為完成')).toBeVisible()
    await page.goto('/followups')
    await expect(row.locator('.fu-note')).toHaveText(progress)
    await expect(page.getByRole('article')).toHaveCount(2)
    if (screenshots) await page.screenshot({ path: fileURLToPath(new URL('results/tasks.png', import.meta.url)) })
    const items = await (await api.get('/api/v1/action-items')).json()
    expect(items.find(item => item.task === personal)).toMatchObject({ meeting_id: null, case_id: null })
    expect(items.find(item => item.task === name)).toMatchObject({
      meeting_id: ids[1], case_id: folder.id, workflow_status: 'open', followup: { body: progress },
    })
    // Only meetings created by this run can be deleted.
    const remove = async (id, related) => {
      await page.goto('/meetings')
      const entry = page.locator('.wb-archive-item').filter({ has: page.locator('a[href^="/meetings/' + id + '"]') })
      await entry.hover()
      await entry.getByRole('button', { name: /^刪除會議/ }).click()
      const dialog = page.getByRole('dialog')
      const option = dialog.getByRole('checkbox')
      await expect(option).not.toBeChecked()
      if (related) await option.check()
      const [resp] = await Promise.all([
        page.waitForResponse(r => r.request().method() === 'DELETE'),
        button(dialog, '永久刪除').click(),
      ])
      expect(resp.ok()).toBeTruthy()
      expect(resp.url()).toBe(baseURL + '/api/v1/meetings/' + id + '/permanent' + (related ? '?delete_related=true' : ''))
      await expect(entry).toHaveCount(0)
    }
    await remove(ids[1], false)
    await page.goto('/followups')
    await expect(row.locator('.fu-note')).toHaveText(progress)
    await button(row, '標為完成').click()
    await expect(page.locator('.fu-complete')).toContainText(name)
    await search('', 2)
    const extra = '另查二樓'
    await task(page, page.locator('blockquote').filter({ hasText: '改由林汀' }), extra)
    await remove(ids[2], true)
    const kept = await (await api.get('/api/v1/action-items')).json()
    expect(kept).toHaveLength(2)
    expect(kept.find(item => item.task === name)).toMatchObject({
      meeting_id: null, evidence_segment_ids: [], workflow_status: 'done', followup: { body: progress },
    })
    expect(kept.some(item => item.task === personal)).toBeTruthy()
    expect(failures).toEqual([])
    console.log('Scoped search, sourced and personal tasks, progress, completion, reopen and both deletion choices passed.')
  } finally {
    if (failures.length) console.error('Unexpected browser activity', failures)
    await context.close()
  }
}

try {
  const { folder, ids } = await seed()
  const browser = await chromium.launch({ channel: 'chrome', args: ['--disable-background-networking'] })
  try { await exercise(browser, folder, ids) } finally { await browser.close() }
} finally { await api.dispose() }
