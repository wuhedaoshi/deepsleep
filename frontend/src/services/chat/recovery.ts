import { errorSummary, logError, logInfo } from '../log.js'
import { cancelRolling, cancelRollingByName, notifyRecovery as notify } from './rolling.js'
export { RECOVERY_CHANGED } from './rolling.js'
import type { Session, Message } from './types.js'

type Bridge = {
  listRecovery(): string
  beginRecovery(id: string, slot: string, offset: number): string
  appendRecovery(chunk: string): boolean
  finishRecovery(): number
  abortRecovery(): void
  readRecovery(name: string, offset: number, length: number): string
  removeRecovery(name: string): boolean
  forgetRecovery(id: string): void
  clearRecovery(): void
  storageFreeBytes(): number
}
const native = () => (globalThis as { __deepsleepNative?: Partial<Bridge> }).__deepsleepNative
export const hasRecovery = () => typeof native()?.beginRecovery === 'function'
export const freeSpaceMB = () => {
  try {
    const bytes = native()?.storageFreeBytes?.()
    return typeof bytes === 'number' ? Math.floor(bytes / 1048576) : undefined
  } catch {
    return undefined
  }
}

// Slot 0 is the opt-in rolling copy. Emergency slots survive a restart even when
// the older IndexedDB session with the same ID is subsequently edited.
const emergencySlot = String(Date.now())
type Head = { session: Session; size: number; depth: number; name: string }
const heads = new Map<string, Head>()
const rescueNames = new Map<string, string>()

export const listRecovery = () => {
  try {
    return (native()?.listRecovery?.() ?? '').split('\n').flatMap((row) => {
      const match = /^([\w-]{43}\.(\d+)\.jsonl):(\d+):(\d+)$/.exec(row)
      return match ? [{ name: match[1], emergency: match[2] !== '0', bytes: Number(match[3]), time: Number(match[4]) }] : []
    }).sort((a, b) => Number(b.emergency) - Number(a.emergency) || b.time - a.time)
  } catch {
    return []
  }
}
export type RecoveryEntry = ReturnType<typeof listRecovery>[number]

export const saveEmergency = (session: Session): boolean => {
  const bridge = native()
  if (!bridge?.beginRecovery || !session.messages.length) {
    return false
  }
  const slot = emergencySlot
  const key = slot + ':' + session.id
  const last = heads.get(key)
  if (last?.session === session) {
    return true
  }
  const start = Date.now()
  try {
    // Periodically replace the log with one complete record. Never append
    // to a file that changed since our last confirmed commit.
    const prior = last && last.depth < 48 ? last : undefined
    let offset = prior?.size ?? 0
    let name = bridge.beginRecovery(session.id, slot, offset)
    if (!name && offset) {
      offset = 0
      name = bridge.beginRecovery(session.id, slot, 0)
    }
    if (!name) {
      throw new Error('RECOVERY_OPEN')
    }
    const { messages, ...meta } = session
    const changes: [number, Message][] = []
    for (let i = 0; i < messages.length; i++) {
      if (!offset || messages[i] !== prior?.session.messages[i]) {
        changes.push([i, messages[i]])
      }
    }
    const line = JSON.stringify({ meta, count: messages.length, changes })
    for (let at = 0; at < line.length;) {
      let end = Math.min(line.length, at + 131072)
      if (end < line.length && /[\uD800-\uDBFF]/.test(line[end - 1])) {
        end--
      }
      if (!bridge.appendRecovery?.(line.slice(at, end))) {
        throw new Error('RECOVERY_WRITE')
      }
      at = end
    }
    const size = bridge.finishRecovery?.()
    if (!size || size <= offset) {
      throw new Error('RECOVERY_SYNC')
    }
    heads.delete(key)
    heads.set(key, { session, size, name, depth: offset && prior ? prior.depth + 1 : 1 })
    const oldest = heads.keys().next().value
    if (heads.size > 2 && oldest !== undefined) {
      heads.delete(oldest)
    }
    rescueNames.set(session.id, name)
    logInfo('storage', '紧急副本已提交', { changed: changes.length, bytes: size - offset, elapsedMs: Date.now() - start })
    notify()
    return true
  } catch (error) {
    try { bridge.abortRecovery?.() } catch { /* WebView detached */ }
    heads.delete(key)
    logError('storage', '紧急副本保存失败', { reason: errorSummary(error), freeMB: freeSpaceMB() })
    return false
  }
}

