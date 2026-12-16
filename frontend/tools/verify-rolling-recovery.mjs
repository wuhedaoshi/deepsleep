import assert from 'node:assert/strict'
import 'fake-indexeddb/auto'
import { setTimeout as delay } from 'node:timers/promises'

globalThis.window = globalThis
globalThis.__API_ORIGIN__ = 'http://test.invalid'
globalThis.document = { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} }
const db = await import('../src/services/chat/db.ts')
const { queueRolling } = await import('../src/services/chat/rolling.ts')
const { readRecovery, listRecovery, forgetRecovery, removeRecovery } = await import('../src/services/chat/recovery.ts')
const { useSettings } = await import('../src/services/settings.ts')
const { useChatStore } = await import('../src/services/chat/store.ts')
const name = 'a'.repeat(43) + '.0.jsonl'
let file = Buffer.alloc(0)
let output
let commits = 0
let attempts = 0
let busy = true
let fail = false
let blocked = false
let result = 0
globalThis.__deepsleepNative = {
  rollingName: () => name,
  beginRolling(_id, offset) {
    attempts++
    output = [file.subarray(0, offset)]
    result = offset && offset !== file.length ? -2 : 0
    return name
  },
  pushRolling(chunk) {
    assert.ok(chunk.length <= 65536)
    if (result < 0) return result
    if (blocked) return 0
    if (busy) { busy = false; return 0 }
    if (chunk) {
      output.push(Buffer.from(chunk))
    } else if (fail) {
      result = -1
    } else {
      file = Buffer.concat([...output, Buffer.from('\n')])
      commits++
      result = file.length
    }
    return 1
  },
  rollingResult: () => result,
  cancelRolling() { output = undefined },
  listRecovery: () => file.length ? name + ':' + file.length + ':123' : '',
  readRecovery: (_name, start, length) => file.subarray(start, start + length).toString('base64'),
  removeRecovery() { file = Buffer.alloc(0); return true },
  forgetRecovery() { file = Buffer.alloc(0) },
}
const wait = async (check) => {
  for (let i = 0; i < 150; i++) {
    if (check()) { await delay(30); return }
    await delay(20)
  }
  throw Error('timeout')
}
const save = async (session, ready = true) => queueRolling(session, await db.saveSession(session), ready)
const copy = () => readRecovery(listRecovery()[0])
const text = '😀'.repeat(100000)
const one = { id: '1', role: 'user', content: text, files: [], createdAt: 1 }
const two = { ...one, id: '2', content: 'two' }
const base = { id: 'base', title: 'base', createdAt: 1, updatedAt: 2, messages: [one, two] }
await save(base)
assert.equal(commits, 0)
await wait(() => commits === 1)
let yielded = false
setTimeout(() => { yielded = true }, 0)
assert.deepEqual(await copy(), base)
assert.equal(yielded, true)
const racing = copy()
const savedFile = file
file = Buffer.concat([file,Buffer.from(' ')])
await assert.rejects(racing, /RECOVERY_CHANGED/)
file = savedFile
const bytes = file.length
const edited = { ...base, messages: [one, { ...two, content: 'edited' }] }
await save(edited, false)
await delay(220)
assert.equal(commits, 1)
for (let i = 0; i < 5; i++) await save({ ...edited, title: 'rename' + i })
await wait(() => commits === 2)
assert.deepEqual(await copy(), { ...edited, title: 'rename4' })
assert.ok(file.length - bytes < 512)
const shorter = { ...base, messages: [one] }
await save(shorter)
await wait(() => commits === 3)
assert.deepEqual(await copy(), shorter)
console.log('PASS unicode, bounded chunks, back pressure, coalesced revisions, stream changes and truncation')

file = Buffer.concat([file, Buffer.from('{"meta":')])
assert.deepEqual(await copy(), shorter)
await save(edited)
await wait(() => commits === 4)
assert.deepEqual(await copy(), edited)
assert.equal(attempts, 5)
fail = true
await save(shorter)
await wait(() => attempts === 6 && output === undefined)
assert.deepEqual(await copy(), edited)
fail = false
await save({ ...shorter, title: 'retry' })
await wait(() => commits === 5)
assert.deepEqual(await copy(), { ...shorter, title: 'retry' })
console.log('PASS partial tail, stale offset rebuild, failed flush preserves prior file, next save self-contained')

useSettings.setState({ autoBackupEnabled: true })
blocked = true
await save(base)
await wait(() => attempts === 8)
useSettings.setState({ autoBackupEnabled: false })
blocked = false
await delay(80)
assert.equal(commits, 5)
await save(base)
useChatStore.setState({ storageWarning: true })
await delay(220)
assert.equal(attempts, 8)
useChatStore.setState({ storageWarning: false })
await save(base)
assert.equal(removeRecovery(name), true)
await delay(220)
assert.equal(file.length, 0)
await save(base)
forgetRecovery(base.id)
await delay(220)
assert.equal(commits, 5)
console.log('PASS opt-out during write, integrity warning, copy deletion and chat deletion cancel pending work')
