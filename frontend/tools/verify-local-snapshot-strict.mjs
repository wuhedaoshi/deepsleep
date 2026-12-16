// 私有本地快照的严格校验与附件路径冲突验证。
// 运行：node --experimental-transform-types --import ./tools/run-ts.mjs tools/verify-local-snapshot-strict.mjs
import assert from 'node:assert/strict'
import 'fake-indexeddb/auto'
import { strToU8, unzipSync, zipSync } from 'fflate'

globalThis.__API_ORIGIN__ = 'http://snapshot.invalid'
globalThis.window = globalThis
globalThis.location = { port: '8731' }
globalThis.document = { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} }
globalThis.requestAnimationFrame = (callback) => setTimeout(() => callback(0), 0)
globalThis.cancelAnimationFrame = clearTimeout
const local = new Map()
globalThis.localStorage = {
  getItem: (key) => local.get(key) ?? null,
  setItem: (key, value) => local.set(key, value),
  removeItem: (key) => local.delete(key),
}

let archive
let chunks
globalThis.__deepsleepNative = {
  beginPrivateBackup() { chunks = []; return true },
  appendPrivateBackup(encoded) { chunks.push(Buffer.from(encoded, 'base64')); return true },
  finishPrivateBackup() { archive = Buffer.concat(chunks); return true },
  abortPrivateBackup() { chunks = [] },
  listPrivateBackups: () => archive ? 'auto-1700000000000.zip:' + archive.length : '',
  readPrivateBackup: (_, start, length) => archive.subarray(start, start + length).toString('base64'),
}

const db = await import('../src/services/chat/db.ts')
const store = await import('../src/services/chat/store.ts')
const backup = await import('../src/services/chat/backup.ts')
const { savePrivateBackup } = await import('../src/services/chat/privateBackup.ts')
const { exportArchive, exportArchiveTo } = await import('../src/services/chat/history/exportArchive.ts')

const fileMeta = ({ id, name, content }) => ({
  id, serverId: null, name, size: content.length, isImage: false, mimeType: 'text/plain',
})
const makeSession = (id, files = []) => ({
  id, title: id, createdAt: 1, updatedAt: 2, rootMessageId: 'question',
  messages: [{ id: 'question', role: 'user', parentId: null, createdAt: 1, content: 'hello', files }],
})
const indexEntry = (chat, messageCount = chat.messages.length) => ({
  id: chat.id,
  title: chat.title,
  pinned: chat.pinned === true,
  message_count: messageCount,
  inserted_at: new Date(chat.createdAt).toISOString(),
  updated_at: new Date(chat.updatedAt).toISOString(),
})
const v4Manifest = { export_format_version: 4, sessions_format: 'local-v1' }
const zipV4 = ({ sessions, index, entries = {}, withIndex = true }) => {
  const files = { 'manifest.json': strToU8(JSON.stringify(v4Manifest)) }
  for (const chat of sessions) {
    files[`chat_sessions/${chat.id}.json`] = strToU8(JSON.stringify(chat))
  }
  Object.assign(files, entries)
  if (withIndex) {
    files['chat_session_index.json'] = strToU8(JSON.stringify(index ?? sessions.map((chat) => indexEntry(chat))))
  }
  return zipSync(files)
}
const seed = (entries) => store.replaceHistory(async () => {
  for (const { session, files = [] } of entries) {
    await db.putHistorySession(session, files)
  }
})
const savedIds = async () => (await db.loadSessionSummaries()).map((item) => item.id).sort()
const snapshot = (sessions) => savePrivateBackup((sink) => exportArchiveTo({
  sessions: (async function* () { yield* sessions })(),
  file: db.loadFile,
  localSnapshot: true,
}, sink))
const rejectsBackup = (promise) =>
  promise.then(() => false, (error) => error instanceof backup.BackupError)

