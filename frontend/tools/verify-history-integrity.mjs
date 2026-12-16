import assert from 'node:assert/strict'
import 'fake-indexeddb/auto'
import { openDB } from 'idb'
import { unzipSync } from 'fflate'
import { setTimeout as pause } from 'node:timers/promises'

globalThis.window = globalThis
globalThis.__API_ORIGIN__ = 'http://storage.invalid'
globalThis.location = { port: '8731' }
globalThis.document = { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} }
globalThis.requestAnimationFrame = (fn) => setTimeout(() => fn(0), 0)
globalThis.cancelAnimationFrame = clearTimeout
const db = await import('../src/services/chat/db.ts')
const store = await import('../src/services/chat/store.ts')
const backup = await import('../src/services/chat/backup.ts')
const state = store.useChatStore.getState
let mark
const forgotten = []
const native = globalThis.__deepsleepNative = {
  readStorageWatermark: () => mark ? JSON.stringify(mark) : '',
  writeStorageWatermark(count, version, action) { mark = {count, version, action, port:8731} },
  forgetRecovery(id) { forgotten.push(id) },
}
const session = (id, title = id) => ({
  id, title, createdAt: 1, updatedAt: 2, rootMessageId: 'q',
  messages: [{ id: 'q', role: 'user', parentId:null, content: title, createdAt: 1, files: [] }],
})
const ids = (rows) => rows.map((s) => s.id).sort()
const wait = async (check) => {
  for (let i=0; i<200; i++) {
    if (check()) return
    await pause(10)
  }
  throw Error('timeout')
}
for (const id of ['a','b','c','d']) await db.saveSession(session(id))
const raw = await openDB('deepsleep')
const damage = async () => {
  // Same number of sessions and summaries but different IDs.
  await raw.delete('sessionSummaries', 'a')
  await raw.delete('sessions', 'b')
  await raw.delete('messages', ['b', 0])
}
await damage()
await raw.delete('sessions', 'd')
await raw.delete('sessionSummaries', 'c')
const partial = await db.loadSessionIndex()
assert.equal(partial.missing, 1)
assert.deepEqual(ids(partial.summaries), ['a','c','d'])
assert.equal((await db.loadSession('d')).messages[0].content, 'd')
await raw.delete('sessionSummaries','a')
for (const id of ['a','b','d']) await db.putHistorySession(session(id, 'backup'), [])
const merged = await db.commitHistory(true)
assert.equal(merged.added, 1)
assert.equal(merged.missing, 0)
assert.deepEqual(ids(merged.summaries), ['a','b','c','d'])
assert.deepEqual(ids(await db.loadSessionSummaries()), ['a','b','c','d'])
assert.equal((await db.loadSession('a')).title, 'a')
assert.equal((await db.loadSession('b')).title, 'backup')
assert.equal((await db.loadSession('d')).messages[0].content, 'd')
console.log('PASS incomplete index: mixed orphan rows, metadata reconstruction, no duplicates or overwrites')

const broken = session('c')
broken.messages.push({ ...broken.messages[0], id: 'q2', parentId: 'q' })
await db.saveSession(broken)
await raw.delete('messages', ['c', 1])
await assert.rejects(db.loadSession('c'), db.IncompleteSessionError)
assert.equal((await db.loadSession('c', () => {})).messages.length, 1)
await db.putHistorySession(session('c', 'old archive'), [])
assert.equal((await db.commitHistory(true)).added, 0)
assert.equal((await db.loadSession('c', () => {})).messages[0].content, 'c')
await raw.delete('messages', ['c', 0])
await db.putHistorySession(session('c', 'backup body'), [])
assert.equal((await db.commitHistory(true)).added, 1)
assert.equal((await db.loadSession('c')).messages[0].content, 'backup body')
console.log('PASS partial body preserved for rescue, wholly missing body repaired by matching backup')

const survivor = session('c', 'only surviving local message')
await db.saveSession(survivor)
await raw.delete('sessions', 'c')
await raw.delete('sessionSummaries', 'c')
await db.putHistorySession(session('c', 'older backup'), [])
const salvaged = await db.commitHistory(true)
assert.equal(salvaged.added, 0)
assert.equal(salvaged.missing, 1)
assert.equal((await db.loadSession('c')).messages[0].content, survivor.title)
assert.equal((await db.loadSessionIndex()).missing, 1)
assert.equal(await db.acknowledgeSessionIndex(salvaged.summaries), true)
await raw.delete('sessions', 'c')
await raw.delete('sessionSummaries', 'c')
const legacy = await raw.get('sessionSummaries', 'd')
delete legacy.messageRows
await raw.put('sessionSummaries', legacy)
const rediscovered = await db.loadSessionIndex()
assert.equal((await raw.get('sessionSummaries', 'd')).messageRows, 1)
assert.deepEqual(ids(rediscovered.summaries), ['a','b','c','d'])
assert.equal(rediscovered.missing, 1)
await db.saveSession({ ...await db.loadSession('c'), title: 'edited before review' })
assert.equal((await db.loadSessionIndex()).missing, 1)
assert.equal(await db.acknowledgeSessionIndex(rediscovered.summaries), true)
assert.equal((await db.loadSessionIndex()).missing, 0)
console.log('PASS messages-only records survive merge and startup, retain original ID and require review')

