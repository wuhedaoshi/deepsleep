/**
 * task-3 验证：搜索索引增量更新、数据库连接自愈、setSessionPinned 与消息缓存释放。
 * 用法（在 frontend 下）：node --import ./tools/run-ts.mjs tools/verify-search-db.mjs
 */
import assert from 'node:assert/strict'
import 'fake-indexeddb/auto'
import { forceCloseDatabase } from 'fake-indexeddb'

globalThis.window = globalThis
globalThis.document = { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} }

// 记录本进程里所有 indexedDB.open 的连接，用来模拟连接被异常终止（close 事件）。
const connections = []
const nativeOpen = indexedDB.open.bind(indexedDB)
indexedDB.open = (...args) => {
  const request = nativeOpen(...args)
  request.addEventListener('success', () => connections.push(request.result))
  return request
}

const db = await import('../src/services/chat/db.ts')
const search = await import('../src/services/chat/search.ts')

const userMessage = (id, content) => ({ id, role: 'user', content, files: [], createdAt: 1 })
const assistantMessage = (id, text) => ({
  id,
  role: 'assistant',
  createdAt: 2,
  model: null,
  prefix: true,
  status: 'done',
  blocks: [{ type: 'text', text }],
})
const session = (id, title, messages, updatedAt = 10) => ({
  id,
  title,
  createdAt: 1,
  updatedAt,
  messages,
  rootMessageId: null,
})
const idsOf = (hits) => hits.map((hit) => hit.id)

const rawRun = (stores, mode, run) =>
  new Promise((resolve, reject) => {
    const request = indexedDB.open('deepsleep')
    request.onerror = () => reject(request.error)
    request.onsuccess = () => {
      const connection = request.result
      const tx = connection.transaction(stores, mode)
      let value
      tx.oncomplete = () => {
        connection.close()
        resolve(value)
      }
      tx.onabort = () => {
        connection.close()
        reject(tx.error ?? new Error('raw transaction aborted'))
      }
      try {
        run(tx, (next) => {
          value = next
        })
      } catch (error) {
        try {
          tx.abort()
        } catch {
          // 事务已中止。
        }
        connection.close()
        reject(error)
      }
    }
  })

const rawGet = (store, key) =>
  rawRun(store, 'readonly', (tx, set) => {
    const request = tx.objectStore(store).get(key)
    request.onsuccess = () => set(request.result)
  })
const rawDelete = (store, key) =>
  rawRun(store, 'readwrite', (tx) => {
    tx.objectStore(store).delete(key)
  })
const rawPutMessage = (sessionId, position, message) =>
  rawRun('messages', 'readwrite', (tx) => {
    tx.objectStore('messages').put({ sessionId, position, message })
  })
const rawDeleteMessages = (sessionId) =>
  rawRun('messages', 'readwrite', (tx) => {
    tx.objectStore('messages').delete(
      IDBKeyRange.bound([sessionId, 0], [sessionId, Number.MAX_SAFE_INTEGER])
    )
  })

// 1. 保存后能搜到新正文；updatedAt 不变时靠 noteSearchSessionChanged 重读。
const alpha = session('alpha', 'First fixture', [userMessage('a1', 'alpha original body')], 100)
await db.saveSession(alpha)
const moduleConnection = connections[0]
assert.ok(moduleConnection, 'first db open should be captured')
let hits = await search.searchConversations('alpha original')
assert.deepEqual(idsOf(hits), ['alpha'])
assert.equal(hits[0].messageId, 'a1')
assert.equal(hits[0].inTitle, false)

const alphaNext = {
  ...alpha,
  messages: [...alpha.messages, assistantMessage('a2', 'fresh beta answer in assistant text')],
}
await db.saveSession(alphaNext)
search.noteSearchSessionChanged('alpha')
hits = await search.searchConversations('fresh beta')
assert.deepEqual(idsOf(hits), ['alpha'])
assert.equal(hits[0].messageId, 'a2')

const alphaEdited = {
  ...alphaNext,
  messages: [{ ...alphaNext.messages[0], content: 'replaced gamma content' }, alphaNext.messages[1]],
}
await db.saveSession(alphaEdited)
search.noteSearchSessionChanged('alpha')
assert.deepEqual(idsOf(await search.searchConversations('gamma content')), ['alpha'])
assert.deepEqual(await search.searchConversations('alpha original'), [])