let total = 0
let failed = 0
async function check(name, run) {
  total += 1
  try {
    await run()
    console.log('PASS', name)
  } catch (error) {
    failed += 1
    console.error('FAIL', name, '\n' + (error instanceof assert.AssertionError ? error.message : error.stack))
  }
}

await check('中央目录缺一条正文时私有恢复拒绝且旧库不变，普通导入仍容错', async () => {
  const previous = makeSession('previous')
  const first = makeSession('first')
  const second = makeSession('second')
  await seed([{ session: previous }])
  await snapshot([first, second])
  const name = 'chat_sessions/second.json'
  const position = archive.lastIndexOf(name)
  assert.ok(archive.indexOf(name) >= 0 && position > archive.indexOf(name))
  archive[position] ^= 1 // 只破坏中央目录里的文件名，索引仍是两条
  assert.equal(await rejectsBackup(backup.restorePrivateBackup()), true)
  assert.deepEqual(await savedIds(), ['previous'])
  assert.deepEqual(await db.loadSession('previous'), previous)

  await assert.rejects(backup.importHistory(new Blob([archive]), {
    includeAttachments: true, merge: false,
  }), /backupUnsafeReplacement/)
  assert.deepEqual(await savedIds(), ['previous'])
  const result = await backup.importHistory(new Blob([archive]), { includeAttachments: true, merge: true })
  assert.equal(result.imported, 1)
  assert.equal(result.skipped, 1)
  assert.deepEqual(await savedIds(), ['first', 'previous'])
})

await check('损坏的会话 JSON：私有恢复拒绝，外部导入跳过坏会话', async () => {
  const previous = makeSession('previous')
  const valid = makeSession('valid')
  const bad = makeSession('bad')
  const bytes = zipV4({
    sessions: [valid],
    entries: { 'chat_sessions/bad.json': strToU8('{"id":"bad","messages":[') },
    index: [indexEntry(valid), indexEntry(bad)],
  })
  await seed([{ session: previous }])
  assert.equal(await rejectsBackup(backup.importHistory(new Blob([bytes]), {
    includeAttachments: true, localSnapshot: true,
  })), true)
  assert.deepEqual(await savedIds(), ['previous'])

  await assert.rejects(backup.importHistory(new Blob([bytes]), {
    includeAttachments: true, merge: false,
  }), /backupUnsafeReplacement/)
  assert.deepEqual(await savedIds(), ['previous'])
  assert.equal(store.useChatStore.getState().importingHistory, false)
  const result = await backup.importHistory(new Blob([bytes]), { includeAttachments: true, merge: true })
  assert.deepEqual({ imported: result.imported, skipped: result.skipped }, { imported: 1, skipped: 1 })
  assert.deepEqual(await savedIds(), ['previous', 'valid'])
})

await check('附件路径冲突的本地快照往返后两份原件内容都正确', async () => {
  const originals = [
    { id: 'f_a', name: 'b_c.txt', content: 'abc' },
    { id: 'f_a_b', name: 'c.txt', content: 'xyz' },
  ]
  const files = originals.map(fileMeta)
  const chat = makeSession('attachments', files)
  await seed([{
    session: chat,
    files: originals.map(({ id, content }) => ({ id, blob: new Blob([content], { type: 'text/plain' }) })),
  }])
  await snapshot([chat])

  const entries = unzipSync(new Uint8Array(archive))
  const mapping = JSON.parse(new TextDecoder().decode(entries['local_attachments.json']))
  const paths = Object.values(mapping)
  assert.equal(paths.length, 2)
  assert.equal(new Set(paths).size, 2, '每个 (sessionId,fileId) 必须分配唯一路径')
  assert.deepEqual(Object.keys(mapping).sort(), ['attachments/f_a', 'attachments/f_a_b'])
  for (const path of paths) {
    assert.ok(path.startsWith('chat_sessions/attachments_files/'))
    assert.ok(entries[path], '映射指向的附件条目必须存在')
  }
  assert.equal(new TextDecoder().decode(entries[mapping['attachments/f_a']]), 'abc')
  assert.equal(new TextDecoder().decode(entries[mapping['attachments/f_a_b']]), 'xyz')

  await seed([{ session: makeSession('previous') }])
  const result = await backup.restorePrivateBackup()
  assert.deepEqual({ imported: result.imported, files: result.files }, { imported: 1, files: 2 })
  assert.deepEqual(await savedIds(), ['attachments'])
  assert.equal(await (await db.loadFile('f_a')).text(), 'abc')
  assert.equal(await (await db.loadFile('f_a_b')).text(), 'xyz')
})

