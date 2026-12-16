import * as db from './db.js'
import type { Session, SessionSummary } from './types.js'

/** 一条搜索结果：会话标题 + 命中位置附近的上下文片段。 */
export type SearchHit = {
  id: string
  title: string
  updatedAt: number
  snippet: string
  /** 命中来自标题还是正文 */
  inTitle: boolean
  messageId?: string
}

type IndexEntry = {
  id: string
  title: string
  titleLower: string
  updatedAt: number
  messages: { id: string; body: string }[]
}

let cache: IndexEntry[] | null = null
/** 与 cache 对齐的会话列表签名（id/title/updatedAt），用于跳过没有变化的对齐。 */
let fingerprint = ''
/** 每次整库失效递增；构建途中发现版本变化就丢弃结果并按新数据重来。 */
let indexEpoch = 0
/** 保存成功、等待索引重读的会话。 */
let pendingChanged = new Set<string>()
/** 已删除、等待从索引移除的会话。 */
let pendingRemoved = new Set<string>()
/** 正在进行的对齐；并发搜索共用同一个 Promise。 */
let refreshing: Promise<IndexEntry[]> | null = null

const messageIndex = (session: Session): IndexEntry['messages'] =>
  session.messages.map((message) => ({
    id: message.id,
    body:
      message.role === 'user'
        ? message.content
        : message.blocks.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('\n'),
  }))

const entryOf = (summary: SessionSummary, session: Session): IndexEntry => {
  const title = summary.title || ''
  return {
    id: summary.id,
    title,
    titleLower: title.toLowerCase(),
    updatedAt: summary.updatedAt,
    messages: messageIndex(session),
  }
}

/** 保存成功后登记会话：只记下 id，下次搜索（或进行中的对齐）会重新读取该会话。 */
export const noteSearchSessionChanged = (sessionId: string): void => {
  pendingRemoved.delete(sessionId)
  pendingChanged.add(sessionId)
}

/** 删除成功后登记会话：索引里的条目会在下次对齐时移除。 */
export const noteSearchSessionRemoved = (sessionId: string): void => {
  pendingChanged.delete(sessionId)
  pendingRemoved.add(sessionId)
}

/** 整库替换后调用：丢弃现有索引和登记，下次搜索全量重建。 */
export const invalidateSearchIndex = (): void => {
  indexEpoch += 1
  cache = null
  fingerprint = ''
  pendingChanged.clear()
  pendingRemoved.clear()
}

/**
 * 把缓存条目与最新摘要对齐。返回 null 表示对齐途中发生了整库失效，
 * 本次结果作废，由调用方按新数据重新对齐（此时 cache 已被 invalidate 清空）。
 */
const reconcileIndex = async (
  current: IndexEntry[] | null,
  summaries: SessionSummary[],
  changed: ReadonlySet<string>,
  removed: ReadonlySet<string>,
  epoch: number
): Promise<IndexEntry[] | null> => {
  const existing = current === null ? null : new Map(current.map((entry) => [entry.id, entry]))
  const entries: IndexEntry[] = []
  for (const summary of summaries) {
    if (epoch !== indexEpoch) {
      return null
    }
    if (removed.has(summary.id)) {
      continue
    }
    const old = existing?.get(summary.id)
    const title = summary.title || ''
    const reuse =
      existing !== null &&
      old !== undefined &&
      !changed.has(summary.id) &&
      old.updatedAt === summary.updatedAt
    if (reuse) {
      // 仅标题变化时不用重读正文；正文变更由 noteSearchSessionChanged 或更新时间变化触发。
      entries.push(old.title === title ? old : { ...old, title, titleLower: title.toLowerCase() })
      continue
    }
    // 一条损坏的会话不能使其余会话都无法搜索。残缺内容仍可由数据管理导出。
    const session = await db.loadSession(summary.id).catch((error: unknown) => {
      if (error instanceof db.IncompleteSessionError) {
        return undefined
      }
      throw error
    })
    if (epoch !== indexEpoch) {
      return null
    }
    if (session) {
      entries.push(entryOf(summary, session))
    }
  }
  return entries
}