// 没有显式 note 时，updatedAt 变化也会重读正文。
const alphaBumped = {
  ...alphaEdited,
  updatedAt: 101,
  messages: [...alphaEdited.messages, userMessage('a3', 'delta from updatedAt reload')],
}
await db.saveSession(alphaBumped)
assert.deepEqual(idsOf(await search.searchConversations('delta from updatedAt')), ['alpha'])
console.log('PASS 保存后搜索到新正文（含 updatedAt 不变与变化两条路径）')

// 2. 删除后搜不到。
const doomed = session('doomed', 'Doomed', [userMessage('d1', 'doomed needle body')], 50)
await db.saveSession(doomed)
search.noteSearchSessionChanged('doomed')
assert.deepEqual(idsOf(await search.searchConversations('doomed needle')), ['doomed'])
await db.deleteSession('doomed')
search.noteSearchSessionRemoved('doomed')
assert.deepEqual(idsOf(await search.searchConversations('doomed needle')), [])
assert.equal(await db.loadSession('doomed'), undefined)
console.log('PASS 删除后搜索不到')

// 3. 替换历史后 invalidate 触发全量重建，排序语义保持。
await db.clearStaging()
await db.putHistorySession(
  session('omega', 'Omega import', [userMessage('o1', 'omega replacement needle')], 200),
  []
)
await db.putHistorySession(
  session('sigma', 'Sigma import', [userMessage('s1', 'sigma replacement needle')], 300),
  []
)
await db.commitStaging()
search.invalidateSearchIndex()
assert.deepEqual(idsOf(await search.searchConversations('replacement needle')), ['sigma', 'omega'])
assert.deepEqual(await search.searchConversations('gamma content'), [])
assert.deepEqual(
  (await search.searchConversations('import')).map((hit) => [hit.id, hit.inTitle]),
  [
    ['sigma', true],
    ['omega', true],
  ]
)
console.log('PASS 替换历史后全量重建，标题命中优先、更新时间倒序')

// 4. 并发搜索合并：构建期间的保存/删除不能丢，也不能被旧构建结果覆盖。
for (let i = 0; i < 40; i += 1) {
  await db.saveSession(
    session(
      `bulk-${String(i).padStart(2, '0')}`,
      `Bulk ${i}`,
      [userMessage(`b${i}`, `bulk body ${i} needle`)],
      10 + i
    )
  )
}
search.invalidateSearchIndex()
const firstSearch = search.searchConversations('bulk body 1')
const late = session('latecomer', 'Late', [userMessage('l1', 'late breaking needle content')], 999)
await db.saveSession(late)
search.noteSearchSessionChanged('latecomer')
const secondSearch = search.searchConversations('late breaking')
const [firstHits, secondHits] = await Promise.all([firstSearch, secondSearch])
assert.ok(Array.isArray(firstHits))
assert.ok(secondHits.some((hit) => hit.id === 'latecomer'))
assert.deepEqual(idsOf(await search.searchConversations('late breaking')), ['latecomer'])

search.invalidateSearchIndex()
const building = search.searchConversations('bulk body 1 needle')
await db.deleteSession('bulk-01')
search.noteSearchSessionRemoved('bulk-01')
const afterRemoval = await search.searchConversations('bulk body 1 needle')
await building
assert.deepEqual(idsOf(afterRemoval), [])
assert.deepEqual(idsOf(await search.searchConversations('bulk body 1 needle')), [])
console.log('PASS 并发搜索合并，构建期间的保存/删除不会丢失或被旧结果覆盖')

// 5. 连接异常终止：清掉连接与缓存钩子；旧连接的 close 事件不能清掉新连接。
assert.deepEqual(idsOf(await search.searchConversations('late breaking')), ['latecomer'])
// 绕过 db 模块直接改消息正文（不 note、不改摘要），索引缓存仍持有旧正文。
await rawPutMessage('latecomer', 0, userMessage('l1', 'hidden hook text'))
const beforeTermination = connections.length
forceCloseDatabase(moduleConnection)
assert.deepEqual(idsOf(await search.searchConversations('hidden hook text')), ['latecomer'])
const afterReopen = connections.length
assert.equal(afterReopen, beforeTermination + 1, 'terminated 后下一次数据库操作应重新打开连接')
forceCloseDatabase(moduleConnection)
await db.countSavedSessions()
assert.equal(connections.length, afterReopen, '旧连接再次 close 不应清掉新连接')
console.log('PASS 连接异常终止自愈：缓存钩子清空索引，旧连接事件不误伤新连接')