await check('旧快照没有映射且路径有歧义时，严格恢复拒绝、普通导入保持宽容', async () => {
  const originals = [
    { id: 'f_a', name: 'b_c.txt', content: 'abc' },
    { id: 'f_a_b', name: 'c.txt', content: 'xyz' },
  ]
  const legacy = makeSession('legacy', originals.map(fileMeta))
  const bytes = zipV4({
    sessions: [legacy],
    entries: { 'chat_sessions/legacy_files/f_a_b_c.txt': strToU8('abc') },
  })
  await seed([{ session: makeSession('previous') }])
  assert.equal(await rejectsBackup(backup.importHistory(new Blob([bytes]), {
    includeAttachments: true, localSnapshot: true,
  })), true)
  assert.deepEqual(await savedIds(), ['previous'])

  const result = await backup.importHistory(new Blob([bytes]), { includeAttachments: true })
  assert.equal(result.imported, 1)
  assert.deepEqual(await savedIds(), ['legacy'])
})

await check('没有映射但路径唯一的旧快照仍可严格恢复（索引可无 message_count）', async () => {
  const originals = [{ id: 'f_old', name: 'note.txt', content: 'old' }]
  const legacy = makeSession('legacy-one', originals.map(fileMeta))
  const { message_count: _omitted, ...oldIndex } = indexEntry(legacy)
  const bytes = zipV4({
    sessions: [legacy],
    entries: { 'chat_sessions/legacy-one_files/f_old_note.txt': strToU8('old') },
    index: [oldIndex],
  })
  await seed([{ session: makeSession('previous') }])
  const result = await backup.importHistory(new Blob([bytes]), {
    includeAttachments: true, localSnapshot: true,
  })
  assert.deepEqual({ imported: result.imported, files: result.files }, { imported: 1, files: 1 })
  assert.deepEqual(await savedIds(), ['legacy-one'])
  assert.equal(await (await db.loadFile('f_old')).text(), 'old')
})

await check('索引声明的消息多于正文时，拒绝用缺损内容覆盖旧库', async () => {
  const chat = makeSession('mismatch')
  const bytes = zipV4({ sessions: [chat], index: [indexEntry(chat, 2)] })
  await seed([{ session: makeSession('previous') }])
  assert.equal(await rejectsBackup(backup.importHistory(new Blob([bytes]), {
    includeAttachments: true, localSnapshot: true,
  })), true)
  assert.deepEqual(await savedIds(), ['previous'])
  await assert.rejects(backup.importHistory(new Blob([bytes]), { includeAttachments: true, merge: false }))
  assert.deepEqual(await savedIds(), ['previous'])
})

