import { createId } from '../../utils/id.js'
import { errorSummary, logError, logInfo } from '../log.js'
import { openDB, type DBSchema, type IDBPDatabase, type IDBPTransaction, type StoreNames } from 'idb'
import { toSessionSummary, type Message, type Session, type SessionSummary } from './types.js'

/** IndexedDB 存储结构版本；新增或调整存储、索引时递增。 */
export const DB_VERSION = 12

/** 文件原件按附件的本地 id 存储，所有引用同一 id 的消息共用一份；用于缩略图、打开查看，以及没有 serverId 时补传。 */
export type StoredFile = {
  id: string
  blob: Blob
}

/** 文件引用留在摘要中，删除会话时通过索引判断原件是否仍被引用。 */
type SessionRecord = Omit<Session, 'messages'> & {
  messages?: Message[]
  revision?: string
  messageCount?: number
}
const sessionMetadata = (session: Session): SessionRecord => {
  const record: SessionRecord = { ...session, messageCount: session.messages.length }
  delete record.messages
  return record
}
type MessageRecord = { sessionId: string; position: number; message: Message }

type StoredSessionSummary = SessionSummary & {
  fileIds: string[]
  messageRows?: number
  incomplete?: true
  recoveredWithoutMetadata?: true
  acknowledgedMissing?: true
}

interface ChatDB extends DBSchema {
  /** 当前使用的会话，界面读写都在这里 */
  sessions: { key: string; value: SessionRecord }
  messages: { key: [string, number]; value: MessageRecord }
  sessionSummaries: {
    key: string
    value: StoredSessionSummary
    indexes: { fileIds: string }
  }
  /** 当前使用的文件原件 */
  files: { key: string; value: StoredFile }
  /**
   * 「全部删除」与整包原子替换走的暂存：写入这两个存储后在一个事务里替换正式数据。
   * 大型归档按会话和文件批次写暂存，最后才切换正式库。
   */
  sessionsStaging: { key: string; value: Session }
  filesStaging: { key: string; value: StoredFile }
}

let dbPromise: Promise<IDBPDatabase<ChatDB>> | null = null

/** 连接异常终止时通知可重建的缓存（例如搜索索引）；没有注册就只记日志。 */
let connectionTerminatedHandler: (() => void) | null = null
export const setConnectionTerminatedHandler = (handler: (() => void) | null): void => {
  connectionTerminatedHandler = handler
}

const storedSummary = (session: Session): StoredSessionSummary => ({
  ...toSessionSummary(session),
  messageRows: session.messages.length,
  fileIds: [
    ...new Set(
      session.messages.flatMap((message) =>
        message.role === 'user' ? message.files.map((file) => file.id) : []
      )
    ),
  ],
})

const abortTransaction = (tx: { abort(): void }) => {
  try {
    tx.abort()
  } catch {
    // 事务已因请求失败中止。
  }
}

const messageRange = (id: string) => IDBKeyRange.bound([id, 0], [id, Number.MAX_SAFE_INTEGER])

// Only reuse cached message references if the transaction sees the same committed revision.
const writtenMessages = new Map<string, { revision: string; messages: Message[] }>()

/** 释放某会话的消息复用缓存；缓存淘汰或会话移除后调用。 */
export const releaseMessageCache = (id: string): void => {
  writtenMessages.delete(id)
}

const writeMessages = async (
  target: { delete(key: IDBKeyRange): Promise<void>; put(record: MessageRecord): Promise<unknown> },
  session: Session,
  previous?: Message[],
  changed?: number[]
) => {
  // 同一事务里先同步发起全部请求再统一等待，避免长会话逐条 await 产生大量事件循环往返。
  const writes: Promise<unknown>[] = []
  let syncFailure: unknown
  let failed = false
  // 请求创建本身也可能同步抛错（例如事务已中止）：此时仍要等已创建的请求收尾，
  // 否则它们随后的拒绝会变成未处理的 AbortError。
  const queue = (request: () => Promise<unknown>) => {
    if (failed) {
      return
    }
    try {
      writes.push(request())
    } catch (error) {
      failed = true
      syncFailure = error
    }
  }
  if (!previous) {
    queue(() => target.delete(messageRange(session.id)))
  }
  for (let position = 0; position < session.messages.length; position += 1) {
    const message = session.messages[position]
    if (previous?.[position] !== message) {
      changed?.push(position)
      queue(() => target.put({ sessionId: session.id, position, message }))
    }
  }
  if (previous && previous.length > session.messages.length) {
    queue(() =>
      target.delete(
        IDBKeyRange.bound([session.id, session.messages.length], [session.id, previous.length])
      )
    )
  }
  const settled = await Promise.allSettled(writes)
  if (failed) {
    throw syncFailure
  }
  const rejected = settled.find((result) => result.status === 'rejected')
  if (rejected?.status === 'rejected') {
    throw rejected.reason
  }
}

