import type { AssistantMessage, Message, Session } from './types.js'

// 生成中的回复不进入已完成的上下文。仅在替换其正文且问题、分支和联网资料
// 均未变化时，复用同一份索引输入。实际显示、持久化和请求始终读取最新消息。
const streamBases = new WeakMap<Session, Session>()
export const getStreamBase = (session: Session) => streamBases.get(session) ?? session

export const replaceReply = (session: Session, reply: AssistantMessage): Session => {
  const messages = session.messages
  for (let i = messages.length - 1; i >= 0; i--) {
    const current = messages[i]
    if (current.id !== reply.id || current.role !== 'assistant') {
      continue
    }
    const next = { ...session, messages: messages.slice() }
    next.messages[i] = {
      ...reply,
      parentId: current.parentId,
      selectedChildId: current.selectedChildId,
    }
    if (
      (current.status === 'pending' || current.status === 'streaming') &&
      (reply.status === 'pending' || reply.status === 'streaming') &&
      current.clientWeb === reply.clientWeb
    ) {
      streamBases.set(next, getStreamBase(session))
    }
    return next
  }
  return session
}

/** 将线性消息列表规范化为单分支，保留消息 ID、内容及时间。 */
export const normalizeSession = (session: Session): Session =>
  session.rootMessageId !== undefined
    ? session
    : {
        ...session,
        rootMessageId: session.messages[0]?.id ?? null,
        messages: session.messages.map((message, index, messages) => ({
          ...message,
          parentId: messages[index - 1]?.id ?? null,
          selectedChildId: messages[index + 1]?.id,
        })),
      }

/** 展示内容与请求上下文共用当前选中的分支路径。 */
export const getVisiblePositions = (session: Session): number[] => {
  if (session.rootMessageId === undefined) {
    return session.messages.map((_, i) => i)
  }
  const byId = new Map<string, number>()
  session.messages.forEach((message, index) => byId.set(message.id, index))
  const path: number[] = []
  let id = session.rootMessageId
  while (id) {
    const index = byId.get(id)
    if (index === undefined) {
      break
    }
    path.push(index)
    byId.delete(id)
    id = session.messages[index].selectedChildId ?? null
  }
  return path
}

export const getVisibleMessages = (session: Session): Message[] =>
  session.rootMessageId === undefined
    ? session.messages
    : getVisiblePositions(session).map((index) => session.messages[index])

export type MessageVersions = { ids: string[]; index: number }

/** 一次遍历收集兄弟版本；版本列表未变化时复用旧对象与索引，避免流式正文更新重绘历史消息。 */
export const buildMessageVersions = (
  session: Session,
  previous: ReadonlyMap<string, MessageVersions>
): ReadonlyMap<string, MessageVersions> => {
  const groups = new Map<string | null | undefined, string[]>()
  for (const message of session.messages) {
    const key = session.rootMessageId === undefined ? message.id : message.parentId
    const ids = groups.get(key)
    if (ids) {
      ids.push(message.id)
    } else {
      groups.set(key, [message.id])
    }
  }

  const versions = new Map<string, MessageVersions>()
  let unchanged = previous.size === session.messages.length
  for (const ids of groups.values()) {
    const cachedIds = previous.get(ids[0])?.ids
    const stableIds =
      cachedIds?.length === ids.length && ids.every((id, index) => id === cachedIds[index])
        ? cachedIds
        : ids
    ids.forEach((id, index) => {
      const cached = previous.get(id)
      const version =
        cached?.ids === stableIds && cached.index === index ? cached : { ids: stableIds, index }
      versions.set(id, version)
      if (version !== cached) {
        unchanged = false
      }
    })
  }
  return unchanged ? previous : versions
}

/** 新消息挂在指定父节点下，并选择新分支；原节点与其后续对话保持不变。 */
export const appendBranch = (
  original: Session,
  parentId: string | null,
  messages: Message[]
): Session => {
  const session = normalizeSession(original)
  const first = messages[0]
  if (!first) {
    return session
  }
  return {
    ...session,
    rootMessageId: parentId === null ? first.id : session.rootMessageId,
    messages: [
      ...session.messages.map((message) =>
        message.id === parentId ? { ...message, selectedChildId: first.id } : message
      ),
      ...messages.map((message, index) => ({
        ...message,
        parentId: messages[index - 1]?.id ?? parentId,
        selectedChildId: messages[index + 1]?.id,
      })),
    ],
  }
}

/** 仅允许切换当前路径上某一节点的兄弟版本，恢复该版本已选中的后续分支。 */
export const selectVersion = (original: Session, messageId: string): Session => {
  const session = normalizeSession(original)
  const message = session.messages.find((item) => item.id === messageId)
  if (!message || !getVisibleMessages(session).some((item) => item.parentId === message.parentId)) {
    return original
  }
  return {
    ...session,
    rootMessageId: message.parentId === null ? message.id : session.rootMessageId,
    messages: session.messages.map((item) =>
      item.id === message.parentId ? { ...item, selectedChildId: message.id } : item
    ),
  }
}

/** 从根恢复目标消息的路径，保留目标之后已经选中的回答。 */
export const revealMessage = (original: Session, messageId: string): Session => {
  const session = normalizeSession(original)
  if (getVisibleMessages(session).some((message) => message.id === messageId)) {
    return original
  }
  const byId = new Map(session.messages.map((message) => [message.id, message]))
  const selected = new Map<string, string>()
  let node = byId.get(messageId)
  while (node && node.parentId != null) {
    if (selected.has(node.parentId)) {
      return original
    }
    selected.set(node.parentId, node.id)
    node = byId.get(node.parentId)
  }
  if (!node) {
    return original
  }
  return {
    ...session,
    rootMessageId: node.id,
    messages: session.messages.map((message) => {
      const childId = selected.get(message.id)
      return childId === undefined || childId === message.selectedChildId
        ? message
        : { ...message, selectedChildId: childId }
    }),
  }
}
