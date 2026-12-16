import assert from 'node:assert/strict'
import 'fake-indexeddb/auto'
globalThis.__API_ORIGIN__ = 'http://storage.invalid'
globalThis.window = globalThis
globalThis.document = { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} }
globalThis.requestAnimationFrame = (callback) => setTimeout(() => callback(0), 0)
globalThis.cancelAnimationFrame = clearTimeout
const db = await import('../src/services/chat/db.ts')
const store = await import('../src/services/chat/store.ts')
const { getLogEntries } = await import('../src/services/log.ts')
const { inspectStorage } = await import('../src/services/chat/storageWatermark.ts')
const session = (id, messages=[]) => ({id,title:id,createdAt:1,updatedAt:2,messages,rootMessageId:null})
await db.saveSession(session('old'),[{id:'old-file',blob:new Blob(['original'])}])
await db.clearStaging()
await db.putHistorySession(session('new'),[{id:'new-file',blob:new Blob(['new'])}])
assert.equal((await db.loadSessionSummaries())[0].id,'old')
assert.equal(await db.loadSession('new'),undefined)
assert.equal(await db.loadFile('new-file'),undefined)
await db.clearStaging()
assert.equal(await (await db.loadFile('old-file')).text(),'original')
await db.putHistorySession(session('invalid',[{role:'user'}]),[])
await assert.rejects(db.commitStaging())
assert.equal((await db.loadSessionSummaries())[0].id,'old')
assert.equal(await (await db.loadFile('old-file')).text(),'original')
await db.clearStaging()
await db.putHistorySession(session('new'),[{id:'new-file',blob:new Blob(['new'])}])
assert.deepEqual((await db.commitStaging()).map(s=>s.id),['new'])
assert.equal(await db.loadSession('old'),undefined)
assert.equal(await (await db.loadFile('new-file')).text(),'new')
console.log('PASS staged interruption, transaction rollback and complete replacement')
await store.initChat()
store.useChatStore.setState(state=>({sessionCache:{...state.sessionCache,new:session('new')}}))
const put=IDBObjectStore.prototype.put
let failures=0
IDBObjectStore.prototype.put=function(value,...args){
  if(this.name==='sessions' && value.title==='renamed' && failures<2){
    failures++
    throw new DOMException('raw content must not be logged', 'AbortError')
  }
  return put.call(this,value,...args)
}
try {
  store.renameSession('new','renamed')
  for(let i=0;i<100 && (await db.loadSession('new')).title!=='renamed';i++){
    await new Promise(r=>setTimeout(r,25))
  }
  assert.equal(failures,2)
  assert.equal((await db.loadSession('new')).title,'renamed')
  const logs=JSON.stringify(getLogEntries())
  assert(logs.includes('会话保存将重试'))
  assert(!logs.includes('raw content must not be logged'))
} finally {
  IDBObjectStore.prototype.put=put
}
globalThis.__deepsleepNative={readStorageWatermark:()=>JSON.stringify({count:3,port:8731,action:'save'})}
globalThis.location={port:'8731'}
assert.equal(inspectStorage(0),true)
assert.equal(inspectStorage(3),false)
globalThis.location.port='8732'
assert.equal(inspectStorage(3),true)
console.log('PASS save retry, redacted logging and native watermark checks')

await assert.rejects(store.replaceHistoryProgressively(async () => {
  await db.putHistorySession(session('partial'), [])
  throw new Error('simulated interrupted import')
}))
assert.equal(await db.loadSession('partial'), undefined)
assert.equal((await db.loadSession('new')).title, 'renamed')
let failedOnce = false
IDBObjectStore.prototype.put = function(value, ...args) {
  if (this.name === 'sessions' && value.title === 'pending deletion') {
    failedOnce = true
    throw new DOMException('interrupted write', 'AbortError')
  }
  return put.call(this, value, ...args)
}
try {
  store.renameSession('new', 'pending deletion')
  for (let i = 0; !failedOnce && i < 30; i++) {
    await new Promise(r => setTimeout(r, 5))
  }
  assert(failedOnce)
  assert.equal(await store.removeSession('new'), true)
  await new Promise(r => setTimeout(r, 250))
  assert.equal(await db.loadSession('new'), undefined)
} finally {
  IDBObjectStore.prototype.put = put
}
console.log('PASS interrupted import through store and deletion fencing for retries')

await db.saveSession(session('recoverable'), [{id:'survivor',blob:new Blob(['saved'])}])
const raw = await new Promise((resolve, reject) => {
  const request = indexedDB.open('deepsleep')
  request.onsuccess = () => resolve(request.result)
  request.onerror = () => reject(request.error)
})
await new Promise((resolve, reject) => {
  const tx = raw.transaction('sessionSummaries', 'readwrite')
  tx.objectStore('sessionSummaries').clear()
  tx.oncomplete = () => resolve()
  tx.onerror = () => reject(tx.error)
})
raw.close()
assert.deepEqual((await db.loadSessionSummaries()).map(s=>s.id), ['recoverable'])
assert.equal(await (await db.loadFile('survivor')).text(), 'saved')
console.log('PASS recovering an empty summary index preserves sessions and files')