const openDatabase = (): Promise<IDBPDatabase<ChatDB>> => {
  // 这个连接对应的打开 promise；terminated/blocking 只能清理属于它的 dbPromise。
  let self: Promise<IDBPDatabase<ChatDB>> | null = null
  const opening = openDB<ChatDB>('deepsleep', DB_VERSION, {
    upgrade(db, oldVersion, newVersion, tx) {
      logInfo('storage', '数据库初始化或升级', { oldVersion, newVersion })
      // The open request reports an aborted upgrade; consume the transaction rejection too.
      void tx.done.catch(() => {})
      for (const name of ['sessions', 'files', 'sessionsStaging', 'filesStaging'] as const) {
        if (!db.objectStoreNames.contains(name)) {
          db.createObjectStore(name, { keyPath: 'id' })
        }
      }
      const summaries = db.objectStoreNames.contains('sessionSummaries')
        ? tx.objectStore('sessionSummaries')
        : db.createObjectStore('sessionSummaries', { keyPath: 'id' })
      if (!summaries.indexNames.contains('fileIds')) {
        summaries.createIndex('fileIds', 'fileIds', { multiEntry: true })
      }
      // Upgrade the schema only. Existing rows keep their inline messages until the
      // conversation is saved in a normal, atomic write.
      if (!db.objectStoreNames.contains('messages')) {
        db.createObjectStore('messages', { keyPath: ['sessionId', 'position'] })
      }
    },
    blocking(_currentVersion, _blockedVersion, event) {
      const connection = event.target
      if (connection instanceof IDBDatabase) {
        connection.close()
        dbPromise = null
      }
    },
    terminated() {
      // 旧连接的 close 事件可能晚于新连接建立，不能把新的 dbPromise 清掉。
      if (self === null || dbPromise !== self) {
        return
      }
      dbPromise = null
      writtenMessages.clear()
      logError('storage', '数据库连接被异常终止，下次访问将重新打开', {
        searchCacheHook: connectionTerminatedHandler !== null,
      })
      try {
        connectionTerminatedHandler?.()
      } catch (error) {
        logError('storage', '连接终止后的缓存清理失败', { reason: errorSummary(error) })
      }
    },
  }).then((connection) => {
    logInfo('storage', '数据库连接已打开', { version: connection.version })
    return connection
  }).catch((error: unknown) => {
    if (self === null || dbPromise === self) {
      dbPromise = null
    }
    throw error
  })
  self = opening
  return opening
}

const getDB = () => (dbPromise ??= openDatabase())

export const countSavedSessions = async (): Promise<number> => (await getDB()).count('sessions')

type HistoryTransaction = IDBPTransaction<ChatDB, StoreNames<ChatDB>[], 'readwrite'>
type SessionIndex = { summaries: SessionSummary[]; missing: number; missingIds: string[] }

// 升级旧库和合并导入才核对第三张表。小库一次取键，大库分批计数，
// 只有发现未知会话才按复合键跳读，避免把几十万条消息键同时搬进内存。
const countMessageRows = async (tx: HistoryTransaction, keys: string[], total: number) => {
  const table = tx.objectStore('messages')
  const counts = new Map<string, number>()
  if (total <= 8192) {
    for (const [id] of await table.getAllKeys()) {
      counts.set(id, (counts.get(id) ?? 0) + 1)
    }
    return counts
  }
  let accounted = 0
  for (let offset = 0; offset < keys.length; offset += 64) {
    const batch = keys.slice(offset, offset + 64)
    const sizes = await Promise.all(batch.map((id) => table.count(messageRange(id))))
    sizes.forEach((size, index) => {
      if (size) {
        counts.set(batch[index], size)
        accounted += size
      }
    })
  }
  if (accounted < total) {
    let cursor = await table.openKeyCursor()
    while (cursor) {
      const [id, position] = cursor.primaryKey
      if (!counts.has(id)) {
        counts.set(id, await table.count(messageRange(id)))
      }
      cursor = position < Number.MAX_SAFE_INTEGER
        ? await cursor.continue([id, Number.MAX_SAFE_INTEGER])
        : await cursor.continue()
    }
  }
  return counts
}

