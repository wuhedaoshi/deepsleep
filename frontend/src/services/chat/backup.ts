import { exportProviderSnapshot, restoreProviderSnapshot, setAutoBackupEnabled, useSettings } from '../settings.js'
import { hasPrivateBackups, latestPrivateBackup, openPrivateBackup, savePrivateBackup } from './privateBackup.js'
import { ZipArchive, type ZipSource } from './history/zip.js'
import { formatDate } from '../../utils/format.js'
import { createId } from '../../utils/id.js'
import { errorSummary, logError, logInfo } from '../log.js'
import * as db from './db.js'
import { forgetRecovery, readRecovery, type RecoveryEntry } from './recovery.js'
import { inspectStorage } from './storageWatermark.js'
import { BackupError } from './history/errors.js'
import type { ImportOptions, ImportProgress, ImportResult } from './history/importArchive.js'
import { withHistoryReplacement, useChatStore } from './store.js'
import { translate } from '../../i18n/index.js'
import type { Message, Session } from './types.js'

export { BackupError } from './history/errors.js'
export type { ImportOptions, ImportProgress, ImportResult } from './history/importArchive.js'

// 导入、导出与全部删除串行处理，避免读取归档时数据被清空或两个替换事务交错。
let backupQueue: Promise<unknown> = Promise.resolve()

const enqueueBackup = <T>(run: () => Promise<T>): Promise<T> => {
  const task = backupQueue.then(run)
  backupQueue = task.catch(() => {})
  return task
}

const backupFileName = (date: Date) => `deepseek_data-${formatDate(date)}.zip`

/** 超过这个体积的归档默认只导正文：附件（图片）通常占四分之三，全导在手机上很容易被打断。 */
export const ATTACHMENT_SIZE_LIMIT_MB = 128

/** 导出结果：手机上直接落盘给 `path`，桌面上退回 `blob` 由调用方触发下载。 */
export type ExportOutcome = {
  name: string
  incomplete?: number
  missing?: number
  path?: string
  blob?: Blob
}

const exportZip = async (
  name: string,
  source: import('./history/exportArchive.js').ExportSource
): Promise<ExportOutcome> => {
  const { canSaveToDisk, saveArchive } = await import('./history/archiveSink.js')
  const { exportArchive, exportArchiveTo } = await import('./history/exportArchive.js')
  if (canSaveToDisk()) {
    return { name, path: await saveArchive(name, (sink) => exportArchiveTo(source, sink)) }
  }
  return { name, blob: await exportArchive(source) }
}

export const exportProviderBackup = (): Promise<ExportOutcome> =>
  enqueueBackup(() => exportZip('deepsleep-providers-' + formatDate(new Date()) + '.zip', {
    sessions: (async function* () {})(),
    file: async () => undefined,
    providerSnapshot: exportProviderSnapshot(),
  }))

export const importProviderBackup = (source: ZipSource): Promise<void> =>
  enqueueBackup(async () => {
    const { readProviderSnapshot } = await import('./history/archive.js')
    const snapshot = await readProviderSnapshot(await ZipArchive.open(source))
    if (!restoreProviderSnapshot(snapshot)) {
      throw new BackupError('backupIncomplete')
    }
  })

// 保留原始记录的同时导出可再次导入的副本。断开的提问另起分支，
// 无对应提问的回答用明确的缺失标记，不能把它拼到不相关的上一轮。
const recoveredExport = (original: Session) => {
  const messages: Message[] = []
  const byId = new Map(original.messages.map((m) => [m.id, m]))
  for (const message of original.messages) {
    const parent = message.parentId == null ? undefined : byId.get(message.parentId)
    let parentId = parent && parent.role !== message.role ? parent.id : null
    if (!parentId && message.role === 'assistant') {
      parentId = createId()
      messages.push({
        id: parentId, role: 'user', parentId: null, selectedChildId: message.id,
        createdAt: message.createdAt, content: translate('historyMissingQuestion'), files: [],
      })
    }
    const child = message.selectedChildId ? byId.get(message.selectedChildId) : undefined
    messages.push({ ...message, parentId, selectedChildId: child?.parentId === message.id ? child.id : undefined })
  }
  return {
    ...original, id: createId(), title: translate('historyPartialTitle', { title: original.title }),
    rootMessageId: messages.find((m) => m.parentId === null)?.id ?? null,
    messages, rescueOriginal: original,
  }
}

/**
 * 导出为官方格式（v3）的 ZIP。
 *
 * 手机（APK）里必须直接写盘：WebView 没有 DownloadListener，`a.click()` 下载 blob 什么都不会发生
 * ——这就是 1.2.7 之前「点了导出没反应」的原因。落盘走 `archiveSink` 的原生桥（SAF 选位置），
 * 桌面浏览器没有桥，退回 Blob 下载。
 */
