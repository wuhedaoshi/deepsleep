import { errorSummary, logError, logInfo } from '../log.js'
import type { SavedChanges } from './db.js'
import type { Session } from './types.js'

type RollingBridge = {
  rollingName(id: string): string
  beginRolling(id: string, offset: number): string
  pushRolling(chunk: string): number
  rollingResult(): number
  cancelRolling(): void
}
const native = () => (globalThis as { __deepsleepNative?: RollingBridge }).__deepsleepNative
export const RECOVERY_CHANGED = 'deepsleep-recovery-changed'
export const notifyRecovery = () => globalThis.dispatchEvent?.(new Event(RECOVERY_CHANGED))

type Head = { size: number; baseline: number; patches: number }
type Cursor = {
  name?: string
  revision: string
  head?: Head
  // Undefined means a full copy is needed. Retain only positions between commits.
  dirty?: Set<number>
  pending?: Session
}
const cursors = new Map<string, Cursor>()
let active: Cursor | undefined
let timer: ReturnType<typeof setTimeout> | undefined
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
const CHUNK = 24576
const SLICE_MS = 3

/** Observe intermediate stream commits too, without writing until the reply settles. */
export function queueRolling(session: Session, changes: SavedChanges, ready: boolean) {
  if (!native()?.beginRolling || !session.messages.length) {
    return
  }
  const id = session.id
  const cursor = cursors.get(id) ?? { revision: '' }
  if (cursor.revision !== changes.previousRevision || !changes.positions) {
    cursor.dirty = undefined
  } else if (cursor.dirty) {
    for (const index of changes.positions) {
      cursor.dirty.add(index)
    }
  }
  cursor.revision = changes.revision
  cursor.pending = ready ? session : undefined
  cursors.delete(id)
  cursors.set(id, cursor)
  if (cursors.size > 16) {
    for (const [key, old] of cursors) {
      if (!old.pending && old !== active) {
        cursors.delete(key)
        break
      }
    }
  }
  if (ready && !active && !timer) {
    // Fixed window from the first save, so continuous edits cannot starve the copy.
    timer = setTimeout(drain, 180)
  }
}

export function cancelRollingByName(name: string) {
  for (const [id, cursor] of cursors) {
    if ((cursor.name ?? native()?.rollingName(id)) === name) {
      cancelRolling(id)
      return
    }
  }
}

export function cancelRolling(id?: string) {
  if (active && (id === undefined || cursors.get(id) === active)) {
    try { native()?.cancelRolling?.() } catch { /* WebView detached */ }
  }
  if (id === undefined) {
    cursors.clear()
    clearTimeout(timer)
    timer = undefined
  } else {
    cursors.delete(id)
  }
}

function drain() {
  timer = undefined
  for (const cursor of cursors.values()) {
    if (!cursor.pending) {
      continue
    }
    const session = cursor.pending
    const { head, dirty } = cursor
    // Bound replay work and disk amplification, but don't rewrite a 4 MB chat
    // after a handful of title or pin changes.
    const compact = head && (head.patches >= 512 ||
      head.size - head.baseline >= Math.max(65536, head.baseline / 2))
    cursor.pending = undefined
    cursor.dirty = new Set()
    active = cursor
    void write(cursor, session, compact ? undefined : dirty).finally(() => {
      active = undefined
      if ([...cursors.values()].some((item) => item.pending)) {
        timer = setTimeout(drain, 16)
      }
    })
    return
  }
}

// Preserve the newline-committed JSONL format. Serialize one message at a time,
// yield between slices and avoid a second multi-megabyte string in the WebView.
async function write(cursor: Cursor, session: Session, positions?: Set<number>): Promise<void> {
  const bridge = native()
  if (!bridge?.beginRolling) {
    cursor.dirty = undefined
    return
  }
  const { messages, ...meta } = session
  const valid = () => cursors.get(session.id) === cursor
  const start = performance.now()
  let slice = start
  let longest = 0
  const measure = () => { longest = Math.max(longest, performance.now() - slice) }
  const pause = async (ms: number) => {
    measure()
    await delay(ms)
    slice = performance.now()
    if (!valid() || slice - start > 60000) {
      throw new Error('ROLLING_INTERRUPTED')
    }
  }
  const push = async (text: string) => {
    let result = bridge.pushRolling(text)
    while (result === 0) {
      await pause(8)
      result = bridge.pushRolling(text)
    }
    if (result < 0) {
      throw new Error(result === -2 ? 'ROLLING_STALE' : 'ROLLING_WRITE')
    }
    if (performance.now() - slice >= SLICE_MS) {
      await pause(0)
    }
  }
  const head = cursor.head
  const offset = positions && head ? head.size : 0
  try {
    cursor.name = bridge.beginRolling(session.id, offset)
    if (!cursor.name) {
      throw new Error('ROLLING_OPEN')
    }
    let buffer = '{"meta":' + JSON.stringify(meta) + ',"count":' + messages.length + ',"changes":['
    let changed = 0
    for (const index of offset && positions ? positions : messages.keys()) {
      if (index >= messages.length) {
        continue
      }
      buffer += (changed++ ? ',' : '') + JSON.stringify([index, messages[index]])
      while (buffer.length >= CHUNK) {
        const end = /[\uD800-\uDBFF]/.test(buffer[CHUNK - 1]) ? CHUNK - 1 : CHUNK
        await push(buffer.slice(0, end))
        buffer = buffer.slice(end)
      }
      if (changed % 16 === 0 && performance.now() - slice >= SLICE_MS) {
        await pause(0)
      }
    }
    await push(buffer + ']}')
    await push('')
    let size = 0
    do {
      await pause(12)
      size = bridge.rollingResult()
    } while (size === 0)
    if (size <= offset) {
      throw new Error(size === -2 ? 'ROLLING_STALE' : 'ROLLING_SYNC')
    }
    cursor.head = offset && head
      ? { ...head, size, patches: head.patches + 1 }
      : { size, baseline: size, patches: 0 }
    measure()
    const elapsedMs = Math.round(performance.now() - start)
    const maxSliceMs = Math.ceil(longest)
    logInfo('storage', maxSliceMs > 16 || elapsedMs > 500 ? '增量副本耗时较长' : '增量副本已提交',
      { full: !offset, changed, bytes: size - offset, elapsedMs, maxSliceMs })
    notifyRecovery()
  } catch (error) {
    if (!valid()) {
      return
    }
    try { bridge.cancelRolling() } catch { /* WebView detached */ }
    cursor.head = undefined
    cursor.dirty = undefined
    if (offset && error instanceof Error && error.message === 'ROLLING_STALE' && !cursor.pending) {
      return write(cursor, session)
    }
    logError('storage', '增量副本保存失败', { reason: errorSummary(error), full: !offset })
  }
}