const expectedRows = (rows: StoredSessionSummary[]) =>
  rows.reduce((total, row) => total + (row.acknowledgedMissing ? 0 : row.messageRows ?? 0), 0)

// 按 ID 检查，两个表数量相同也可能分别缺失不同的记录。
const reconcileIndex = async (tx: HistoryTransaction) => {
  const sessions = tx.objectStore('sessions')
  const summaries = tx.objectStore('sessionSummaries')
  const messagesTable = tx.objectStore('messages')
  const [keys, rows, total] = await Promise.all([
    sessions.getAllKeys(), summaries.getAll(), messagesTable.count(),
  ])
  const counts = await countMessageRows(tx, keys, total)
  const owners = new Set(counts.keys())
  const ids = new Set(keys)
  const indexed = new Map(rows.map((row) => [row.id, row]))
  const incomplete = new Set<string>()
  const upgraded: StoredSessionSummary[] = []
  let rebuilt = 0
  for (const id of ids) {
    const row = indexed.get(id)
    if (row) {
      const expected = row.messageRows
      if (expected === undefined) {
        // 只为旧摘要补一次分表行数，不读、不搬迁 v11 的内联正文。
        row.messageRows = counts.get(id) ?? 0
        upgraded.push(row)
      } else if (expected !== (counts.get(id) ?? 0)) {
        incomplete.add(id)
      }
      if (row.incomplete) {
        incomplete.add(id)
      }
      continue
    }
    const stored = await sessions.get(id)
    if (!stored) {
      throw new Error('MISSING_SESSION')
    }
    const messages = stored.messages ?? (await messagesTable.getAll(messageRange(id))).map((row) => row.message)
    const summary = storedSummary({ ...stored, messages })
    summary.messageRows = stored.messages ? 0 : stored.messageCount ?? messages.length
    if (!stored.messages && (summary.messageRows !== messages.length ||
        (stored.rootMessageId != null && !messages.length))) {
      incomplete.add(id)
    }
    await summaries.put(summary)
    indexed.set(id, summary)
    rebuilt++
  }
  for (let offset = 0; offset < upgraded.length; offset += 64) {
    await Promise.all(upgraded.slice(offset, offset + 64).map((row) => summaries.put(row)))
  }
  for (const id of owners) {
    if (ids.has(id)) {
      continue
    }
    // 即使标题和会话元数据均丢失，也按原 ID 保留每一条幸存消息。
    const row = indexed.get(id)
    const records = await messagesTable.getAll(messageRange(id))
    const messages = records.map((record) => record.message)
    const root = messages.find((m) => m.parentId === null)
    const info = row ? toSessionSummary(row) : {
      id, title: '', createdAt: messages[0].createdAt, updatedAt: messages[messages.length - 1].createdAt,
    }
    const recovered = { ...info, messages, rootMessageId: root?.id }
    const expected = Math.max(row?.messageRows ?? 0, records[records.length - 1].position + 1)
    if (expected !== messages.length) {
      incomplete.add(id)
    }
    await sessions.put({ ...sessionMetadata(recovered), messageCount: expected })
    const summary = storedSummary(recovered)
    summary.messageRows = expected
    if (row) {
      summary.fileIds = [...new Set([...summary.fileIds, ...row.fileIds])]
    } else {
      summary.recoveredWithoutMetadata = true
    }
    await summaries.put(summary)
    indexed.set(id, summary)
    ids.add(id)
    rebuilt++
  }
  const missing = new Set(rows.filter((row) => !ids.has(row.id) && !row.acknowledgedMissing).map((row) => row.id))
  for (const row of indexed.values()) {
    if (row.recoveredWithoutMetadata) {
      missing.add(row.id)
    }
  }
  for (const id of incomplete) {
    missing.add(id)
  }
  return { ids, indexed, rebuilt, missing, owners, incomplete }
}

