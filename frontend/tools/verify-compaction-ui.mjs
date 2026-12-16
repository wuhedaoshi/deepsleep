// 手动压缩二次确认的浏览器回归：确认前不发请求、取消不执行、确认后只发一次、恢复未压缩。
// 运行：node tools/verify-compaction-ui.mjs（需先 pnpm build，可用 DEEPSLEEP_FRONTEND_DIST 指向构建目录）
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { extname, resolve, sep } from 'node:path'
import { chromium } from 'playwright'

const dist = resolve(process.env.DEEPSLEEP_FRONTEND_DIST ?? 'dist')
const types = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css',
  '.js': 'text/javascript',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
}
const server = createServer(async (request, response) => {
  try {
    const { pathname } = new URL(request.url, 'http://localhost')
    const file = resolve(dist, pathname === '/' ? 'index.html' : '.' + pathname)
    assert(file.startsWith(dist + sep))
    const data = await readFile(file)
    response.writeHead(200, { 'Content-Type': types[extname(file)] ?? 'application/octet-stream' })
    response.end(data)
  } catch {
    response.writeHead(404).end()
  }
})
await new Promise((ready) => server.listen(0, '127.0.0.1', ready))
const origin = 'http://127.0.0.1:' + server.address().port

const sessionId = 'compact-confirm-fixture'
const title = '压缩确认界面夹具'
const summaryText = '## 主要请求与意图\n- 夹具摘要'
const sse = [
  { type: 'message_start', message: { usage: { input_tokens: 10, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } } },
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: summaryText } },
  { type: 'content_block_stop', index: 0 },
  { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 10, output_tokens: 5, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } },
  { type: 'message_stop' },
]
  .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
  .join('')

const waitFor = async (check, message, timeout = 8000) => {
  const started = Date.now()
  while (Date.now() - started < timeout) {
    if (await check()) {
      return
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 50))
  }
  throw new Error('等待超时：' + message)
}

