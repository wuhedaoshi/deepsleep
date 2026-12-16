import { hasNativeWatermark, inspectStorage, writeStorageWatermark } from './storageWatermark.js'
import { forgetRecovery, freeSpaceMB, hasRecovery, listRecovery, readRecovery, releaseEmergency, saveEmergency, type RecoveryEntry } from './recovery.js'
import { cancelRolling, queueRolling } from './rolling.js'
import { create } from 'zustand'
import { createId } from '../../utils/id.js'
import { ApiError, streamMessage } from '../api/client.js'
import { connectionFor, openCodeProtocol } from '../api/connections.js'
import { streamCompatibleChat } from '../api/compatibleChat.js'
import { appendWebContext, retrieveWeb } from '../api/clientWeb.js'
import { DEFAULT_SYSTEM_PROMPT, type ApiMode } from '../api/types.js'
import { extractFileIds, getFileErrorCode, getSingleMessageLimit, isRetryableApiError } from '../api/errors.js'
import { cancelUpload, describeUploadError, uploadAttachment, useUploads } from '../attachments.js'
import { selectedSystemPrompt, useSettings } from '../settings.js'
import {
  appendBranch,
  getVisibleMessages,
  normalizeSession,
  replaceReply,
  revealMessage,
  selectVersion,
} from './branches.js'
import * as db from './db.js'
import {
  clearAllDrafts,
  clearDraft,
  clearSentDraft,
  getDraft,
  prepareDraftMessage,
  setDraftText,
} from './drafts.js'
import { showToast } from '../../components/base/toastState.js'
import {
  compactSession,
  CompactionError,
  DEFAULT_MODEL,
  evaluateRequestContext,
  getCompactionContext,
  isContextOverflowError,
  outputCapFor,
  policyFor,
  previewManualCompaction,
  readContextOverflow,
  resolveWindow,
  serverTools,
  type CompactionPreview,
} from './compaction.js'
import {
  invalidateSearchIndex,
  noteSearchSessionChanged,
  noteSearchSessionRemoved,
} from './search.js'
import { isRiskyImageType } from '../images.js'
import { errorSummary, logError, logInfo } from '../log.js'
import type { TranslationKey, TranslationMessage } from '../../i18n/index.js'
import { createLatestReminder } from './latestReminder.js'
import {
  applyEvent,
  canContinueReply,
  getContextRounds,
  settleReply,
  toRequestMessages,
} from './reply.js'
import {
  toSessionSummary,
  type AssistantMessage,
  type FileAttachment,
  type Message,
  type Session,
  type SessionCompaction,
  type SessionSummary,
  type UserMessage,
} from './types.js'

/** 保留最近打开的详情；当前会话、生成中及尚未成功保存的会话不淘汰。 */
const SESSION_CACHE_LIMIT = 5
/** 服务端判定 file_id 失效后，重新补传并重发的最多次数（不含首次请求） */
const FILE_RETRY_LIMIT = 2
/** 退避基数，第 n 次重试等待 2^n 倍；连续失败达到上限就放弃，把原始报错展示出来 */
const FILE_RETRY_BASE_DELAY = 1000

/**
 * preparing 阶段失败该说什么。
 *
 * files>0：确实是附件上传出错，走上传相关文案。
 * files===0：本来不该在这里抛错。只有「某个 JS 方法不存在 / 值不可迭代」这种
 * 运行时缺失才归因到运行环境；其它情况老实说「发送失败」，别乱扣 WebView 的帽子。
 *
 * 注意：判断用原始 message（不落盘），落盘只写 errorSummary。
 */
const classifyPreparingFailure = (error: unknown, files: number): TranslationMessage => {
  if (files > 0) {
    return describeUploadError(error)
  }
  const raw = error instanceof Error ? error.message : String(error)
  if (/is not a function|is not iterable/i.test(raw)) {
    return { key: 'sendFailedWebView' }
  }
  return { key: 'sendFailedGeneric' }
}

/** 允许自动补标题的请求；手动重命名后取消本轮标题写入，包含主动清空标题的情况。 */
const titleRequests = new Set<AbortController>()

type ChatState = {
  ready: boolean
  initError: boolean
  /** 历史导入或全部删除期间锁定交互，提交成功前仍展示原有记录。 */
  importingHistory: boolean
  /** 仅列表元数据，按 updatedAt 降序；流式消息更新不会改变此数组。 */
  sessions: SessionSummary[]
  sessionCache: Record<string, Session>
  sessionLoadErrors: Record<string, boolean>
  storageWarning: boolean
  sessionSaveErrors: Record<string, boolean>
  /** null 表示新对话（欢迎页） */
  activeId: string | null
  messageJump: { sessionId: string; messageId: string; keyword?: string } | null
  /** 正在生成回复的会话 */
  streaming: Record<string, AbortController>
  /** 正在做上下文压缩的会话（自动触发与手动 /compact 都登记在这里） */
  compacting: Record<string, boolean>
  /** 手动压缩待确认的预览；确认前不会发摘要请求 */
  compactionPrompt: { sessionId: string; preview: CompactionPreview | null } | null
}

export const useChatStore = create<ChatState>(() => ({
  ready: false,
  initError: false,
  importingHistory: false,
  sessions: [],
  sessionCache: {},
  sessionLoadErrors: {},
  storageWarning: false,
  sessionSaveErrors: {},
  activeId: null,
  messageJump: null,
  streaming: {},
  compacting: {},
  compactionPrompt: null,
}))

const { getState: get, setState: set } = useChatStore

useChatStore.subscribe((state, previous) => {
  if ((state.storageWarning && !previous.storageWarning) ||
      (state.importingHistory && !previous.importingHistory)) {
    cancelRolling()
  }
})
useSettings.subscribe((state, previous) => {
  if (!state.autoBackupEnabled && previous.autoBackupEnabled) {
    cancelRolling()
  }
})

const sortSessions = (sessions: SessionSummary[]) =>
  [...sessions].sort((a, b) => {
    if (Boolean(a.pinned) !== Boolean(b.pinned)) {
      return a.pinned ? -1 : 1
    }
    return b.updatedAt - a.updatedAt
  })

const getSession = (id: string) => {
  const cache = get().sessionCache
  return Object.hasOwn(cache, id) ? cache[id] : undefined
}

const getStreamController = (id: string) => {
  const streams = get().streaming
  return Object.hasOwn(streams, id) ? streams[id] : undefined
}

const sameSummary = (a: SessionSummary, b: SessionSummary) =>
  a.title === b.title && a.createdAt === b.createdAt && a.updatedAt === b.updatedAt &&
  Boolean(a.pinned) === Boolean(b.pinned)

const sessionAccess = new Map<string, number>()
const unsavedSessions = new Set<string>()
/** 保存失败时保留原件，重试成功后才释放。 */
const pendingFiles = new Map<string, db.StoredFile[]>()
const deletingSessions = new Set<string>()
const deletionTasks = new Set<Promise<boolean>>()
const streamFlushes = new Map<string, () => void>()
let accessSequence = 0
let historyEpoch = 0
let committingHistory = false
let initTask: Promise<void> | undefined
const sessionLoads = new Map<string, { promise: Promise<void> }>()
/** 手动压缩的结果：正常压完 / 没有可压区间 / 失败 / 被取消。 */
export type ManualCompactionOutcome = 'done' | 'nothing' | 'failed' | 'cancelled'
type CompactionTask = {
  controller: AbortController
  promise: Promise<ManualCompactionOutcome>
  epoch: number
}
/** 进行中的手动压缩任务：缓存淘汰与历史替换都要避开它们。 */
const compactionTasks = new Map<string, CompactionTask>()
const lastCompactionFailure = new Map<string, TranslationKey>()
/** 正在压缩的会话：手动任务登记在 map 里，自动压缩登记在 state.compacting。 */
const sessionCompacting = (sessionId: string) =>
  get().compacting[sessionId] === true || compactionTasks.has(sessionId)

const touchSession = (id: string) => sessionAccess.set(id, ++accessSequence)

const trimSessionCache = () => {
  const state = get()
  const ids = Object.keys(state.sessionCache)
  if (ids.length <= SESSION_CACHE_LIMIT) {
    return
  }
  const removable = ids
    .filter(
      (id) =>
        id !== state.activeId &&
        !Object.hasOwn(state.streaming, id) &&
        !compactionTasks.has(id) &&
        !unsavedSessions.has(id) &&
        !deletingSessions.has(id)
    )
    .sort((a, b) => (sessionAccess.get(a) ?? 0) - (sessionAccess.get(b) ?? 0))
  const evicted = new Set(removable.slice(0, ids.length - SESSION_CACHE_LIMIT))
  for (const id of evicted) {
    sessionAccess.delete(id)
    db.releaseMessageCache(id)
  }
  if (evicted.size > 0) {
    set({
      sessionCache: Object.fromEntries(
        Object.entries(state.sessionCache).filter(([id]) => !evicted.has(id))
      ),
    })
  }
}

const updateSession = (id: string, update: (session: Session) => Session) =>
  set((state) => {
    const previous = Object.hasOwn(state.sessionCache, id) ? state.sessionCache[id] : undefined
    if (!previous) {
      return state
    }
    const session = update(previous)
    if (session === previous) {
      return state
    }
    return {
      sessionCache: { ...state.sessionCache, [id]: session },
      sessions: sameSummary(previous, session)
        ? state.sessions
        : sortSessions(
            state.sessions.map((summary) =>
              summary.id === id ? toSessionSummary(session) : summary
            )
          ),
    }
  })

const updateReply = (sessionId: string, reply: AssistantMessage) =>
  updateSession(sessionId, (session) => replaceReply(session, reply))

