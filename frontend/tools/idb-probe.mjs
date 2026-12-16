// 用 fake-indexeddb 验证归档导入。按落盘后的消息引用取回原件，逐个核对内容。
//
// 这个坑踩过两次（都是 `chat_sessions/<sid>_files/<fid>_<name>` 的 id 解析写成贪婪匹配）：
// 写进库的键变成 `<fid>_<文件名>`，而会话摘要引用的是 `<fid>`，孤儿清理于是把它们全删了。
// 症状：导入了 368 个对话但一张图都没有，导出只报 images=12/929。
//
// 用法（在 frontend 下）：
//   node --experimental-transform-types --import ./tools/run-ts.mjs tools/idb-probe.mjs <归档.zip> [样例会话数]
globalThis.__API_ORIGIN__ = 'https://offline.invalid'
import 'fake-indexeddb/auto'
import assert from 'node:assert/strict'
import { openAsBlob } from 'node:fs'
import { createHash } from 'node:crypto'

const db = await import('../src/services/chat/db.ts')
const { openHistoryArchive } = await import('../src/services/chat/history/archive.ts')
const { importArchive } = await import('../src/services/chat/history/importArchive.ts')

const [zipPath, limitArg] = process.argv.slice(2)
const limit = Number(limitArg ?? 5)
if (!zipPath || !Number.isSafeInteger(limit) || limit < 1) {
  throw new Error('请提供含附件的归档.zip 和可选的正整数样例数')
}

const archive = await openHistoryArchive(await openAsBlob(zipPath))
const refs = archive.refs.filter((ref) => ref.attachmentCount > 0).slice(0, limit)
if (refs.length === 0) {
  throw new Error('这个归档里没有带原件的会话，换一个样例')
}
const sample = new Set(refs.map((ref) => ref.id))
const digest = async (blob) => {
  const hash = createHash('sha256')
  for await (const bytes of blob.stream()) hash.update(bytes)
  return hash.digest('hex')
}

await db.clearStaging()
const result = await importArchive(archive, {
  includeAttachments: true,
  done: archive.refs.filter((ref) => !sample.has(ref.id)).map((ref) => ref.id),
})
assert.equal(result.imported, refs.length)
assert.equal(result.corruptFiles, 0)
const committed = await db.commitHistory(false)
assert.equal(committed.added, refs.length)
assert.equal(committed.missing, 0)
const allIds = new Set()
let checked = 0
for (const ref of refs) {
  const session = await db.loadSession(ref.id)
  assert.ok(session, '未读回已导入的会话')
  const paths = new Set()
  const ids = new Set()
  for (const message of session.messages) {
    if (message.role !== 'user') continue
    for (const file of message.files) {
      if (ids.has(file.id)) continue
      ids.add(file.id)
      const entry = archive.fileOf(ref.id, file.id)
      if (!entry) continue
      const original = await archive.attachmentBlob(entry, true)
      const stored = await db.loadFile(file.id)
      assert.ok(original && stored, '按消息引用未能取回原件')
      assert.equal(await digest(stored), await digest(original), '附件字节不一致')
      if (entry.sessionId === ref.id) paths.add(entry.path)
      allIds.add(file.id)
      checked++
    }
  }
  assert.equal(paths.size, ref.attachmentCount, '归档原件与会话引用数量不符')
}
assert.equal(result.files, checked)
assert.equal(committed.files, allIds.size)
console.log(`PASS 导入 ${refs.length} 个会话，核对 ${checked} 个附件引用和 ${allIds.size} 份原件`)