export const exportHistory = (): Promise<ExportOutcome> =>
  enqueueBackup(async () => {
    // 列表和已加载内容保留导出开始时的快照；未打开的会话逐条读取，不填满详情缓存。
    const { sessions, sessionCache, storageWarning } = useChatStore.getState()
    const listed = new Set(sessions.map((item) => item.id))
    const detached = storageWarning
      ? (await db.loadSessionIndex()).missingIds.filter((id) => !listed.has(id)).length
      : 0
    let incomplete = 0
    let missing = 0
    async function* readSessions() {
      for (const summary of sessions) {
        let damaged = false
        const session = Object.hasOwn(sessionCache, summary.id)
          ? sessionCache[summary.id]
          : await db.loadSession(summary.id, () => { damaged = true })
        if (damaged || !session) {
          useChatStore.setState({ storageWarning: true })
          if (session?.messages.length) {
            incomplete++
            yield recoveredExport({ ...session, ...summary })
          } else {
            missing++
          }
          continue
        }
        // 详情读取期间可能重命名，归档标题与开始时的列表保持一致。
        yield { ...session, ...summary }
      }
      if (missing && missing === sessions.length) {
        throw new BackupError('backupIncomplete')
      }
    }
    const source = {
      sessions: readSessions(),
      providerSnapshot: exportProviderSnapshot(),
      file: (id: string) => db.loadFile(id),
    }
    const name = backupFileName(new Date())
    logInfo('storage', '开始导出历史', { sessionCount: sessions.length })
    const result = await exportZip(name, source)
    logInfo('storage', '历史导出完成', {
      sessionCount: sessions.length - missing, incomplete, missing: missing + detached, bytes: result.blob?.size,
    })
    return { ...result, incomplete, missing: missing + detached }
  }).catch((error: unknown) => {
    db.reportStorageError('export history')(error)
    throw error
  })

/** 不经过故障数据库，直接导出尚在内存里的会话或指定的原生副本。 */
export const exportRescue = async (entry?: RecoveryEntry) => {
  const state = useChatStore.getState()
  const sessions = entry ? [await readRecovery(entry)] : Object.keys(state.sessionSaveErrors)
    .filter((id) => state.sessionSaveErrors[id] && Object.hasOwn(state.sessionCache, id))
    .map((id) => state.sessionCache[id])
  if (!sessions.length) {
    throw new Error('NO_PENDING_SESSIONS')
  }
  const outcome = await exportZip('deepsleep-rescue-' + Date.now() + '.zip', {
    sessions: (async function* () {
      for (const session of sessions) {
        yield { ...session, id: createId() }
      }
    })(),
    localSnapshot: true,
    file: async () => undefined,
  })
  if (outcome.blob) {
    const url = URL.createObjectURL(outcome.blob)
    const link = document.createElement('a')
    link.href = url
    link.download = outcome.name
    link.click()
    setTimeout(() => URL.revokeObjectURL(url), 10_000)
  } else if (!outcome.path) {
    throw new Error('RESCUE_SAVE_FAILED')
  }
}

/** 确认后分批暂存，归档完整处理后再原子替换或补入旧历史。 */
export const importHistory = (
  file: ZipSource,
  options: ImportOptions & { restoreProviders?: boolean; merge?: boolean },
  onProgress?: (progress: ImportProgress) => void
): Promise<ImportResult> =>
  withHistoryReplacement((commit) => enqueueBackup(async () => {
    const { openHistoryArchive } = await import('./history/archive.js')
    const { importArchive } = await import('./history/importArchive.js')
    // 时间线：先记「开始导入」与文件大小，再记结果；失败时带上错误摘要。
    // 这三条就能还原绝大多数「导入到一半白屏/失败」的现场。
    logInfo('import', `开始导入 ${(file.size / 1024 / 1024).toFixed(1)} MB，附件=${options.includeAttachments}`)
    try {
      const archive = await openHistoryArchive(file)
      if (options.localSnapshot === true) {
        // 私有快照必须完整：校验不过时连替换流程都不进入，旧库保持原样。
        await archive.validateLocalSnapshot()
      }
      logInfo('import', `归档已打开：会话=${archive.refs.length}，附件=${archive.summary.attachments}`)
      const missing = archive.missingSessions
      if (!options.merge && (missing || archive.invalidIndex)) {
        throw new BackupError('backupUnsafeReplacement')
      }
      if (!options.merge && options.includeAttachments && archive.localAttachmentMapInvalid) {
        throw new BackupError('backupCorruptFiles')
      }
      const { result, added, files } = await commit(async () => {
        const imported = await importArchive(archive, options, onProgress)
        if (imported.imported === 0) {
          throw new BackupError('backupIncomplete')
        }
        // 合并允许救回可读的会话。覆盖时遇到已知缺损，丢弃暂存并保留旧库。
        if (!options.merge && imported.skipped) {
          throw new BackupError('backupUnsafeReplacement')
        }
        if (!options.merge && imported.corruptFiles) {
          throw new BackupError('backupCorruptFiles')
        }
        imported.skipped += missing
        return imported
      }, options.merge ? 'merge' : 'replace')
      if (options.merge) {
        result.skipped += Math.max(0, result.imported - added)
        result.imported = added
        result.files = files
      }
      if (options.restoreProviders) {
        try {
          restoreProviderSnapshot(await archive.providerSnapshot(), {
            preserveExplicitDefaults: true,
          })
        } catch (error) {
          logError('import', '供应商配置恢复失败', errorSummary(error))
        }
      }
      logInfo(
        'import',
        `导入完成：会话=${result.imported} 跳过=${result.skipped} 附件=${result.files} 损坏附件=${result.corruptFiles}`
      )
      return result
    } catch (error) {
      logError('import', '导入失败', errorSummary(error))
      throw error
    }
  }))