let watermarkRevision = 0
const refreshWatermark = () => {
  if (!hasNativeWatermark() || get().storageWarning) {
    return
  }
  const epoch = historyEpoch
  const revision = ++watermarkRevision
  void db.countSavedSessions().then((count) => {
    if (epoch === historyEpoch && revision === watermarkRevision && !get().storageWarning) {
      if (inspectStorage(count)) {
        set({ storageWarning: true })
        return
      }
      writeStorageWatermark(count, db.DB_VERSION, 'save')
    }
  }).catch(db.reportStorageError('count saved sessions'))
}

const saveJobs = new Map<string, { epoch: number; staging: boolean; resave: boolean }>()
const saveRetryDelays = [200, 600, 1500]

/** stage 只构造候选快照。写盘成功再合入缓存，避免保存失败的摘要被下次发送使用。 */
const saveSession = (
  sessionId: string,
  stage?: (session: Session) => Session,
  signal?: AbortSignal
): Promise<boolean> => {
  if (!getSession(sessionId) || deletingSessions.has(sessionId)) {
    return Promise.resolve(false)
  }
  const epoch = historyEpoch
  const active = saveJobs.get(sessionId)
  // 摘要提交期间的置顶、改名等仍可修改缓存，等提交结束再保存最新状态。
  if (active?.epoch === epoch && active.staging) {
    active.resave = true
    return Promise.resolve(false)
  }
  const wasDirty = unsavedSessions.has(sessionId)
  unsavedSessions.add(sessionId)
  const job = { epoch, staging: !!stage, resave: false }
  saveJobs.set(sessionId, job)
  const isCurrent = () => epoch === historyEpoch && saveJobs.get(sessionId) === job &&
    !deletingSessions.has(sessionId)
  return (async () => {
    try {
      for (let attempt = 0; isCurrent(); attempt += 1) {
        const session = getSession(sessionId)
        if (!session) {
          return false
        }
        if (signal?.aborted) {
          job.resave ||= wasDirty
          if (!job.resave) {
            unsavedSessions.delete(sessionId)
          }
          return false
        }
        const files = pendingFiles.get(sessionId)
        const candidate = stage ? stage(session) : session
        if (get().sessionSaveErrors[sessionId] && !stage) {
          saveEmergency(session)
        }
        const started = Date.now()
        let changes: db.SavedChanges
        try {
          changes = await db.saveSession(candidate, files, signal, useSettings.getState().autoBackupEnabled)
        } catch (error) {
          if (!isCurrent()) {
            return false
          }
          // 事务已取消，回到循环顶部处理之前尚未保存的改动，不触发写盘重试。
          if (signal?.aborted) {
            continue
          }
          const reason = errorSummary(error)
          // 首次失败就保护缓存，不能等用户点重试，也不能备份未提交的候选摘要。
          if (attempt === 0 && (!stage || wasDirty || job.resave)) {
            saveEmergency(getSession(sessionId) ?? session)
          }
          const retry = /^(AbortError|QuotaExceededError|UnknownError|InvalidStateError)(:|$)/.test(reason)
          const delay = retry ? saveRetryDelays[attempt] : undefined
          logError('storage', delay === undefined ? '会话保存失败' : '会话保存将重试', {
            action: 'save session', attempt: attempt + 1, reason, freeMB: freeSpaceMB(),
            elapsedMs: Date.now() - started, stage: !!stage,
            messageCount: session.messages.length, fileCount: files?.length ?? 0,
          })
          if (delay !== undefined) {
            await new Promise((resolve) => setTimeout(resolve, delay))
            continue
          }
          if (stage && !wasDirty && !job.resave) {
            unsavedSessions.delete(sessionId)
            return false
          }
          if (attempt > 0) {
            saveEmergency(getSession(sessionId) ?? session)
          }
          set((state) => ({
            sessionSaveErrors: { ...state.sessionSaveErrors, [sessionId]: true },
          }))
          return false
        }
        // A newer save may already own this session. Keep its delta chain intact
        // even if this commit will no longer update UI state.
        if (!isCurrent() && epoch === historyEpoch && !deletingSessions.has(sessionId) &&
            useSettings.getState().autoBackupEnabled && !get().storageWarning && !get().importingHistory) {
          queueRolling(candidate, changes, false)
        }
        if (hasNativeWatermark() && !get().storageWarning && !deletingSessions.size &&
            (attempt || get().sessionSaveErrors[sessionId])) {
          try {
            const count = await db.countSavedSessions()
            if (isCurrent() && inspectStorage(count)) {
              set({ storageWarning: true })
            }
          } catch (error) {
            db.reportStorageError('verify retry')(error)
          }
        }
        if (!isCurrent()) {
          return false
        }
        if (stage) {
          updateSession(sessionId, (current) => current === session ? candidate : stage(current))
        }
        if (attempt || Date.now() - started > 250) {
          logInfo('storage', '会话保存完成', { retries: attempt, elapsedMs: Date.now() - started, messages: candidate.messages.length })
        }
        refreshWatermark()
        noteSearchSessionChanged(sessionId)
        void import('./backup.js').then(({ scheduleAutoBackup }) => scheduleAutoBackup())
          .catch(db.reportStorageError('schedule automatic backup'))
        if (pendingFiles.get(sessionId) === files) {
          pendingFiles.delete(sessionId)
        }
        const current = getSession(sessionId) === candidate
        if (useSettings.getState().autoBackupEnabled && !get().storageWarning && !get().importingHistory) {
          queueRolling(candidate, changes, current && !getStreamController(sessionId))
        }
        if (current) {
          if (!get().storageWarning && !getStreamController(sessionId)) {
            try {
              releaseEmergency(sessionId)
            } catch (error) {
              db.reportStorageError('release emergency copy')(error)
            }
          }
          unsavedSessions.delete(sessionId)
          set((state) => ({
            sessionSaveErrors: Object.fromEntries(
              Object.entries(state.sessionSaveErrors).filter(([id]) => id !== sessionId)
            ),
          }))
          trimSessionCache()
        }
        return true
      }
      return false
    } finally {
      if (saveJobs.get(sessionId) === job) {
        saveJobs.delete(sessionId)
        if (job.resave && epoch === historyEpoch && unsavedSessions.has(sessionId)) {
          void saveSession(sessionId)
        }
      }
    }
  })()
}

const persist = (sessionId: string) => saveSession(sessionId)

export const retrySaveSessions = () => {
  if (!get().importingHistory) {
    unsavedSessions.forEach(persist)
  }
}

/** Only explicit confirmation after reviewing recovery may lower the healthy count. */
export const acceptRecoveredHistory = async () => {
  const state = get()
  if (!state.storageWarning || !state.ready || !state.sessions.length || state.importingHistory ||
      Object.values(state.sessionLoadErrors).some(Boolean) ||
      unsavedSessions.size || deletingSessions.size) {
    return false
  }
  const count = state.sessions.length
  if (!await db.acknowledgeSessionIndex(state.sessions) ||
      get().sessions !== state.sessions || get().importingHistory || unsavedSessions.size || deletingSessions.size) {
    return false
  }
  writeStorageWatermark(count, db.DB_VERSION, 'import')
  if (inspectStorage(count)) {
    return false
  }
  set({ storageWarning: false })
  void import('./backup.js').then(({ scheduleAutoBackup }) => scheduleAutoBackup())
  return true
}

/** 离开前先合并尚未绘制的增量；隐藏期间浏览器可能暂停动画帧。 */
export const bindChatPersistence = () => {
  const save = () => {
    // 归档还在排队或校验时，原来的流式回复仍需在退后台时保存。
    if (committingHistory) {
      return
    }
    for (const [id, flush] of streamFlushes) {
      flush()
      const latest = getSession(id)
      if (latest && !deletingSessions.has(id) && (get().sessionSaveErrors[id] || useSettings.getState().autoBackupEnabled)) {
        saveEmergency(latest)
      }
      persist(id)
    }
    for (const id of unsavedSessions) {
      if (!streamFlushes.has(id)) {
        persist(id)
      }
    }
  }
  const onVisibilityChange = () => {
    if (document.visibilityState === 'hidden') {
      save()
    }
  }
  document.addEventListener('visibilitychange', onVisibilityChange)
  window.addEventListener('pagehide', save)
  return () => {
    document.removeEventListener('visibilitychange', onVisibilityChange)
    window.removeEventListener('pagehide', save)
  }
}

/** 按当前开关创建回复：深度思考对应 thinking，智能搜索控制 deepseek_web_search。 */
const createReply = (modeOverride?: ApiMode): AssistantMessage & {
  requestPreferences: NonNullable<AssistantMessage['requestPreferences']>
} => {
  const settings = useSettings.getState()
  const { model, thinking, search, thinkingEffort, safetyLevel, contextWindowOverride } = settings
  const apiMode = modeOverride ?? settings.apiMode
  const connection = connectionFor(settings, 'chat')
  return {
    id: createId(),
    role: 'assistant',
    createdAt: Date.now(),
    model,
    thinking,
    requestPreferences: {
      apiMode,
      ...(connection ? { externalModel: connection.model, externalProvider: connection.profileId ?? connection.provider } : {}),
      system: connection && !settings.activePromptId ? 'You are a helpful assistant.' : selectedSystemPrompt(settings),
      effort: thinkingEffort,
      safetyLevel,
      window: resolveWindow(model, contextWindowOverride, connection),
    },
    search,
    prefix: true,
    status: 'pending',
    blocks: [],
  }
}

/** 仍在生成中的回复（页面关闭或导出时未结束）按「已停止」处理 */
const settleInterrupted = (session: Session): Session => {
  if (
    !session.messages.some(
      (m) => m.role === 'assistant' && (m.status === 'pending' || m.status === 'streaming')
    )
  ) {
    return session
  }
  return {
    ...session,
    messages: session.messages.map((m) =>
      m.role === 'assistant' && (m.status === 'pending' || m.status === 'streaming')
        ? settleReply(m, 'stopped', session.updatedAt)
        : m
    ),
  }
}