const pair = id => {
  const chat = makeSession(id)
  chat.messages[0].selectedChildId = 'reply'
  chat.messages.push({
    id: 'reply', parentId: 'question', createdAt: 2, role: 'assistant', status: 'done',
    model: null, blocks: [{ type: 'text', text: 'answer' }],
  })
  return chat
}
const mixedArchive = async localSnapshot => unzipSync(new Uint8Array(await (await exportArchive({
  sessions: (async function* () { yield pair('healthy'); yield pair('bad') })(),
  file: async () => undefined,
  localSnapshot,
})).arrayBuffer()))
const assertPartialImport = async (bytes, privateSnapshot = false) => {
  const original = pair('previous')
  await seed([{ session: original }])
  if (privateSnapshot) {
    archive = Buffer.from(bytes)
    await assert.rejects(backup.restorePrivateBackup())
    assert.deepEqual(await db.loadSession(original.id), original)
  }
  const blob = new Blob([bytes])
  await assert.rejects(backup.importHistory(blob, { includeAttachments: true, merge: false }), /backupUnsafeReplacement/)
  assert.deepEqual(await savedIds(), [original.id])
  assert.deepEqual(await db.loadSession(original.id), original)
  const result = await backup.importHistory(blob, { includeAttachments: true, merge: true })
  assert.deepEqual([result.imported, result.skipped], [1, 1])
  assert.deepEqual(await savedIds(), ['healthy', 'previous'])
  assert.equal((await db.loadSession('healthy')).messages.length, 2)
  assert.equal(store.useChatStore.getState().importingHistory, false)
}
const badKey = 'chat_sessions/bad.json'
for (const localSnapshot of [false, true]) {
  const format = localSnapshot ? 'v4' : 'v3'
  await check(format + ' 正文短缺、ID 不符、CRC 错误和压缩数据损坏均禁止覆盖，仅合并完好会话', async () => {
    const entries = await mixedArchive(localSnapshot)
    const raw = JSON.parse(new TextDecoder().decode(entries[badKey]))
    for (const bad of [{ ...raw, id: 'other' }, { ...raw, messages: [] }, { ...raw, messages: raw.messages.slice(0, 1) }]) {
      await assertPartialImport(zipSync({ ...entries, [badKey]: strToU8(JSON.stringify(bad)) }), localSnapshot)
    }
    for (const level of [0, 6]) {
      const bytes = Buffer.from(zipSync(entries, { level }))
      const offset = bytes.indexOf(badKey) + badKey.length
      assert.ok(offset > badKey.length)
      if (level) bytes[offset] |= 6 // 无效的 deflate 块类型
      else bytes[offset + 5] ^= 1 // 不重算 CRC
      await assertPartialImport(bytes, localSnapshot)
    }
  })
}
await check('v4 断链、重复 ID、循环和无法显示的消息无法用于私有恢复或外部覆盖', async () => {
  const entries = await mixedArchive(true)
  for (const mutate of [
    chat => { chat.rootMessageId = 'absent' },
    chat => { chat.messages[1].parentId = 'absent' },
    chat => { chat.messages[0].selectedChildId = 'absent' },
    chat => { chat.messages[1].id = 'question' },
    chat => { chat.messages[1].parentId = 'reply' },
    chat => { chat.messages[0].files = null },
    chat => { chat.messages[1].blocks = null },
    chat => { chat.messages[1].blocks = [{ type: 'text', text: 42 }] },
  ]) {
    const bad = pair('bad')
    mutate(bad)
    await assertPartialImport(zipSync({ ...entries, [badKey]: strToU8(JSON.stringify(bad)) }), true)
  }
})

await check('合并读取正文时发生 I/O 故障必须回滚，不能误计为单条会话损坏', async () => {
  const bytes = Buffer.from(zipSync(await mixedArchive(false), { level: 0 }))
  const offset = bytes.indexOf(badKey) + badKey.length
  assert.ok(offset > badKey.length)
  const blob = new Blob([bytes])
  const source = {
    size: blob.size,
    slice(from, to) {
      if (from === offset) {
        return { async arrayBuffer() { throw new DOMException('io', 'NotReadableError') } }
      }
      return blob.slice(from, to)
    },
  }
  await seed([{ session: pair('previous') }])
  await assert.rejects(backup.importHistory(source, { merge: true, includeAttachments: true }), { name: 'NotReadableError' })
  assert.deepEqual(await savedIds(), ['previous'])
  assert.equal(store.useChatStore.getState().importingHistory, false)
})