const { clearLog, formatLog, logInfo, logError } = await import('../src/services/log.ts')
const previousBridge = window.__deepsleepNative
try {
  window.__deepsleepNative = { appendLog() { throw new Error('bridge detached') } }
  logInfo('upload', 'accepted', { names: ['private-file'], nested: { apiKey: 'private-key' }, size: 42 })
  logError('test', 'failed', new Error('private-message'))
  logInfo('test', 'Bearer private-token\nhttps://example.invalid/private-path?x=1')
  assert.doesNotMatch(formatLog(), /private-(file|key|message|token|path)/)
  assert.match(formatLog(), /"size":42/)
  for (let i = 0; i < 801; i++) logInfo('test', 'overflow')
  assert.match(formatLog(), /缺口/)
  clearLog()
  assert.equal(formatLog(), '')
} finally {
  window.__deepsleepNative = previousBridge
}
console.log('PASS log privacy, bridge failure isolation and buffer reset')

await db.putHistorySession({ ...session('recoverable'), title: 'older' }, [
  { id: 'survivor', blob: new Blob(['older']) }, { id: 'missing', blob: new Blob(['restored']) },
])
await db.putHistorySession(session('extra'), [])
const merged = await db.commitStaging(true)
assert.equal(merged.length, 2)
assert.equal((await db.loadSession('recoverable')).title, 'recoverable')
assert.equal(await (await db.loadFile('survivor')).text(), 'saved')
assert.equal(await (await db.loadFile('missing')).text(), 'restored')
await db.putHistorySession(session('broken', [{role: 'user'}]), [{ id: 'bad', blob: new Blob(['bad']) }])
await assert.rejects(db.commitStaging(true))
assert.equal(await db.loadFile('bad'), undefined)
assert.equal((await db.loadSessionSummaries()).length, 2)
await db.clearStaging()
console.log('PASS merge restores missing data, keeps newer local chat and files, rolls back on failure')

const { exportRescue, importHistory } = await import('../src/services/chat/backup.ts')
const { openHistoryArchive } = await import('../src/services/chat/history/archive.ts')
const emergency = {
  ...session('recoverable', [
    { id: 'question', role: 'user', content: 'in memory only', files: [], createdAt: 1, parentId: null, selectedChildId: 'reply' },
    { id: 'reply', role: 'assistant', createdAt: 2, parentId: 'question', status: 'done', blocks: [{type:'text',text:'answer'}] },
  ]),
  rootMessageId: 'question',
  compaction: { summary:'summary', upToMessageId:'reply', lastRoundId:'reply', createdAt:3, savedTokens:9 },
  sendFullHistoryOnce: true,
}
store.useChatStore.setState({
  sessionCache: { recoverable: emergency },
  sessionSaveErrors: { recoverable: true },
  sessions: await db.loadSessionSummaries(),
})
let captured
const originalUrl = URL.createObjectURL
const originalOpen = indexedDB.open
const transaction = IDBDatabase.prototype.transaction
const originalTimeout = globalThis.setTimeout
try {
  globalThis.document.createElement = () => ({ click() {} })
  URL.createObjectURL = (blob) => { captured = blob; return 'blob:emergency' }
  indexedDB.open = IDBDatabase.prototype.transaction = () => { throw new Error('Database unavailable') }
  globalThis.setTimeout = (fn, ms, ...args) => originalTimeout(fn, ms, ...args).unref()
  await exportRescue()
} finally {
  URL.createObjectURL = originalUrl
  indexedDB.open = originalOpen
  IDBDatabase.prototype.transaction = transaction
  globalThis.setTimeout = originalTimeout
}
const archive = await openHistoryArchive(captured)
assert.equal(archive.refs.length, 1)
const recovered = await archive.sessionOf(archive.refs[0])
assert.notEqual(recovered.id, emergency.id)
assert.equal(recovered.messages[0].content, 'in memory only')
await assert.rejects(importHistory(captured, { merge: true, includeAttachments: true }), /UNSAVED_CHATS/)
store.useChatStore.setState({ sessionSaveErrors: {} })
assert.equal((await importHistory(captured, { merge: true, includeAttachments: true })).imported, 1)
assert.equal((await db.loadSession('recoverable')).title, 'recoverable')
assert.equal((await db.loadSession(recovered.id)).messages[0].content, 'in memory only')
assert.deepEqual((await db.loadSession(recovered.id)).compaction, emergency.compaction)
assert.equal((await db.loadSession(recovered.id)).sendFullHistoryOnce, true)
console.log('PASS emergency ZIP bypasses storage and reimports without replacing local messages')