export const initChat = (): Promise<void> => {
  if (get().ready) {
    return Promise.resolve()
  }
  if (initTask) {
    return initTask
  }
  const epoch = historyEpoch
  set({ initError: false })
  initTask = (async () => {
    try {
      // 启动链路逐步留痕：「白屏」时日志里最后一条就是卡住的位置。
      logInfo('boot', 'initChat: 开始读会话摘要')
      const { summaries, missing } = await db.loadSessionIndex()
      logInfo('boot', `initChat: 读到 ${summaries.length} 条摘要`)
      if (epoch === historyEpoch) {
        const copies = hasRecovery() ? listRecovery() : []
        const storageWarning = missing > 0 || inspectStorage(summaries.length) ||
          (summaries.length === 0 && copies.length > 0)
        set({ ready: true, storageWarning, sessions: sortSessions(summaries) })
        if (!storageWarning && summaries.length > 0) {
          writeStorageWatermark(summaries.length, db.DB_VERSION, 'save')
          void import('./backup.js').then(({ scheduleAutoBackup }) => scheduleAutoBackup())
        }
        logInfo('boot', 'initChat: 列表就绪')
        void (async () => {
          const storage = globalThis.navigator?.storage
          const [persisted, estimate] = await Promise.all([
            storage?.persist?.().catch(() => undefined),
            storage?.estimate?.().catch(() => undefined),
          ])
          logInfo('storage', '启动存储诊断', {
            persisted, usage: estimate?.usage, quota: estimate?.quota,
            dbVersion: db.DB_VERSION, sessionCount: summaries.length, freeMB: freeSpaceMB(),
            rescueCount: copies.filter((item) => item.emergency).length,
          })
        })().catch(db.reportStorageError('storage diagnostics'))
      }
    } catch (error) {
      if (epoch === historyEpoch) {
        logError('boot', 'initChat 失败', error)
        set({ initError: true })
        db.reportStorageError('read local sessions')(error)
      }
    } finally {
      if (epoch === historyEpoch) {
        initTask = undefined
      }
    }
  })()
  return initTask
}

/** 同一会话合并并发读取；切换只改变 activeId，旧请求不会把界面切回去。 */
const ensureSessionLoaded = (id: string): Promise<void> => {
  if (getSession(id)) {
    return Promise.resolve()
  }
  const pending = sessionLoads.get(id)
  if (pending) {
    return pending.promise
  }
  const epoch = historyEpoch
  set((state) => ({ sessionLoadErrors: { ...state.sessionLoadErrors, [id]: false } }))
  const load = { promise: Promise.resolve() }
  sessionLoads.set(id, load)
  load.promise = (async () => {
    try {
      const stored = await db.loadSession(id)
      if (epoch !== historyEpoch || sessionLoads.get(id) !== load) {
        return
      }
      const summary = get().sessions.find((session) => session.id === id)
      if (!summary) {
        return
      }
      if (!stored) {
        throw new db.IncompleteSessionError()
      }
      const settled = settleInterrupted(normalizeSession(stored))
      // 读取期间可能已在列表重命名或置顶。列表操作单独落盘，只需回写消息修正。
      const session = sameSummary(settled, summary) ? settled : { ...settled, ...summary }
      touchSession(id)
      set((state) => ({ sessionCache: { ...state.sessionCache, [id]: session } }))
      if (settled !== stored) {
        persist(id)
      }
      trimSessionCache()
    } catch (error) {
      if (epoch === historyEpoch && sessionLoads.get(id) === load) {
        set((state) => ({
          sessionLoadErrors: { ...state.sessionLoadErrors, [id]: true },
          storageWarning: state.storageWarning || error instanceof db.IncompleteSessionError,
        }))
        db.reportStorageError('read session')(error)
      }
    } finally {
      if (sessionLoads.get(id) === load) {
        sessionLoads.delete(id)
      }
    }
  })()
  return load.promise
}

/** 等所有回复的收尾（落盘）完成 */
const waitForIdle = (sessionId?: string) =>
  new Promise<void>((resolve) => {
    const isIdle = (state: ChatState) =>
      sessionId === undefined
        ? Object.keys(state.streaming).length === 0
        : !Object.hasOwn(state.streaming, sessionId)
    if (isIdle(get())) {
      resolve()
      return
    }
    const unsubscribe = useChatStore.subscribe((state) => {
      if (isIdle(state)) {
        unsubscribe()
        resolve()
      }
    })
  })

/** 替换成功后把内存状态对齐到库里刚写入的内容。 */
const applyReplacedHistory = (summaries: SessionSummary[], merge = false) => {
  sessionAccess.clear()
  unsavedSessions.clear()
  pendingFiles.clear()
  if (!merge) {
    clearAllDrafts()
  }
  invalidateSearchIndex()
  set({
    ready: true,
    initError: false,
    sessions: sortSessions(summaries),
    sessionCache: {},
    sessionLoadErrors: {},
    sessionSaveErrors: {},
    activeId: null,
    compacting: {},
    compactionPrompt: null,
  })
}

/** 确认操作时立即锁定交互，包含归档排队、读取与校验，避免覆盖确认后才新增的对话。 */
export const withHistoryReplacement = async <T>(
  operation: (commit: typeof commitHistoryReplacement) => Promise<T>
) => {
  if (get().importingHistory) {
    throw new Error('History replacement is already in progress')
  }
  set({ importingHistory: true, compactionPrompt: null })
  try {
    return await operation(commitHistoryReplacement)
  } finally {
    set({ importingHistory: false })
    retrySaveSessions()
    const { activeId, ready } = get()
    // 替换失败时恢复被取消的详情读取，原有记录继续可用。
    if (activeId !== null) {
      void ensureSessionLoaded(activeId)
    } else if (!ready) {
      void initChat()
    }
  }
}

/** 首次保存失败到最终告警之间仍在重试，不能只检查界面上已经显示的错误。 */
const assertHistoryImportReady = () => {
  if (Object.keys(get().sessionSaveErrors).length) {
    throw new Error('UNSAVED_CHATS')
  }
  if (deletingSessions.size || Object.keys(get().streaming).length || compactionTasks.size) {
    throw new Error('HISTORY_BUSY')
  }
  if (unsavedSessions.size) {
    throw new Error('UNSAVED_CHATS')
  }
}

/** 通过预检后进入暂存。显式清空仍可停止生成并等待收尾。 */
const commitHistoryReplacement = async <T>(write: () => Promise<T>, mode: 'merge' | 'replace' | 'reset') => {
  const merge = mode === 'merge'
  if (mode !== 'reset') {
    assertHistoryImportReady()
  }
  committingHistory = true
  try {
    for (const controller of Object.values(get().streaming)) {
      controller.abort()
    }
    for (const task of compactionTasks.values()) {
      task.controller.abort()
    }
    // 不等待在途摘要请求返回：随后递增 epoch 并清空缓存，迟到的任务会自行丢弃结果。
    // 已开始的单条删除先同步到内存，避免本次替换失败后列表残留已被删除的记录。
    await Promise.all(deletionTasks)
    historyEpoch += 1
    initTask = undefined
    sessionLoads.clear()
    await waitForIdle()
    await db.clearStaging()
    let result: T
    let committed: Awaited<ReturnType<typeof db.commitHistory>>
    try {
      result = await write()
      committed = await db.commitHistory(merge)
    } catch (error) {
      await db.clearStaging().catch(db.reportStorageError('clear unfinished history replacement'))
      throw error
    }
    const { summaries, missing, added, files } = committed
    applyReplacedHistory(summaries, merge)
    const warning = merge && (get().storageWarning || missing > 0 || inspectStorage(summaries.length))
    set({ storageWarning: warning })
    if (!warning) {
      writeStorageWatermark(summaries.length, db.DB_VERSION, summaries.length ? 'import' : 'clear')
    }
    return { result, sessions: summaries, added, files }
  } finally {
    committingHistory = false
  }
}

/**
 * 替换历史对话：先写入暂存，成功后原子替换旧记录；写入为空即删除全部会话与附件。
 * 期间停止生成并禁止修改会话；失败时清除暂存，保留原有记录。
 */
export const replaceHistory = async (write: () => Promise<void>): Promise<number> => {
  const { sessions } = await withHistoryReplacement((commit) => commit(write, 'reset'))
  return sessions.length
}

/** 大归档边解析边暂存，提交前保留旧库。 */
export const replaceHistoryProgressively = <T>(write: () => Promise<T>, merge = false) =>
  withHistoryReplacement((commit) => commit(write, merge ? 'merge' : 'replace'))

/** 恢复到新 ID，保留同名对话和新消息，原副本留给用户确认后删除。 */
export const restoreRecovery = async (entry: RecoveryEntry, label: string) => {
  if (!get().ready || get().importingHistory) {
    throw new Error('HISTORY_BUSY')
  }
  const epoch = historyEpoch
  const original = settleInterrupted(normalizeSession(await readRecovery(entry)))
  if (epoch !== historyEpoch || get().importingHistory) {
    throw new Error('HISTORY_CHANGED')
  }
  const session = { ...original, id: createId(), title: label + ' · ' + original.title, updatedAt: Date.now() }
  await db.saveSession(session)
  if (epoch !== historyEpoch || get().importingHistory) {
    throw new Error('HISTORY_CHANGED')
  }
  set((state) => ({ sessions: sortSessions([toSessionSummary(session), ...state.sessions]) }))
  noteSearchSessionChanged(session.id)
  refreshWatermark()
  selectSession(session.id)
}