await check('损坏的原图拒绝整库覆盖，合并保留正文和完好附件，再次合并可补齐原图', async () => {
  for (const localSnapshot of [false, true]) {
    const photo = pair('photo')
    const image = Buffer.alloc(1024 * 1024 + 37, 19)
    const originals = { good: Buffer.from('good'), corrupt: image }
    photo.messages[0].files = Object.entries(originals).map(([id, value]) => ({
      id, name: id + '.png', mimeType: 'image/png', isImage: true, size: value.length, serverId: null,
    }))
    const valid = await exportArchive({
      sessions: (async function* () { yield photo })(),
      file: async id => new Blob([originals[id]], { type: 'image/png' }),
      localSnapshot,
    })
    const bytes = Buffer.from(await valid.arrayBuffer())
    const start = bytes.indexOf(image)
    assert.ok(start > 0)
    bytes[start + image.length - 1] ^= 1
    await seed([{ session: pair('previous') }])
    const bad = new Blob([bytes])
    await assert.rejects(backup.importHistory(bad, { includeAttachments: true, merge: false }), /backupCorruptFiles/)
    assert.deepEqual(await savedIds(), ['previous'])
    assert.equal(await db.loadFile('good'), undefined)
    const merged = await backup.importHistory(bad, { includeAttachments: true, merge: true })
    assert.deepEqual([merged.imported, merged.files, merged.corruptFiles], [1, 1, 1])
    assert.deepEqual(await savedIds(), ['photo', 'previous'])
    assert.equal((await db.loadSession('photo')).messages.length, 2)
    assert.equal(await (await db.loadFile('good')).text(), 'good')
    assert.equal(await db.loadFile('corrupt'), undefined)
    const repaired = await backup.importHistory(valid, { includeAttachments: true, merge: true })
    assert.deepEqual([repaired.imported, repaired.skipped, repaired.files, repaired.corruptFiles], [0, 1, 1, 0])
    assert.ok(Buffer.from(await (await db.loadFile('corrupt')).arrayBuffer()).equals(image))
  }
})

await check('系统选择器文件只做分段读取，绝不将依赖原路径的切片直接交给数据库', async () => {
  const original = Buffer.alloc(2 * 1024 * 1024 + 97, 7)
  const photos = pair('camera')
  photos.messages[0].files = [{
    id: 'camera-png', name: 'camera.png', mimeType: 'image/png', isImage: true,
    serverId: null, size: original.length,
  }]
  const valid = await exportArchive({
    sessions: (async function* () {
      yield photos
      for (let i = 0; i < 80; i++) yield pair('nearby-' + i)
    })(),
    file: async () => new Blob([original]),
  })
  let reads = 0
  let largest = 0
  class PickerFile extends File {
    slice(start, end) {
      const range = super.slice(start, end)
      reads++
      largest = Math.max(largest, range.size)
      return {
        arrayBuffer: () => range.arrayBuffer(),
        slice() { throw new DOMException('Unusable picker slice', 'DataError') },
      }
    }
  }
  const selected = new PickerFile([valid], 'picked.zip')
  await seed([{ session: pair('previous') }])
  const result = await backup.importHistory(selected, { merge: true, includeAttachments: true })
  assert.deepEqual([result.imported, result.files, result.corruptFiles], [81, 1, 0])
  assert.ok(reads < 20, 'nearby sessions must share file reads: ' + reads)
  assert.ok(largest <= 1024 * 1024)
  assert.ok(Buffer.from(await (await db.loadFile('camera-png')).arrayBuffer()).equals(original))
  const broken = new File([valid], 'short.zip')
  broken.slice = (start, end) => File.prototype.slice.call(broken, start, end - 1)
  await assert.rejects(backup.importHistory(broken, { merge: false, includeAttachments: true }))
  assert.equal((await savedIds()).length, 82)
})

