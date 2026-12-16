// node --experimental-transform-types --import ./tools/run-ts.mjs tools/verify-context-safety.mjs
// 只使用内存数据库、合成会话和模拟网络。
import assert from 'node:assert/strict'
import { setTimeout as sleep } from 'node:timers/promises'
import 'fake-indexeddb/auto'
import { unzipSync, zipSync } from 'fflate'

const storage = new Map()
Object.assign(globalThis, {
  __API_ORIGIN__: 'https://offline.invalid',
  window: globalThis,
  document: { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} },
  requestAnimationFrame: (fn) => setTimeout(() => fn(0), 0),
  cancelAnimationFrame: clearTimeout,
  fetch: async () => {
    throw new Error('Mock fetch required')
  },
})
Object.defineProperty(globalThis, 'localStorage', {
  value: {
    getItem: (key) => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, String(value)),
    removeItem: (key) => storage.delete(key),
  },
})
const db = await import('../src/services/chat/db.ts')
const store = await import('../src/services/chat/store.ts')
const { setDraftText } = await import('../src/services/chat/drafts.ts')
const { normalizeSession } = await import('../src/services/chat/branches.ts')
const settings = await import('../src/services/settings.ts')
const state = store.useChatStore.getState
const waitFor = async (check) => {
  for (let i = 0; i < 400; i++) {
    if (await check()) return
    await sleep(5)
  }
  throw new Error('等待模拟操作超时')
}
const makeSession = (id, length = 64, rounds = 1) =>
  normalizeSession({
    id,
    title: id,
    createdAt: 1,
    updatedAt: 2,
    messages: Array.from({ length: rounds }, (_, i) => [
      { id: 'q' + i, role: 'user', content: '问'.repeat(length), files: [], createdAt: 1 },
      {
        id: 'a' + i,
        role: 'assistant',
        blocks: [{ type: 'text', text: '答' }],
        status: 'done',
        prefix: false,
        model: 'deepseek-flash',
        createdAt: 2,
      },
    ]).flat(),
  })
const open = async (id) => {
  store.selectSession(id)
  await waitFor(() => state().sessionCache[id])
}
const seed = async (session) => {
  await store.replaceHistory(() => db.putHistorySession(session, []))
  await open(session.id)
}
const response = (text = '短摘要', reason = 'end_turn') => {
  const usage = {
    input_tokens: 10,
    output_tokens: 5,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0,
  }
  const events = [
    { type: 'message_start', message: { usage } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: reason }, usage },
    { type: 'message_stop' },
  ]
  return new Response(
    events.map((e) => 'event: ' + e.type + '\ndata: ' + JSON.stringify(e) + '\n\n').join(''),
    { headers: { 'Content-Type': 'text/event-stream' } }
  )
}
const send = (id, text = '继续') => {
  setDraftText(id, text)
  assert.ok(store.sendMessage(id))
}
const check = async (name, run) => {
  globalThis.fetch = async () => response()
  await run()
  console.log('PASS', name)
}
settings.useSettings.setState({ apiKey: 'offline-fixture', contextWindowOverride: 300_000 })
await store.initChat()

const long = (id) => makeSession(id, 80000, 4)
const shown = (id) => state().sessionCache[id]
const checkpoint = async (id) => (await db.loadSession(id))?.compaction?.summary
const expectSent = async (id) => {
  const output = []
  globalThis.fetch = async (_, init) => {
    const request = JSON.parse(init.body)
    output.push({
      summaryRequest: JSON.stringify(request.messages.at(-1)).includes('压缩引擎'),
      usesCheckpoint: JSON.stringify(request.messages[0]).includes('<compacted-summary>'),
      firstTurn: init.body.includes('first-turn-fixture'),
    })
    return response('mock-result')
  }
  send(id)
  await waitFor(() => !state().streaming[id])
  await db.loadSession(id)
  return output
}