/** 确认删除后调用：以空历史原子替换全部本地会话与附件，保留 API Key 和其他设置。 */
export const clearHistory = (): Promise<void> =>
  withHistoryReplacement((commit) => enqueueBackup(async () => {
    const previous = useChatStore.getState().sessions.length
    logInfo('storage', '开始清空历史', { sessionCount: previous, source: 'settings' })
    try {
      await commit(async () => {}, 'reset')
      forgetRecovery()
      logInfo('storage', '清空历史完成', { previous, sessionCount: 0 })
    } catch (error) {
      db.reportStorageError('clear history')(error)
      throw error
    }
  }))

let automaticBackup: AbortController | undefined
let nextBackupCheck = 0
const DAY_MS = 86_400_000

/** Only committed history enters the private snapshot. */
export const scheduleAutoBackup = () => {
  if (!hasPrivateBackups() || !useSettings.getState().autoBackupEnabled ||
      automaticBackup || useChatStore.getState().storageWarning ||
      useChatStore.getState().importingHistory || Date.now() < nextBackupCheck) {
    return
  }
  const controller = new AbortController()
  const { signal } = controller
  automaticBackup = controller
  const unsubscribe = useChatStore.subscribe((state) => {
    if (state.storageWarning || state.importingHistory || Object.keys(state.sessionSaveErrors).length) {
      controller.abort()
    }
  })
  void enqueueBackup(async () => {
    if (signal.aborted) {
      return
    }
    const last = latestPrivateBackup()
    if (last && Date.now() - last.timestamp < DAY_MS) {
      nextBackupCheck = last.timestamp + DAY_MS
      return
    }
    const state = useChatStore.getState()
    if (state.storageWarning || Object.keys(state.streaming).length > 0 ||
        Object.keys(state.sessionSaveErrors).length > 0) {
      return
    }
    nextBackupCheck = Date.now() + 60_000
    const { summaries, missing } = await db.loadSessionIndex()
    if (missing || inspectStorage(summaries.length) || useChatStore.getState().storageWarning) {
      useChatStore.setState({ storageWarning: true })
      return
    }
    if (signal.aborted || !summaries.length) {
      return
    }
    async function* sessions() {
      for (const info of summaries) {
        const session = await db.loadSession(info.id)
        if (!session) {
          if (inspectStorage(await db.countSavedSessions())) {
            useChatStore.setState({ storageWarning: true })
          }
          throw new Error('PRIVATE_BACKUP_SESSION_CHANGED')
        }
        yield session
      }
    }
    const { exportArchiveTo } = await import('./history/exportArchive.js')
    await savePrivateBackup(async (sink) => {
      await exportArchiveTo({ sessions: sessions(), file: db.loadFile, localSnapshot: true, providerSnapshot: exportProviderSnapshot() }, sink)
      // 检查导出期间的清库和删除，完整性异常时不能将临时包轮换为正式备份。
      const current = await db.loadSessionIndex()
      if (current.missing || inspectStorage(current.summaries.length)) {
        useChatStore.setState({ storageWarning: true })
      }
      const ids = new Set(current.summaries.map((item) => item.id))
      if (summaries.some((item) => !ids.has(item.id))) {
        controller.abort()
      }
    }, signal)
    nextBackupCheck = Date.now() + DAY_MS
    logInfo('storage', '自动备份已提交', { count: summaries.length })
  }).catch((error: unknown) => {
    if (error instanceof db.IncompleteSessionError) {
      useChatStore.setState({ storageWarning: true })
    }
    if (!signal.aborted) {
      db.reportStorageError('automatic backup')(error)
    }
  }).finally(() => {
    unsubscribe()
    automaticBackup = undefined
    if (signal.aborted && !useChatStore.getState().storageWarning) {
      scheduleAutoBackup()
    }
  })
}

export const setAutomaticBackups = (enabled: boolean) => {
  setAutoBackupEnabled(enabled)
  if (enabled) {
    nextBackupCheck = 0
    scheduleAutoBackup()
  } else {
    automaticBackup?.abort()
  }
}

export const restorePrivateBackup = async (name?: string, restoreProviders = false, merge = false): Promise<ImportResult> => {
  const source = openPrivateBackup(name)
  if (!source) {
    throw new Error('PRIVATE_BACKUP_MISSING')
  }
  return importHistory(source, { includeAttachments: true, localSnapshot: true, restoreProviders, merge })
}
