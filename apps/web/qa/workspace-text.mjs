// node apps/web/qa/workspace-text.mjs --screenshots
// Start and reopen a clean workspace without signing in or contacting a provider.
import { chromium, expect } from '@playwright/test'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:net'
import { basename, dirname, join, resolve } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const root = realpathSync(fileURLToPath(new URL('../../../', import.meta.url)))
const web = process.argv.includes('--web') ? resolve(process.argv[process.argv.indexOf('--web')+1]) : join(root, 'apps/web/dist')
const windows = process.platform === 'win32'
const python = join(root, '.venv', windows ? 'Scripts/python.exe' : 'bin/python')
const cache = join(root, '.cache')
const port = 8484
const baseURL = 'http://127.0.0.1:' + port
const button = (scope, name) => scope.getByRole('button', { name, exact: true })
const records = [
  { name: '借用櫃台晨會', text: '借用證請到二樓服務台領取。', ext: '.txt', mime: 'text/plain' },
  { name: '值班補充', text: '借用證只發給本人，代領另議。', ext: '.vtt', mime: 'text/vtt' },
]
const sampleTitles = ['範例｜門市試辦審查', '範例｜門市進度會議']
const samplePath = '/api/v1/written-records/samples/store-pilot'
const rejectedAudio = Buffer.from('RIFF0000WAVE')
// Only a fictional, uninstalled model is available. No request reaches a model provider.
const demoRepo = 'Example/Small'
const localModels = '/api/v1/workspace/models/local'
const simulated = new Map([
  ['/api/v1/workspace/models', [
    { source: 'managed', kind: 'llm', name: demoRepo, repo: demoRepo, id: 'managed:' + demoRepo, revision: 'main', available: false },
  ]],
  [localModels, { loaded: [], loading: '', waiting: 0, errors: {}, history: [],
    downloads: { [demoRepo]: { id: 'test-attempt', revision: 'demo-v2', state: 'downloading', done: 10, total: 20 } } }],
  ['/api/v1/workspace/hardware', {
    gpu: '', free: 0, total: 0, ram: 1, ramFree: 1, diskTotal: 1, diskFree: 1, wslc: false,
    policy: { gpu: 0.8, precision: 'auto', idle: 180, context: 4096, mode: 'manual', parallel: false },
  }],
  ['/api/v1/workspace/hardware/wsl', { state: 'unsupported', ram: null, distros: [], sessions: [] }],
])
const steps = []
const failures = []
const uploads = []
const requests = []

async function portFree() {
  const probe = createServer()
  probe.listen(port, '127.0.0.1')
  await once(probe, 'listening')
  await new Promise(resolve => probe.close(resolve))
}

async function read(path) {
  const response = await fetch(baseURL + '/api/v1/' + path, { redirect: 'error', signal: AbortSignal.timeout(6000) })
  expect(response.ok).toBe(true)
  return response.json()
}

async function session(store, restart) {
  // Never attach to an existing service, even when that service has no meetings.
  await portFree()
  const home = join(dirname(store), 'test-account')
  const args = [join(root, 'apps/web/qa/text_session.py'), '--store', store, '--port', String(port), '--web', web]
  const child = spawn(python, args, {
    windowsHide: true, cwd: store, stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, PYTHONPATH: join(root, 'apps/api'), PYTHONUTF8: '1', MEETHEN_CHATGPT_HOME: home },
  })
  const closed = once(child, 'close')
  let log = ''
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding('utf8')
    stream.on('data', chunk => { log += chunk })
  }
  try {
    let ready = false
    for (let attempt = 0; attempt < 300 && !ready; attempt++) {
      if (child.exitCode !== null || child.signalCode !== null) break
      await wait(100)
      if (log.includes(baseURL + '/desk') && log.includes(join(store, 'meethen.db'))) {
        const response = await fetch(baseURL + '/desk', { redirect: 'error', headers: { Accept: 'text/html' }, signal: AbortSignal.timeout(1000) }).catch(() => null)
        ready = !!response?.ok && (await response.text()).includes('name="meethen-mode" content="text"')
      }
    }
    if (!ready || !existsSync(join(store, 'meethen.db'))) throw Error('Isolated text service did not start: ' + log)
    if (!restart) {
      for (const path of ['meetings?include_archived=true', 'cases', 'action-items']) {
        expect(await read(path)).toEqual([])
      }
    } else await preserved()
    await exercise(restart)
    await preserved()
    expect(existsSync(home)).toBe(false)
  } finally {
    child.stdin.end()
    await closed
    await portFree()
  }
}