export const loadSessionIndex = async (): Promise<SessionIndex> => {
  const db = await getDB()
  const read = db.transaction(['sessionSummaries', 'sessions', 'messages'])
  const [available, keys, total] = await Promise.all([
    read.objectStore('sessionSummaries').getAll(), read.objectStore('sessions').getAllKeys(),
    read.objectStore('messages').count(), read.done,
  ])
  // 老版本摘要没有行数，仍走按需加载。新写入的库只需一次总数查询，不扫描正文。
  const expected = expectedRows(available)
  if (expected === total && available.length === keys.length && available.every((row, i) => row.id === keys[i])) {
    if (!keys.length) {
      logInfo('storage', '摘要与会话正文均为空', { sessionCount: 0 })
    }
    return {
      summaries: available.map(toSessionSummary),
      missing: available.filter((row) => row.recoveredWithoutMetadata || row.incomplete).length,
      missingIds: [],
    }
  }
  const tx = db.transaction(['sessionSummaries', 'sessions', 'messages'], 'readwrite')
  const [{ ids, indexed, rebuilt, missing }] = await Promise.all([
    reconcileIndex(tx).catch((error) => { abortTransaction(tx); throw error }),
    tx.done,
  ])
  logInfo('storage', '已核对会话索引', { sessionCount: ids.size, rebuilt, missing: missing.size })
  return {
    summaries: [...indexed.values()].filter((row) => ids.has(row.id)).map(toSessionSummary),
    missing: missing.size,
    missingIds: [...missing].filter((id) => !ids.has(id)),
  }
}

export const loadSessionSummaries = async () => (await loadSessionIndex()).summaries

/** 用户核对后只标记仍无正文的摘要，不删除标题、文件引用或原件。 */
export const acknowledgeSessionIndex = async (expected: SessionSummary[]) => {
  const tx = (await getDB()).transaction(['sessionSummaries', 'sessions', 'messages'], 'readwrite')
  const [ok] = await Promise.all([
    reconcileIndex(tx).then(async ({ ids, indexed, missing, incomplete }) => {
      if (incomplete.size || ids.size !== expected.length || !expected.every((row) => ids.has(row.id))) {
        return false
      }
      for (const id of missing) {
        const row = indexed.get(id)
        if (row?.recoveredWithoutMetadata && ids.has(id)) {
          delete row.recoveredWithoutMetadata
          await tx.objectStore('sessionSummaries').put(row)
        } else if (row) {
          await tx.objectStore('sessionSummaries').put({ ...row, acknowledgedMissing: true })
        }
      }
      return true
    }).catch((error) => { abortTransaction(tx); throw error }),
    tx.done,
  ])
  return ok
}

export class IncompleteSessionError extends Error {
  constructor() {
    super('INCOMPLETE_SESSION')
    this.name = 'IncompleteSessionError'
  }
}

