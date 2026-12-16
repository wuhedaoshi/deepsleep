// Run against a production build. All history, uploads and responses are local fixtures.
import assert from 'node:assert/strict'
import { resolve, sep } from 'node:path'
import { chromium } from 'playwright'

const dist = resolve('dist')
const origin = 'http://127.0.0.1:8821'
const browser = await chromium.launch({ channel: 'msedge', headless: true })
try {
  const page = await browser.newPage({
    viewport: { width: 430, height: 860 }, hasTouch: true, isMobile: true,
    colorScheme: 'light', locale: 'zh-CN',
  })
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  page.setDefaultTimeout(12_000)
  await page.route('**/*', (route) => {
    const url = new URL(route.request().url())
    if (url.origin !== origin) return route.abort()
    const file = resolve(dist, url.pathname === '/' ? 'index.html' : '.' + url.pathname)
    return file.startsWith(dist + sep) ? route.fulfill({ path: file }) : route.abort()
  })
  await page.addInitScript(() => {
    localStorage.setItem('deepsleep:api-key', 'offline-fixture')
    localStorage.setItem('deepsleep:locale', 'zh-CN')
    localStorage.setItem('deepsleep:theme-preference', 'dark')
    window.animations = []
    window.addEventListener('animationstart', (e) => window.animations.push(e.animationName))
    const fetch = window.fetch
    window.fetch = (url, init) => {
      if (String(url).endsWith('/files')) return Promise.resolve(Response.json({ id: 'offline-file' }))
      if (!String(url).includes('/anthropic/v1/messages')) return fetch(url, init)
      return Promise.resolve(new Response(new ReadableStream({
        start(controller) {
          const emit = (event) => controller.enqueue(new TextEncoder().encode(
            'event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n'
          ))
          emit({ type: 'message_start', message: {} })
          emit({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })
          window.chunk = (text) => emit({
            type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text },
          })
          window.finish = () => {
            emit({ type: 'content_block_stop', index: 0 })
            emit({ type: 'message_delta', delta: { stop_reason: 'end_turn' } })
            emit({ type: 'message_stop' })
            controller.close()
            delete window.chunk
          }
        },
      }), { headers: { 'Content-Type': 'text/event-stream' } }))
    }
  })
  const btn = (name) => page.getByRole('button', { name, exact: true }).first()
  const back = () => page.evaluate(() =>
    document.dispatchEvent(new Event('deepsleep-back', { bubbles: true, cancelable: true })))
  const input = page.locator('textarea').first()
  const drawer = page.locator('[data-ds-drawer]')
  const list = page.locator('[data-ds-sessions]')
  const main = page.locator('[data-ds-main]')
  const cdp = await page.context().newCDPSession(page)
  const swipe = async (start, end, y, cancel = false) => {
    const touch = (type, x) => cdp.send('Input.dispatchTouchEvent', {
      type, touchPoints: x === undefined ? [] : [{ x, y }],
    })
    await touch('touchStart', start)
    for (let i = 1; i <= 7; i++) await touch('touchMove', start + (end - start) * i / 7)
    await touch(cancel ? 'touchCancel' : 'touchEnd')
    await page.waitForTimeout(360)
  }
  const dark = async (el) => {
    const bg = await el.evaluate((item) => getComputedStyle(item).backgroundColor)
    assert.match(bg, /^rgb\(/)
    assert.ok(Number(bg.match(/\d+/)[0]) <= 55, bg)
  }
  const expectTouchable = async (el, label) => {
    const hit = await el.evaluate((node) => {
      const b = node.getBoundingClientRect()
      const target = document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2)
      return b.width > 0 && b.height > 0 && node.contains(target)
    })
    assert.ok(hit, label)
  }
  await page.goto(origin)
  await input.waitFor()
  await page.evaluate(async () => {
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open('deepsleep')
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => reject(req.error)
    })
    const tx = db.transaction(['sessions', 'sessionSummaries', 'messages'], 'readwrite')
    for (let i = 0; i < 735; i++) {
      const id = 'item-' + i
      const time = Date.now() - i * 8 * 3600000
      const row = { id, title: '会话编号' + i, createdAt: time, updatedAt: time }
      tx.objectStore('sessionSummaries').put({ ...row, fileIds: [] })
      tx.objectStore('sessions').put({ ...row, rootMessageId: 'q' })
      const content = i ? '普通回答' : '旧'.repeat(29998) + '跨段标识' + '正文'.repeat(52000) + '末段标识'
      const messages = [
        { id: 'q', createdAt: time, role: 'user', files: [], content: '原始问题', parentId: null, selectedChildId: 'a' },
        { id: 'a', createdAt: time, role: 'assistant', parentId: 'q', status: 'done', blocks: [{ type: 'text', text: content }] },
      ]
      messages.forEach((message, position) => tx.objectStore('messages').put({ sessionId: id, message, position }))
    }
    await new Promise((resolve, reject) => { tx.oncomplete = resolve; tx.onabort = reject })
    db.close()
  })
  await page.reload()
  await input.waitFor()
  await page.keyboard.press('Tab')
  assert.equal(await page.evaluate(() => document.activeElement.getAttribute('aria-label')), '打开边栏')
  await swipe(15, 235, 320, true)
  assert.equal((await main.boundingBox()).x, 0)
  await swipe(15, 336, 320)
  assert.equal((await main.boundingBox()).x, 300)
  assert.equal((await drawer.boundingBox()).x, 0)
  const title = (n) => list.getByText('会话编号' + n, { exact: true })
  await title(0).waitFor()
  const rows = await list.getByText(/会话编号/).count()
  assert.ok(rows > 5 && rows < 90, 'unbounded list size ' + rows)
  const scroll = (edge) => list.evaluate((el, end) => { el.scrollTop = end ? el.scrollHeight : 0 }, edge)
  await scroll(true)
  await title(734).waitFor()
  await scroll(false)
  await title(0).waitFor()
  await btn('批量管理').tap()
  await title(0).tap()
  await scroll(true)
  await title(734).tap()
  await page.getByText('已选择 2 个对话').waitFor()
  assert.equal(await back(), false)
  await btn('批量管理').waitFor()
  assert.equal((await main.boundingBox()).x, 300)
  await scroll(false)
  await btn('设置').tap()
  await page.getByRole('tablist').waitFor()
  await swipe(250, 22, 12)
  assert.equal((await main.boundingBox()).x, 300)
  await page.getByRole('tab', { name: '数据管理' }).tap()
  await btn('修改 API Key').tap()
  const apiInput = page.locator('[role=tabpanel] input[type=password]').first()
  await apiInput.waitFor()
  await page.setViewportSize({ width: 640, height: 215 })
  await page.waitForTimeout(200)
  assert.ok(await apiInput.evaluate((el) => el === document.activeElement))
  await expectTouchable(apiInput, 'settings field clipped by keyboard')
  await page.setViewportSize({ width: 430, height: 860 })
  await page.keyboard.press('Escape')
  await page.locator('[aria-modal=true]').waitFor({ state: 'detached' })
  assert.ok(await page.evaluate(() => window.animations.some((name) => name.includes('modal-exit'))))
  await swipe(235, 15, 300)
  assert.equal((await main.boundingBox()).x, 0)
  assert.equal(await main.evaluate((el) => getComputedStyle(el).borderTopLeftRadius), '0px')
  console.log('PASS bounded 735-chat drawer, gesture cancellation, batch selection, settings exit and focus')

  await btn('上传文件').tap()
  const sheet = page.getByRole('dialog').filter({ hasText: '拍照' })
  await sheet.waitFor()
  await dark(sheet)
  await swipe(22, 250, 420)
  assert.equal((await main.boundingBox()).x, 0)
  await btn('取消').tap()
  await btn('上传文件').tap()
  await sheet.waitFor()
  assert.equal(await back(), false)
  await sheet.waitFor({ state: 'hidden' })
  await page.getByRole('button', { name: /搜索对话/ }).first().tap()
  await page.getByRole('textbox', { name: /搜索对话/ }).waitFor()
  assert.equal(await back(), false)
  await page.waitForTimeout(420)
  assert.equal(await back(), true)
  for (const term of ['末段标识', '跨段标识']) {
    await page.getByRole('button', { name: /搜索对话/ }).first().tap()
    const box = page.getByRole('textbox', { name: /搜索对话/ })
    await box.fill(term)
    assert.equal(await page.getByText('没有匹配的对话').count(), 0)
    const hit = page.getByRole('button', { name: new RegExp(term) })
    await hit.waitFor()
    await dark(page.getByRole('dialog').filter({ has: hit }))
    await hit.tap()
    const mark = page.locator('[data-search-hit]').filter({ hasText: term })
    await mark.waitFor()
    const rect = await mark.boundingBox()
    assert.ok(rect.y >= 0 && rect.y < 670, 'search hit outside visible area')
  }
  console.log('PASS dark search, last and cross-segment matches, non-penetrating attachment mask')

  for (const width of [280, 320, 340, 350, 360, 375, 390, 414, 430]) {
    await page.setViewportSize({ width, height: 700 })
    await page.waitForTimeout(100)
    const search = btn('智能搜索')
    await expectTouchable(search, 'search collision ' + width)
    const before = await search.getAttribute('aria-pressed')
    await search.tap()
    assert.notEqual(await search.getAttribute('aria-pressed'), before)
    assert.equal(await page.locator('[aria-modal=true]').count(), 0)
    await search.tap()
  }
  const image = await page.evaluate(() => document.createElement('canvas').toDataURL().split(',')[1])
  await page.locator('input[type=file][multiple]').first().setInputFiles([
    { name: 'local.txt', mimeType: 'text/plain', buffer: Buffer.from('fixture') },
    { name: 'local.png', mimeType: 'image/png', buffer: Buffer.from(image, 'base64') },
  ])
  const remove = page.getByRole('button', { name: '删除', exact: true })
  await remove.nth(1).waitFor()
  await page.setViewportSize({ width: 640, height: 215 })
  await input.focus()
  await page.waitForTimeout(180)
  await expectTouchable(input, 'composer clipped')
  for (const label of ['深度思考', '智能搜索', '压缩上下文', '语音输入', '上传文件', '发送']) {
    await expectTouchable(btn(label), 'toolbar clipped ' + label)
  }
  for (let i = 2; i > 0; i--) {
    const item = remove.first()
    assert.equal(await item.evaluate((el) => getComputedStyle(el).opacity), '1')
    assert.ok((await item.boundingBox()).width >= 32)
    await expectTouchable(item, 'delete occluded')
    await item.tap()
    assert.equal(await remove.count(), i - 1)
  }
  console.log('PASS narrow composer, 640x215 landscape keyboard, visible and clickable file and image removal')

  await page.setViewportSize({ width: 430, height: 860 })
  await page.reload()
  const start = async () => {
    await input.fill('stream-test')
    await btn('发送').tap()
    await page.waitForFunction(() => !!window.chunk)
  }
  const done = async () => {
    await page.evaluate(() => window.finish())
    await btn('发送').waitFor()
  }
  const answer = page.locator('[data-chat-message]').last()
  await start()
  await page.evaluate(() => window.chunk('$$\nx^2 + 1\n'))
  await page.locator('.katex').first().waitFor()
  await page.evaluate(() => window.chunk(' + \\unknownmath{12}\n$$\n\n计算结束。'))
  await done()
  await page.getByText(/unknownmath/).first().waitFor()
  console.log('PASS invalid final formula shows full original text')
  for (const reading of [false, true]) {
    await page.reload()
    await start()
    await page.evaluate(() => window.chunk('测试段落'.repeat(29999) + '尾部标记'))
    await page.getByText(/尾部标记/).last().waitFor()
    const scroller = await answer.evaluateHandle((node) => {
      while (node && !/auto|scroll/.test(getComputedStyle(node).overflowY)) node = node.parentElement
      return node
    })
    if (reading) {
      await scroller.evaluate((el) => { el.scrollTop = 3500 })
      await page.waitForTimeout(100)
    }
    await page.evaluate(() => window.chunk('新内容'))
    await page.getByText(/新内容/).last().waitFor()
    if (!reading) {
      assert.match(await answer.innerText(), /尾部标记新内容/)
      await btn('上一段').tap()
    }
    await page.evaluate(() => window.chunk('后续'.repeat(18000)))
    await done()
    if (reading) {
      assert.ok(Math.abs(await scroller.evaluate((el) => el.scrollTop) - 3500) <= 2)
    } else {
      assert.match(await answer.innerText(), /第 4 \/ 6 段/)
    }
    await scroller.dispose()
  }
  assert.deepEqual(errors, [])
  console.log('PASS streaming crosses 120000 characters, follows the tail, preserves manual page and scroll')

  await page.reload()
  await input.waitFor()
  await page.evaluate(() => {
    const original = IDBDatabase.prototype.transaction
    IDBDatabase.prototype.transaction = function (stores, mode, ...rest) {
      if (mode === 'readwrite' && String(stores).includes('messages')) {
        throw new DOMException('simulated write failure', 'DataError')
      }
      return original.call(this, stores, mode, ...rest)
    }
    window.repairTestStorage = () => { IDBDatabase.prototype.transaction = original }
  })
  await start()
  await page.evaluate(() => window.chunk('unsaved-answer'))
  await done()
  await btn('紧急导出').waitFor()
  assert.equal(await back(), false)
  await page.getByText(/再按一次返回键/).waitFor()
  assert.equal(await back(), true)
  assert.equal(await back(), false)
  await page.evaluate(() => window.repairTestStorage())
  await btn('重试保存').tap()
  await btn('紧急导出').waitFor({ state: 'hidden' })
  assert.equal(await back(), true)
  assert.match(await answer.innerText(), /unsaved-answer/)
  assert.deepEqual(errors, [])
  console.log('PASS Android Back protects unsaved replies, permits a second press and resets after a successful retry')
} finally {
  await browser.close()
}