// 6. setSessionPinned：不存在的会话返回 false 且不写入；存在的会话同时更新 sessions 与摘要。
assert.equal(await db.setSessionPinned('does-not-exist', true), false)
assert.equal(await db.loadSession('does-not-exist'), undefined)
assert.ok(!(await db.loadSessionSummaries()).some((summary) => summary.id === 'does-not-exist'))

assert.equal(await db.setSessionPinned('sigma', true), true)
let sigma = await db.loadSession('sigma')
assert.equal(sigma.pinned, true)
assert.equal(sigma.title, 'Sigma import')
assert.deepEqual(sigma.messages.map((message) => message.id), ['s1'])
let summary = (await db.loadSessionSummaries()).find((item) => item.id === 'sigma')
assert.equal(summary?.pinned, true)

assert.equal(await db.setSessionPinned('sigma', false), true)
sigma = await db.loadSession('sigma')
assert.equal(sigma.pinned, false)
summary = (await db.loadSessionSummaries()).find((item) => item.id === 'sigma')
assert.equal(summary?.pinned, false)

// 摘要缺失时只更新会话本身，绝不新建摘要。
await db.saveSession(session('pin-orphan', 'Pin orphan', [userMessage('p1', 'orphan body')], 400))
await rawDelete('sessionSummaries', 'pin-orphan')
assert.equal(await db.setSessionPinned('pin-orphan', true), true)
assert.equal((await rawGet('sessions', 'pin-orphan')).pinned, true)
assert.equal(await rawGet('sessionSummaries', 'pin-orphan'), undefined)
console.log('PASS setSessionPinned：不存在返回 false、存在时原子更新、缺失摘要不复活')

// 7. releaseMessageCache：未释放时保存复用消息引用（库里缺失的消息行不会被重写），释放后整段重写。
const cachedSession = session(
  'cache-test',
  'Cache test',
  [userMessage('c1', 'cache body one'), assistantMessage('c2', 'cache body two')],
  500
)
await db.saveSession(cachedSession)
await rawDeleteMessages('cache-test')
await assert.rejects(db.loadSession('cache-test'), db.IncompleteSessionError)
const repaired = await db.saveSession(cachedSession)
assert.equal(repaired.previousRevision, undefined)
assert.equal((await db.loadSession('cache-test')).messages.length, 2)
const incremental = await db.saveSession(cachedSession)
assert.deepEqual(incremental.positions, [])
assert.equal(incremental.previousRevision, repaired.revision)
db.releaseMessageCache('cache-test')
assert.equal((await db.saveSession(cachedSession)).previousRevision, undefined)
const restored = await db.loadSession('cache-test')
assert.deepEqual(restored.messages.map((message) => message.id), ['c1', 'c2'])
assert.equal(restored.messages[1].blocks[0].text, 'cache body two')
console.log('PASS 消息行丢失时自动完整重写，后续恢复增量；释放缓存后重新写全量')

// 8. 构建途中整库替换：旧构建结果作废，按新库重建，不能把旧内容留在缓存里。
search.invalidateSearchIndex()
const staleBuild = search.searchConversations('cache body')
await db.clearStaging()
await db.putHistorySession(
  session('final', 'Final fixture', [userMessage('f1', 'final replacement alpha')], 1000),
  []
)
await db.commitStaging()
search.invalidateSearchIndex()
const fresh = await search.searchConversations('final replacement')
const staleHits = await staleBuild
assert.ok(Array.isArray(staleHits))
assert.deepEqual(idsOf(fresh), ['final'])
assert.deepEqual(await search.searchConversations('cache body'), [])
console.log('PASS 构建途中整库失效：旧构建不覆盖新库，重建结果只来自替换后的数据')
console.log('ALL PASS verify-search-db')