await damage()
await store.initChat()
assert.equal(state().storageWarning, true)
assert.deepEqual(ids(state().sessions), ['a','c','d'])
assert.equal((await backup.exportHistory()).missing, 1)
assert.equal(await store.acceptRecoveredHistory(), true)
assert.equal((await db.loadSessionIndex()).missing, 0)
assert.equal((await raw.get('sessionSummaries','b')).title, 'backup')
assert.equal(mark.count, 3)
assert.deepEqual(await Promise.all(['a','d'].map(store.removeSession)), [true,true])
assert.equal(mark.count, 1)
assert.equal(state().storageWarning, false)
assert.deepEqual(forgotten.sort(), ['a','d'])
await store.replaceHistoryProgressively(() => db.putHistorySession(session('b'), []),true)
assert.deepEqual(ids(state().sessions), ['b','c'])
assert.equal(mark.count, 2)
console.log('PASS explicit acknowledgement preserves orphan metadata, concurrent deletes lower count exactly')

await store.replaceHistory(async () => {
  for (const id of ['x','y','z']) await db.putHistorySession(session(id), [])
})
const intact = mark
assert.equal(intact.count, 3)
for (const name of ['sessions','messages','sessionSummaries']) await raw.clear(name)
assert.equal(await store.removeSession('x'), false)
assert.equal(state().storageWarning, true)
assert.equal(mark, intact)
assert.deepEqual(ids(state().sessions), ['x','y','z'])
assert.deepEqual(forgotten.sort(), ['a','d'])
await store.replaceHistoryProgressively(() => db.putHistorySession(session('x'), []),true)
assert.equal(state().storageWarning, true)
assert.equal(mark.count, 3)
assert.equal(await store.acceptRecoveredHistory(), true)
assert.equal(mark.count, 1)
console.log('PASS deleting after unexpected wipe retains high watermark, warning and recovery files')

let appended = 0
let cancelled = 0
let finished = 0
Object.assign(native, {
  listPrivateBackups: () => '',
  beginPrivateBackup: () => true,
  appendPrivateBackup() {
    appended++
    store.useChatStore.setState({storageWarning: true})
    return true
  },
  abortPrivateBackup() { cancelled++ },
  finishPrivateBackup() { finished++;return true },
})
backup.setAutomaticBackups(true)
await wait(() => cancelled > 0)
assert.equal(appended, 1)
assert.equal(finished, 0)
assert.equal(state().storageWarning, true)
backup.setAutomaticBackups(false)
await pause(30)
store.useChatStore.setState({storageWarning:false})
let wiped
native.appendPrivateBackup = () => {
  if (++appended === 10) {
    wiped = Promise.all(['sessions','messages','sessionSummaries'].map(name => raw.clear(name)))
  }
  return true
}
backup.setAutomaticBackups(true)
await wait(() => cancelled > 1)
assert.ok(wiped)
await wiped
assert.equal(finished, 0)
assert.equal(state().storageWarning, true)
assert.equal(mark.count, 1)
backup.setAutomaticBackups(false)
const damaged = session('partial')
damaged.messages[0].selectedChildId = 'a'
damaged.messages.push(
  { id: 'a', role: 'assistant', createdAt: 2, parentId: 'q', selectedChildId: 'q2', status: 'done', blocks: [{ type: 'text', text: 'lost reply' }] },
  { id: 'q2', role: 'user', createdAt: 3, parentId: 'a', selectedChildId: 'a2', content: 'later question', files: [] },
  { id: 'a2', role: 'assistant', createdAt: 4, parentId: 'q2', status: 'done', blocks: [{ type: 'text', text: 'later answer' }] },
)
await store.replaceHistory(async () => {
  await db.putHistorySession(damaged, [])
  await db.putHistorySession(session('healthy'), [])
  await db.putHistorySession(session('missing'), [])
})
await raw.delete('messages', ['partial',1])
await raw.delete('messages', ['missing',0])
assert.equal((await db.loadSessionIndex()).missing, 2)
const mixed = await backup.exportHistory()
assert.equal(mixed.incomplete, 1)
assert.equal(mixed.missing, 1)
assert.equal(state().storageWarning, true)
assert.equal(await store.acceptRecoveredHistory(), false)
const contents = unzipSync(new Uint8Array(await mixed.blob.arrayBuffer()))
const savedRaw = Object.keys(contents).filter(p => p.startsWith('deepsleep_recovery/'))
assert.equal(savedRaw.length, 1)
const preserved = JSON.parse(new TextDecoder().decode(contents[savedRaw[0]]))
assert.deepEqual(preserved.messages, damaged.messages.filter((_, i) => i !== 1))
const { openHistoryArchive } = await import('../src/services/chat/history/archive.ts')
const recoveredZip = await openHistoryArchive(mixed.blob)
assert.equal(recoveredZip.refs.length, 2)
const readBack = await Promise.all(recoveredZip.refs.map(ref => recoveredZip.sessionOf(ref)))
assert.ok(readBack.some(s => s.id === 'healthy'))
assert.ok(readBack.some(s => s.id !== 'partial' && s.messages.some(m => m.content === 'later question')))
console.log('PASS mixed export preserves healthy chats, damaged rows and a reimportable recovered copy')
await store.replaceHistory(() => db.putHistorySession(damaged, []))
const oldMeta = await raw.get('sessions', 'partial')
const oldSummary = await raw.get('sessionSummaries', 'partial')
delete oldSummary.messageRows
delete oldMeta.messageCount
await raw.put('sessions', oldMeta)
await raw.put('sessionSummaries', oldSummary)
await raw.delete('messages', ['partial',3])
const partialExport = await backup.exportHistory()
assert.equal(partialExport.incomplete, 1)
assert.equal(await store.acceptRecoveredHistory(), false)
await store.replaceHistoryProgressively(() => db.putHistorySession(session('healthy'), []), true)
assert.equal((await db.loadSessionIndex()).missing, 1)
assert.equal(await store.acceptRecoveredHistory(), false)
console.log('PASS missing reply in pre-count format remains flagged after export, merge and acknowledgement')
raw.close()
console.log('PASS active daily backup aborts on warning and rechecks storage before rotating files')
