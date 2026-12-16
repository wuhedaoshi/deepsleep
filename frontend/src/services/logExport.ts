/**
 * 导出运行日志成文本文件。
 *
 * 手机上复用「导出历史」那条原生保存链路（SAF 选位置 → 分块写盘），
 * 只是这里写的是一段文本而不是 ZIP；桌面浏览器退回 Blob 下载。
 */
import { canSaveToDisk, saveArchive } from './chat/history/archiveSink.js'
import { describeEnvironment, formatLog, getLogEntries, logInfo, redact } from './log.js'
import { isBackupErrorKey } from './chat/history/errors.js'

const fileName = () => {
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')
  return `deepsleep-log-${stamp}.txt`
}

/** 环境摘要放在文件头：排查时第一眼要的机型、WebView 版本、视口 */
const header = () =>
  [
    '# Deepsleep 运行日志',
    '# 只记录事件与计数，不含对话内容与 API Key',
    ...Object.entries(describeEnvironment()).map(([key, value]) => `# ${key}: ${String(value)}`),
    '',
  ].join('\n')

const storageEvents = new Set([
  '启动存储诊断', '数据库初始化或升级', '数据库连接已打开', '摘要与会话正文均为空', '已核对会话索引',
  '数据库连接被异常终止，下次访问将重新打开', '创建保存事务时连接失效，已释放旧连接',
  '本地历史完整性检查异常', '删除前会话数量异常，已保留恢复副本', '无法更新原生存储水位',
  '会话保存失败', '会话保存将重试', '会话保存完成', '存储操作失败', '历史暂存已提交',
  '会话消息行不完整', '消息行数量异常，使用内存中的会话完整重写',
  '历史导出完成',
  '紧急副本已提交', '紧急副本保存失败', '增量副本保存失败', '增量副本耗时较长',
  '原生会话副本保存失败', '自动备份已提交', '开始清空历史', '清空历史完成',
])
const fields = new Set([
  'attempt', 'retries', 'elapsedMs', 'maxSliceMs', 'changed', 'bytes', 'freeMB', 'full', 'stage',
  'messageCount', 'fileCount', 'messages', 'sessionCount', 'sessions', 'count', 'previousCount',
  'oldVersion', 'newVersion', 'dbVersion', 'version', 'changedPort', 'unexpectedEmpty', 'persisted',
  'usage', 'quota', 'rescueCount', 'missing', 'rebuilt', 'added', 'files', 'previous',
  'expected', 'received', 'incomplete',
])
const failureKind = (input: unknown) => {
  if (typeof input !== 'string') {
    return undefined
  }
  const [kind, key] = input.split(':')
  if (kind === 'BackupError' && isBackupErrorKey(key)) {
    return kind + ':' + key
  }
  return /^(?:Abort|InvalidState|QuotaExceeded|Unknown|Constraint|Data|DataClone|Version|NotFound|TransactionInactive|ReadOnly|Timeout|Security|Type|Range|Backup)?Error$/.test(kind)
    ? kind : undefined
}

// 旧版本的前端可能记录文件名、路径和异常原文。只重建已知诊断字段，绝不转抄原始详情。
const previousDiagnostic = (line: string, current: Set<string>): string | undefined => {
  const match = /^([\dT:.Z-]+ #\d+) (INFO|WARN|ERROR) \[(storage|import)\] (.+)$/.exec(line)
  if (!match || current.has(match[1])) {
    return undefined
  }
  const [, id, level, scope, message] = match
  const prefix = id + ' ' + level + ' [' + scope + '] '
  const [event, data] = message.split(' | ', 2)
  if (scope === 'import') {
    if (/^(?:开始导入 \d+\.\d MB，附件=(?:true|false)|归档已打开：会话=\d+，附件=\d+|导入完成：会话=\d+ 跳过=\d+ 附件=\d+)$/.test(event)) {
      return prefix + event
    }
    return event === '导入失败' ? prefix + event + ' | ' + (failureKind(data) ?? 'unknown') : undefined
  }
  if (!storageEvents.has(event)) {
    return undefined
  }
  const details: Record<string, number | boolean | string> = {}
  if (data) {
    try {
      const value = JSON.parse(data)
      for (const [key, item] of Object.entries(value)) {
        if (fields.has(key) && (typeof item === 'boolean' || typeof item === 'number')) {
          details[key] = item
        }
      }
      const reason = failureKind(value.reason)
      if (reason) {
        details.reason = reason
      }
    } catch {
      // 损坏或非结构化的行只保留事件名。
    }
  }
  return prefix + event + (Object.keys(details).length ? ' | ' + JSON.stringify(details) : '')
}

/** 原生生命周期和内存缓冲以外的存储事件。 */
const nativeTail = (): string => {
  const bridge = (window as { __deepsleepNative?: { readLogTail?: (n: number) => string } })
    .__deepsleepNative
  try {
    const text = bridge?.readLogTail?.(196_608) ?? ''
    if (typeof text !== 'string') {
      return ''
    }
    const current = new Set(getLogEntries().map((item) =>
      new Date(item.at).toISOString() + ' #' + String(item.seq).padStart(4, '0')))
    return text.split(/\r?\n/)
      .map((line) => /^(?:[\dT:.Z-]+ (?:INFO |WARN |ERROR )?\[(?:native|blank|chooser|snap)\]|\[snap\])/.test(line)
        ? redact(line) : previousDiagnostic(line, current))
      .filter(Boolean)
      .join('\n')
  } catch {
    return ''
  }
}

/** 导出日志，返回落点（原生）或空串（浏览器下载） */
export const exportLog = async (): Promise<string> => {
  const tail = nativeTail()
  const text = [
    header(),
    formatLog(),
    '',
    '## 原生日志及之前的存储诊断',
    tail === '' ? '(无)' : tail,
    '',
  ].join('\n')
  logInfo('log', '开始导出日志', { entries: getLogEntries().length })
  if (canSaveToDisk()) {
    const bytes = new TextEncoder().encode(text)
    const path = await saveArchive(fileName(), async (sink) => {
      await sink(bytes)
    })
    if (!path) {
      throw new Error('LOG_EXPORT_UNAVAILABLE')
    }
    return path
  }
  const url = URL.createObjectURL(new Blob([text], { type: 'text/plain' }))
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = fileName()
  anchor.click()
  setTimeout(() => URL.revokeObjectURL(url), 10_000)
  return ''
}