export const newChat = () => {
  if (!get().importingHistory) {
    set({ activeId: null, messageJump: null })
    trimSessionCache()
  }
}

export const selectSession = (id: string, messageId?: string, keyword?: string) => {
  if (!get().importingHistory && get().sessions.some((session) => session.id === id)) {
    touchSession(id)
    const jump = messageId ? { sessionId: id, messageId, keyword } : null
    set((state) => ({
      activeId: id,
      messageJump: jump,
      compactionPrompt: state.compactionPrompt?.sessionId === id ? state.compactionPrompt : null,
    }))
    void ensureSessionLoaded(id).then(() => {
      if (!jump || get().messageJump !== jump || get().activeId !== id || getStreamController(id)) {
        return
      }
      const session = getSession(id)
      if (!session) {
        return
      }
      const revealed = revealMessage(session, jump.messageId)
      if (revealed !== session) {
        if (sessionCompacting(id)) {
          set({ messageJump: null })
          showToast({ key: 'contextCompacting' })
          return
        }
        updateSession(id, () => revealed)
        persist(id)
      }
    })
    trimSessionCache()
  }
}

export const renameSession = (id: string, title: string) => {
  if (get().importingHistory || deletingSessions.has(id)) {
    return
  }
  const controller = getStreamController(id)
  if (controller) {
    titleRequests.delete(controller)
  }
  if (getSession(id)) {
    updateSession(id, (session) => ({ ...session, title }))
    persist(id)
  } else {
    set((state) => ({
      sessions: state.sessions.map((session) =>
        session.id === id ? { ...session, title } : session
      ),
    }))
    void db.renameSession(id, title)
      .then(() => noteSearchSessionChanged(id))
      .catch(db.reportStorageError('rename session'))
  }
}

/**
 * 删除会话；本地原件仅在没有其他会话引用时清理。远端文件不删：导入、编辑、重新生成都会复用同一个附件，
 * 同一服务端文件可能被多个会话引用，不维护引用计数。
 */
export const removeSession = (id: string): Promise<boolean> => {
  const task = removeSessionData(id).finally(() => deletionTasks.delete(task))
  deletionTasks.add(task)
  return task
}

const removeSessionData = async (id: string): Promise<boolean> => {
  if (get().importingHistory || deletingSessions.has(id)) {
    return false
  }
  const epoch = historyEpoch
  deletingSessions.add(id)
  try {
    getStreamController(id)?.abort()
    const compaction = compactionTasks.get(id)
    compaction?.controller.abort()
    // 同替换流程：删除标记与缓存移除足以拒绝迟到结果，不为可能不响应 abort 的请求卡住删除。
    // 等本会话的流收尾，避免删除之后又被收尾保存写回来。
    await waitForIdle(id)
    if (epoch !== historyEpoch) {
      return false
    }
    // 对照删除事务内的原始计数，只允许本次操作确实移除的记录降低水位。
    const remaining = await db.deleteSession(id, (before, exists) =>
      (exists || unsavedSessions.has(id)) &&
      (get().storageWarning || !hasNativeWatermark() || !inspectStorage(before)))
    if (remaining === null) {
      logError('storage', '删除前会话数量异常，已保留恢复副本')
      set({ storageWarning: true })
      return false
    }
    watermarkRevision++
    if (!get().storageWarning) {
      writeStorageWatermark(remaining, db.DB_VERSION, 'delete')
    }
    forgetRecovery(id)
    noteSearchSessionRemoved(id)
    if (epoch !== historyEpoch) {
      return true
    }
    sessionLoads.delete(id)
    sessionAccess.delete(id)
    unsavedSessions.delete(id)
    pendingFiles.delete(id)
    clearDraft(id)
    set((state) => ({
      sessions: state.sessions.filter((session) => session.id !== id),
      sessionCache: Object.fromEntries(
        Object.entries(state.sessionCache).filter(([key]) => key !== id)
      ),
      sessionLoadErrors: Object.fromEntries(
        Object.entries(state.sessionLoadErrors).filter(([key]) => key !== id)
      ),
      sessionSaveErrors: Object.fromEntries(
        Object.entries(state.sessionSaveErrors).filter(([key]) => key !== id)
      ),
      activeId: state.activeId === id ? null : state.activeId,
      compactionPrompt: state.compactionPrompt?.sessionId === id ? null : state.compactionPrompt,
    }))
    return true
  } catch (error) {
    db.reportStorageError('delete session')(error)
    return false
  } finally {
    deletingSessions.delete(id)
    // 删除失败时保留会话，并保存停止生成后的最新状态。
    if (getSession(id)) {
      if (get().importingHistory) {
        unsavedSessions.add(id)
      } else {
        persist(id)
      }
    }
  }
}

export const stopReply = (sessionId: string) => getStreamController(sessionId)?.abort()

/** 手动压缩指令：整条草稿只有这一段时按命令处理，不进对话、也不发请求。 */
const TEXT_COMPACT_COMMAND = /^\/compact$/i

/** 压缩失败的内部原因 → 用户可读的提示键。 */
const compactionFailureKey = (reason: CompactionError['reason'] | undefined): TranslationKey => {
  switch (reason) {
    case 'no-api-key':
      return 'compactFailedNoKey'
    case 'empty-summary':
      return 'compactFailedEmptySummary'
    case 'truncated':
      return 'compactFailedTruncated'
    case 'incomplete':
      return 'compactFailedIncomplete'
    case 'not-shrinking':
      return 'compactFailedNotShrinking'
    default:
      return 'compactFailed'
  }
}

/** 压缩不产生消息，只能靠提示条说明结果。 */
const showCompactOutcome = (sessionId: string, outcome: ManualCompactionOutcome) => {
  if (outcome === 'cancelled') {
    lastCompactionFailure.delete(sessionId)
    return
  }
  if (outcome === 'done' || outcome === 'nothing') {
    lastCompactionFailure.delete(sessionId)
    showToast({ key: outcome === 'done' ? 'compactDone' : 'compactNothing' })
    return
  }
  showToast({ key: lastCompactionFailure.get(sessionId) ?? 'compactFailed' })
  lastCompactionFailure.delete(sessionId)
}

/**
 * 手动压缩并提示结果。
 *
 * 压缩不产生消息，用户唯一的反馈就是这条 toast——所以**所有**触发入口
 * （输入框 `/compact`、点用量圆环）都必须走这里，别各写一遍。
 */
export const compactWithFeedback = (sessionId: string): void => {
  // 压缩进行中重复触发（连点圆环 / 又发一次 /compact）：不启动第二次，也不弹「失败」提示
  if (get().compacting[sessionId] === true || compactionTasks.has(sessionId)) {
    return
  }
  void compactNow(sessionId).then((outcome) => {
    showCompactOutcome(sessionId, outcome)
  })
}

/**
 * 手动压缩前的确认入口：先算出会压哪几轮、保留几轮以及当前压力。
 * 没有可压区间时直接提示并返回；真正的压缩与预览共用同一窗口/策略来源。
 */
export const requestCompaction = (sessionId: string): boolean => {
  if (get().importingHistory || deletingSessions.has(sessionId)) {
    return false
  }
  if (get().compacting[sessionId] === true || compactionTasks.has(sessionId)) {
    return false
  }
  if (getStreamController(sessionId) !== undefined) {
    showToast({ key: 'compactBusy' })
    return false
  }
  const session = getSession(sessionId)
  if (!session) {
    return false
  }
  const settings = useSettings.getState()
  const connection = connectionFor(settings, 'chat')
  const window = resolveWindow(settings.model, settings.contextWindowOverride, connection)
  const preview = previewManualCompaction(session, {
    window,
    policy: policyFor(window, outputCapFor(window, connection)),
  })
  if (preview === null) {
    // 已压缩但没有可再压的区间：仍然允许从同一个入口恢复未压缩上下文。
    if (session.compaction === undefined) {
      showToast({ key: 'compactNothing' })
      return false
    }
    set({ compactionPrompt: { sessionId, preview: null } })
    return true
  }
  set({ compactionPrompt: { sessionId, preview } })
  return true
}

export const closeCompactionPrompt = () => {
  if (get().compactionPrompt) {
    set({ compactionPrompt: null })
  }
}

/** 确认手动压缩：关闭确认框并真正开始。 */
export const confirmCompaction = () => {
  const prompt = get().compactionPrompt
  if (!prompt?.preview) {
    return
  }
  set({ compactionPrompt: null })
  compactWithFeedback(prompt.sessionId)
}

/** 取消进行中的手动压缩；自动压缩随停止生成一起取消。 */
export const stopCompaction = (sessionId: string) => {
  compactionTasks.get(sessionId)?.controller.abort()
}

/** 清除检查点，让后续请求重新携带完整历史（原始消息从未被删除）。 */
export const clearCompaction = async (sessionId: string): Promise<boolean> => {
  if (
    get().importingHistory ||
    deletingSessions.has(sessionId) ||
    get().compacting[sessionId] === true ||
    compactionTasks.has(sessionId) ||
    getStreamController(sessionId) !== undefined
  ) {
    return false
  }
  const session = getSession(sessionId)
  if (!session?.compaction) {
    return false
  }
  set((state) => ({ compacting: { ...state.compacting, [sessionId]: true } }))
  try {
    return await saveSession(sessionId, (current) => {
      const next: Session = { ...current, sendFullHistoryOnce: true }
      delete next.compaction
      return next
    })
  } finally {
    set((state) => ({ compacting: { ...state.compacting, [sessionId]: false } }))
  }
}