const assertUnchanged = (entry: RecoveryEntry) => {
  const current = listRecovery().find((item) => item.name === entry.name)
  if (!current || current.time !== entry.time || current.bytes !== entry.bytes) {
    throw new Error('RECOVERY_CHANGED')
  }
}

export const readRecovery = async (entry: RecoveryEntry): Promise<Session> => {
  const bridge = native()
  assertUnchanged(entry)
  const yieldForPaint = () => new Promise<void>((resolve) => setTimeout(resolve, 0))
  await yieldForPaint()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const parts: string[] = []
  let meta: Omit<Session, 'messages'> | undefined
  const messages: Message[] = []
  const chunk = 65536
  let slice = performance.now()
  for (let at = 0; at < entry.bytes; at += chunk) {
    const size = Math.min(chunk, entry.bytes - at)
    const raw = atob(bridge?.readRecovery?.(entry.name, at, size) ?? '')
    if (raw.length !== size) {
      throw new Error('RECOVERY_READ')
    }
    const bytes = new Uint8Array(size)
    for (let i = 0; i < size; i++) {
      bytes[i] = raw.charCodeAt(i)
    }
    const text = decoder.decode(bytes, { stream: true })
    let from = 0
    for (let end = text.indexOf('\n'); end >= 0; end = text.indexOf('\n', from)) {
      parts.push(text.slice(from, end))
      from = end + 1
      const record = JSON.parse(parts.join(''))
      parts.length = 0
      if (!record.meta?.id || (meta && record.meta.id !== meta.id) ||
          !Array.isArray(record.changes) || !Number.isSafeInteger(record.count) || record.count <= 0 ||
          record.count > messages.length + record.changes.length) {
        throw new Error('RECOVERY_INVALID')
      }
      meta = record.meta
      messages.length = record.count
      for (const [index, message] of record.changes) {
        if (!Number.isInteger(index) || index < 0 || index >= record.count || !message?.id ||
            !(message.role === 'user' ? Array.isArray(message.files) :
              message.role === 'assistant' && Array.isArray(message.blocks))) {
          throw new Error('RECOVERY_INVALID')
        }
        messages[index] = message
      }
    }
    parts.push(text.slice(from))
    if (performance.now() - slice >= 4) {
      await yieldForPaint()
      slice = performance.now()
    }
  }
  assertUnchanged(entry)
  // Never interpret a partial last line left by process death as a committed edit.
  if (!meta || messages.findIndex((item) => !item) >= 0) {
    throw new Error('RECOVERY_INCOMPLETE')
  }
  return { ...meta, messages }
}

export const removeRecovery = (name: string) => {
  if (!native()?.removeRecovery?.(name)) {
    return false
  }
  if (name.endsWith('.0.jsonl')) {
    cancelRollingByName(name)
  }
  for (const [key, head] of heads) {
    if (head.name === name) {
      heads.delete(key)
    }
  }
  notify()
  return true
}

export const releaseEmergency = (id: string) => {
  const name = rescueNames.get(id)
  if (name && removeRecovery(name)) {
    rescueNames.delete(id)
  }
}

export const forgetRecovery = (id?: string) => {
  try {
    cancelRolling(id)
    if (id === undefined) {
      heads.clear()
      rescueNames.clear()
      native()?.clearRecovery?.()
    } else {
      heads.delete(emergencySlot + ':' + id)
      rescueNames.delete(id)
      native()?.forgetRecovery?.(id)
    }
    notify()
  } catch (error) {
    logError('storage', '清理原生副本失败', errorSummary(error))
  }
}