const refreshLoop = async (): Promise<IndexEntry[]> => {
  for (;;) {
    const epoch = indexEpoch
    const changed = pendingChanged
    const removed = pendingRemoved
    // 登记集合先换新：本轮处理期间再次 note 的变更留在新集合里，不会丢。
    pendingChanged = new Set()
    pendingRemoved = new Set()
    try {
      const summaries = await db.loadSessionSummaries()
      if (epoch !== indexEpoch) {
        continue
      }
      const nextFingerprint = JSON.stringify(
        summaries.map(({ id, title, updatedAt }) => [id, title, updatedAt])
      )
      if (
        cache !== null &&
        nextFingerprint === fingerprint &&
        changed.size === 0 &&
        removed.size === 0
      ) {
        if (pendingChanged.size === 0 && pendingRemoved.size === 0) {
          return cache
        }
        continue
      }
      const entries = await reconcileIndex(cache, summaries, changed, removed, epoch)
      if (entries === null) {
        continue
      }
      cache = entries
      fingerprint = nextFingerprint
      if (pendingChanged.size === 0 && pendingRemoved.size === 0) {
        return entries
      }
    } catch (error) {
      // 登记与缓存可能只处理了一半：丢弃索引，下次搜索全量重建，避免留在错误状态。
      cache = null
      fingerprint = ''
      throw error
    }
  }
}

/** 并发搜索共用一次对齐；本轮期间的新登记会在返回前再对齐一轮。 */
const ensureIndex = (): Promise<IndexEntry[]> => {
  if (refreshing) {
    return refreshing
  }
  const promise = refreshLoop()
  refreshing = promise
  const settle = () => {
    if (refreshing === promise) {
      refreshing = null
    }
  }
  void promise.then(settle, settle)
  return promise
}

const snippetOf = (body: string, keyword: string): string => {
  const at = body.toLowerCase().indexOf(keyword)
  if (at < 0) {
    return ''
  }
  const start = Math.max(0, at - 16)
  const end = Math.min(body.length, at + keyword.length + 24)
  const raw = body.slice(start, end).replace(/\s+/g, ' ')
  return `${start > 0 ? '…' : ''}${raw}${end < body.length ? '…' : ''}`
}

/**
 * 全库检索：标题命中优先，其次正文命中，各自按更新时间倒序。
 *
 * 索引是懒建的：第一次搜索把全部会话从 IndexedDB 读一遍并拼成小写正文，
 * 之后的输入只做字符串匹配。已建索引时每次搜索都会读摘要对齐：增删会话、
 * 标题或更新时间变化直接增量处理；正文变化靠 store 在保存后调用
 * noteSearchSessionChanged 登记，只重读被登记的会话。
 */
export const searchConversations = async (rawKeyword: string, limit = 60): Promise<SearchHit[]> => {
  const keyword = rawKeyword.trim().toLowerCase()
  if (!keyword) {
    return []
  }
  const entries = await ensureIndex()
  const hits: SearchHit[] = []
  for (const entry of entries) {
    const base = { id: entry.id, title: entry.title || '新对话', updatedAt: entry.updatedAt }
    if (entry.titleLower.includes(keyword)) {
      hits.push({ ...base, inTitle: true, snippet: '' })
    }
    let matches = 0
    for (const message of entry.messages) {
      const snippet = snippetOf(message.body, keyword)
      if (!snippet) {
        continue
      }
      hits.push({ ...base, inTitle: false, snippet, messageId: message.id })
      if (++matches >= limit) {
        break
      }
    }
  }
  hits.sort((a, b) => {
    if (a.inTitle !== b.inTitle) {
      return a.inTitle ? -1 : 1
    }
    return b.updatedAt - a.updatedAt
  })
  return hits.slice(0, limit)
}

// 连接被异常终止后，内存索引不再可信：search.ts 加载时自动挂上失效回调，
// 不反向导入搜索模块，避免 db ← store ← search 之间的环。
db.setConnectionTerminatedHandler(invalidateSearchIndex)
