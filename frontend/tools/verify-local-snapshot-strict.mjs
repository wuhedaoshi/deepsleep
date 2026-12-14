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
const { exportArchiveTo } = await import('../src/services/chat/history/exportArchive.ts')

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

  const result = await backup.importHistory(new Blob([archive]), { includeAttachments: true })
  assert.equal(result.imported, 1)
  assert.deepEqual(await savedIds(), ['first'])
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

  const result = await backup.importHistory(new Blob([bytes]), { includeAttachments: true })
  assert.deepEqual({ imported: result.imported, skipped: result.skipped }, { imported: 1, skipped: 1 })
  assert.deepEqual(await savedIds(), ['valid'])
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

await check('索引 message_count 与会话消息数不符时私有恢复拒绝', async () => {
  const chat = makeSession('mismatch')
  const bytes = zipV4({ sessions: [chat], index: [indexEntry(chat, 2)] })
  await seed([{ session: makeSession('previous') }])
  assert.equal(await rejectsBackup(backup.importHistory(new Blob([bytes]), {
    includeAttachments: true, localSnapshot: true,
  })), true)
  assert.deepEqual(await savedIds(), ['previous'])
  const result = await backup.importHistory(new Blob([bytes]), { includeAttachments: true })
  assert.equal(result.imported, 1)
  assert.deepEqual(await savedIds(), ['mismatch'])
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

console.log('共 ' + total + ' 项，通过 ' + (total - failed) + ' 项，失败 ' + failed + ' 项')
process.exitCode = failed ? 1 : 0
