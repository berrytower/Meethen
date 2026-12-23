// Run with node apps/web/qa/meeting-layout.mjs --reading-only. Uses the same
// in-memory bundle, disposable Chrome context and synthetic transcript.
import { expect } from '@playwright/test'

async function settle(page) {
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
}
async function point(locator, offset) {
  return locator.evaluate((el, offset) => {
    const words = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
    let node
    while ((node = words.nextNode())) {
      if (node.length <= offset) { offset -= node.length; continue }
      const range = document.createRange()
      range.setStart(node, offset)
      range.setEnd(node, offset + 1)
      const rect = range.getBoundingClientRect()
      return [rect.left + 1, rect.top + rect.height / 2]
    }
    throw new Error('No text at requested offset')
  }, offset)
}
async function drag(page, start, end) {
  await page.mouse.move(...start)
  await page.mouse.down()
  await page.mouse.move(...end, { steps: 12 })
  await page.mouse.up()
}
async function center(element) {
  await element.evaluate(el => el.scrollIntoView({ block: 'center' }))
  const box = await element.boundingBox()
  return [box.x + box.width / 2, box.y + box.height / 2]
}
const locationOf = async locator => (await locator.boundingBox()).y

export async function checkNoteDuringStream({ page, origin, width, content }) {
  // Emit distinct network-sized chunks to the real parser. A buffered HTTP
  // fixture cannot reproduce typing in a note before the first sentence.
  await page.addInitScript(() => {
    const regularFetch = window.fetch
    window.fetch = async (resource, options) => {
      if (typeof resource !== 'string' || !resource.endsWith('/workspace/ai/minutes/generate')) {
        return regularFetch(resource, options)
      }
      if (new Headers(options.headers).get('X-Meethen-Phases') !== '1') throw Error('stream was not requested')
      const encoder = new TextEncoder()
      const body = new ReadableStream({ start(controller) {
        window.emitMinutesFrame = event => {
          controller.enqueue(encoder.encode(JSON.stringify(event) + '\n'))
          if (event.type === 'result') controller.close()
        }
      } })
      return new Response(body, { headers: { 'Content-Type': 'application/x-ndjson' } })
    }
  })
  await page.goto(origin + '/meetings/source')
  const tools = page.locator('.meeting-tools')
  await tools.locator('[aria-controls=meeting-minutes]').click()
  await tools.locator('.begin-minutes').click()
  await expect(page.locator('.meethen-live')).toBeVisible()
  await tools.getByRole('button', { name: /自己寫筆記|修改筆記/ }).click()
  const editor = page.locator('#meeting-notes-panel textarea')
  await editor.fill('我想查清楚上次同意的範圍。')
  await settle(page)
  const top = await locationOf(editor)
  const anchored = async () => {
    await settle(page)
    await expect(editor).toBeFocused()
    await expect(editor).toHaveValue('我想查清楚上次同意的範圍。')
    expect(Math.abs(await locationOf(editor) - top)).toBeLessThanOrEqual(1)
  }
  const send = event => page.evaluate(item => window.emitMinutesFrame(item), event)
  await send({ type: 'text', field: 'summary', index: 0, text: content.summary.text })
  await expect(page.locator('.meethen-live')).toContainText(content.summary.text)
  await anchored()
  await send({ type: 'text', field: 'highlights', index: 0, text: content.highlights[0].text })
  await expect(page.locator('.meethen-live')).toContainText(content.highlights[0].text)
  await anchored()
  await send({ type: 'checking' })
  await anchored()
  await send({ type: 'result', value: { content } })
  await expect(page.locator('.minutes-draft')).toBeVisible()
  await anchored()
  console.log('PASS', width, 'note caret, text and position through first sentence, highlights, checks and final draft')
}