await check('OpenCode Responses 拒绝生成时不得用拒答文本当摘要', async () => {
  const id = 'refusal'
  await seed(long(id))
  settings.setApiMode('standard')
  assert.ok(
    settings.setConnection('chat', {
      provider: 'opencode',
      protocol: 'responses',
      key: 'offline',
      model: 'gpt-fixture',
      base: 'https://offline.invalid',
      contextWindow: 300000,
    })
  )
  let intercepted = 0
  try {
    const refusal = { type: 'refusal', refusal: 'Cannot summarize' }
    const text = { type: 'response.output_text.delta', delta: 'partial content' }
    const done = { type: 'response.completed', response: { status: 'completed' } }
    const stream = (events) => {
      globalThis.fetch = async (url) => {
        assert.ok(String(url).endsWith('/responses'))
        intercepted++
        return new Response(events.map((e) => 'data: ' + JSON.stringify(e) + '\n\n').join(''), {
          headers: { 'Content-Type': 'text/event-stream' },
        })
      }
    }
    for (const events of [
      [{ type: 'response.refusal.delta', delta: refusal.refusal }, done],
      [text, { type: 'response.refusal.done', refusal: refusal.refusal }, done],
      [text, { ...done, response: { output: [{ type: 'message', content: [refusal] }] } }],
    ]) {
      stream(events)
      assert.equal(await store.compactNow(id), 'failed')
      assert.equal(await checkpoint(id), undefined)
    }
    stream([text, done])
    assert.equal(await store.compactNow(id), 'done')
    assert.equal(await checkpoint(id), text.delta)
    assert.equal(intercepted, 4)
  } finally {
    settings.setConnection('chat', null)
    settings.setApiMode('extended')
  }
})

await check('恢复未压缩后第一次发送遵守完整历史提示', async () => {
  const id = 'clear-auto'
  const s = long(id)
  s.messages[0].content += 'first-turn-fixture'
  await seed(s)
  assert.equal(await store.compactNow(id), 'done')
  assert.ok(settings.useSettings.getState().autoCompactionEnabled)
  assert.equal(await store.clearCompaction(id), true)
  assert.equal(await checkpoint(id), undefined)
  assert.equal((await db.loadSession(id)).sendFullHistoryOnce, true)
  const requests = await expectSent(id)

  assert.deepEqual(requests, [{ summaryRequest: false, usesCheckpoint: false, firstTurn: true }])
  assert.equal((await db.loadSession(id)).sendFullHistoryOnce, undefined)
  assert.ok((await expectSent(id)).some((request) => request.summaryRequest))
})

await check('手动压缩写盘失败后，下一轮不应继续用这份摘要', async () => {
  const id = 'save-error'
  const s = long(id)
  s.messages[0].content += 'first-turn-fixture'
  await seed(s)
  settings.setAutoCompactionEnabled(false)
  const put = IDBObjectStore.prototype.put
  let outcome
  let attempts = 0
  try {
    IDBObjectStore.prototype.put = function (value, ...rest) {
      if (this.name === 'sessions' && value.id === id && value.compaction) {
        attempts++
        throw new DOMException('Synthetic storage limit', 'QuotaExceededError')
      }
      return put.call(this, value, ...rest)
    }
    outcome = await store.compactNow(id)
  } finally {
    IDBObjectStore.prototype.put = put
  }
  assert.equal(outcome, 'failed')
  const diskBefore = await checkpoint(id)
  const memoryBefore = shown(id)?.compaction?.summary
  const requests = await expectSent(id)
  const diskAfter = await checkpoint(id)

  assert.equal(attempts, 4)
  assert.equal(memoryBefore, undefined)
  assert.equal(diskBefore, undefined)
  assert.equal(diskAfter, undefined)
  assert.equal(requests.at(-1)?.usesCheckpoint, false)
  assert.equal(requests.at(-1)?.firstTurn, true)
  settings.setAutoCompactionEnabled(true)
})

