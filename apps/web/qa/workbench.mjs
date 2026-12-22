import { chromium, expect } from '@playwright/test'
import { checkTestURL } from './qa-ports.mjs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { createFixtureState, interceptApi } from './fixture-api.mjs'

const base = process.argv[2] || 'http://127.0.0.1:5181'
checkTestURL(base)
const only = process.argv[3]
const output = resolve('qa/results')
await mkdir(output, { recursive: true })
const browser = await chromium.launch({ channel: 'chrome', headless: true })
const results = []
let page
let state
const goto = async (path = '/meetings/qa-ready') => {
  await page.goto(`${base}${path}`, { waitUntil: 'domcontentloaded' })
  await expect(page.locator('h1')).toBeVisible()
  await page.evaluate(() => document.fonts.ready)
}
const noOverflow = async () => {
  const sizes = await page.evaluate(() => ({ viewport: innerWidth, document: document.documentElement.scrollWidth, body: document.body.scrollWidth }))
  expect(sizes.document).toBeLessThanOrEqual(sizes.viewport)
  expect(sizes.body).toBeLessThanOrEqual(sizes.viewport)
}
const capture = async name => {
  await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }))
  await page.screenshot({ path: `${output}/${name}.png`, fullPage: true })
}
const run = async (name, fn, width = 1440) => {
  if (only && !name.includes(only)) return
  state = createFixtureState()
  const errors = []
  const context = await browser.newContext({ viewport: { width, height: width === 390 ? 844 : width === 768 ? 1024 : 900 }, reducedMotion: 'reduce' })
  context.setDefaultTimeout(7000)
  context.setDefaultNavigationTimeout(15000)
  await interceptApi(context, () => state)
  page = await context.newPage()
  page.on('pageerror', error => errors.push(error.message))
  try {
    await fn()
    expect(state.unexpected).toEqual([])
    expect(errors).toEqual([])
    results.push({ name, result: 'passed', requests: state.requests, uploads: state.uploads })
    console.log(`PASS ${name}`)
  } catch (error) {
    const focus = await page.evaluate(() => ({ tag: document.activeElement?.tagName, id: document.activeElement?.id, text: document.activeElement?.textContent?.slice(0, 100) })).catch(() => null)
    results.push({ name, result: 'failed', message: error.message, focus, errors, unexpected: state.unexpected, requests: state.requests })
    console.log(`FAIL ${name}: ${error.message.split('\n')[0]}`)
    await capture(`FAIL-${name}`).catch(() => {})
  } finally { await context.close() }
}
const task = id => page.locator(`[data-action-id="${id}"]`)
const mainNavigation = () => page.locator('.wb-sidebar').getByRole('navigation', { name: '主要導覽' })
async function openTasks(navigation) {
  await navigation.getByRole('link', { name: '待辦事項', exact: true }).click()
  await expect(page).toHaveURL(base + '/followups')
}