async function preserved() {
  const rows = await read('meetings?include_archived=true')
  expect(rows).toHaveLength(records.length + sampleTitles.length)
  for (const title of sampleTitles) {
    expect(rows.find(row => row.title === title)).toMatchObject({ status: 'ready', media_available: false })
  }
  for (const record of records) {
    const current = rows.find(row => row.id === record.id)
    expect(current).toMatchObject({ title: record.name, status: 'ready', media_available: false })
    const passages = await read('meetings/' + record.id + '/transcript')
    expect(passages.map(row => row.text)).toEqual([record.text])
  }
}

async function exercise(restart) {
  const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--disable-background-networking'] })
  try {
    const context = await browser.newContext({
      baseURL, locale: 'zh-TW', serviceWorkers: 'block', viewport: { width: restart ? 390 : 1280, height: 840 },
    })
    await context.addInitScript(() => {
      let preview
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
        writeText: async text => { preview = text }, readText: async () => preview,
      } })
    })
    await context.routeWebSocket('**/*', socket => { failures.push('WebSocket'); socket.close() })
    context.setDefaultTimeout(8000)
    context.on('page', page => page.on('pageerror', error => failures.push(error.message)))
    const management = []
    await context.route('**/*', async route => {
      const req = route.request()
      const { origin, pathname } = new URL(req.url())
      if (origin === baseURL && req.method() === 'POST' && pathname === localModels) {
        const { action, repo, revision, id } = req.postDataJSON()
        if (action === 'cancel' && repo === demoRepo && id === 'test-attempt' && revision === 'demo-v2') {
          simulated.get(localModels).downloads = {}
          return route.fulfill({ json: simulated.get(localModels) })
        }
      }
      if (origin === baseURL && req.method() === 'GET' && simulated.has(pathname)) {
        if (pathname === localModels || pathname.includes('/workspace/hardware')) management.push(pathname)
        return route.fulfill({ json: simulated.get(pathname) })
      }
      const view = /^\/(?:desk|system|workspace|meetings|assets|fonts)(?:\/|$)/.test(pathname)
      const data = /^\/api\/v1\/(?:meetings|cases|decisions|action-items|record-links)(?:\/|$)/.test(pathname)
        || /^\/api\/v1\/workspace\/(?:speech|preferences|providers|minutes-clients)$/.test(pathname)
        || pathname === '/api/v1/search/transcript'
        || pathname === '/api/v1/assistant/reminders'
        || pathname === '/api/v1/system/chatgpt'
        || records.some(row => row.id && pathname === '/api/v1/workspace/speech/meetings/' + row.id)
      const submit = /^\/api\/v1\/(?:written-records|caption-records)$/.test(pathname) || pathname === samplePath
      const checkDuplicate = pathname === '/api/v1/imports/preview'
      const initialize = pathname === '/api/v1/workspace/preferences/initial-script' && new URL(req.url()).search === '?script=zh-TW'
      const allowed = req.method() === 'GET' && (view || data) || req.method() === 'POST' && (submit || checkDuplicate || initialize)
      if (origin !== baseURL || !allowed || req.postDataBuffer()?.includes(rejectedAudio)) {
        failures.push(req.method() + ' ' + pathname)
        return route.abort()
      }
      if (req.method() === 'POST' && !checkDuplicate) requests.push(pathname)
      return route.continue()
    })
    const page = await context.newPage()
    const dialog = page.getByRole('dialog')
    async function shot(name, anchor) {
      if (anchor) await anchor.scrollIntoViewIfNeeded()
      expect(failures).toEqual([])
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), name).toBe(true)
      const key = name + '-' + page.viewportSize().width
      steps.push(key)
      if (process.argv.includes('--screenshots')) await page.screenshot({
        path: fileURLToPath(new URL('./results/text-' + key + '.png', import.meta.url)), animations: 'disabled',
      })
    }
    async function load(path) {
      await page.goto(path)
      await expect(page.locator('meta[name="meethen-mode"]')).toHaveAttribute('content', 'text')
      await expect(page.locator('meta[name="meethen-speech"]')).toHaveAttribute('content', 'local')
      await expect(page.locator('meta[name="meethen-preferences"]')).toHaveAttribute('content', '1')
      await expect(page.locator('meta[name="meethen-drafts"]')).toHaveAttribute('content', 'subscription')
    }
    async function add(record) {
      const captions = record.ext === '.vtt'
      const contents = captions ? 'WEBVTT\n\n00:00:01.000 --> 00:00:04.000\n' + record.text + '\n' : record.text
      const path = '/api/v1/' + (captions ? 'caption-records' : 'written-records')
      await dialog.getByLabel('選擇或拖入會議檔案').setInputFiles({
        name: record.name + record.ext, mimeType: record.mime, buffer: Buffer.from(contents),
      })
      await expect(dialog.getByLabel('會議名稱')).toHaveValue(record.name)
      await expect(dialog.getByText(record.name + record.ext, { exact: true })).toBeVisible()
      await expect(dialog.locator('input[type=file]:visible')).toHaveCount(0)
      const submit = button(dialog, captions ? '匯入字幕' : '匯入紀錄')
      await expect(submit).toBeInViewport({ ratio: 0.99 })
      expect(await dialog.evaluate(node => node.scrollTop)).toBe(0)
      if (!restart) await shot(captions ? 'vtt' : 'txt')
      const [response] = await Promise.all([
        page.waitForResponse(res => new URL(res.url()).pathname === path && res.request().method() === 'POST'),
        submit.click(),
      ])
      expect(response.ok()).toBe(true)
      const result = await response.json()
      expect(result.existing).toBe(restart)
      if (!restart) record.id = result.id
      expect(result.id).toBe(record.id)
      uploads.push(result.existing ? 'reused' : 'new')
      await expect(page).toHaveURL(baseURL + '/meetings/' + record.id + '?tab=transcript')
      await expect(page.locator('article.wb-utterance')).toContainText(record.text)
      if (!restart) await shot(captions ? 'captions' : 'record')
    }

    const initialized = !restart && page.waitForResponse(response =>
      new URL(response.url()).pathname === '/api/v1/workspace/preferences/initial-script')
    await load('/desk')
    await expect(page.getByRole('heading', { name: '我的工作台', exact: true })).toBeVisible()
    if (initialized) {
      expect((await (await initialized).json()).transcript_script).toBe('zh-TW')
      const language = page.locator('.wb-sidebar .wb-language select')
      await language.selectOption('zh-CN')
      const loaded = page.waitForResponse(response =>
        new URL(response.url()).pathname === '/api/v1/workspace/preferences')
      await page.reload()
      await expect(page.locator('html')).toHaveAttribute('lang', 'zh-CN')
      expect((await (await loaded).json()).transcript_script).toBe('zh-TW')
      await language.selectOption('zh-TW')
      expect(requests.filter(path => path.endsWith('/initial-script'))).toHaveLength(1)
      await expect(page.getByRole('heading', { name: '加入第一場會議' })).toBeVisible()
      await shot('empty')
    }
    await load('/system')
    await expect(page.getByRole('heading', { name: '系統與資料' })).toBeVisible()
    await expect(page.locator('.speech-control').getByRole('status')).toHaveText('按需啟動')
    await expect(page.getByRole('heading', { name: 'ChatGPT 訂閱' })).toBeVisible()
    await expect(page.locator('.wb-chatgpt-account')).toContainText('尚未連接 ChatGPT')
    await expect(button(page, '連接 ChatGPT 訂閱')).toBeVisible()
    await expect(page.getByText(/均未以真實訂閱實測/)).toBeVisible()
    for (const command of ['claude auth login', 'agy login']) {
      const guide = page.locator('#providers details').filter({ hasText: command })
      await guide.locator('summary').click()
      await expect(guide.locator('code')).toHaveText(command)
      await guide.locator('summary').click()
    }
    await expect(button(page, '進階設定')).toHaveAttribute('aria-expanded', 'false')
    await shot('disconnected')
    await button(page, '連接已有服務').click()
    await expect(page.locator('#providers input[name=url]')).toBeVisible()
    await button(page.locator('#providers'), '取消').click()
    expect(management).toEqual([])
    await button(page, '設定本機模型').click()
    await expect(button(page, '進階設定')).toHaveAttribute('aria-expanded', 'true')
    await expect.poll(() => management).toEqual(expect.arrayContaining([localModels, '/api/v1/workspace/hardware']))
    const model = page.locator('.pm-item').filter({ hasText: demoRepo })
    if (!restart) {
      await expect(model).toContainText('下載中')
      await expect(model).toContainText('demo-v2')
      await button(model, '取消下載').click()
    }
    await expect(button(model, '下載')).toBeEnabled()
    await expect(model).toContainText('未安裝')
    await expect(model.getByRole('progressbar')).toHaveCount(0)
    await expect(model).not.toContainText(/重試|InterruptedError|cancelled/)
    await shot('not-installed', model)
    await button(page, '進階設定').click()
    await expect(model).not.toBeVisible()

    if (!restart) {
      await button(page, '加入會議').click()
      await expect(dialog).toContainText('TXT、Markdown、VTT、SRT 和影音')
      const beforeAudio = requests.length
      await dialog.getByLabel('選擇或拖入會議檔案').setInputFiles({
        name: '沒有字幕.wav', mimeType: 'audio/wav', buffer: rejectedAudio,
      })
      await expect(dialog.getByRole('alert')).toContainText('請改選可用模型')
      await expect(dialog).toContainText('錄音尚未儲存')
      await expect(button(dialog, '開始轉錄')).toBeDisabled()
      await expect(dialog.getByRole('link',{name:'連接已有服務'})).toHaveAttribute('href','/system#providers')
      await expect(dialog.getByRole('link',{name:'設定本機模型'})).toHaveAttribute('href','/system#models')
      await expect(button(dialog,'搭配字幕')).toBeVisible()
      await shot('blocked')
      expect(requests).toHaveLength(beforeAudio)
      expect(await read('meetings?include_archived=true')).toEqual([])
      await button(dialog, '取消').click()
    }
    await page.setViewportSize({ width: 1280, height: 840 })
    for (const record of records) {
      await load('/desk')
      await button(page.locator('main'), '加入會議').click()
      await add(record)
    }
    await load('/desk')
    await button(page.locator('main'), '加入會議').click()
    await button(dialog, '貼上文字紀錄').click()
    await dialog.getByText('試用範例會議', { exact: true }).click()
    await expect(dialog).toContainText('兩場虛構會議')
    expect(requests.filter(path => path === samplePath)).toHaveLength(restart ? 1 : 0)
    await button(dialog, '加入這兩場會議').click()
    const links = dialog.getByRole('link')
    await expect(links).toHaveCount(sampleTitles.length)
    for (const title of sampleTitles) {
      await expect(links.filter({ hasText: title })).toContainText(restart ? '已在會議紀錄中' : '已匯入')
    }
    await shot(restart ? 'samples-reused' : 'samples-added')
    await load('/meetings')
    await expect(page.locator('.wb-archive-item')).toHaveCount(records.length + sampleTitles.length)
    await shot(restart ? 'reused' : 'imported')
    const colorScheme = restart ? 'dark' : 'light'
    await page.emulateMedia({ colorScheme })
    await load('/meetings?scope=transcript&q=' + encodeURIComponent('試辦'))
    const contextPanel = page.locator('.passage-context').first()
    await contextPanel.locator('summary').click()
    const passage = contextPanel.locator('article > p').first()
    await expect(passage).toBeVisible()
    const contrast = await passage.evaluate(node => {
      const ctx = document.createElement('canvas').getContext('2d')
      function light(color) {
        ctx.fillStyle = color
        ctx.fillRect(0,0,1,1)
        const [r,g,b] = Array.from(ctx.getImageData(0,0,1,1).data).map(v => {
          const n = v / 255
          return n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4
        })
        return .2126 * r + .7152 * g + .0722 * b
      }
      let parent = node
      while (parent.parentElement && getComputedStyle(parent).backgroundColor === 'rgba(0, 0, 0, 0)') parent = parent.parentElement
      const ink = light(getComputedStyle(node).color)
      const paper = light(getComputedStyle(parent).backgroundColor)
      return (Math.max(ink,paper)+.05) / (Math.min(ink,paper)+.05)
    })
    expect(contrast).toBeGreaterThanOrEqual(4.5)
    await shot('context-' + colorScheme, passage)
    await page.waitForLoadState('networkidle')
    expect(failures).toEqual([])
  } finally { await browser.close() }
}