export async function checkMarkdown({ page, origin, width, screenshot }) {
  const code = 'const stores = ' + JSON.stringify(['南門店', '北門店', '東門店', '西門店'])
  const answer = [
    '## 門市試辦進度', '', '只核准 **兩間門市**。  ', '其餘 *待確認*。', '',
    '| 門市 | 進度 | 負責人 | 截止日 | 備註 |', '| --- | --- | --- | --- | --- |',
    '| 南門店 | 試辦 | 小林 | 週四 | 核對 |', '| 北門店 | 試辦 | 小陳 | 週五 | 追蹤 |',
    '', '> 擴大前需再次討論。', '', '```js', code, '```', '',
    '[說明](https://example.invalid/) ![附圖](https://example.invalid/image.png)',
  ].join('\n')
  await page.addInitScript(dark => {
    localStorage.setItem('meethen.meeting-tools.width', '320')
    localStorage.setItem('meethen.appearance.v1', JSON.stringify({ mode: dark ? 'dark' : 'light', size: dark ? 22 : 18 }))
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async text => { window.copied = text } } })
  }, width === 1920)
  await page.route('**/assistant/history/source', route => route.fulfill({ json: {
    turns: [{ question: '**試辦進度**', answer, activities: [], created_at: '2026-07-01T12:00:00Z' }],
  } }))
  await page.goto(origin + '/meetings/source')
  await page.getByRole('button', { name: '會議對話', exact: true }).click()
  const panel = page.locator('#meeting-assistant')
  const reply = panel.locator('[data-answer]')
  await expect(reply.getByRole('heading', { level: 2 })).toHaveText('門市試辦進度')
  await expect(panel.locator('.mr-question')).toHaveText('**試辦進度**')
  await expect(reply.locator('img')).toHaveCount(0)
  await expect(reply.getByRole('link')).toHaveAttribute('rel', 'noopener noreferrer')
  await page.evaluate(() => document.fonts.ready)
  await settle(page)
  expect((await panel.boundingBox()).width).toBeCloseTo(320, 2)
  const lines = await reply.locator('p').first().evaluate(el => el.clientHeight / parseFloat(getComputedStyle(el).lineHeight))
  expect(lines).toBeCloseTo(2, 1)
  for (const local of [reply.locator('.ai-table'), reply.locator('pre')]) {
    expect(await local.evaluate(el => el.scrollWidth > el.clientWidth)).toBe(true)
  }
  for (const outer of [reply, panel.getByRole('log'), panel]) {
    expect(await outer.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
  }
  await screenshot(page, 'markdown-' + width)
  const table = reply.locator('.ai-table')
  await table.press('ArrowRight')
  await expect.poll(() => table.evaluate(el => el.scrollLeft)).toBeGreaterThan(0)
  await reply.locator('pre').evaluate(el => el.scrollIntoView({ block: 'center' }))
  await reply.getByRole('button', { name: '複製程式碼' }).click()
  await expect(reply.getByText('已複製')).toBeVisible()
  expect(await page.evaluate(() => window.copied)).toBe(code)
  await screenshot(page, 'code-' + width)
  console.log('PASS', width, 'Markdown in 320px chat, local overflow, plain question and code copy')
}

