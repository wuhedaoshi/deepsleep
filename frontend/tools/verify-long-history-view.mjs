import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { extname, resolve, sep } from 'node:path'
import { strToU8, zipSync } from 'fflate'
import { chromium } from 'playwright'

const dist = resolve(process.env.DEEPSLEEP_FRONTEND_DIST ?? 'dist')
const types = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript' }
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

const title = 'Long import display regression'
const oldNeedle = 'reopen-original-message-12'
const endNeedle = 'full-text-final-segment'
const date = '2026-03-01T12:00:00Z'
const lastText = 'long-markdown-first-segment\n\n' + '**historical paragraph**\n\n'.repeat(5800) + endNeedle
const messages = Array.from({ length: 180 }, (_, index) => {
  const id = index + 1
  const isUser = id % 2 === 1
  const content = id === 12 ? oldNeedle : id === 180 ? lastText : 'Message fixture ' + id
  return {
    id,
    parent_id: id === 1 ? null : id - 1,
    role: isUser ? 'USER' : 'ASSISTANT',
    status: 'FINISHED',
    thinking_enabled: false,
    search_enabled: false,
    inserted_at: date,
    fragments: [{ type: isUser ? 'REQUEST' : 'RESPONSE', content }],
  }
})
const archive = zipSync({
  'manifest.json': strToU8(JSON.stringify({ export_format_version: 3 })),
  'chat_sessions/long-fixture.json': strToU8(JSON.stringify({
    id: 'long-fixture', title, current_message_id: 181, inserted_at: date, updated_at: date, messages,
  })),
  'chat_session_index.json': strToU8(JSON.stringify([{ id: 'long-fixture', title, updated_at: date }])),
})

let browser
try {
  browser = await chromium.launch({ channel: 'msedge', headless: true })
  const page = await browser.newPage({ viewport: { width: 1100, height: 850 } })
  await page.route('**/*', (route) =>
    route.request().url().startsWith(origin + '/') ? route.continue() : route.abort()
  )
  await page.addInitScript(() => {
    localStorage.setItem('deepsleep:locale', 'en-US')
    localStorage.setItem('deepsleep:api-key', 'test-fixture-key')
  })
  const errors = []
  page.on('pageerror', (error) => errors.push(error.message))
  await page.goto(origin)
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await page.getByRole('tab', { name: 'Data', exact: true }).click()
  await page.locator('input[type=file][accept*=".zip"]').setInputFiles({
    name: 'long-fixture.zip',
    mimeType: 'application/zip',
    buffer: Buffer.from(archive),
  })
  await page.getByRole('button', { name: 'Import', exact: true }).click()
  await page.getByText('Imported 1 chat', { exact: true }).waitFor()
  await page.getByRole('button', { name: 'Close', exact: true }).click()
  await page.getByText(title, { exact: true }).click()

  const visible = page.locator('[data-chat-message]')
  const first = page.locator('[data-chat-message="1"]')
  const latest = page.locator('[data-chat-message="180"]')
  await latest.waitFor()
  assert.equal(await visible.count(), 24)
  assert.equal(await first.count(), 0)
  assert.equal(await latest.getByText(/Long response/).count(), 1)
  for (let i = 1; i < Math.ceil(lastText.length / 30_000); i += 1) {
    await latest.getByRole('button', { name: 'Next text segment', exact: true }).click()
  }
  assert.match(await latest.innerText(), new RegExp(endNeedle))

  await page.getByRole('button', { name: 'Earlier messages', exact: true }).first().click()
  await latest.waitFor({ state: 'detached' })
  assert.equal(await visible.count(), 24)
  await page.getByRole('button', { name: 'Jump to latest', exact: true }).click()
  await latest.waitFor()

  await page.getByRole('button', { name: /Search conversations/i }).click()
  await page.getByRole('textbox', { name: /Search conversations/i }).fill(oldNeedle)
  await page.getByRole('button', { name: new RegExp(oldNeedle) }).click()
  await page.waitForFunction(() => {
    const item = document.querySelector('[data-chat-message="12"]')
    if (!item) return false
    const box = item.getBoundingClientRect()
    return box.top >= 0 && box.top < window.innerHeight - 100
  })
  assert.equal(await latest.count(), 0)
  assert.equal(await visible.count(), 24)

  const persisted = await page.evaluate(async () => {
    const db = await new Promise((done, reject) => {
      const request = indexedDB.open('deepsleep')
      request.onsuccess = () => done(request.result)
      request.onerror = () => reject(request.error)
    })
    const request = db.transaction('messages').objectStore('messages').count()
    try {
      return await new Promise((done, reject) => {
        request.onsuccess = () => done(request.result)
        request.onerror = () => reject(request.error)
      })
    } finally {
      db.close()
    }
  })
  assert.equal(persisted, 180)
  assert.deepEqual(errors, [])
  console.log('PASS ZIP import, stale branch pointer, 180 saved messages, bounded rendering, full long text and search jump')
} finally {
  await browser?.close()
  server.close()
}