await check('新版映射承诺的原件缺失或映射损坏时阻止覆盖，合并可读正文，旧包仍兼容', async () => {
  const meta = fileMeta({ id: 'orig', name: 'photo.txt', content: 'hello' })
  const chat = makeSession('photo', [meta])
  const mapName = 'local_attachments.json'
  const path = 'chat_sessions/photo_files/orig_photo.txt'
  const files = unzipSync(zipV4({ sessions: [chat] }))
  const map = strToU8(JSON.stringify({ 'photo/orig': path }))
  const entry = { [path]: strToU8('hello') }
  const stored = (extras) => Buffer.from(zipSync({ ...files, ...extras }, { level: 0 }))
  const valid = stored({ ...entry, [mapName]: map })
  const badCrc = Buffer.from(valid)
  const offset = valid.indexOf(map)
  assert.ok(offset > 0)
  badCrc[offset + 5] ^= 1
  for (const bytes of [
    badCrc,
    stored({ [mapName]: map }),
    stored({ ...entry, [mapName]: strToU8('{') }),
    stored({ ...entry, [mapName]: strToU8('{"photo/orig":"chat_sessions/wrong_files/orig_photo.txt"}') }),
  ]) {
    await seed([{ session: pair('previous') }])
    const bad = new Blob([bytes])
    await assert.rejects(backup.importHistory(bad, { merge: false, includeAttachments: true }), /backupCorruptFiles/)
    assert.deepEqual(await savedIds(), ['previous'])
    const merged = await backup.importHistory(bad, { merge: true, includeAttachments: true })
    assert.deepEqual([merged.imported, merged.files, merged.corruptFiles], [1, 0, 1])
    assert.equal(await db.loadFile('orig'), undefined)
    assert.deepEqual(await savedIds(), ['photo', 'previous'])
    assert.equal((await db.loadSession('photo')).messages[0].content, 'hello')
  }
  for (const extras of [{}, { [mapName]: strToU8('{}') }, entry]) {
    const result = await backup.importHistory(new Blob([stored(extras)]), { merge: false, includeAttachments: true })
    assert.equal(result.corruptFiles, 0)
    assert.equal(result.files, extras === entry ? 1 : 0)
  }
  const blob = new Blob([valid])
  for (const short of [true, false]) {
    for (const merge of [false, true]) {
      await seed([{ session: pair('previous') }])
      const source = {
        size: blob.size,
        slice(from, to) {
          if (from !== offset) return blob.slice(from, to)
          if (short) return blob.slice(from, to - 1)
          return { async arrayBuffer() { throw new DOMException('io', 'NotReadableError') } }
        },
      }
      await assert.rejects(backup.importHistory(source, { merge, includeAttachments: true }),
        short ? /truncated/ : { name: 'NotReadableError' })
      assert.deepEqual(await savedIds(), ['previous'])
      assert.equal(store.useChatStore.getState().importingHistory, false)
    }
  }
})

await check('索引缺失、条目非法或重复时私有恢复拒绝，旧库保留', async () => {
  const chat = makeSession('indexed')
  await seed([{ session: makeSession('previous') }])
  const noIndex = zipV4({ sessions: [chat], withIndex: false })
  assert.equal(await rejectsBackup(backup.importHistory(new Blob([noIndex]), {
    includeAttachments: true, localSnapshot: true,
  })), true)
  const duplicate = zipV4({ sessions: [chat], index: [indexEntry(chat), indexEntry(chat)] })
  assert.equal(await rejectsBackup(backup.importHistory(new Blob([duplicate]), {
    includeAttachments: true, localSnapshot: true,
  })), true)
  const invalid = zipV4({ sessions: [chat], index: [{ id: '../escape' }, indexEntry(chat)] })
  assert.equal(await rejectsBackup(backup.importHistory(new Blob([invalid]), {
    includeAttachments: true, localSnapshot: true,
  })), true)
  const extra = makeSession('extra')
  const extraBody = zipV4({ sessions: [chat, extra], index: [indexEntry(chat)] })
  assert.equal(await rejectsBackup(backup.importHistory(new Blob([extraBody]), {
    includeAttachments: true, localSnapshot: true,
  })), true)
  assert.deepEqual(await savedIds(), ['previous'])
})