export const loadSession = async (id: string, onIncomplete?: () => void): Promise<Session | undefined> => {
  const db = await getDB()
  const tx = db.transaction(['sessions', 'messages'])
  let damaged: SessionRecord | undefined
  const result = (async () => {
    const session = await tx.objectStore('sessions').get(id)
    if (!session) {
      return undefined
    }
    const meta = { ...session }
    delete meta.revision
    delete meta.messageCount
    const rows = session.messages ? [] : await tx.objectStore('messages').getAll(messageRange(id))
    const messages = session.messages ?? rows.map(({ message }) => message)
    // 旧记录没有 messageCount。残留的父子指针仍可用于识别部分缺尾或断链。
    const ids = new Set(messages.map((m) => m.id))
    if (
      (session.messageCount !== undefined && session.messageCount !== messages.length) ||
      (session.rootMessageId != null && !ids.has(session.rootMessageId)) ||
      messages.some((m) => (m.parentId != null && !ids.has(m.parentId)) ||
        (m.selectedChildId != null && !ids.has(m.selectedChildId))) ||
      rows.some((row, position) => row.position !== position)
    ) {
      logError('storage', '会话消息行不完整', { expected: session.messageCount, received: messages.length })
      damaged = session
    }
    return { ...meta, messages }
  })()
  const [session] = await Promise.all([result, tx.done])
  if (damaged) {
    // 旧版没有计数，不能在下一次启动、合并或点击「已核对」时忘掉已确认的断链。
    // 只标记仍是原版本的记录。写入失败也要允许用户导出其余消息。
    try {
      const mark = db.transaction(['sessions', 'sessionSummaries'], 'readwrite')
      const original = damaged
      await Promise.all([mark.done, (async () => {
        const current = await mark.objectStore('sessions').get(id)
        const index = mark.objectStore('sessionSummaries')
        const row = await index.get(id)
        if (row && !row.incomplete && current && current.revision === original.revision &&
            current.updatedAt === original.updatedAt && current.messageCount === original.messageCount) {
          await index.put({ ...row, incomplete: true })
        }
      })()])
    } catch (error) {
      reportStorageError('mark incomplete')(error)
    }
    if (!onIncomplete) {
      throw new IncompleteSessionError()
    }
    onIncomplete()
  }
  return session
}

export type SavedChanges = { revision: string; previousRevision?: string; positions?: number[] }

export const saveSession = async (
  session: Session, files: StoredFile[] = [], signal?: AbortSignal, trackChanges = true
): Promise<SavedChanges> => {
  const summary = storedSummary(session)
  const opening = getDB()
  const db = await opening
  if (signal?.aborted) {
    throw new DOMException('Cancelled', 'AbortError')
  }
  const revision = createId()
  const changes: SavedChanges = { revision }
  const tx = (() => {
    try {
      return db.transaction(['sessions', 'sessionSummaries', 'files', 'messages'], 'readwrite')
    } catch (error) {
      // A closed connection can reject transaction() before any close event arrives.
      if (error instanceof Error && error.name === 'InvalidStateError' && dbPromise === opening) {
        dbPromise = null
        writtenMessages.clear()
        db.close()
        logError('storage', '创建保存事务时连接失效，已释放旧连接')
        try {
          connectionTerminatedHandler?.()
        } catch (failure) {
          logError('storage', '清理搜索缓存失败', errorSummary(failure))
        }
      }
      throw error
    }
  })()
  const cancel = () => abortTransaction(tx)
  signal?.addEventListener('abort', cancel, { once: true })
  await Promise.all([
    (async () => {
      try {
        const sessions = tx.objectStore('sessions')
        const cached = writtenMessages.get(session.id)
        let previous: Message[] | undefined
        const [priorSummary, stored, count] = await Promise.all([
          tx.objectStore('sessionSummaries').get(session.id),
          cached ? sessions.get(session.id) : undefined,
          cached ? tx.objectStore('messages').count(messageRange(session.id)) : undefined,
        ])
        // 打开被找回的会话时，修正中断回复或改标题也会触发保存。核对标记只由用户清除。
        if (priorSummary?.recoveredWithoutMetadata) {
          summary.recoveredWithoutMetadata = true
        }
        if (cached) {
          if (cached.revision === stored?.revision && count === cached.messages.length) {
            previous = cached.messages
          } else if (cached.revision === stored?.revision) {
            logError('storage', '消息行数量异常，使用内存中的会话完整重写', {
              expected: cached.messages.length, received: count,
            })
          }
        }
        for (const file of files) {
          await tx.objectStore('files').put(file)
        }
        if (trackChanges && previous && cached) {
          changes.previousRevision = cached.revision
          changes.positions = []
        }
        await writeMessages(tx.objectStore('messages'), session, previous, changes.positions)
        await sessions.put({ ...sessionMetadata(session), revision })
        await tx.objectStore('sessionSummaries').put(summary)
      } catch (error) {
        abortTransaction(tx)
        throw error
      }
    })(),
    tx.done,
  ]).finally(() => signal?.removeEventListener('abort', cancel))
  writtenMessages.set(session.id, { revision, messages: session.messages })
  if (writtenMessages.size > 16) {
    const oldest = writtenMessages.keys().next().value
    if (oldest !== undefined) {
      writtenMessages.delete(oldest)
    }
  }
  return changes
}