/**
 * 手动压缩（对应 DSH 的 `/compact`）：跳过阈值判断，只要存在可压区间就压一次。
 *
 * 与自动压缩共用 `compactSession`，差别只有两点：不做 token 压力判定、不重试。
 * 手动任务登记在 compactionTasks 里：期间该会话禁止发送/编辑/切版本，缓存不淘汰，
 * 删除或替换历史时取消；完成时再核对 epoch 与锚点，避免把旧摘要落到新历史上。
 */
export const compactNow = async (sessionId: string): Promise<ManualCompactionOutcome> => {
  if (
    get().importingHistory ||
    deletingSessions.has(sessionId) ||
    getStreamController(sessionId) !== undefined
  ) {
    return 'failed'
  }
  if (get().compacting[sessionId] === true || compactionTasks.has(sessionId)) {
    return 'failed'
  }
  const session = getSession(sessionId)
  if (session === undefined) {
    return 'failed'
  }
  const epoch = historyEpoch
  const controller = new AbortController()
  set((state) => ({ compacting: { ...state.compacting, [sessionId]: true } }))
  lastCompactionFailure.delete(sessionId)
  const run = (async (): Promise<ManualCompactionOutcome> => {
    try {
      const settings = useSettings.getState()
      const connection = connectionFor(settings, 'chat')
      const window = resolveWindow(settings.model, settings.contextWindowOverride, connection)
      const result = await compactSession(session, settings.apiKey ?? '', controller.signal, {
        manual: true,
        envelope: {
          model: settings.model,
          apiMode: settings.apiMode,
          connection,
          system: connection && !settings.activePromptId ? 'You are a helpful assistant.' : selectedSystemPrompt(settings),
          thinking: settings.thinking,
          search: settings.search,
          effort: settings.thinkingEffort,
          safetyLevel: settings.safetyLevel,
          policy: policyFor(window, outputCapFor(window, connection)),
        },
      })
      if (controller.signal.aborted || epoch !== historyEpoch || deletingSessions.has(sessionId)) {
        return 'cancelled'
      }
      const current = getSession(sessionId)
      if (!current) {
        return 'cancelled'
      }
      // 期间换过分支或历史被替换：同一个 id 已不代表同一段内容，丢弃结果。
      if (!getVisibleMessages(current).some((message) => message.id === result.upToMessageId)) {
        return 'cancelled'
      }
      const compaction: SessionCompaction = {
        summary: result.summary,
        upToMessageId: result.upToMessageId,
        lastRoundId: result.lastRoundId,
        createdAt: Date.now(),
        savedTokens: result.savedTokens,
      }
      const saved = await saveSession(
        sessionId,
        (latest) => {
          const next = { ...latest, compaction }
          delete next.sendFullHistoryOnce
          return next
        },
        controller.signal
      )
      if (epoch !== historyEpoch || deletingSessions.has(sessionId) ||
          (!saved && controller.signal.aborted)) {
        return 'cancelled'
      }
      if (!saved) {
        lastCompactionFailure.set(sessionId, 'compactFailedSave')
        return 'failed'
      }
      return 'done'
    } catch (error) {
      if (controller.signal.aborted) {
        return 'cancelled'
      }
      // 没有可压区间不是错误：历史本来就比保留预算短，说清楚即可。
      logError('compaction', '手动压缩未完成', {
        reason: error instanceof CompactionError ? error.reason : 'other',
        summary: errorSummary(error),
      })
      if (error instanceof CompactionError && error.reason === 'empty-range') {
        return 'nothing'
      }
      lastCompactionFailure.set(
        sessionId,
        error instanceof CompactionError && isContextOverflowError(error.detail)
          ? 'compactFailedOverflow'
          : compactionFailureKey(error instanceof CompactionError ? error.reason : undefined)
      )
      return 'failed'
    } finally {
      set((state) => ({ compacting: { ...state.compacting, [sessionId]: false } }))
    }
  })()
  compactionTasks.set(sessionId, { controller, promise: run, epoch })
  void run.finally(() => {
    if (compactionTasks.get(sessionId)?.promise === run) {
      compactionTasks.delete(sessionId)
    }
  })
  return run
}

/**
 * 提交指定会话的最新草稿；null 表示新建会话。
 * 同步接收成功才清空草稿，附件原件由会话接管；保存失败仍通过保存入口重试。
 */
export const sendMessage = (targetSessionId: string | null) => {
  if (get().importingHistory || !get().ready || get().compactionPrompt !== null) {
    return false
  }
  const prepared = prepareDraftMessage(getDraft(targetSessionId), useUploads.getState().tasks)
  if (!prepared) {
    return false
  }
  const { text, files } = prepared
  if (files.length > 0 && connectionFor(useSettings.getState(), 'chat')) {return false}
  // `/compact`：本地指令，不进对话也不发请求。
  if (TEXT_COMPACT_COMMAND.test(text) && files.length === 0) {
    if (targetSessionId === null) {
      showToast({ key: 'compactNeedsSession' })
      return false
    }
    if (get().compacting[targetSessionId] === true || compactionTasks.has(targetSessionId)) {
      return false
    }
    clearSentDraft(targetSessionId)
    requestCompaction(targetSessionId)
    return true
  }
  const now = Date.now()
  let sessionId = targetSessionId
  if (
    sessionId !== null &&
    (
      deletingSessions.has(sessionId) ||
      getStreamController(sessionId) ||
      get().compacting[sessionId] === true ||
      compactionTasks.has(sessionId) ||
      !getSession(sessionId)
    )
  ) {
    return false
  }
  if (sessionId === null) {
    const session: Session = {
      id: createId(),
      title: '',
      createdAt: now,
      updatedAt: now,
      messages: [],
      rootMessageId: null,
    }
    sessionId = session.id
    touchSession(session.id)
    set((state) => ({
      sessions: [toSessionSummary(session), ...state.sessions],
      sessionCache: { ...state.sessionCache, [session.id]: session },
      activeId: session.id,
    }))
  }
  const current = getSession(sessionId)
  if (!current) {
    return false
  }
  const history = getVisibleMessages(current)
  const question: UserMessage = {
    id: createId(),
    role: 'user',
    content: text,
    files: files.map(({ id, serverId, name, size, isImage, mimeType }) => ({
      id,
      serverId,
      name,
      size,
      isImage,
      mimeType,
    })),
    createdAt: now,
  }
  const reply = createReply()
  updateSession(sessionId, (session) => ({
    ...appendBranch(session, history.at(-1)?.id ?? null, [question, reply]),
    updatedAt: now,
  }))
  if (files.length > 0) {
    pendingFiles.set(sessionId, [
      ...(pendingFiles.get(sessionId) ?? []),
      ...files.map(({ id, blob }) => ({ id, blob })),
    ])
  }
  persist(sessionId)
  clearSentDraft(targetSessionId)
  void streamReply(sessionId, reply, { history, question, restoreDraftOnLimit: true })
  return true
}

/**
 * 对话分叉：以当前分支上的某条消息为终点，复制前面这段历史成一条独立会话。
 *
 * 新会话与原来的会话互不影响，之后各自往下长；附件复用同一批本地文件 id，
 * 不复制字节，删除原会话里的附件不会连带删掉分叉里的（引用计数由删除逻辑处理）。
 */
export const forkSession = (sessionId: string, messageId: string): string | null => {
  if (get().importingHistory || deletingSessions.has(sessionId)) {
    return null
  }
  const session = getSession(sessionId)
  if (!session) {
    return null
  }
  const path = getVisibleMessages(session)
  const index = path.findIndex((message) => message.id === messageId)
  if (index < 0) {
    return null
  }
  const kept = path.slice(0, index + 1)
  const now = Date.now()
  const id = createId()
  const messages = kept.map((message, position) => ({
    ...message,
    parentId: position === 0 ? null : kept[position - 1].id,
    selectedChildId: kept[position + 1]?.id,
  }))
  const forked: Session = {
    id,
    title: session.title ? `${session.title} · 分叉` : '',
    createdAt: now,
    updatedAt: now,
    messages,
    rootMessageId: messages[0]?.id ?? null,
  }
  touchSession(id)
  set((state) => ({
    sessions: [toSessionSummary(forked), ...state.sessions],
    sessionCache: { ...state.sessionCache, [id]: forked },
    activeId: id,
  }))
  persist(id)
  return id
}

/** 批量置顶或取消置顶；置顶项固定排在列表最前。 */
export const pinSessions = (ids: string[], pinned = true) => {
  if (get().importingHistory || ids.length === 0) {
    return
  }
  const targets = new Set(ids)
  const before = get()
  const previous = new Map<string, { summary?: boolean; cached?: boolean }>()
  for (const id of targets) {
    const cached = Object.hasOwn(before.sessionCache, id) ? before.sessionCache[id] : undefined
    const summary = before.sessions.find((session) => session.id === id)?.pinned
    previous.set(id, { summary, cached: cached ? cached.pinned : summary })
  }
  set((state) => {
    const sessionCache = { ...state.sessionCache }
    for (const id of targets) {
      const cached = sessionCache[id]
      if (cached) {
        sessionCache[id] = { ...cached, pinned }
      }
    }
    return {
      sessions: sortSessions(
        state.sessions.map((summary) =>
          targets.has(summary.id) ? { ...summary, pinned } : summary
        )
      ),
      sessionCache,
    }
  })
  const revert = (id: string) => {
    const original = previous.get(id)
    if (original === undefined) {
      return
    }
    set((state) => {
      const cached = state.sessionCache[id]
      const summary = state.sessions.find((session) => session.id === id)
      // 只撤销仍是本次写入的值；期间用户又改过就不覆盖新状态。
      const revertCache = cached !== undefined && cached.pinned === pinned
      const revertSummary = summary !== undefined && summary.pinned === pinned
      if (!revertCache && !revertSummary) {
        return state
      }
      return {
        sessions: sortSessions(
          state.sessions.map((item) =>
            item.id === id && item.pinned === pinned
              ? { ...item, pinned: original.summary }
              : item
          )
        ),
        sessionCache:
          cached !== undefined && cached.pinned === pinned
            ? { ...state.sessionCache, [id]: { ...cached, pinned: original.cached } }
            : state.sessionCache,
      }
    })
  }
  const pinInStore = (id: string) => {
    void db.setSessionPinned(id, pinned).then(
      (updated) => {
        if (updated) {
          return
        }
        if (getSession(id)) {
          // 内存里的新会话还没落库：交给正常保存队列，别把列表项删掉。
          persist(id)
        } else {
          // 会话已不存在（例如刚被删除）：移除过时的列表项，别把旧快照写回去。
          set((state) => ({
            sessions: state.sessions.filter((summary) => summary.id !== id),
          }))
        }
      },
      (error: unknown) => {
        db.reportStorageError('pin session')(error)
        revert(id)
      }
    )
  }
  for (const id of targets) {
    // 有未保存修改的会话沿用保存队列，让置顶和其它修改一起落盘；
    // 其余（包括已打开但干净的会话）只改 sessions/sessionSummaries 的 pinned，不重写消息。
    if (getSession(id) && unsavedSessions.has(id)) {
      persist(id)
    } else {
      pinInStore(id)
    }
  }
}