try {
  for (const width of [1440, 768, 390]) {
    await run(`speaker-setup-${width}`, async () => {
      state.diarization = { model: 'pyannote/speaker-diarization-community-1', installed: true, configured: false }
      await goto('/system')
      await expect(page.getByText('需要設定存取權')).toBeVisible()
      await expect(page.getByText('./scripts/configure-speakers.ps1')).toBeVisible()
      await noOverflow()
      await capture(`speaker-setup-${width}`)
    }, width)
    await run(`layout-and-readable-text-${width}`, async () => {
      for (const path of ['/meetings', '/meetings/qa-ready', '/meetings/qa-ready?tab=transcript', '/followups', '/system', '/ledger']) {
        await goto(path)
        await expect(page.locator('h1')).toHaveCount(1)
        await noOverflow()
        const tiny = await page.locator('.workbench-app').evaluate(root => [...root.querySelectorAll('*')].flatMap(node => {
          if (node.closest('.sr-only') || !node.getClientRects().length || getComputedStyle(node).visibility !== 'visible') return []
          if (![...node.childNodes].some(child => child.nodeType === Node.TEXT_NODE && child.textContent.trim())) return []
          const size = parseFloat(getComputedStyle(node).fontSize)
          return size < 14 ? [{ text: node.textContent.trim().slice(0, 60), size }] : []
        }))
        expect(tiny).toEqual([])
      }
      await goto()
      await expect(page.getByRole('heading', { name: '會議重點', exact: true })).toBeVisible()
      await expect(page.getByRole('heading', { name: '接下來要做的事', exact: true })).toBeVisible()
      await expect(page.getByRole('button', { name: /標記為已核對|排除此項|還原為未核對/ })).toHaveCount(0)
      const body = await page.locator('.wb-summary-text,.wb-task-main label').evaluateAll(nodes => nodes.map(node => parseFloat(getComputedStyle(node).fontSize)))
      expect(body.every(size => size >= 18)).toBe(true)
      await capture(`notes-${width}`)
      await goto('/meetings')
      await capture(`meetings-${width}`)
    }, width)
  }

  await run('summary-save-cancel-reload-and-error-retry', async () => {
    await goto()
    const original = state.meetings[0].summary
    const edit = page.getByRole('button', { name: '編輯摘要' })
    await edit.click()
    const input = page.getByRole('textbox', { name: '會議摘要' })
    await expect(input).toBeFocused()
    await input.fill('這一段取消。')
    page.once('dialog', dialog => dialog.dismiss())
    await page.keyboard.press('Escape')
    await expect(input).toHaveValue('這一段取消。')
    page.once('dialog', dialog => dialog.accept())
    await page.keyboard.press('Escape')
    await expect(page.locator('.wb-summary-text')).toHaveText(original)
    await expect(edit).toBeFocused()
    await edit.click()
    await input.fill('   ')
    await expect(page.getByRole('button', { name: '儲存修改' })).toBeDisabled()
    await input.fill('更新後的會議重點：先完成閱讀與待辦。')
    state.failures.set('PATCH /meetings/qa-ready', 'QA save failed')
    await page.getByRole('button', { name: '儲存修改' }).click()
    await expect(page.getByRole('alert')).toContainText('修改未能儲存')
    await expect(input).toHaveValue('更新後的會議重點：先完成閱讀與待辦。')
    expect(state.meetings[0].summary).toBe(original)
    state.failures.clear()
    await page.getByRole('button', { name: '儲存修改' }).click()
    await expect(page.locator('.wb-summary-text')).toHaveText('更新後的會議重點：先完成閱讀與待辦。')
    await expect(edit).toBeFocused()
    await page.reload()
    await expect(page.locator('.wb-summary-text')).toHaveText('更新後的會議重點：先完成閱讀與待辦。')
    expect(state.requests.filter(request => request.key === 'PATCH /meetings/qa-ready').at(-1).body).toEqual({
      summary: '更新後的會議重點：先完成閱讀與待辦。', expected_summary: original,
    })
  })

  await run('source-lazy-load-keyboard-review-exclude-restore', async () => {
    await goto()
    expect(state.requests.filter(request => request.key.endsWith('/transcript'))).toHaveLength(0)
    let conclusion = page.locator('.wb-conclusions > .wb-conclusion').first()
    let source = conclusion.locator('.wb-source')
    await source.locator('summary').focus()
    await page.keyboard.press('Enter')
    await expect(source.locator('summary')).toBeFocused()
    await expect(source.locator('blockquote')).toHaveCount(2)
    await expect(source).toContainText('林子晴')
    await source.getByRole('button', { name: '標記為已核對' }).click()
    await expect(conclusion.locator('h3')).toContainText('已核對')
    await source.getByRole('button', { name: '還原為未核對' }).click()
    await source.getByRole('button', { name: '排除此項' }).click()
    await expect(page.locator('.wb-conclusions > .wb-conclusion')).toHaveCount(1)
    await page.locator('.wb-conclusions > .wb-completed > summary').click()
    conclusion = page.locator('.wb-conclusions .wb-excluded')
    source = conclusion.locator('.wb-source')
    await source.locator('summary').click()
    await source.getByRole('button', { name: '還原為未核對' }).click()
    await expect(page.locator('.wb-conclusions > .wb-conclusion')).toHaveCount(2)
    source = page.locator('.wb-conclusions > .wb-conclusion').first().locator('.wb-source')
    await source.locator('summary').click()
    await source.getByRole('button', { name: '收起原話' }).click()
    await expect(source).not.toHaveAttribute('open')
    await expect(source.locator('summary')).toBeFocused()
    expect(state.meetings[0].decisions[0].review_status).toBe('draft')
  })

  await run('task-completion-sync-detail-global-reopen-and-restore', async () => {
    state.meetings[0].action_items[0].review_status = 'confirmed'
    await goto()
    await page.getByRole('checkbox', { name: '完成：完成會議紀錄原型' }).click()
    await expect(page.locator('.wb-completed > summary').filter({ hasText: '已完成 2 項' })).toBeFocused()
    await openTasks(mainNavigation())
    await page.locator('.fu-complete > summary').click()
    await task('action-1').getByRole('button', { name: '重開這筆' }).click()
    await expect(task('action-1').getByRole('button', { name: '標為完成' })).toBeVisible()
    await goto()
    await expect(page.getByRole('checkbox', { name: '完成：完成會議紀錄原型' })).not.toBeChecked()
    await page.locator('.wb-removed > summary').click()
    await task('action-4').getByRole('button', { name: '還原待辦' }).click()
    await expect(page.getByRole('checkbox', { name: '完成：已取消的訪談安排' })).toBeFocused()
    expect(state.meetings[0].action_items[3]).toMatchObject({ workflow_status: 'open', review_status: 'draft' })
    state.failures.set('PATCH /action-items/action-1', 'QA action unavailable')
    await page.getByRole('checkbox', { name: '完成：完成會議紀錄原型' }).click()
    await expect(task('action-1').getByRole('alert')).toBeVisible()
    await expect(page.getByRole('checkbox', { name: '完成：完成會議紀錄原型' })).not.toBeChecked()
  })

  await run('transcript-search-tabs-seek-and-source-deep-link', async () => {
    await goto()
    await page.getByRole('tab', { name: '整理紀錄' }).focus()
    await page.keyboard.press('ArrowRight')
    await expect(page.getByRole('tab', { name: '逐字稿', exact: true })).toBeFocused()
    await expect(page.locator('.wb-utterance')).toHaveCount(3)
    await page.getByRole('textbox', { name: '搜尋逐字稿' }).fill('不存在的話')
    await expect(page.getByRole('heading', { name: '沒有找到這段話' })).toBeVisible()
    await page.getByRole('button', { name: '清除搜尋', exact: true }).last().click()
    await page.getByRole('textbox', { name: '搜尋逐字稿' }).fill('林子晴')
    await expect(page.locator('.wb-utterance')).toHaveCount(2)
    await page.getByRole('button', { name: '清除搜尋', exact: true }).click()
    const audio = page.locator('audio')
    const passage = page.locator('#transcript-seg-2')
    await passage.evaluate(el => el.scrollIntoView({ block: 'center' }))
    const before = await page.evaluate(() => [location.href, scrollY])
    await passage.getByRole('button', { name: '從 00:15 開始聽' }).click()
    await expect(audio).toHaveJSProperty('paused', false)
    await expect.poll(() => audio.evaluate(player => player.currentTime)).toBeGreaterThan(15)
    await passage.locator('.passage-content').click()
    await expect(audio).toHaveJSProperty('paused', true)
    expect(await page.evaluate(() => [location.href, scrollY])).toEqual(before)
    await goto('/meetings/qa-ready?tab=transcript&segment=seg-2')
    await expect(page.locator('#transcript-seg-2')).toBeFocused()
    await expect.poll(() => audio.evaluate(player => player.currentTime)).toBe(15)
    await expect(audio).toHaveJSProperty('paused', true)
  })

  await run('deleted-media-retains-transcript-and-explicit-delete-flow', async () => {
    await goto('/meetings/qa-deleted?tab=transcript')
    await expect(page.getByText('原始錄音已刪除，逐字稿與引用仍保留。')).toBeVisible()
    await expect(page.locator('.wb-utterance')).toHaveCount(3)
    await expect(page.locator('audio')).toHaveCount(0)
    expect(state.requests.some(request => request.key === 'GET /meetings/qa-deleted/media')).toBe(false)
    await goto('/meetings/qa-ready?tab=transcript')
    await page.getByText('來源與工具', { exact: true }).click()
    await page.getByRole('button', { name: '刪除原始錄音', exact: true }).click()
    await page.getByRole('button', { name: '取消', exact: true }).click()
    expect(state.requests.some(request => request.key === 'DELETE /meetings/qa-ready/media')).toBe(false)
    await page.getByRole('button', { name: '刪除原始錄音', exact: true }).click()
    await page.getByRole('button', { name: '確認刪除錄音' }).click()
    await expect(page.getByText('原始錄音已刪除，逐字稿與引用仍保留。')).toBeVisible()
    await expect(page.locator('.wb-utterance')).toHaveCount(3)
    expect(state.requests.filter(request => request.key === 'DELETE /meetings/qa-ready/media')).toHaveLength(1)
  })

  await run('export-current-saved-notes-with-review-and-workflow-status', async () => {
    await goto()
    await page.getByRole('button', { name: '編輯摘要' }).click()
    await page.getByRole('textbox', { name: '會議摘要' }).fill('匯出應包含這份已儲存的摘要。')
    await page.getByRole('button', { name: '儲存修改' }).click()
    await expect(page.locator('.wb-summary-text')).toHaveText('匯出應包含這份已儲存的摘要。')
    await page.getByRole('checkbox', { name: '完成：完成會議紀錄原型' }).click()
    await expect(page.locator('.wb-completed > summary').filter({ hasText: '已完成 2 項' })).toBeVisible()
    await page.locator('.wb-export-details > summary').click()
    await expect(page.getByRole('link', { name: '逐字稿 Markdown' })).toHaveAttribute('href', '/api/v1/meetings/qa-ready/exports/md')
    const downloadPromise = page.waitForEvent('download')
    await page.getByRole('button', { name: '匯出會議紀錄 Markdown' }).click()
    const download = await downloadPromise
    const content = await readFile(await download.path(), 'utf8')
    expect(content).toContain('匯出應包含這份已儲存的摘要。')
    expect(content).toContain('- [x] 完成會議紀錄原型')
    expect(content).toContain('- [ ] 安排下一次使用測試')
    expect(content).toContain('AI 草稿・尚未核對')
    expect(content).toContain('跨會議搜尋留待下一階段 · 已核對')
    expect(content).toContain('已取消的訪談安排 · 未指定負責人 · 未指定期限 · 已排除 · 已取消')
    expect(content).not.toContain('先完成會議紀錄與待辦流程 · 已核對')
    await writeFile(`${output}/current-notes.md`, content)
  })

  await run('upload-form-validation-multipart-pending-and-navigation', async () => {
    await goto('/meetings')
    await page.getByRole('main').getByRole('button', { name: '加入會議' }).click()
    const intake = page.getByRole('dialog', { name: '加入會議' })
    const picker = intake.getByLabel('選擇或拖入會議檔案')
    await picker.setInputFiles({ name: 'invalid.xyz', mimeType: 'application/octet-stream', buffer: Buffer.from('invalid') })
    await expect(intake.getByRole('alert')).toContainText('這個格式無法處理')
    await expect(picker).toHaveValue('')
    await picker.setInputFiles({ name: 'empty.wav', mimeType: 'audio/wav', buffer: Buffer.alloc(0) })
    await expect(intake.getByRole('alert')).toContainText('這個檔案沒有內容')
    await picker.setInputFiles({ name: 'qa-upload.wav', mimeType: 'audio/wav', buffer: Buffer.from('QA fixture intercepted; never transferred') })
    const dialog = page.getByRole('dialog', { name: '上傳一場會議' })
    await expect(dialog).toBeVisible()
    await expect(dialog.getByRole('button', { name: '開始整理' })).toBeEnabled()
    await dialog.getByRole('textbox', { name: '會議名稱' }).fill('上傳測試會議')
    await dialog.locator('.wb-upload-options > summary').click()
    await dialog.locator('select[name="language"]').selectOption('zh')
    await dialog.locator('select[name="speaker_mode"]').selectOption('teams')
    await dialog.getByRole('button', { name: '開始整理' }).click()
    await expect(dialog.getByRole('alert')).toContainText('請附上 Teams')
    await dialog.locator('input[name="teams_transcript"]').setInputFiles({ name: 'qa-teams.vtt', mimeType: 'text/vtt', buffer: Buffer.from('WEBVTT\n\n00:00.000 --> 00:01.000\n講者：測試') })
    await dialog.locator('input[name="glossary"]').fill(' Meethen， 待辦, 原話 ')
    let release
    state.holds.set('POST /meetings', new Promise(resolve => { release = resolve }))
    await dialog.getByRole('button', { name: '開始整理' }).click()
    await expect(dialog.getByRole('status')).toContainText('正在傳送檔案')
    await page.keyboard.press('Escape')
    await expect(dialog).toBeVisible()
    await expect(dialog.getByRole('button', { name: '取消' })).toBeDisabled()
    release()
    await expect(page).toHaveURL(`${base}/meetings/qa-uploaded`)
    await expect(page.getByRole('heading', { name: '正在整理這場會議' })).toBeVisible()
    await expect(page.locator('#main-content')).toBeFocused()
    expect(state.uploads).toHaveLength(1)
    expect(state.uploads[0]).toMatchObject({ title: '上傳測試會議', language: 'zh', speaker_mode: 'teams', glossary: '["Meethen","待辦","原話"]', media: { name: 'qa-upload.wav' }, teams_transcript: { name: 'qa-teams.vtt' } })
  })

  await run('upload-error-retains-selection-and-successful-retry', async () => {
    state.failures.set('POST /meetings', 'QA upload unavailable')
    await goto('/meetings')
    await page.getByRole('main').getByRole('button', { name: '加入會議' }).click()
    await page.getByLabel('選擇或拖入會議檔案').setInputFiles({ name: 'retained.wav', mimeType: 'audio/wav', buffer: Buffer.from('QA mock only') })
    const dialog = page.getByRole('dialog', { name: '上傳一場會議' })
    await dialog.getByRole('textbox', { name: '會議名稱' }).fill('失敗後保留的名稱')
    await dialog.getByRole('button', { name: '開始整理' }).click()
    await expect(dialog.getByRole('alert')).toContainText('檔案尚未成功上傳')
    await expect(dialog.getByRole('textbox', { name: '會議名稱' })).toHaveValue('失敗後保留的名稱')
    await expect(dialog.getByText('retained.wav', { exact: true })).toBeVisible()
    state.failures.clear()
    await dialog.getByRole('button', { name: '開始整理' }).click()
    await expect(page.locator('h1')).toHaveText('失敗後保留的名稱')
  })

  await run('processing-failed-retry-and-ready-refresh', async () => {
    await goto('/meetings/qa-processing')
    await expect(page.getByRole('heading', { name: '正在整理這場會議' })).toBeVisible()
    await expect(page.getByRole('tab', { name: '整理紀錄' })).toHaveCount(0)
    await goto('/meetings/qa-failed')
    await expect(page.getByRole('alert')).toContainText('語音服務暫時無法連線')
    state.failures.set('POST /meetings/qa-failed/retry', 'QA retry unavailable')
    await page.getByRole('button', { name: '重新處理', exact: true }).click()
    await expect(page.getByText('目前無法重新處理，請再試一次。')).toBeVisible()
    state.failures.clear()
    await page.getByRole('button', { name: '重新處理', exact: true }).click()
    await expect(page.getByRole('heading', { name: '正在整理這場會議' })).toBeVisible()
    const failed = state.meetings.find(item => item.id === 'qa-failed')
    failed.status = 'ready'; failed.summary = '處理完成後取得的摘要。'
    await expect(page.locator('.wb-summary-text')).toHaveText('處理完成後取得的摘要。')
  })

  await run('list-detail-actions-and-system-errors-recover', async () => {
    for (const [path, apiPath, message, retry] of [
      ['/meetings', '/meetings', '目前無法載入會議紀錄', '重新載入'],
      ['/meetings/qa-ready', '/meetings/qa-ready', '目前無法開啟這場會議', '重試'],
      ['/followups', '/action-items', '暫時無法讀取這些工作。', '重試'],
      ['/system', '/system/models', '目前無法取得服務狀態', '重新檢查'],
    ]) {
      state.failures.set(`GET ${apiPath}`, 'QA unavailable')
      await goto(path)
      await expect(page.getByRole('alert')).toContainText(message)
      state.failures.clear()
      await page.getByRole('button', { name: retry, exact: true }).click()
      await expect(page.getByRole('alert')).toHaveCount(0)
    }
    await expect(page.getByText('已連線', { exact: true })).toBeVisible()
    await expect(page.getByText('尚未連線', { exact: true })).toBeVisible()
    await page.getByRole('button', { name: '重新檢查' }).click()
    await noOverflow()
  })

  await run('transcript-and-source-load-errors-recover', async () => {
    state.failures.set('GET /meetings/qa-ready/transcript', 'QA transcript unavailable')
    await goto()
    const source = task('action-1').locator('.wb-source')
    await source.locator('summary').click()
    await expect(source.getByRole('alert')).toContainText('原話目前無法載入')
    state.failures.clear()
    await source.getByRole('button', { name: '重試', exact: true }).click()
    await expect(source.locator('blockquote')).toHaveCount(1)
    state.failures.set('GET /meetings/qa-ready/transcript', 'QA transcript unavailable')
    await goto('/meetings/qa-ready?tab=transcript')
    await expect(page.getByRole('alert')).toContainText('逐字稿目前無法載入')
    state.failures.clear()
    await page.getByRole('button', { name: '重試', exact: true }).click()
    await expect(page.locator('.wb-utterance')).toHaveCount(3)
  })

  await run('keyboard-skip-search-empty-and-language-persistence', async () => {
    await goto('/meetings')
    await page.keyboard.press('Tab')
    await expect(page.getByRole('link', { name: '跳至主要內容' })).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(page.locator('#main-content')).toBeFocused()
    await page.getByRole('textbox', { name: '搜尋會議' }).fill('無法找到這個會議')
    await expect(page.getByRole('heading', { name: '沒有符合的會議' })).toBeVisible()
    await page.getByRole('button', { name: '清除搜尋', exact: true }).last().click()
    await expect(page.locator('.wb-archive-link')).toHaveCount(4)
    await page.locator('.wb-sidebar').getByRole('combobox', { name: '介面語言' }).selectOption('en')
    await expect(page.locator('h1')).toHaveText('Meeting records')
    await expect(page.locator('html')).toHaveAttribute('lang', 'en')
    await page.reload()
    await expect(page.locator('h1')).toHaveText('Meeting records')
    await page.locator('.wb-sidebar').getByRole('combobox', { name: 'Interface language' }).selectOption('zh-TW')
    await goto('/missing-page')
    await expect(page.locator('h1')).toHaveText('找不到這個頁面')
    await page.getByRole('link', { name: '回到會議紀錄' }).click()
    await expect(page.locator('.wb-archive-link')).toHaveCount(4)
  })

  for (const width of [1440, 390]) {
    await run(`upload-native-dialog-focus-and-overflow-${width}`, async () => {
      await goto()
      const mobile = width === 390
      const drawer = page.getByRole('dialog', { name: '主要導覽', exact: true })
      const menu = page.getByRole('button', { name: '開啟導覽' })
      if (mobile) await menu.click()
      const scope = mobile ? drawer : page.locator('.wb-sidebar')
      const trigger = scope.getByRole('button', { name: '加入會議' })
      await trigger.click()
      const dialog = page.getByRole('dialog', { name: '加入會議' })
      await expect(dialog).toBeVisible()
      expect(await dialog.evaluate(node => node.contains(document.activeElement))).toBe(true)
      await noOverflow()
      expect(await dialog.evaluate(node => node.scrollWidth <= node.getBoundingClientRect().width)).toBe(true)
      await capture(`upload-${width}`)
      await page.keyboard.press('Escape')
      await expect(dialog).not.toBeVisible()
      await expect(trigger).toBeFocused()
      if (mobile) {
        await expect(drawer).toBeVisible()
        await page.keyboard.press('Escape')
        await expect(drawer).not.toBeVisible()
        await expect(menu).toBeFocused()
        await menu.click()
        await openTasks(drawer)
        await expect(drawer).not.toBeVisible()
        await expect(page.locator('#main-content')).toBeFocused()
        await expect(page.locator('h1')).toHaveText('待辦事項')
      }
      await goto()
      const source = task('action-1').locator('.wb-source')
      await source.locator('summary').click()
      await expect(source.locator('blockquote')).toHaveCount(1)
      await noOverflow()
      const sourceBounds = await source.locator('.wb-source-content,blockquote').evaluateAll(nodes => nodes.map(node => ({ left: node.getBoundingClientRect().left, right: node.getBoundingClientRect().right })))
      expect(sourceBounds.every(bounds => bounds.left >= (mobile ? 20 : 0) && bounds.right <= width - (mobile ? 20 : 0))).toBe(true)
      await capture(`source-${width}`)
    }, width)
  }
} finally {
  const passed = results.filter(result => result.result === 'passed').length
  const failed = results.length - passed
  const report = `${output}/report${only ? `-${only.replace(/[^a-z0-9-]/gi, '-')}` : ''}.json`
  await writeFile(report, JSON.stringify({ base, passed, failed, results }, null, 2))
  await browser.close()
  console.log(JSON.stringify({ passed, failed, report }))
  if (only && !results.length) throw new Error('No browser scenario matched: ' + only)
  if (failed) process.exitCode = 1
}