/** 未打开的会话也可重命名，只读取该会话，原子更新详情和列表。 */
export const renameSession = async (id: string, title: string): Promise<void> => {
  const tx = (await getDB()).transaction(['sessions', 'sessionSummaries'], 'readwrite')
  await Promise.all([
    (async () => {
      try {
        const sessions = tx.objectStore('sessions')
        const session = await sessions.get(id)
        if (session) {
          session.title = title
          await sessions.put(session)
          const summary = await tx.objectStore('sessionSummaries').get(id)
          if (summary) {
            await tx.objectStore('sessionSummaries').put({ ...summary, title })
          }
        }
      } catch (error) {
        abortTransaction(tx)
        throw error
      }
    })(),
    tx.done,
  ])
}

/**
 * 置顶只更新仍存在的会话与摘要，避免旧快照把已删除的会话写回来。
 * 会话不存在时不做任何写入并返回 false。
 */
export const setSessionPinned = async (id: string, pinned: boolean): Promise<boolean> => {
  const tx = (await getDB()).transaction(['sessions', 'sessionSummaries'], 'readwrite')
  const update = (async () => {
    try {
      const sessions = tx.objectStore('sessions')
      const session = await sessions.get(id)
      if (!session) {
        return false
      }
      await sessions.put({ ...session, pinned })
      const summaries = tx.objectStore('sessionSummaries')
      const summary = await summaries.get(id)
      if (summary) {
        await summaries.put({ ...summary, pinned })
      }
      return true
    } catch (error) {
      abortTransaction(tx)
      throw error
    }
  })()
  const [updated] = await Promise.all([update, tx.done])
  return updated
}

/** 删除会话，仅清理已无会话引用的本地原件；远端文件不删。 */
export const deleteSession = async (
  sessionId: string,
  allow: (before: number, exists: boolean) => boolean = () => true
): Promise<number | null> => {
  const tx = (await getDB()).transaction(['sessions', 'sessionSummaries', 'files', 'messages'], 'readwrite')
  const [remaining] = await Promise.all([
    (async () => {
      try {
        const summaries = tx.objectStore('sessionSummaries')
        const sessions = tx.objectStore('sessions')
        const [summary, exists, before, total] = await Promise.all([
          summaries.get(sessionId), sessions.count(sessionId), sessions.count(), summaries.count(),
        ])
        const acknowledged = before < total
          ? (await summaries.getAll()).filter((row) => row.acknowledgedMissing).length
          : 0
        if (before !== total - acknowledged || !!summary !== !!exists || !allow(before, !!exists)) {
          return null
        }
        if (!exists) {
          return before
        }
        await sessions.delete(sessionId)
        await tx.objectStore('messages').delete(messageRange(sessionId))
        await summaries.delete(sessionId)
        for (const id of summary?.fileIds ?? []) {
          if ((await summaries.index('fileIds').count(id)) === 0) {
            await tx.objectStore('files').delete(id)
          }
        }
        return before - 1
      } catch (error) {
        abortTransaction(tx)
        throw error
      }
    })(),
    tx.done,
  ])
  if (remaining !== null) {
    writtenMessages.delete(sessionId)
  }
  return remaining
}

const putFiles = async (store: 'files' | 'filesStaging', files: StoredFile[]) => {
  const tx = (await getDB()).transaction(store, 'readwrite')
  await Promise.all([...files.map((file) => tx.store.put(file)), tx.done])
}

export const saveFiles = (files: StoredFile[]): Promise<void> => putFiles('files', files)

export const loadFile = async (id: string): Promise<Blob | undefined> =>
  (await (await getDB()).get('files', id))?.blob

/** 清空导入暂存：开始导入前清除上次中断（如关闭页面）遗留的数据，导入失败后清除本次写入。 */
export const clearStaging = async (): Promise<void> => {
  const tx = (await getDB()).transaction(['sessionsStaging', 'filesStaging'], 'readwrite')
  await Promise.all([
    tx.objectStore('sessionsStaging').clear(),
    tx.objectStore('filesStaging').clear(),
    tx.done,
  ])
}

export const addStagingSession = async (session: Session): Promise<void> => {
  await (await getDB()).add('sessionsStaging', session)
}