/** 重新生成当前路径上的回答：在原问题下新增版本，不覆盖旧回答和后续对话。 */
export const regenerateReply = (sessionId: string, messageId?: string, modeOverride?: ApiMode) => {
  if (get().importingHistory || deletingSessions.has(sessionId)) {
    return
  }
  const session = getSession(sessionId)
  if (!session || getStreamController(sessionId) || sessionCompacting(sessionId)) {
    return
  }
  const path = getVisibleMessages(session)
  const index =
    messageId === undefined ? path.length - 1 : path.findIndex((m) => m.id === messageId)
  const question = path[index - 1]
  const previous = path[index]
  if (question?.role !== 'user' || previous?.role !== 'assistant') {
    return
  }
  const history = path.slice(0, index - 1)
  const fresh = createReply(modeOverride)
  const reply: AssistantMessage = modeOverride === 'standard'
    ? {
        ...fresh,
        model: previous.model ?? fresh.model,
        thinking: previous.thinking ?? fresh.thinking,
        requestPreferences: (fresh.requestPreferences.externalModel || previous.requestPreferences?.externalModel) ? fresh.requestPreferences : {
          ...(previous.requestPreferences ?? fresh.requestPreferences), apiMode: 'standard',
        },
      }
    : fresh
  if (modeOverride === 'standard' && previous.error?.localMessage?.key === 'replySingleMessageLimit' &&
    getDraft(sessionId).text === question.content && question.files.length === 0) {
    setDraftText(sessionId, '')
  }
  updateSession(sessionId, (s) => ({
    ...appendBranch(s, question.id, [reply]),
    updatedAt: Date.now(),
  }))
  persist(sessionId)
  void streamReply(sessionId, reply, { history, question })
}

/** 编辑提问后新增同父版本，保留原文件；旧问题的所有回答与后续对话仍可切回。 */
export const editMessage = (sessionId: string, messageId: string, content: string): boolean => {
  if (get().importingHistory || deletingSessions.has(sessionId)) {
    return false
  }
  const session = getSession(sessionId)
  if (!session || getStreamController(sessionId) || sessionCompacting(sessionId)) {
    return false
  }
  const path = getVisibleMessages(session)
  const index = path.findIndex((message) => message.id === messageId)
  const previous = path[index]
  const text = content.trim()
  if (previous?.role !== 'user' || (!text && previous.files.length === 0)) {
    return false
  }
  const question: UserMessage = {
    id: createId(),
    role: 'user',
    content: text,
    files: previous.files,
    createdAt: Date.now(),
  }
  const reply = createReply()
  updateSession(sessionId, (s) => ({
    ...appendBranch(s, path[index - 1]?.id ?? null, [question, reply]),
    updatedAt: Date.now(),
  }))
  persist(sessionId)
  void streamReply(sessionId, reply, { history: path.slice(0, index), question })
  return true
}

export const selectMessageVersion = (sessionId: string, messageId: string) => {
  if (get().importingHistory || deletingSessions.has(sessionId)) {
    return
  }
  if (getStreamController(sessionId) || sessionCompacting(sessionId)) {
    return
  }
  updateSession(sessionId, (session) => selectVersion(session, messageId))
  persist(sessionId)
}

/** 继续最后一条未完成的回答：保留原消息与模型设置，按当前联网开关续写。 */
export const continueReply = (sessionId: string, messageId: string) => {
  if (get().importingHistory || deletingSessions.has(sessionId)) {
    return
  }
  const session = getSession(sessionId)
  if (!session || getStreamController(sessionId) || sessionCompacting(sessionId)) {
    return
  }
  const path = getVisibleMessages(session)
  const question = path.at(-2)
  const previous = path.at(-1)
  if (
    question?.role !== 'user' ||
    previous?.role !== 'assistant' ||
    previous.id !== messageId ||
    !canContinueReply(previous)
  ) {
    return
  }
  const { thinking, search, apiMode } = useSettings.getState()
  const fresh = createReply()
  const changedRoute = (previous.requestPreferences?.apiMode ?? 'extended') !== apiMode ||
    previous.requestPreferences?.externalModel !== fresh.requestPreferences.externalModel
  const reply: AssistantMessage = {
    ...previous,
    // 未记录请求配置的回复，续写时使用默认模型和当前开关。
    model: previous.model ?? DEFAULT_MODEL,
    thinking: previous.thinking ?? thinking,
    requestPreferences: changedRoute ? fresh.requestPreferences : previous.requestPreferences,
    search,
    status: 'pending',
    stopReason: undefined,
    stopDetails: undefined,
    error: undefined,
  }
  updateReply(sessionId, reply)
  updateSession(sessionId, (s) => ({ ...s, updatedAt: Date.now() }))
  persist(sessionId)
  void streamReply(sessionId, reply, { history: path.slice(0, -2), question, prefix: previous })
}

/** 附件补传失败后重试：保留原回答位置，重新补传并请求 */
export const retryUpload = (sessionId: string, messageId: string) => {
  if (get().importingHistory || deletingSessions.has(sessionId)) {
    return
  }
  const session = getSession(sessionId)
  if (!session || getStreamController(sessionId) || sessionCompacting(sessionId)) {
    return
  }
  const path = getVisibleMessages(session)
  const index = path.findIndex((message) => message.id === messageId)
  const question = path[index - 1]
  const previous = path[index]
  if (
    question?.role !== 'user' ||
    previous?.role !== 'assistant' ||
    previous.error?.kind !== 'upload'
  ) {
    return
  }
  const reply: AssistantMessage = { ...previous, status: 'pending', error: undefined }
  updateReply(sessionId, reply)
  persist(sessionId)
  void streamReply(sessionId, reply, { history: path.slice(0, index - 1), question })
}

type Request = { history: Message[]; question: UserMessage; prefix?: AssistantMessage; restoreDraftOnLimit?: boolean }

/** 把补传得到的 serverId 写回会话里所有引用同一附件的消息（编辑、重新生成会共用附件） */
const saveServerIds = (sessionId: string, serverIds: Map<string, string>) => {
  if (serverIds.size === 0) {
    return
  }
  updateSession(sessionId, (session) => ({
    ...session,
    messages: session.messages.map((message) =>
      message.role === 'user' && message.files.some((file) => serverIds.has(file.id))
        ? {
            ...message,
            files: message.files.map((file) =>
              serverIds.has(file.id) ? { ...file, serverId: serverIds.get(file.id) ?? null } : file
            ),
          }
        : message
    ),
  }))
  persist(sessionId)
}

/**
 * 附件的服务端 id：已有直接用；正在上传的等待同一任务；否则读取本地原件补传。
 * 本地也没有原件（导入的文档附件只有元数据）时返回 null，该附件只展示、不进入请求。
 */
const ensureServerId = async (apiKey: string, file: FileAttachment): Promise<string | null> => {
  if (file.serverId) {
    return file.serverId
  }
  const task = useUploads.getState().tasks[file.id]
  if (task?.status === 'done') {
    return task.serverId
  }
  const blob = await db.loadFile(file.id)
  if (!blob) {
    return null
  }
  return uploadAttachment(apiKey, file.id, blob, file.name, file.isImage)
}

/** 用会话里的最新消息替换请求快照：重传前会重置附件的 serverId，快照必须跟着更新 */
const refreshRequest = (sessionId: string, request: Request): Request => {
  const session = getSession(sessionId)
  if (!session) {
    return request
  }
  const byId = new Map(session.messages.map((message) => [message.id, message]))
  const pick = <T extends Message>(message: T): T =>
    (byId.get(message.id) as T | undefined) ?? message
  return {
    history: request.history.map(pick),
    question: pick(request.question),
    prefix: request.prefix,
  }
}

/**
 * 发送前补齐附件的 serverId。
 * - 本轮提问的附件并行补齐，任一失败则整体失败，已成功的照常写回，重试时复用成功结果；
 * - 历史轮次（仅进入上下文的）中没有 serverId 的附件，多为导入的图片：从最新的消息往前逐张补传，
 *   失败静默跳过，该附件不进入本次请求，下次发送时再试。
 */