if (!existsSync(python) || !existsSync(join(web, 'index.html'))) throw Error('Prepare the Python environment and build the web client first.')
mkdirSync(cache, { recursive: true })
if (realpathSync(cache) !== cache) throw Error('Use an ordinary project cache directory')
const temp = mkdtempSync(join(cache, 'text-qa-'))
const store = join(temp, 'data')
mkdirSync(store)
try {
  await session(store, false)
  // Simulate a process exit halfway through an owned download, without network access.
  const unfinished = join(store, 'models', 'partial-' + randomUUID().replaceAll('-', ''))
  mkdirSync(unfinished, { recursive: true })
  writeFileSync(join(unfinished, 'model.safetensors'), 'unfinished')
  await session(store, true)
  expect(existsSync(unfinished)).toBe(false)
  expect(uploads).toEqual(['new', 'new', 'reused', 'reused'])
  console.log(JSON.stringify({ steps, uploads, serviceRestarts: 1, unfinishedDownloadRemoved: true, blockedRequests: failures }))
} catch (error) {
  console.error({ steps, failures, uploads, error: error.message })
  throw error
} finally {
  // Only this invocation's newly created SQLite store and import files may be removed.
  if (dirname(temp) !== cache || !/^text-qa-[a-zA-Z0-9]{6}$/.test(basename(temp)) || realpathSync(temp) !== temp) {
    throw Error('Temporary directory identity changed. Refusing cleanup.')
  }
  rmSync(temp, { recursive: true, maxRetries: 5 })
}