export const saveStagingFiles = (files: StoredFile[]): Promise<void> =>
  putFiles('filesStaging', files)

/**
 * 同一事务中合并或替换会话、摘要及原件，并清空暂存。
 * 逐条游标复制，同一时间只读取一条记录；事务失败时整体回滚，正式数据不变。
 */
export const commitHistory = async (merge: boolean) => {
  logInfo('storage', '开始提交历史暂存', { merge })
  const summaries = new Map<string, SessionSummary>()
  let missing = new Set<string>()
  let owners = new Set<string>()
  let added = 0
  let files = 0
  const tx = (await getDB()).transaction(
    ['sessions', 'sessionSummaries', 'files', 'sessionsStaging', 'filesStaging', 'messages'],
    'readwrite'
  )
  const move = async (from: 'sessionsStaging' | 'filesStaging', to: 'sessions' | 'files') => {
    try {
      const target = tx.objectStore(to)
      if (!merge) {
        await target.clear()
      }
      if (merge && to === 'sessions') {
        const index = await reconcileIndex(tx)
        const { ids, indexed } = index
        missing = index.missing
        owners = index.owners
        for (const item of indexed.values()) {
          if (ids.has(item.id)) {
            summaries.set(item.id, toSessionSummary(item))
          }
        }
      }
      if (!merge && to === 'sessions') {
        await tx.objectStore('sessionSummaries').clear()
        await tx.objectStore('messages').clear()
      }
      for (
        let cursor = await tx.objectStore(from).openCursor();
        cursor;
        cursor = await cursor.continue()
      ) {
        // 检查和写入处于同一事务。已有会话及原件优先，缺失的原件可单独补回。
        if (merge && to === 'files' && await target.count(cursor.primaryKey)) {
          continue
        }
        if (to === 'sessions') {
          const session = cursor.value as Session
          if (merge && owners.has(session.id)) {
            continue
          }
          if (merge && summaries.has(session.id)) {
            // 旧版本可能只有会话标题和根节点 ID，正文行已全部丢失。只有确实没有
            // 任何本地消息、且原本并非空会话时才允许从归档补回，部分残存也不覆盖。
            const stored = await tx.objectStore('sessions').get(session.id)
            if (!stored || stored.messages || !session.messages.length ||
                (!stored.messageCount && stored.rootMessageId == null)) {
              continue
            }
          }
          await tx.objectStore('sessions').put(sessionMetadata(session))
          await writeMessages(tx.objectStore('messages'), session)
          const summary = storedSummary(session)
          missing.delete(session.id)
          await tx.objectStore('sessionSummaries').put(summary)
          summaries.set(session.id, toSessionSummary(summary))
          added++
        } else {
          await tx.objectStore('files').put(cursor.value as StoredFile)
          files++
        }
      }
      await tx.objectStore(from).clear()
    } catch (error) {
      // 同步抛出的错误不会让事务自动回滚，需显式中止，避免只提交清空和部分移入。
      abortTransaction(tx)
      throw error
    }
  }
  await Promise.all([move('sessionsStaging', 'sessions'), move('filesStaging', 'files'), tx.done])
  // 直接返回本次提交的列表，调用方无需在替换成功后再发起可能失败的读取。
  writtenMessages.clear()
  logInfo('storage', '历史暂存已提交', { sessions: summaries.size, missing: missing.size, added, files })
  return { summaries: [...summaries.values()], missing: missing.size, added, files }
}

export const commitStaging = async (merge = false) => (await commitHistory(merge)).summaries

/** 一次事务里写的原件个数：几十 MB 的图片塞进同一个事务会拖长整个事务，也更容易失败。 */
const FILE_BATCH = 8

/** 保持文件批次有界。中断只留下暂存记录，正式历史仍可读。 */
export const putHistorySession = async (
  session: Session,
  files: readonly StoredFile[]
): Promise<void> => {
  for (let at = 0; at < files.length; at += FILE_BATCH) {
    await putFiles('filesStaging', files.slice(at, at + FILE_BATCH))
  }
  await addStagingSession(session)
}

export const reportStorageError = (action: string) => (error: unknown) => {
  logError('storage', '存储操作失败', { action, reason: errorSummary(error) })
}
