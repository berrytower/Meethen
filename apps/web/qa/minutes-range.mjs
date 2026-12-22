// node apps/web/qa/minutes-range.mjs — build in memory and intercept every request.
import { chromium, expect } from '@playwright/test'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'

process.chdir(fileURLToPath(new URL('../', import.meta.url)))
const bundle = await build({ logLevel: 'error', build: { write: false } })
const assets = new Map([bundle].flat().flatMap(result => result.output.map(file => ['/' + file.fileName, file])))
const mime = { html: 'text/html', js: 'text/javascript', css: 'text/css', svg: 'image/svg+xml' }
const origin = 'http://127.0.0.1:8464'
const subscription = { account_id: 'qa', email: 'range@example.invalid', model: 'sample' }
const rows = Array.from({ length: 99 }, (_, i) => ({
  id: 'p' + (i + 1), number: i + 1, sequence: i, text: '合成原文第 ' + (i + 1) + ' 段。', locator: '第 ' + (i + 1) + ' 段',
}))
const meeting = {
  id: 'range', title: '北區兩店試辦交接', status: 'ready', written_record: { kind: 'transcript' },
  transcript_count: rows.length, minutes_revision: 0, created_at: '2026-12-13T08:00:00Z', duration_ms: null,
  speakers: [], action_items: [], decisions: [], keywords: [], open_questions: [],
}
const reads = {
  '/meetings/range/processing': { options:{},status:'idle',review:{},suggestions:[] },
  '/meetings/range/review-candidates': {items:[],total:0,scanned:99,version:'v'},
  '/meetings/range/local-review': { cases: [], meetings: [], saved: [] },
  '/meetings': [], '/meetings/range': meeting,
  '/meetings/range/transcript-window': { page: 1, total: rows.length, anchors: ['1', '41', '81'], rows: rows.slice(0, 40) },
  '/system/chatgpt': { status: 'connected', ...subscription },
  '/system/chatgpt/models': [{ id: subscription.model, name: 'Sample model', is_default: true }],
}

async function trial(browser, width, height, language, reducedMotion = 'no-preference') {
  const page = await browser.newPage({ viewport: { width, height }, locale: language, reducedMotion, serviceWorkers: 'block' })
  const failures = [], previews = []
  page.on('pageerror', error => failures.push(error.message))
  await page.routeWebSocket('**/*', ws => { failures.push('WebSocket'); ws.close() })
  await page.route('**/*', async route => {
    const request = route.request()
    const { origin: host, pathname } = new URL(request.url())
    if (host === origin && request.method() === 'GET') {
      const asset = assets.get(pathname === '/meetings/range' ? '/index.html' : pathname)
      if (asset) {
        let body = asset.type === 'asset' ? Buffer.from(asset.source) : asset.code
        if (asset.fileName === 'index.html') body = body.toString().replace('<head>',
          '<head><meta name="meethen-mode" content="text"><meta name="meethen-drafts" content="subscription">')
        return route.fulfill({ body, contentType: mime[asset.fileName.split('.').pop()] })
      }
      if (/^\/fonts\/ibm-plex-sans-latin-(400|500|600)-normal\.woff2$/.test(pathname))
        return route.fulfill({ path: 'public' + pathname, contentType: 'font/woff2' })
      const data = reads[pathname.slice('/api/v1'.length)]
      if (data) return route.fulfill({ json: data })
    }
    if (host === origin && request.method() === 'POST' && pathname === '/api/v1/workspace/ai/minutes/preview') {
      const { first, last } = request.postDataJSON()
      previews.push([first, last])
      return route.fulfill({ json: { first, last, revision: 0, total: rows.length, token: 'qa', subscription,
        sources: rows.slice(first - 1, last) } })
    }
    failures.push(request.method() + ' ' + pathname)
    return route.abort()
  })
  await page.addInitScript(lang => localStorage.setItem('meethen-language', lang), language)
  await page.goto(origin + '/meetings/range')
  const second = page.locator('#transcript-p2')
  await expect(second).toBeVisible()
  await page.evaluate(() => document.fonts.ready)
  const initial = await second.boundingBox()
  await page.locator('[aria-controls="meeting-minutes"]').click()
  const panel = page.locator('#meeting-minutes')
  const toggle = panel.locator('.more-options')
  const fields = panel.getByRole('spinbutton')
  const submit = panel.locator('.begin-minutes')
  const en = language==='en'
  const apply = panel.getByRole('button',{name:en?'Apply options':'套用選項'})
  await expect(submit).toBeEnabled()
  const wide = width >= 1180
  const top = async () => (await second.boundingBox()).y
  await toggle.focus()
  const before = await top()
  await toggle.press('Enter')
  await expect(toggle).toBeFocused()
  await expect(fields).toHaveCount(2)
  const after = await top()
  if(wide) {
    expect(after).toBe(before)
    expect(await second.boundingBox()).toEqual(initial)
  }
  await fields.first().fill('0')
  await expect(apply).toBeDisabled()
  await expect(panel.getByRole('alert')).toBeVisible()
  await fields.last().fill('42')
  await fields.first().fill('41')
  await expect(apply).toBeEnabled()
  expect(previews).toEqual([[1,99]])
  await apply.click()
  await expect(submit).toBeEnabled()
  await expect(submit).toContainText('2')
  await toggle.press('Enter')
  await panel.getByRole('button',{name:/核對使用內容|Review source text/}).click()
  const selected = panel.locator('.minutes-sources ol')
  await expect(selected.locator('li')).toHaveText(rows.slice(40, 42).map(row => row.text))
  if (wide) expect(await second.boundingBox()).toEqual(initial)
  await toggle.click()
  await expect(selected).toHaveCount(0)
  await toggle.click()
  await expect(fields.first()).toHaveValue('41')
  await expect(fields.last()).toHaveValue('42')
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  expect(previews).toEqual([[1, 99], [41, 42]])
  expect(failures).toEqual([])
  console.log({ width, height, language, reducedMotion, before, after })
  await page.close()
}

const browser = await chromium.launch({ channel: 'chrome', args: ['--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND'] })
try {
  await trial(browser, 1366, 768, 'zh-TW')
  await trial(browser, 1920, 1080, 'en')
  await trial(browser, 1280, 800, 'en')
  await trial(browser, 683, 384, 'zh-TW')
  await trial(browser, 390, 844, 'en', 'reduce')
} finally { await browser.close() }