export async function checkReading({ page, origin, rows, account, width, screenshot }) {
  const button = (root, name) => root.getByRole('button', { name, exact: true })
  const source = n => page.locator('#transcript-p' + n)
  const select = n => source(n).locator('.passage-select')
  const paragraph = n => source(n).locator('.passage-content')
  const item = key => page.locator('[data-item=' + key + '] > .mr-text')
  const choice = page.locator('.reading-selection')
  const rail = page.locator('.reading-layer')
  const normal = page.locator('.meeting-tools')
  const jobs = []
  const assistant = page.locator('#meeting-assistant')
  await page.route('**/assistant/{preview,run}', route => {
    jobs.push(route.request().postDataJSON())
    const usage = { context: 8192, used: 555 }
    if (route.request().url().endsWith('/preview')) return route.fulfill({ json: {
      ...usage, subscription: account, token: 'qa-one', tools: true, meetings: 1,
      sources: [{ id: 'source', title: '北區門市試辦交接', revision: 0 }],
    } })
    return route.fulfill({ json: { ...usage, answer: '這次只同意試辦。', stale: [],
      activities: [{ name: 'read', data: { count: 1 } }] } })
  })
  await page.goto(origin + '/meetings/source?tab=transcript&page=2')
  await expect(paragraph(41)).toBeVisible()
  await page.evaluate(() => document.fonts.ready)
  await center(paragraph(41))
  await settle(page)
  const firstTop = await locationOf(paragraph(41))
  const text = await paragraph(41).textContent()
  const offset = text.indexOf('這次')
  const length = 11
  const quote = text.slice(offset, offset + length)
  await drag(page, await point(paragraph(41), offset), await point(paragraph(41), offset + length))
  await expect(choice).toBeVisible()
  expect(await page.evaluate(() => getSelection().toString())).toBe(quote)
  // Observe the copy event without touching the user's system clipboard.
  expect(await page.evaluate(() => {
    const data = new DataTransfer()
    document.dispatchEvent(new ClipboardEvent('copy', { cancelable: true, clipboardData: data }))
    return data.getData('text/plain')
  })).toBe(quote)
  await button(choice, '問 AI 這段').click()
  await expect(page.locator('.minutes-review')).toHaveCount(0)
  await expect(assistant.locator('.mr-selection')).toHaveText(quote)
  const question = assistant.getByRole('textbox', { name: '詢問這場會議' })
  await question.fill('數量？')
  await question.dispatchEvent('compositionstart')
  await question.press('Enter')
  await question.dispatchEvent('compositionend')
  expect(jobs).toHaveLength(0)
  await question.fill('這次有同意嗎？')
  await expect(assistant).toContainText('助理也能查閱本場原文與整理稿')
  await expect(assistant.locator('.model-notice')).toContainText('雲端')
  await button(assistant, '送出').click()
  await expect(assistant.locator('[data-answer]')).toHaveText('這次只同意試辦。')
  expect(jobs[0]).toMatchObject({ meeting_id: 'source', focus: quote, focus_refs: ['p41'], scope: 'meeting' })
  expect(jobs).toHaveLength(2)
  expect(jobs[1]).toEqual({ token: 'qa-one' })
  expect(Math.abs(await locationOf(paragraph(41)) - firstTop)).toBeLessThanOrEqual(1)
  await screenshot(page, 'source-ask-' + width)
  await button(assistant, '關閉會議對話').click()
  await expect(normal).toBeVisible()
  await expect(source(41)).toBeFocused()

  // A drag between rows should capture speech, without controls or metadata.
  await drag(page, await point(paragraph(41), text.length - 6), await point(paragraph(42), 10))
  await expect(choice).toBeVisible()
  await button(choice, '加入筆記').click()
  await expect(rail).toHaveAttribute('data-panel', 'note')
  const note = rail.getByRole('textbox')
  await expect(note).toBeFocused()
  const draft = await note.inputValue()
  expect(draft.endsWith(text.slice(-6) + '\n' + rows[41].text.slice(0, 10))).toBe(true)
  expect(draft).not.toContain('段落工具')
  await note.press('Escape')
  await expect(rail).toHaveCount(0)
  await expect(page.locator('.wb-summary-editor textarea')).toHaveValue(draft)
  const numberOne = await center(select(41))
  const numberTwo = await select(42).boundingBox()
  expect(numberTwo.width).toBeLessThan(54)
  await drag(page, numberOne, [numberTwo.x + 5, numberTwo.y + 6])
  const scope = normal.locator('.scope-label')
  await expect(scope).toContainText('41–42')
  await select(43).click({ modifiers: ['Shift'] })
  await expect(scope).toContainText('41–43')
  await select(43).press('Shift+ArrowDown')
  await expect(scope).toContainText('41–44')
  await expect(select(44)).toBeFocused()
  await button(normal,'整理選項').click()
  const values = normal.getByRole('spinbutton')
  await expect(values.first()).toHaveValue('41')
  await expect(values.last()).toHaveValue('44')
  await values.last().fill('46')
  await expect(select(46)).toHaveAttribute('aria-pressed','false')
  await button(normal,'套用選項').click()
  await expect(select(46)).toHaveAttribute('aria-pressed', 'true')
  await expect(normal.locator('.scope-label')).toContainText('6 段')
  await select(41).click()
  await expect(normal.locator('.scope-label')).toContainText('1 段')
  await expect(button(normal, '開始整理 1 段')).toBeEnabled()
  await select(41).click()
  await expect(button(normal, '開始整理 1 段')).toBeEnabled()
  await expect(normal.locator('.scope-label')).toContainText('1 段')
  await screenshot(page, 'range-' + width)
  const progress = page.locator('.reading-progress')
  await progress.locator('select').selectOption('18')
  await expect(source(59)).toBeFocused()
  await settle(page)
  await expect(progress.locator('select')).toHaveValue('18')
  await expect(progress).toContainText('59 / 99')
  await button(progress, '回到原文搜尋').click()
  await expect(page.locator('.wb-meeting-search input')).toBeFocused()
  expect(jobs).toHaveLength(2)
  console.log('PASS', width, 'native selection, IME, exact passage, note draft, drag, Shift, typing')
  await page.goto(origin + '/meetings/long?tab=transcript&page=2&segment=p59')
  await expect(source(59)).toBeFocused()
  await expect(progress).toContainText('59 / 99')
  const sixty = button(source(60), '問 AI 第 60 段')
  const beforeQuestion = await locationOf(paragraph(60))
  await sixty.click()
  await expect(assistant).toBeVisible()
  await expect(progress).toContainText('60 / 99')
  await expect(source(60)).toHaveAttribute('data-connected', 'true')
  await settle(page)
  expect(Math.abs(await locationOf(paragraph(60)) - beforeQuestion)).toBeLessThanOrEqual(1)
  await button(assistant, '關閉會議對話').click()
  await expect(sixty).toBeFocused()
  await expect(source(60)).toHaveAttribute('aria-current', 'location')
  await expect(progress).toContainText('60 / 99')
  await expect(source(59)).not.toHaveAttribute('aria-current', 'location')
  expect(jobs).toHaveLength(2)
  // Start fresh with a saved article and a directed page. No visibility or
  // authorization assumptions carry over from the first meeting.
  const deep = origin + '/meetings/long?tab=transcript&page=2&q=' + encodeURIComponent('門市') + '&at=21000'
  await page.goto(deep)
  const linked = source(42).locator('.passage-related')
  await expect(linked).toBeVisible()
  await expect(page.locator('.minutes-review')).toHaveCount(0)
  await progress.locator('select').selectOption('18')
  await expect(source(59)).toBeFocused()
  await settle(page)
  const readingY = await locationOf(source(59))
  await button(normal, '查看整理結果').click()
  await expect(page.locator('.minutes-review')).toBeVisible()
  await settle(page)
  await button(normal, '收合整理').click()
  await settle(page)
  expect(Math.abs(await locationOf(source(59)) - readingY)).toBeLessThanOrEqual(1)
  await expect(progress).toContainText('59 / 99')
  expect(page.url()).toBe(deep)
  await linked.click()
  const action = item('actions0')
  const decision = item('decisions0')
  await expect(action).toBeFocused()
  await expect(action).toBeInViewport()
  await expect(page.locator('.reading-outline summary')).toBeVisible()
  await page.locator('.reading-outline summary').click()
  await button(page.locator('.reading-outline'), '決議').click()
  await expect(page.locator('[data-reading-section=decisions] h3')).toBeFocused()
  await center(decision)
  await settle(page)
  const top = await locationOf(decision)
  const following = await locationOf(action)
  const money = decision.locator('mark').filter({ hasText: '二十萬元' })
  await money.click()
  await expect(rail.locator('.reading-context strong')).toHaveText('二十萬元')
  await expect(rail).toContainText('查看上次說法')
  await rail.locator('details > summary').first().click()
  await expect(rail.locator('details')).toContainText('第 3 段')
  await expect(rail.locator('details')).toContainText('第 6 段')
  await expect(normal).toBeHidden()
  await settle(page)
  expect(Math.abs(await locationOf(action) - following)).toBeLessThanOrEqual(1)
  await screenshot(page, 'evidence-' + width)
  const jump = button(rail, '定位第 4 段')
  await jump.click()
  await expect(source(4)).toBeFocused()
  await expect(source(4)).toBeInViewport()
  await expect(source(4)).toHaveAttribute('data-connected', 'true')
  await button(source(4), '回到整理結果').click()
  await expect(page).toHaveURL(deep)
  await expect(jump).toBeFocused()
  await expect(source(42)).toBeAttached()
  await settle(page)
  expect(Math.abs(await locationOf(decision) - top)).toBeLessThanOrEqual(1)
  await jump.press('Escape')
  await expect(decision).toBeFocused()
  await money.click()
  await page.locator('.mr-toolbar button').first().click()
  const search = page.locator('.mr-search input')
  await search.fill('二十萬元')
  await expect(rail.locator('.reading-context strong')).toHaveText('二十萬元')
  await search.fill('怡君')
  await expect(action).toBeVisible()
  await expect(rail).toHaveCount(0)
  await search.press('Escape')
  await button(page, '核對負責人與期限').click()
  await expect(rail).toContainText('第 42 段')
  await button(rail, '接著追問').click()
  await expect(assistant.locator('.mr-selection')).toHaveText('怡君週五補上門市試辦數據。')
  await button(assistant, '關閉會議對話').click()
  await center(decision)
  await drag(page, await point(decision, 1), await point(decision, 7))
  await expect(choice).toBeVisible()
  await expect(page.locator('.mr-panel')).toHaveCount(0)
  expect(await page.evaluate(() => getSelection().toString())).toBe((await decision.textContent()).slice(1, 7))
  await button(choice, '修改').click()
  await expect(page.locator('.mr-panel textarea')).toHaveValue(await decision.textContent())
  expect(await page.locator('.mr-panel textarea').evaluate(el => [el.selectionStart, el.selectionEnd])).toEqual([1, 7])
  await expect(page.locator('.mr-panel .mr-selection')).toContainText((await decision.textContent()).slice(1, 7))
  const repeated = '兩間門市'
  const textToEdit = await decision.textContent()
  const editor = page.locator('.mr-panel textarea')
  const first = textToEdit.indexOf(repeated)
  const second = textToEdit.lastIndexOf(repeated)
  expect(second).toBeGreaterThan(first)
  for (const at of [first, second, second]) {
    await center(decision)
    await drag(page, await point(decision, at), await point(decision, at + repeated.length))
    await button(choice, '修改').click()
    await expect(editor).toBeFocused()
    expect(await editor.evaluate(el => [el.selectionStart, el.selectionEnd])).toEqual([at, at + repeated.length])
    if (at === first) {
      await button(page, '取消這次修改').click()
      await expect(editor).toHaveCount(0)
    }
  }
  await editor.fill('保留手動修改的文字')
  await center(decision)
  await drag(page, await point(decision, first), await point(decision, first + repeated.length))
  await button(choice, '修改').click()
  await expect(editor).toHaveValue('保留手動修改的文字')
  expect(await editor.evaluate(el => el.selectionStart === el.selectionEnd)).toBe(true)
  expect(jobs).toHaveLength(2)
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  console.log('PASS', width, 'reverse links, outline, nearby context, exact page/time/focus return, direct edit', { top, following })
}