const prepareFiles = async (sessionId: string, request: Request, signal: AbortSignal) => {
  const epoch = historyEpoch
  // 服务端判定 file_id 失效时会清掉会话里的 serverId，先用最新消息替换请求快照，
  // 否则快照里仍是旧 id，补传会直接复用它。
  request = refreshRequest(sessionId, request)
  const apiKey = useSettings.getState().apiKey ?? ''
  const serverIds = new Map<string, string>()
  // 停止生成立即生效；上传本身不取消（输入框与其他消息可能共用同一任务），完成后照常写回 serverId
  const aborted = new Promise<never>((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true })
  })
  const uploads = Promise.allSettled(
    request.question.files.map(async (file) => {
      const serverId = await ensureServerId(apiKey, file)
      if (serverId) {
        serverIds.set(file.id, serverId)
      }
    })
  )
  void uploads.then(() => {
    if (epoch === historyEpoch) {
      saveServerIds(sessionId, serverIds)
    }
  })
  const results = await Promise.race([uploads, aborted])
  const failed = results.find((result) => result.status === 'rejected')
  if (failed) {
    throw failed.reason
  }

  const pending = new Map<string, FileAttachment>()
  // 已有检查点时，被摘要掉的历史不会再进入主请求或摘要请求，别为它们补传文件。
  const contextRounds = getCompactionContext(
    getContextRounds(request.history),
    getSession(sessionId)?.compaction
  ).rounds
  for (const [user] of contextRounds.toReversed()) {
    for (const file of user.files) {
      if (!file.serverId && !serverIds.has(file.id) && !pending.has(file.id)) {
        pending.set(file.id, file)
      }
    }
  }
  for (const file of pending.values()) {
    signal.throwIfAborted()
    try {
      const serverId = await Promise.race([ensureServerId(apiKey, file), aborted])
      if (serverId) {
        serverIds.set(file.id, serverId)
        saveServerIds(sessionId, new Map([[file.id, serverId]]))
      }
    } catch {
      signal.throwIfAborted()
    }
  }

  // 用补齐后的会话重新取历史与提问，保证请求里都是 serverId
  const session = getSession(sessionId)
  const byId = new Map(session?.messages.map((message) => [message.id, message]) ?? [])
  const resolve = <T extends Message>(message: T): T =>
    (byId.get(message.id) as T | undefined) ?? message
  return {
    history: request.history.map(resolve),
    question: resolve(request.question),
    prefix: request.prefix,
  }
}

/** 本次请求实际会用到的服务端 file_id */
const collectServerFileIds = (
  request: Request,
  compaction?: SessionCompaction
): Set<string> => {
  const ids = new Set<string>()
  const add = (files: FileAttachment[]) => {
    for (const file of files) {
      if (file.serverId) {
        ids.add(file.serverId)
      }
    }
  }
  add(request.question.files)
  for (const [user] of getCompactionContext(getContextRounds(request.history), compaction).rounds) {
    add(user.files)
  }
  return ids
}

/**
 * 服务端判定 file_id 失效时，清掉对应附件的 serverId 并丢弃旧的上传任务，
 * 下一次补齐会重新读取本地原件上传。报错里点名了 file_id 就只重置这些，
 * 没点名（如 invalid file_id）则重置本次请求用到的全部附件。
 */
/**
 * 服务端明确说「这张图不认」（只认 jpeg/png，历史里可能已经躺着 webp）：
 * 把可疑格式的图片 serverId 清掉再重试，让它们从上下文里退化成「只有文件名」，
 * 而不是让整个会话永远发不出去。
 */
const isUnsupportedImageError = (error: unknown): boolean =>
  error instanceof ApiError && getFileErrorCode(error) === 'unsupportedImage'

const reuploadInvalidatedFiles = (sessionId: string, request: Request, error: unknown): boolean => {
  const unsupportedImage = isUnsupportedImageError(error)
  if (!(error instanceof ApiError) || (!unsupportedImage && !getFileErrorCode(error))) {
    return false
  }
  const mentioned = unsupportedImage ? [] : extractFileIds(error.message)
  const session = getSession(sessionId)
  // 重试时原始快照里还是上一轮已被清掉的 serverId，先换成会话里的最新消息
  const targets =
    mentioned.length > 0
      ? new Set(mentioned)
      : collectServerFileIds(refreshRequest(sessionId, request), session?.compaction)
  if (targets.size === 0 || !session) {
    return false
  }
  const localIds: string[] = []
  const messages = session.messages.map((message) => {
    if (message.role !== 'user') {
      return message
    }
    let changed = false
    const files = message.files.map((file) => {
      if (!file.serverId || !targets.has(file.serverId)) {
        return file
      }
      // 只有格式可疑的图片才值得为「图片不支持」这条错误清 id；jpeg/png 留着
      if (unsupportedImage && !(file.isImage && isRiskyImageType(file.mimeType))) {
        return file
      }
      localIds.push(file.id)
      changed = true
      return { ...file, serverId: null }
    })
    return changed ? { ...message, files } : message
  })
  if (localIds.length === 0 && unsupportedImage) {
    // 没有格式可疑的图片（例如 MIME 缺失、判断不出来）：退一步把所有图片都摘掉，
    // 至少让这个会话能继续用。图片只丢上下文，本地原件还在，界面上照常显示。
    const all = session.messages.map((message) =>
      message.role === 'user'
        ? {
            ...message,
            files: message.files.map((file) => {
              if (!(file.isImage && file.serverId)) {
                return file
              }
              localIds.push(file.id)
              return { ...file, serverId: null }
            }),
          }
        : message
    )
    if (localIds.length === 0) {
      return false
    }
    updateSession(sessionId, (current) => ({ ...current, messages: all }))
    localIds.forEach(cancelUpload)
    persist(sessionId)
    return true
  }
  if (localIds.length === 0) {
    return false
  }
  updateSession(sessionId, (current) => ({ ...current, messages }))
  // 上传任务里可能还留着同一个失效的 serverId，清掉后 ensureServerId 才会重新上传
  localIds.forEach(cancelUpload)
  persist(sessionId)
  return true
}

/** 重传前的退避等待；停止生成时立即返回，由调用方按已停止收尾 */
const waitForRetry = (attempt: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    function onAbort() {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(
      () => {
        signal.removeEventListener('abort', onAbort)
        resolve()
      },
      FILE_RETRY_BASE_DELAY * 2 ** attempt
    )
    signal.addEventListener('abort', onAbort, { once: true })
  })

/**
 * 请求并消费流：先补齐附件的 serverId，再发请求；流式增量按动画帧刷新内存，完成、失败或停止后落盘。
 * 补传失败时回复记为 upload 错误，可重试。
 * 服务端判定 file_id 失效时重新补传后重发，退避重试且次数有上限，超过则按原始报错收尾。
 */
