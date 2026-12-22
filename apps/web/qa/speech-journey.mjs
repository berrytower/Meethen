// Invoked only by workspace_speech.py with an empty disposable workspace.
import { chromium, expect } from '@playwright/test'
import { basename, join } from 'node:path'
import assert from 'node:assert/strict'
import { checkTestPort } from './qa-ports.mjs'

const [, , raw, dir] = process.argv
const port = Number(raw)
checkTestPort(port)
assert(Number.isInteger(port) && port > 1024 && basename(dir).startsWith('speech-check-'))
const origin = 'http://127.0.0.1:' + port
const browser = await chromium.launch({ channel: 'chrome', headless: true })
const context = await browser.newContext({ locale: 'zh-TW', viewport: { width: 1366, height: 768 } })
const page = await context.newPage()
page.setDefaultTimeout(15000)
const get = async path => (await context.request.get(origin + '/api/v1' + path)).json()
const service = () => get('/workspace/speech')
const button = name => page.getByRole('button', { name, exact: true })
const expectedModel = process.env.MEETHEN_QA_SPEECH_ID
assert(expectedModel?.startsWith('managed:'))
const errors = []
const started = Date.now()
const mark = text => console.log('+' + Math.round((Date.now() - started) / 1000) + 's', text)
page.on('pageerror', err => errors.push(err.message))
await context.route('**/*', route => {
  const url = new URL(route.request().url())
  if (url.origin !== origin || url.pathname.startsWith('/api/v1/workspace/ai')) {
    errors.push('unexpected destination')
    return route.abort()
  }
  return route.continue()
})
async function go(path) { await page.goto(origin + path, { waitUntil: 'domcontentloaded' }) }
async function upload(file) {
  const previous = new URL(page.url()).pathname
  await button('加入會議').first().click()
  await page.locator('.meeting-intake input[type=file]').setInputFiles(join(dir, file))
  await page.getByTitle('調整轉錄設定').click()
  const selector = page.getByRole('combobox', { name: '這場會議的轉錄模型' })
  await expect(selector).toHaveValue(expectedModel, { timeout: 30000 })
  await expect(selector.locator('option[value^="whisper:"]')).toHaveCount(0)
  await page.getByRole('combobox', { name: '錄音語言' }).selectOption('en')
  await expect(page.getByRole('checkbox', { name: /刪除/ })).toHaveCount(0)
  await button('開始本機轉錄').click()
  await page.waitForURL(url => url.pathname !== previous && /^\/meetings\/[a-z0-9-]+$/.test(url.pathname))
  return new URL(page.url()).pathname.split('/').at(-1)
}
try {
  await go('/desk')
  await expect(page.getByRole('heading', { name: '加入第一場會議' })).toBeVisible()
  await expect(page.locator('meta[name="meethen-speech"]')).toHaveAttribute('content', 'local')
  assert.equal((await get('/meetings')).length, 0)
  assert.equal((await service()).state, 'off')
  const id = await upload('sample.mp4')
  const job = () => get('/workspace/speech/meetings/' + id)
  const meeting = () => get('/meetings/' + id)
  mark('MP4 accepted. Editing notes during transcription.')
  await button('先寫筆記').click()
  await page.locator('#meeting-summary-input').fill('留給下次查證的手寫筆記')
  await page.locator('.wb-summary-editor button[type=submit]').click()
  await expect(page.locator('#meeting-summary-input')).toHaveCount(0)
  await page.locator('.wb-sidebar .wb-brand-link').click()
  await page.locator('.wb-background > button').click()
  await page.locator('.wb-background a[href^="/meetings/"]').first().click()
  await expect(page.locator('.speech-partial li').first()).toBeVisible({ timeout: 390000 })
  const early = await job()
  assert.equal(early.options.id, expectedModel)
  assert.equal(early.options.remote, false)
  assert(early.rows.length > 0 && !(await meeting()).transcript_available)
  mark('Partial transcript visible independently of the final source.')
  await page.getByRole('link', { name: '管理語音服務' }).click()
  await button('關閉語音服務').click()
  await button('暫停轉錄並關閉').click()
  await expect.poll(async () => (await service()).state, { timeout: 30000 }).toBe('off')
  const checkpoint = await job()
  assert.equal(checkpoint.stage, 'speech_paused')
  assert(checkpoint.elapsed_ms >= early.elapsed_ms)
  await button('啟動並接續全部暫停工作').click()
  mark('Restarted service from ' + checkpoint.elapsed_ms + ' ms.')
  await expect.poll(async () => {
    const data = await job()
    if (data.stage === 'speech_failed') throw Error('Transcription failed: ' + data.reason)
    return data.stage
  }, { timeout: 360000, intervals: [1000, 1500] }).toBe('speech_complete')
  await go('/meetings/' + id)
  await expect(page.locator('.wb-utterance').first()).toBeVisible()
  await expect(page.locator('.wb-transcript-section')).toContainText(/meeting|budget|Friday/i)
  const complete = await meeting()
  assert.equal((await job()).options.id, expectedModel)
  assert(complete.media_available && complete.transcript_available && complete.transcript_count >= early.rows.length)
  assert.equal(complete.summary, '留給下次查證的手寫筆記')
  assert((await context.request.get(origin + '/api/v1/meetings/' + id + '/exports/vtt')).ok())
  mark('MP4 ready with playback, VTT, original text and notes. Segments: ' + complete.transcript_count)
  const audio = await upload('sample.wav')
  await expect.poll(async () => (await get('/workspace/speech/meetings/' + audio)).stage, { timeout: 180000 }).toBe('speech_complete')
  assert((await get('/meetings/' + audio)).media_available)
  await go('/meetings/' + audio)
  await page.locator('.wb-meeting-extras > summary').click()
  await button('刪除原始錄音').click()
  await button('確認刪除錄音').click()
  await expect.poll(async () => (await get('/meetings/' + audio)).media_deleted_at, { timeout: 180000 }).toBeTruthy()
  const wav = await get('/meetings/' + audio)
  assert.equal((await get('/workspace/speech/meetings/' + audio)).options.id, expectedModel)
  assert(wav.transcript_count && !wav.media_available && wav.media_deleted_at)
  await go('/system')
  if (process.env.MEETHEN_QA_IDLE === '1') {
    const ready = await service()
    assert.equal(ready.state, 'ready')
    assert.equal(ready.idle_seconds, 180)
    assert.deepEqual(ready.jobs, [])
    mark('Waiting for idle shutdown while the system page is open.')
    const idle = Date.now()
    await expect.poll(async () => (await service()).state, { timeout: 205000, intervals: [2000] }).toBe('off')
    assert(Date.now() - idle >= 170000)
    if (!await button('啟動語音服務').isVisible()) await page.getByText('管理轉錄佇列').click()
    await expect(button('啟動語音服務')).toBeEnabled({ timeout: 15000 })
    assert.equal((await service()).device, null)
    mark('Idle shutdown verified.')
  } else {
    await button('關閉語音服務').click()
    await expect.poll(async () => (await service()).state, { timeout: 30000 }).toBe('off')
  }
  const resources = await get('/workspace/models/local')
  assert(resources.history.some(event => event.model === expectedModel && event.event === 'load'))
  assert.deepEqual(errors, [])
  mark('WAV ready. Manual removal and service shutdown verified.')
} catch (error) {
  console.error('Synthetic page:', (await page.locator('body').innerText()).slice(-800))
  console.error('Speech state:', await service(), errors)
  throw error
} finally {
  await browser.close()
}
