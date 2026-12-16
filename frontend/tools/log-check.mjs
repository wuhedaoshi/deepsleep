// node tools/log-check.mjs [local URL] — 默认使用本地 dist，不访问外部服务。
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { resolve, sep } from 'node:path'
import { chromium } from 'playwright'

const url = process.argv[2] ?? 'http://127.0.0.1:8123/'
const browser = await chromium.launch({ channel: 'msedge', headless: true })
try {
  const page = await browser.newPage({
    viewport: { width: 390, height: 844 }, colorScheme: 'light', reducedMotion: 'reduce',
  })
  page.setDefaultTimeout(6000)
  const dist = resolve('dist')
  let release
  const gate = new Promise((ready) => { release = ready })
  await page.route('**/*', async (route) => {
    const request = new URL(route.request().url())
    if (request.origin !== new URL(url).origin) return route.abort()
    if (route.request().resourceType() === 'script') await gate
    if (process.argv[2]) return route.continue()
    const path = resolve(dist, request.pathname === '/' ? 'index.html' : '.' + request.pathname)
    assert(path.startsWith(dist + sep))
    return route.fulfill({ path })
  })
  await page.addInitScript(() => {
    localStorage.setItem('deepsleep:api-key', 'sk-offline-fixture')
    localStorage.setItem('deepsleep:locale', 'zh-CN')
    localStorage.setItem('deepsleep:theme-preference', 'dark')
    window.__deepsleepNative = {
      readLogTail: () => [
        '2026-01-01T12:00:00.000Z INFO [native] onCreate',
        '2026-01-01T12:00:01.000Z #0001 INFO [upload] private-filename',
        '2026-01-01T12:00:01.090Z #0219 ERROR [storage] 会话保存将重试 | {"attempt":1,"reason":"InvalidStateError:private-message","title":"private-conversation","freeMB":"private-value"}',
        '2026-01-01T12:00:01.110Z #0220 ERROR [storage] private-unknown | {"attempt":1}',
        '2026-01-01T12:00:01.125Z #0221 ERROR [import] 导入失败 | BackupError:backupUnrecognized',
        '2026-01-01T12:00:02.000Z INFO [native] onPageFinished https://example.invalid/private-url',
      ].join('\n'),
    }
  })
  await page.goto(url, { waitUntil: 'commit' })
  await page.locator('body').waitFor({ state: 'attached' })
  await page.waitForFunction(() => document.body.hasAttribute('data-ds-dark-theme'))
  const background = () => page.evaluate(() => getComputedStyle(document.documentElement).backgroundColor)
  assert.equal(await background(), 'rgb(21, 21, 23)')
  release()
  await page.locator('textarea').waitFor()
  assert.equal(await background(), 'rgb(21, 21, 23)')
  await page.evaluate(() => {
    setTimeout(() => { throw new Error('private-error') }, 0)
    const image = document.createElement('img')
    document.body.append(image)
    image.dispatchEvent(new Event('error'))
    image.remove()
  })
  await page.getByRole('button', { name: '打开边栏' }).first().click()
  await page.getByRole('button', { name: '设置', exact: true }).first().click()
  await page.getByText('数据管理', { exact: true }).first().click()
  await page.getByRole('button', { name: '查看', exact: true }).first().click()
  const dialog = page.getByRole('dialog', { name: '运行日志' })
  const log = dialog.locator('pre')
  const text = await log.innerText()
  assert.match(text, /\[boot\]/)
  assert.match(text, /\[window\] uncaught error/)
  assert.match(text, /资源加载失败：IMG/)
  assert.doesNotMatch(text, /private-error|sk-offline-fixture/)
  assert.equal(await log.evaluate((el) => getComputedStyle(el).backgroundColor), 'rgb(21, 21, 23)')
  assert.equal(await page.evaluate(() => document.getAnimations().length), 0)
  // 部分 WebView 弹出键盘时只缩小 visualViewport，布局视口及 dvh 仍为 844。
  for (const [top, height] of [[0, 400], [80, 351], [100, 215]]) {
    await page.evaluate(({ top, height }) => {
      Object.defineProperties(visualViewport, {
        offsetTop: { configurable: true, value: top },
        height: { configurable: true, value: height },
      })
      visualViewport.dispatchEvent(new Event('resize'))
    }, { top, height })
    const box = await dialog.boundingBox()
    assert(box.y >= top && box.y + box.height <= top + height, JSON.stringify({ top, height, box }))
    const close = await dialog.getByRole('button', { name: '关闭', exact: true }).boundingBox()
    assert(close.y >= top && close.y + close.height <= top + height)
  }
  await page.evaluate(() => {
    delete visualViewport.offsetTop
    delete visualViewport.height
    visualViewport.dispatchEvent(new Event('resize'))
  })
  for (const [width, height] of [[640, 320], [390, 844], [640, 320]]) {
    await page.setViewportSize({ width, height })
    const box = await dialog.boundingBox()
    assert(box.y >= 0 && box.y + box.height <= height, JSON.stringify({ width, height, box }))
    await page.evaluate(() => new Promise((ready) => requestAnimationFrame(() => requestAnimationFrame(ready))))
    const settled = await dialog.boundingBox()
    assert(settled.y >= 0 && settled.y + settled.height <= height)
  }
  const download = page.waitForEvent('download')
  await dialog.getByRole('button', { name: '导出', exact: true }).click()
  const file = await download
  const exported = await readFile(await file.path(), 'utf8')
  assert.match(exported, /# Deepsleep 运行日志/)
  assert.match(exported, /INFO \[native\] onCreate/)
  assert.match(exported, /#0219 ERROR \[storage\] 会话保存将重试 .*"attempt":1,"reason":"InvalidStateError"/)
  assert.match(exported, /#0221 ERROR \[import\] 导入失败 .*BackupError:backupUnrecognized/)
  assert.doesNotMatch(exported, /private-|sk-offline-fixture/)
  const back = () => page.evaluate(() =>
    document.dispatchEvent(new Event('deepsleep-back', { bubbles: true, cancelable: true })))
  assert.equal(await back(), false)
  await dialog.waitFor({ state: 'detached' })
  assert.equal(await page.getByRole('tab', { name: '数据管理' }).count(), 1)
  assert.equal(await back(), false)
  await page.getByRole('tablist').waitFor({ state: 'detached' })
  assert.equal(await back(), false)
  await page.waitForFunction(() => document.querySelector('[data-ds-drawer]').getAttribute('aria-hidden') === 'true')
  assert.equal(await back(), true)
  console.log('PASS Android Back dismisses log, settings and drawer in order before leaving')
  console.log('PASS dark first paint, reduced motion, short viewport, error capture and redacted download')
} finally {
  await browser.close()
}