const streamReply = async (sessionId: string, initial: AssistantMessage, request: Request) => {
  const controller = new AbortController()
  const extended = initial.requestPreferences?.apiMode !== 'standard'
  const settings = useSettings.getState()
  const fullHistoryOnce = getSession(sessionId)?.sendFullHistoryOnce === true
  const autoCompaction = settings.autoCompactionEnabled && !fullHistoryOnce
  const connection = extended ? undefined : connectionFor(settings, 'chat')
  const apiKey = settings.apiKey ?? ''
  if (extended && !getSession(sessionId)?.title) {
    titleRequests.add(controller)
  }
  set((state) => ({ streaming: { ...state.streaming, [sessionId]: controller } }))
  let reply = initial
  let frame = 0
  const flush = () => {
    cancelAnimationFrame(frame)
    frame = 0
    updateReply(sessionId, reply)
  }
  streamFlushes.set(sessionId, flush)

  // 溢出恢复只试一次：DSH 的 maxOverflowRetries 默认 1，反复压缩没意义。
  const model = initial.model ?? DEFAULT_MODEL
  const preferences = initial.requestPreferences
  let window = resolveWindow(model, preferences?.window ?? settings.contextWindowOverride, connection)
  let outputCap = outputCapFor(window, connection)
  let loweredOutput = false
  const envelope = {
    model,
    apiMode: preferences?.apiMode,
    connection,
    system: preferences?.system ?? DEFAULT_SYSTEM_PROMPT,
    thinking: initial.thinking ?? false,
    search: initial.search ?? false,
    effort: preferences?.effort,
    safetyLevel: preferences?.safetyLevel ?? 'high' as const,
    policy: policyFor(window, outputCap),
  }
  let clientWeb = initial.clientWeb
  let compactedForOverflow = false
  try {
    for (let attempt = 0; ; attempt += 1) {
      /** 附件补齐前出错属于上传失败，请求还没有发出 */
      let preparing = true
      let receivedContent = false
      try {
        if (connection && request.question.files.length > 0) {
          preparing = false
          throw new ApiError('protocol', { key: 'customChatTextOnly' })
        }
        const prepared = connection ? request : await prepareFiles(sessionId, request, controller.signal)
        preparing = false
        // 附件就绪后获取本轮信息；续写沿用原回答快照，重新生成的快照独立保存。
        const latestReminder = prepared.prefix
          ? prepared.prefix.latestReminder
          : createLatestReminder(useSettings.getState())
        reply = { ...reply, latestReminder }
        updateReply(sessionId, reply)
        persist(sessionId)
        if (!extended && envelope.search && !clientWeb && !request.prefix) {
          clientWeb = await retrieveWeb(apiKey, prepared.question.content, controller.signal, { search: connectionFor(settings, 'search'), fetch: connectionFor(settings, 'fetch') })
          reply = { ...reply, clientWeb }
          updateReply(sessionId, reply)
        }
        let compaction = getSession(sessionId)?.compaction
        // 发送前的自动压缩（DSH 官方机制）：压力逼近窗口上限时，先把较早的历史摘要成一条
        // checkpoint，只保留近期逐字上下文。失败不阻塞发送——退回整段发。
        const outgoingQuestion = appendWebContext(prepared.question.content, envelope.search ? clientWeb : undefined)
        const evaluation = evaluateRequestContext(
          getContextRounds(prepared.history), compaction, envelope.policy, envelope, outgoingQuestion, latestReminder
        )
        logInfo('compaction', '自动压缩判定', evaluation)
        if (evaluation.triggered && !autoCompaction) {
          logInfo('compaction', '本轮跳过自动摘要', {
            fullHistoryOnce,
            sessionId,
            pressure: evaluation.pressure,
            threshold: evaluation.threshold,
          })
        }
        if (
          autoCompaction &&
          evaluation.triggered &&
          !compactedForOverflow &&
          !loweredOutput
        ) {
          const session = getSession(sessionId)
          if (session !== undefined) {
            set((state) => ({ compacting: { ...state.compacting, [sessionId]: true } }))
            try {
              const result = await compactSession(session, apiKey, controller.signal, {
                envelope,
              })
              compaction = {
                summary: result.summary,
                upToMessageId: result.upToMessageId,
                lastRoundId: result.lastRoundId,
                createdAt: Date.now(),
                savedTokens: result.savedTokens,
              }
              updateSession(sessionId, (current) => ({ ...current, compaction }))
              persist(sessionId)
            } catch (error) {
              // 摘要模型不可用或返回空：不压缩，照常发送。
              logError('compaction', '自动压缩未完成', {
                reason: controller.signal.aborted ? 'aborted' : error instanceof CompactionError ? error.reason : 'other',
                summary: errorSummary(error),
              })
              if (controller.signal.aborted) {
                throw error
              }
            } finally {
              set((state) => ({ compacting: { ...state.compacting, [sessionId]: false } }))
            }
          }
        }
        logInfo('chat', '发起请求', { provider: connection?.provider ?? 'deepseek', model: connection?.model ?? model, rounds: getContextRounds(prepared.history).length, compaction: compaction !== undefined })
        const messages = toRequestMessages(
          prepared.history,
          {
            ...prepared.question,
            content: outgoingQuestion,
          },
          prepared.prefix,
          initial.thinking ?? false,
          latestReminder,
          compaction,
          extended,
          extended && envelope.search
        )
        const body = {
            model,
            ...(outputCap ? { max_tokens: outputCap } : {}),
            system: envelope.system,
            messages,
            thinking: { type: initial.thinking ? 'enabled' : 'disabled' },
            ...(envelope.thinking && envelope.effort ? { output_config: { effort: envelope.effort } } : {}),
            ...(extended ? { safety_check: { level: envelope.safetyLevel } } : {}),
            ...(extended && envelope.search ? { tools: serverTools() } : {}),
            ...(titleRequests.has(controller) ? { title: { enabled: true } } : {}),
          } as const
        // 附件或检索失败不消耗机会。同一轮的重试仍使用上面的 autoCompaction 快照。
        if (fullHistoryOnce && !controller.signal.aborted && getSession(sessionId)?.sendFullHistoryOnce) {
          updateSession(sessionId, (current) => {
            const next = { ...current }
            delete next.sendFullHistoryOnce
            return next
          })
          // 流式响应可能持续数分钟。在等待回复时被系统回收也不能重复消费。
          persist(sessionId)
        }
        const events = connection
          ? streamCompatibleChat(connection, body, controller.signal)
          : streamMessage(apiKey, body, controller.signal)
        const blockIndexes = new Map<number, number>()
        for await (const event of events) {
          receivedContent ||= event.type === 'content_block_start'
          if (
            event.type === 'message_delta' &&
            (event.delta.stop_reason === 'end_turn' || event.delta.stop_reason === 'max_tokens') &&
            event.delta.title?.trim() &&
            titleRequests.has(controller) &&
            !controller.signal.aborted &&
            !get().importingHistory
          ) {
            const title = event.delta.title.trim()
            updateSession(sessionId, (session) => (session.title ? session : { ...session, title }))
            titleRequests.delete(controller)
          }
          reply = applyEvent(reply, event, Date.now(), blockIndexes)
          if (document.visibilityState === 'hidden') {
            flush()
          } else {
            frame ||= requestAnimationFrame(flush)
          }
        }
        // `pause_turn` 表示服务端主动暂停（通常还带着未完成的工具轮次）：
        // 不能当成正常结束，否则这条回答会被标成「已完成」、续写按钮也不再出现。
        reply = settleReply(
          reply,
          reply.stopReason === 'pause_turn' ? 'stopped' : 'done',
          Date.now()
        )
        break
      } catch (error) {
        if (controller.signal.aborted) {
          reply = settleReply(reply, 'stopped', Date.now())
          break
        }
        if (preparing) {
          // 只有真在补附件阶段才记这条；别的失败交给下面的「请求失败」
          logError('chat', 'preparing 阶段失败', {
            kind: error instanceof ApiError ? error.kind : 'unknown',
            status: error instanceof ApiError ? error.status : undefined,
            summary: errorSummary(error),
            files: request.question.files.length,
          })
          reply = settleReply(reply, 'error', Date.now(), {
            kind: 'upload',
            message: '',
            localMessage: classifyPreparingFailure(error, request.question.files.length),
            retryable: isRetryableApiError(error),
          })
          break
        }
        // 附件失效：重新补传后重发。收到过内容块（含丢弃的客户端工具）后不自动重发。
        if (
          attempt < FILE_RETRY_LIMIT &&
          !receivedContent &&
          reuploadInvalidatedFiles(sessionId, request, error)
        ) {
          await waitForRetry(attempt, controller.signal)
          if (controller.signal.aborted) {
            reply = settleReply(reply, 'stopped', Date.now())
            break
          }
          continue
        }
        // 上下文溢出：DSH 的做法是压缩后重试一次；仍失败就照常报错。
        const messageLimit = getSingleMessageLimit(error)
        if (messageLimit && request.restoreDraftOnLimit && request.question.files.length === 0 &&
          getDraft(sessionId).text === '' && getDraft(sessionId).attachments.length === 0) {
          setDraftText(sessionId, request.question.content)
        }
        const overflow = !messageLimit && isContextOverflowError(error)
        const measured = overflow && error instanceof ApiError &&
          (error.status === 400 || error.status === 413) ? readContextOverflow(error) : undefined
        if (measured && !receivedContent) {
          window = Math.min(window, measured.window)
          envelope.policy = policyFor(window, outputCap)
          const remaining = measured.window - measured.input - 256
          const completionIncludesReasoning = connection?.provider !== 'opencode' ||
            (connection.protocol ?? openCodeProtocol(connection.model)) !== 'messages'
          if (!loweredOutput && completionIncludesReasoning && outputCap === measured.output &&
            remaining >= 2048 && remaining < measured.output) {
            loweredOutput = true
            outputCap = remaining
            envelope.policy = policyFor(window, outputCap)
            logInfo('compaction', '按服务端余量降低输出上限后重试', {
              window: measured.window, input: measured.input, outputCap,
            })
            continue
          }
          logInfo('compaction', '服务端上下文用量', measured)
        }
        if (autoCompaction && overflow && !receivedContent && !compactedForOverflow) {
          const session = getSession(sessionId)
          if (session !== undefined) {
            compactedForOverflow = true
            set((state) => ({ compacting: { ...state.compacting, [sessionId]: true } }))
            try {
              const result = await compactSession(
                session,
                apiKey,
                controller.signal,
                {
                  urgent: true,
                  envelope,
                }
              )
              updateSession(sessionId, (current) => ({
                ...current,
                compaction: {
                  summary: result.summary,
                  upToMessageId: result.upToMessageId,
                  lastRoundId: result.lastRoundId,
                  createdAt: Date.now(),
                  savedTokens: result.savedTokens,
                },
              }))
              persist(sessionId)
              continue
            } catch (compactError) {
              // 压不下来：把原始溢出错误交给下面的分支上报，别用压缩错误覆盖它。
              logError('compaction', '溢出恢复压缩未完成', {
                reason: controller.signal.aborted ? 'aborted' : compactError instanceof CompactionError ? compactError.reason : 'other',
                summary: errorSummary(compactError),
              })
              if (controller.signal.aborted) {
                reply = settleReply(reply, 'stopped', Date.now())
                break
              }
            } finally {
              set((state) => ({ compacting: { ...state.compacting, [sessionId]: false } }))
            }
          }
        }
        if (error instanceof ApiError && error.kind === 'interrupted' && reply.stopReason) {
          // 已收到 message_delta 的结束原因，只是缺了结尾的 message_stop。
          // `pause_turn` 下这仍然是「暂停」而不是完成，续写按钮要能出现。
          reply = settleReply(
            reply,
            reply.stopReason === 'pause_turn' ? 'stopped' : 'done',
            Date.now()
          )
        } else if (error instanceof ApiError) {
          logError('chat', '请求失败', { kind: error.kind, status: error.status, summary: errorSummary(error) })
          reply = settleReply(reply, 'error', Date.now(), {
            kind: error.kind,
            message: error.message,
            status: error.status,
            // 图片格式不支持这类错误，给中文说明；其余沿用服务端原文
            localMessage:
              messageLimit
                ? { key: 'replySingleMessageLimit', params: messageLimit }
                : overflow
                ? { key: 'replyContextOverflow' }
                : getFileErrorCode(error) === 'unsupportedImage'
                ? { key: 'apiImageUnsupported' }
                : error.localMessage,
          })
        } else {
          reply = settleReply(reply, 'error', Date.now(), {
            kind: 'protocol',
            message: error instanceof Error ? error.message : String(error),
          })
        }
        break
      }
    }
  } finally {
    titleRequests.delete(controller)
    streamFlushes.delete(sessionId)
    cancelAnimationFrame(frame)
    updateReply(sessionId, reply)
    set((state) => ({
      streaming: Object.fromEntries(
        Object.entries(state.streaming).filter(([id]) => id !== sessionId)
      ),
    }))
    persist(sessionId)
  }
}