let browser
try {
  browser = await chromium.launch({ channel: 'msedge', headless: true })
  const page = await browser.newPage({ viewport: { width: 1200, height: 900 } })
  const apiRequests = []
  const errors = []
  page.on('pageerror', (error) => errors.push(error.message))
  await page.route('**/*', async (route) => {
    const request = route.request()
    const url = request.url()
    if (url.startsWith(origin + '/')) {
      return route.continue()
    }
    if (url.includes('/anthropic/v1/messages')) {
      const cors = {
        'access-control-allow-origin': origin,
        'access-control-allow-methods': 'POST, OPTIONS',
        'access-control-allow-headers':
          request.headers()['access-control-request-headers'] ?? '*',
      }
      if (request.method() === 'OPTIONS') {
        return route.fulfill({ status: 204, headers: cors })
      }
      apiRequests.push(request.postDataJSON())
      return route.fulfill({
        status: 200,
        headers: { ...cors, 'content-type': 'text/event-stream', 'cache-control': 'no-cache' },
        body: sse,
      })
    }
    return route.abort()
  })
  await page.addInitScript(() => {
    localStorage.setItem('deepsleep:locale', 'zh-CN')
    localStorage.setItem('deepsleep:api-key', 'test-fixture-key')
    localStorage.setItem('deepsleep:context-window-override', '300000')
  })
  await page.goto(origin)
  await page.locator('textarea').waitFor()
  await page.evaluate(async (id) => {
    const db = await new Promise((resolveDb, reject) => {
      const request = indexedDB.open('deepsleep')
      request.onsuccess = () => resolveDb(request.result)
      request.onerror = () => reject(request.error)
    })
    const now = Date.now() - 60_000
    const tx = db.transaction(['sessions', 'messages', 'sessionSummaries'], 'readwrite')
    tx.objectStore('sessions').put({
      id,
      title: '压缩确认界面夹具',
      createdAt: now,
      updatedAt: now + 1000,
      rootMessageId: 'q0',
    })
    const text = '长文本夹具'.repeat(16000)
    for (let index = 0; index < 4; index += 1) {
      const user = {
        id: `q${index}`,
        role: 'user',
        content: text,
        files: [],
        createdAt: now + index * 2,
        parentId: index === 0 ? null : `a${index - 1}`,
        selectedChildId: `a${index}`,
      }
      const assistant = {
        id: `a${index}`,
        role: 'assistant',
        createdAt: now + index * 2 + 1,
        model: 'deepseek-flash',
        thinking: false,
        prefix: true,
        status: 'done',
        blocks: [{ type: 'text', text: `已收到，答复夹具 ${index}` }],
        parentId: `q${index}`,
        ...(index < 3 ? { selectedChildId: `q${index + 1}` } : {}),
      }
      tx.objectStore('messages').put({ sessionId: id, position: index * 2, message: user })
      tx.objectStore('messages').put({ sessionId: id, position: index * 2 + 1, message: assistant })
    }
    tx.objectStore('sessionSummaries').put({
      id,
      title: '压缩确认界面夹具',
      createdAt: now,
      updatedAt: now + 1000,
      pinned: false,
      fileIds: [],
    })
    await new Promise((resolveTx, reject) => {
      tx.oncomplete = resolveTx
      tx.onerror = () => reject(tx.error)
      tx.onabort = () => reject(tx.error)
    })
    db.close()
  }, sessionId)
  await page.reload()
  await page.getByText(title, { exact: true }).first().click()
  await page.locator('[data-chat-message="a3"]').waitFor()

  const meter = page.getByRole('button', { name: '压缩上下文', exact: true })
  await meter.waitFor()
  await meter.click()
  let dialog = page.locator('[role="dialog"][aria-modal="true"]')
  await dialog.getByText('压缩上下文？', { exact: true }).waitFor()
  const firstText = await dialog.innerText()
  assert.match(firstText, /将把前 3 轮/)
  assert.match(firstText, /逐字保留最近 1 轮/)
  assert.match(firstText, /会产生一次模型调用/)
  assert.match(firstText, /本地原始消息不会被删除/)
  assert.equal(apiRequests.length, 0)
  await dialog.getByRole('button', { name: '取消', exact: true }).click()
  await dialog.waitFor({ state: 'detached' })
  await new Promise((resolveWait) => setTimeout(resolveWait, 150))
  assert.equal(apiRequests.length, 0)

  await meter.click()
  dialog = page.locator('[role="dialog"][aria-modal="true"]')
  await dialog.getByText('压缩上下文？', { exact: true }).waitFor()
  await dialog.getByRole('button', { name: '压缩上下文', exact: true }).click()
  await waitFor(() => apiRequests.length === 1, '确认后应发出一次摘要请求')
  assert.match(JSON.stringify(apiRequests[0].messages.at(-1)), /压缩引擎/)
  await page.getByText('已压缩上下文', { exact: true }).waitFor()
  await waitFor(
    async () => {
      const saved = await page.evaluate(async (id) => {
        const db = await new Promise((resolveDb, reject) => {
          const request = indexedDB.open('deepsleep')
          request.onsuccess = () => resolveDb(request.result)
          request.onerror = () => reject(request.error)
        })
        const tx = db.transaction('sessions')
        const request = tx.objectStore('sessions').get(id)
        const value = await new Promise((resolveGet, reject) => {
          request.onsuccess = () => resolveGet(request.result)
          request.onerror = () => reject(request.error)
        })
        db.close()
        return value
      }, sessionId)
      return saved?.compaction?.summary === summaryText
    },
    '压缩检查点应落盘'
  )

  await meter.click()
  dialog = page.locator('[role="dialog"][aria-modal="true"]')
  await dialog.getByText('没有可压缩的历史').waitFor()
  assert.match(await dialog.innerText(), /当前会话正在用一份摘要代替较早的历史/)
  assert.match(await dialog.innerText(), /跳过一次自动压缩/)
  await dialog.getByRole('button', { name: '恢复未压缩', exact: true }).click()
  await page.getByText('已恢复未压缩上下文，下次发送会携带完整历史', { exact: true }).waitFor()
  await waitFor(
    async () => {
      const saved = await page.evaluate(async (id) => {
        const db = await new Promise((resolveDb, reject) => {
          const request = indexedDB.open('deepsleep')
          request.onsuccess = () => resolveDb(request.result)
          request.onerror = () => reject(request.error)
        })
        const tx = db.transaction('sessions')
        const request = tx.objectStore('sessions').get(id)
        const value = await new Promise((resolveGet, reject) => {
          request.onsuccess = () => resolveGet(request.result)
          request.onerror = () => reject(request.error)
        })
        db.close()
        return value
      }, sessionId)
      return saved?.sendFullHistoryOnce === true && saved.compaction === undefined
    },
    '恢复未压缩应删除检查点'
  )

  // 自动压缩开关：默认开启，可在设置页关闭并持久化。
  await page.getByRole('button', { name: '设置', exact: true }).click()
  let settingsDialog = page.locator('[role="dialog"][aria-modal="true"]')
  await settingsDialog.getByRole('tab', { name: '实验线设置', exact: true }).click()
  let autoSwitch = settingsDialog.getByRole('switch', { name: '自动压缩上下文' })
  assert.equal(await autoSwitch.getAttribute('aria-checked'), 'true')
  await autoSwitch.click()
  assert.equal(await autoSwitch.getAttribute('aria-checked'), 'false')
  assert.equal(
    await page.evaluate(() => localStorage.getItem('deepsleep:auto-compaction-enabled')),
    'false'
  )
  await page.reload()
  await page.getByRole('button', { name: '设置', exact: true }).waitFor()
  await page.getByRole('button', { name: '设置', exact: true }).click()
  settingsDialog = page.locator('[role="dialog"][aria-modal="true"]')
  await settingsDialog.getByRole('tab', { name: '实验线设置', exact: true }).click()
  autoSwitch = settingsDialog.getByRole('switch', { name: '自动压缩上下文' })
  assert.equal(await autoSwitch.getAttribute('aria-checked'), 'false')
  await autoSwitch.click()
  assert.equal(await autoSwitch.getAttribute('aria-checked'), 'true')
  assert.equal(
    await page.evaluate(() => localStorage.getItem('deepsleep:auto-compaction-enabled')),
    'true'
  )
  await page.keyboard.press('Escape')
  assert.equal(errors.length, 0, errors.join('\n'))
  assert.equal(apiRequests.length, 1)
  console.log(
    'PASS compaction confirm UI: preview, cancel, confirm once, persisted checkpoint, restore, auto-compaction switch'
  )

  // 让最后一块和结束事件同帧到达，随后续写时逐次观察正文，不能短暂退回旧内容。
  await page.evaluate(() => {
    const original = window.fetch
    window.fetch = async (url, init) => {
      if (!String(url).includes('/anthropic/v1/messages')) return original(url, init)
      return new Response(new ReadableStream({
        start(controller) {
          const emit = (event) => controller.enqueue(new TextEncoder().encode(
            'event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n'
          ))
          emit({ type: 'message_start', message: {} })
          emit({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })
          window.appendChunk = (text) => emit({
            type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text },
          })
          window.finishChunks = (reason) => {
            emit({ type: 'content_block_stop', index: 0 })
            emit({ type: 'message_delta', delta: { stop_reason: reason } })
            emit({ type: 'message_stop' })
            controller.close()
            delete window.appendChunk
          }
        },
      }), { headers: { 'Content-Type': 'text/event-stream' } })
    }
  })
  await page.locator('textarea').first().fill('stream-test')
  await page.getByRole('button', { name: '发送', exact: true }).click()
  await page.waitForFunction(() => !!window.appendChunk)
  await page.evaluate(() => window.appendChunk('first-chunk'))
  await page.getByText('first-chunk', { exact: true }).waitFor()
  await page.evaluate(() => {
    window.appendChunk(' final-chunk')
    window.finishChunks('max_tokens')
  })
  const resume = page.getByRole('button', { name: '继续生成' })
  await resume.waitFor()
  await page.evaluate(() => {
    window.lostText = false
    new MutationObserver(() => {
      if (!document.body.textContent.includes('final-chunk')) window.lostText = true
    }).observe(document.body, { childList: true, characterData: true, subtree: true })
  })
  await resume.click()
  await page.waitForFunction(() => !!window.appendChunk)
  await page.evaluate(() => {
    window.appendChunk(' resumed-chunk')
    window.finishChunks('end_turn')
  })
  await page.getByText(/resumed-chunk/).first().waitFor()
  assert.equal(await page.evaluate(() => window.lostText), false)
  assert.deepEqual(errors, [])
  console.log('PASS streaming continuation retains final text without a stale frame')
} finally {
  await browser?.close()
  server.close()
}