await check('摘要保存期间改名和置顶不会丢失，候选摘要在写入完成前不可见', async () => {
  const id = 'save-rename'
  await seed(long(id))
  const put = IDBObjectStore.prototype.put
  let duringSave
  let edited = false
  try {
    IDBObjectStore.prototype.put = function (value, ...rest) {
      if (this.name === 'sessions' && value.id === id && value.compaction && !edited) {
        edited = true
        duringSave = shown(id).compaction
        store.renameSession(id, 'new name')
        store.pinSessions([id])
      }
      return put.call(this, value, ...rest)
    }
    assert.equal(await store.compactNow(id), 'done')
  } finally {
    IDBObjectStore.prototype.put = put
  }
  assert.ok(edited)
  assert.equal(duringSave, undefined)
  await waitFor(async () => (await db.loadSession(id)).title === 'new name')
  const saved = await db.loadSession(id)
  assert.ok(saved.pinned)
  assert.equal(saved.compaction.summary, '短摘要')
  assert.deepEqual(shown(id), saved)
})

await check('等待写盘重试时停止压缩，不再写入候选摘要', async () => {
  const id = 'save-stop'
  await seed(long(id))
  const put = IDBObjectStore.prototype.put
  let attempts = 0
  try {
    IDBObjectStore.prototype.put = function (value, ...rest) {
      if (this.name === 'sessions' && value.id === id && value.compaction) {
        attempts++
        store.stopCompaction(id)
        throw new DOMException('Synthetic storage limit', 'QuotaExceededError')
      }
      return put.call(this, value, ...rest)
    }
    assert.equal(await store.compactNow(id), 'cancelled')
  } finally {
    IDBObjectStore.prototype.put = put
  }
  assert.equal(attempts, 1)
  assert.equal(shown(id).compaction, undefined)
  assert.equal(await checkpoint(id), undefined)
})

await check('摘要事务提交前停止，磁盘与内存均保留原上下文', async () => {
  const id = 'cancel-transaction'
  await seed(long(id))
  const put = IDBObjectStore.prototype.put
  try {
    IDBObjectStore.prototype.put = function (value, ...args) {
      const request = put.call(this, value, ...args)
      if (this.name === 'sessions' && value.id === id && value.compaction) store.stopCompaction(id)
      return request
    }
    assert.equal(await store.compactNow(id), 'cancelled')
  } finally {
    IDBObjectStore.prototype.put = put
  }
  assert.equal(shown(id).compaction, undefined)
  assert.equal(await checkpoint(id), undefined)
})

await check('等待首个回复期间，已消费的完整历史标记不再留在磁盘', async () => {
  const id = 'persist-before-reply'
  await seed(long(id))
  assert.equal(await store.compactNow(id), 'done')
  assert.ok(await store.clearCompaction(id))
  let release
  globalThis.fetch = () => new Promise((resolve) => { release = resolve })
  send(id)
  await waitFor(() => !!release)
  try {
    assert.equal((await db.loadSession(id)).sendFullHistoryOnce, undefined)
  } finally {
    release(response())
    await waitFor(() => !state().streaming[id])
  }
})

await check('清除摘要失败时保留已有摘要', async () => {
  const id = 'clear-error'
  await seed(long(id))
  assert.equal(await store.compactNow(id), 'done')
  const previous = await checkpoint(id)
  const put = IDBObjectStore.prototype.put
  try {
    IDBObjectStore.prototype.put = function (value, ...rest) {
      if (this.name === 'sessions' && value.id === id && !value.compaction)
        throw new Error('Synthetic failure')
      return put.call(this, value, ...rest)
    }
    assert.equal(await store.clearCompaction(id), false)
  } finally {
    IDBObjectStore.prototype.put = put
  }
  assert.equal(shown(id).compaction.summary, previous)
  assert.equal(shown(id).sendFullHistoryOnce, undefined)
  assert.equal(await checkpoint(id), previous)
})