await check('引用的附件没有原件时私有恢复拒绝', async () => {
  const originals = [{ id: 'f1', name: 'a.txt', content: 'abc' }]
  const chat = makeSession('missing-file', originals.map(fileMeta))
  const bytes = zipV4({ sessions: [chat] })
  await seed([{ session: makeSession('previous') }])
  assert.equal(await rejectsBackup(backup.importHistory(new Blob([bytes]), {
    includeAttachments: true, localSnapshot: true,
  })), true)
  assert.deepEqual(await savedIds(), ['previous'])
})

await check('新快照中本就没有原件的声明附件仍可严格恢复（映射未列出）', async () => {
  const metadataOnly = fileMeta({ id: 'missing-original', name: 'gone.txt', content: 'abc' })
  const chat = makeSession('metadata-only', [metadataOnly])
  await seed([{ session: chat }])
  await snapshot([chat])
  await seed([{ session: makeSession('previous') }])
  const result = await backup.restorePrivateBackup()
  assert.equal(result.imported, 1)
  const saved = await db.loadSession('metadata-only')
  assert.equal(saved?.messages[0].files[0].id, 'missing-original')
  assert.equal(await db.loadFile('missing-original'), undefined)
})

await check('首次失败正等待重试时，合并、覆盖及私有恢复都保留未写入的更改', async () => {
  const older = makeSession('older')
  await snapshot([older])
  for (const merge of [false, true]) {
    for (const privateBackup of [false, true]) {
      const current = makeSession('current')
      await seed([{ session: current }])
      store.useChatStore.setState({ sessionCache: { current } })
      const put = IDBObjectStore.prototype.put
      const setTimer = globalThis.setTimeout
      let interrupted = false, releaseRetry
      IDBObjectStore.prototype.put = function(value, ...args) {
        if (!interrupted && this.name === 'sessions' && value.title === 'unsaved') {
          interrupted = true
          throw new DOMException('test', 'AbortError')
        }
        return put.call(this, value, ...args)
      }
      globalThis.setTimeout = (fn, ms, ...args) => {
        if (interrupted && ms === 200 && !releaseRetry) {
          releaseRetry = fn
          return 0
        }
        return setTimer(fn, ms, ...args)
      }
      try {
        store.renameSession(current.id, 'unsaved')
        for (let i = 0; !releaseRetry && i < 100; i++) await new Promise(r => setTimer(r, 5))
        assert.ok(releaseRetry)
        assert.deepEqual(store.useChatStore.getState().sessionSaveErrors, {})
        assert.equal((await db.loadSession(current.id)).title, 'current')
        await assert.rejects(privateBackup
          ? backup.restorePrivateBackup(undefined, false, merge)
          : backup.importHistory(new Blob([archive]), { includeAttachments: true, merge }), /UNSAVED_CHATS/)
        assert.equal(store.useChatStore.getState().importingHistory, false)
        assert.equal(store.useChatStore.getState().sessionCache.current.title, 'unsaved')
      } finally {
        globalThis.setTimeout = setTimer
        IDBObjectStore.prototype.put = put
        releaseRetry?.()
      }
      for (let i = 0; i < 100 && (await db.loadSession(current.id))?.title !== 'unsaved'; i++) {
        await new Promise(r => setTimer(r, 5))
      }
      assert.equal((await db.loadSession(current.id)).title, 'unsaved')
      assert.deepEqual(await savedIds(), ['current'])
    }
  }
})