await check('读取中的会话被置顶后，改名不应丢掉置顶', async () => {
  const id = 'opening'
  await store.replaceHistory(() => db.putHistorySession(makeSession(id), []))
  store.selectSession(id)
  store.pinSessions([id])
  await waitFor(() => shown(id))
  const onDiskBefore = Boolean((await db.loadSession(id)).pinned)
  const cacheBefore = Boolean(shown(id).pinned)
  store.renameSession(id, 'renamed')
  await waitFor(async () => (await db.loadSession(id)).title === 'renamed')
  const after = Boolean((await db.loadSession(id)).pinned)

  assert.ok(onDiskBefore && cacheBefore && after)
})

await check('搜索隐藏分支遵守手动压缩期间的分支锁定', async () => {
  const id = 'branch'
  const s = long(id)
  s.messages.push({
    ...s.messages[1],
    id: 'alt',
    selectedChildId: null,
    blocks: [{ type: 'text', text: 'alt-reply' }],
  })
  await seed(s)
  const gate = Promise.withResolvers()
  let started = false
  globalThis.fetch = async () => {
    started = true
    return gate.promise
  }
  const job = store.compactNow(id)
  let selected
  try {
    await waitFor(() => started)
    store.selectSession(id, 'alt')
    await sleep(20)
    selected = shown(id).messages[0].selectedChildId
  } finally {
    gate.resolve(response())
  }
  const outcome = await job

  assert.equal(selected, 'a0')
  assert.equal(outcome, 'done')
})

await check('手动压缩预览的范围和调用次数与实际相符', async () => {
  const id = 'overflow'
  await seed(long(id))
  assert.ok(store.requestCompaction(id))
  const preview = state().compactionPrompt.preview.rounds
  let calls = 0
  globalThis.fetch = async () => {
    calls++
    if (calls === 1)
      return Response.json(
        { error: { message: 'maximum context length exceeded' } },
        { status: 400 }
      )
    return response()
  }
  store.confirmCompaction()
  await waitFor(() => state().compacting[id] === false)
  const anchor = shown(id)?.compaction?.upToMessageId

  assert.equal(calls, 1)
  assert.equal(preview, 3)
  assert.equal(anchor, undefined)
})

await check('恢复旧版自动备份时保留升级前的默认聊天服务', async () => {
  const id = 'old-snapshot'
  const { exportArchive } = await import('../src/services/chat/history/exportArchive.ts')
  const { restorePrivateBackup } = await import('../src/services/chat/backup.ts')
  const { connectionFor } = await import('../src/services/api/connections.ts')

  const blob = await exportArchive({
    localSnapshot: true,
    sessions: (async function* () {
      yield makeSession(id)
    })(),
    file: async () => undefined,
    providerSnapshot: {
      version: 1,
      providers: [],
      assignments: {
        chat: {
          provider: 'siliconflow',
          model: 'fixture',
          base: 'https://api.siliconflow.cn/v1',
        },
      },
    },
  })
  const entries = unzipSync(new Uint8Array(await blob.arrayBuffer()))
  assert.ok(entries['local_attachments.json'])
  delete entries['local_attachments.json']
  const bytes = Buffer.from(zipSync(entries))
  globalThis.__deepsleepNative = {
    listPrivateBackups: () => 'auto-1700000000000.zip:' + bytes.length,
    readPrivateBackup: (_name, start, len) => bytes.subarray(start, start + len).toString('base64'),
  }
  // 旧版切回 DeepSeek 后仅留空的 connections，没有 explicitDefaults 记录。
  settings.useSettings.setState({
    apiMode: 'standard',
    connections: {},
    explicitDefaults: [],
    providerKeys: { siliconflow: 'fake-local-key' },
  })
  const route = () => connectionFor(settings.useSettings.getState(), 'chat')?.provider ?? 'deepseek'
  const before = route()
  const { imported } = await restorePrivateBackup()

  assert.equal(imported, 1)
  assert.equal(route(), before)
  await restorePrivateBackup(undefined, true)
  assert.equal(route(), 'siliconflow')
})