await check('回复尚在生成时，两种导入都不会中止正在生成的对话', async () => {
  await seed([{ session: makeSession('current') }])
  const controller = new AbortController()
  store.useChatStore.setState({ streaming: { current: controller } })
  const older = new Blob([zipV4({ sessions: [makeSession('older')] })])
  try {
    for (const merge of [false, true]) {
      await assert.rejects(backup.importHistory(older, { includeAttachments: true, merge }), /HISTORY_BUSY/)
      assert.equal(controller.signal.aborted, false)
      assert.equal(store.useChatStore.getState().importingHistory, false)
      assert.deepEqual(await savedIds(), ['current'])
    }
  } finally {
    store.useChatStore.setState({ streaming: {} })
  }
})

await check('覆盖确认后排队和首读期间禁止分叉、发送及并发清空，结束后解锁', async () => {
  const old = makeSession('before-import')
  await seed([{ session: old }])
  store.useChatStore.setState({ activeId: old.id, sessionCache: { [old.id]: old } })
  const { setDraftText, getDraft } = await import('../src/services/chat/drafts.ts')
  setDraftText(null, 'pending-draft')
  let start, release
  const started = new Promise(resolve => { start = resolve })
  const gate = new Promise(resolve => { release = resolve })
  const blob = new Blob([zipV4({ sessions: [makeSession('after-import')] })])
  const slow = {
    size: blob.size,
    slice(from, to) {
      return { async arrayBuffer() {
        start()
        await gate
        return blob.slice(from, to).arrayBuffer()
      } }
    },
  }
  const operation = backup.importHistory(slow, { includeAttachments: true, merge: false })
  try {
    assert.equal(store.useChatStore.getState().importingHistory, true)
    assert.equal(store.forkSession(old.id, 'question'), null)
    await started
    assert.equal(store.sendMessage(null), false)
    assert.equal(getDraft(null).text, 'pending-draft')
    assert.equal(store.forkSession(old.id, 'question'), null)
    assert.equal(await store.removeSession(old.id), false)
    await assert.rejects(backup.clearHistory(), /already in progress/)
    store.renameSession(old.id, 'unexpected')
    assert.equal((await db.loadSession(old.id)).title, old.title)
  } finally {
    release()
  }
  assert.equal((await operation).imported, 1)
  assert.deepEqual(await savedIds(), ['after-import'])
  assert.equal(store.useChatStore.getState().importingHistory, false)
  const invalid = backup.importHistory(new Blob(['broken']), { includeAttachments: true, merge: false })
  assert.equal(store.useChatStore.getState().importingHistory, true)
  await assert.rejects(invalid)
  assert.equal(store.useChatStore.getState().importingHistory, false)
  assert.deepEqual(await savedIds(), ['after-import'])
})

await check('私有恢复在校验前上锁，校验失败时保留旧库并恢复交互', async () => {
  const old = makeSession('before-restore')
  await seed([{ session: old }])
  await snapshot([makeSession('to-restore')])
  const original = globalThis.__deepsleepNative.readPrivateBackup
  let reads = 0
  globalThis.__deepsleepNative.readPrivateBackup = (...args) => {
    reads++
    assert.equal(store.useChatStore.getState().importingHistory, true)
    return original(...args)
  }
  try {
    const valid = Buffer.from(archive)
    const offset = archive.lastIndexOf('chat_sessions/to-restore.json')
    assert.ok(offset > 0)
    archive[offset] ^= 1
    const task = backup.restorePrivateBackup()
    assert.equal(store.useChatStore.getState().importingHistory, true)
    await assert.rejects(task)
    assert.equal(store.useChatStore.getState().importingHistory, false)
    assert.deepEqual(await savedIds(), [old.id])
    archive = valid
    assert.equal((await backup.restorePrivateBackup()).imported, 1)
    assert.ok(reads > 1)
    assert.equal(store.useChatStore.getState().importingHistory, false)
    assert.deepEqual(await savedIds(), ['to-restore'])
  } finally {
    globalThis.__deepsleepNative.readPrivateBackup = original
  }
})

console.log('共 ' + total + ' 项，通过 ' + (total - failed) + ' 项，失败 ' + failed + ' 项')
process.exitCode = failed ? 1 : 0
