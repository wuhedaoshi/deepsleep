import { create } from 'zustand'
import type { TranslationMessage } from '../../i18n/index.js'
import { createId } from '../../utils/id.js'
import {
  cancelUpload,
  describeFileRejection,
  isImage,
  partitionFiles,
  resolveMimeType,
  uploadAttachment,
  type UploadTask,
} from '../attachments.js'
import { logError, logInfo } from '../log.js'
import { createPreviewUrl } from '../images.js'
import type { FileAttachment } from './types.js'

export type DraftAttachment = {
  /** 本地标识，也是 IndexedDB 原件与上传任务的 key */
  id: string
  file: File
  isImage: boolean
  previewUrl: string | null
}

type Draft = { text: string; attachments: DraftAttachment[] }

export const EMPTY_DRAFT: Draft = { text: '', attachments: [] }

/** 草稿文本持久化的 localStorage 键，值形如 { [sessionIdOrNewKey]: text }。 */
const DRAFTS_STORAGE_KEY = 'deepsleep:drafts'
/** null（新对话）的持久化键，避免与 UUID 会话 id 冲突。 */
const NEW_DRAFT_KEY = '__new__'
/** 连续输入时合并写盘，避免每次按键都同步 localStorage。 */
const DRAFT_WRITE_DELAY = 300

const readStoredDrafts = (): Map<string | null, Draft> => {
  const drafts = new Map<string | null, Draft>()
  let raw: string | null = null
  try {
    raw = localStorage.getItem(DRAFTS_STORAGE_KEY)
  } catch {
    return drafts
  }
  if (!raw) {
    return drafts
  }
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return drafts
    }
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === 'string' && value.length > 0) {
        drafts.set(key === NEW_DRAFT_KEY ? null : key, { text: value, attachments: [] })
      }
    }
  } catch {
    // 损坏的持久化内容直接忽略，草稿回退为内存态。
  }
  return drafts
}

const restoredDrafts = readStoredDrafts()

/** 草稿正文持久化到 localStorage，附件只保留在本次页面的内存中；null 是新对话的草稿。 */
export const useDrafts = create<{ drafts: Map<string | null, Draft> }>(() => ({
  drafts: new Map(
    [...restoredDrafts].map(([sessionId, draft]): [string | null, Draft] => [sessionId, draft])
  ),
}))

let draftWriteTimer: ReturnType<typeof setTimeout> | null = null

const serializeDrafts = () => {
  const entries: [string, string][] = []
  for (const [sessionId, draft] of useDrafts.getState().drafts) {
    if (draft.text) {
      entries.push([sessionId ?? NEW_DRAFT_KEY, draft.text])
    }
  }
  return JSON.stringify(Object.fromEntries(entries))
}

const writeDrafts = () => {
  try {
    localStorage.setItem(DRAFTS_STORAGE_KEY, serializeDrafts())
  } catch {
    // 隐私模式、存储被禁用或配额不足时只保留内存草稿。
  }
}

const cancelDraftWrite = () => {
  if (draftWriteTimer !== null) {
    clearTimeout(draftWriteTimer)
    draftWriteTimer = null
  }
}

const scheduleDraftWrite = () => {
  cancelDraftWrite()
  draftWriteTimer = setTimeout(() => {
    draftWriteTimer = null
    writeDrafts()
  }, DRAFT_WRITE_DELAY)
}

/** 立即同步写盘并取消尚未触发的防抖计时器。 */
const flushDrafts = () => {
  cancelDraftWrite()
  writeDrafts()
}

if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      flushDrafts()
    }
  })
}

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('pagehide', flushDrafts)
}

export const getDraft = (sessionId: string | null): Draft =>
  useDrafts.getState().drafts.get(sessionId) ?? EMPTY_DRAFT

const updateDraft = (sessionId: string | null, update: (draft: Draft) => Draft) => {
  const state = useDrafts.getState()
  const previous = state.drafts.get(sessionId) ?? EMPTY_DRAFT
  const draft = update(previous)
  const drafts = new Map(state.drafts)
  if (draft.text || draft.attachments.length > 0) {
    drafts.set(sessionId, draft)
  } else {
    drafts.delete(sessionId)
  }
  useDrafts.setState({ drafts })
  if (draft.text !== previous.text) {
    scheduleDraftWrite()
  }
}

export const setDraftText = (sessionId: string | null, text: string) =>
  updateDraft(sessionId, (draft) => ({ ...draft, text }))

const upload = (attachment: DraftAttachment, apiKey: string) => {
  // 上传任务负责记录错误，输入框的附件卡片展示失败及重试入口。
  void uploadAttachment(
    apiKey,
    attachment.id,
    attachment.file,
    attachment.file.name,
    attachment.isImage
  ).catch(() => {})
}

/** 整批校验通过后才创建预览和开始上传。 */
export const addDraftFiles = (
  sessionId: string | null,
  files: File[],
  apiKey: string,
  diag = ''
): TranslationMessage | null => {
  if (files.length === 0) {
    return null
  }
  // 逐个文件判定：一张不合格不该让整批都加不进来（否则用户看到「选了没反应」）
  const { accepted, rejected } = partitionFiles(files, getDraft(sessionId).attachments.length)
  for (const { file, reason, limitMB } of rejected) {
    logError('upload', '附件被本地规则拒绝', {
      diag,
      name: file.name,
      size: file.size,
      mime: file.type,
      reason,
      limitMB,
    })
  }
  if (accepted.length === 0) {
    return describeFileRejection(rejected[0])
  }
  const added = accepted.map((file): DraftAttachment => {
    const image = isImage(resolveMimeType(file))
    return {
      id: createId(),
      file,
      isImage: image,
      // 缩略图要等尺寸核完再生成：直接拿原文件做 URL 会让 <img> 按原尺寸解码整张图
      previewUrl: null,
    }
  })
  logInfo('upload', '草稿接收附件', {
    diag,
    sessionId: sessionId ?? null,
    accepted: accepted.length,
    rejected: rejected.length,
    ids: added.map((item) => item.id),
    names: added.map((item) => item.file.name),
  })
  updateDraft(sessionId, (draft) => ({ ...draft, attachments: [...draft.attachments, ...added] }))
  added.forEach((attachment) => {
    if (attachment.isImage) {
      void attachPreview(sessionId, attachment.id, attachment.file)
    }
    upload(attachment, apiKey)
  })
  // 部分被拒时也要说清楚：返回第一条原因，调用方会以 toast 显示
  return rejected.length > 0 ? describeFileRejection(rejected[0]) : null
}

/** 异步补上缩略图：核不出尺寸（未知格式 / 超大）就不给预览，上传那条路会给出明确原因。 */
const attachPreview = async (sessionId: string | null, id: string, file: File): Promise<void> => {
  const url = await createPreviewUrl(file, file.name).catch(() => null)
  if (url === null) {
    return
  }
  // 期间可能已被删除或发送掉，只在附件还在草稿里时挂上，避免泄漏 object URL
  const draft = getDraft(sessionId)
  if (!draft.attachments.some((item) => item.id === id)) {
    URL.revokeObjectURL(url)
    return
  }
  updateDraft(sessionId, (current) => ({
    ...current,
    attachments: current.attachments.map((item) =>
      item.id === id ? { ...item, previewUrl: url } : item
    ),
  }))
}

export const retryDraftAttachment = (
  sessionId: string | null,
  attachmentId: string,
  apiKey: string
) => {
  const attachment = getDraft(sessionId).attachments.find((item) => item.id === attachmentId)
  if (attachment) {
    upload(attachment, apiKey)
  }
}

/** 发送按钮和实际提交共用规则：有内容，且全部附件已上传成功。 */
export const prepareDraftMessage = (draft: Draft, tasks: Record<string, UploadTask>) => {
  const text = draft.text.trim()
  if (!text && draft.attachments.length === 0) {
    return null
  }
  const files: (FileAttachment & { serverId: string; blob: Blob })[] = []
  for (const attachment of draft.attachments) {
    const task = tasks[attachment.id]
    if (task?.status !== 'done' || !task.serverId) {
      return null
    }
    files.push({
      id: attachment.id,
      serverId: task.serverId,
      name: attachment.file.name,
      size: attachment.file.size,
      isImage: attachment.isImage,
      mimeType: resolveMimeType(attachment.file),
      blob: attachment.file,
    })
  }
  return { text, files }
}

const releaseAttachment = (attachment: DraftAttachment, cancel: boolean) => {
  if (cancel) {
    cancelUpload(attachment.id)
  }
  if (attachment.previewUrl) {
    URL.revokeObjectURL(attachment.previewUrl)
  }
}

export const removeDraftAttachment = (sessionId: string | null, attachmentId: string) => {
  const attachment = getDraft(sessionId).attachments.find((item) => item.id === attachmentId)
  if (!attachment) {
    return
  }
  releaseAttachment(attachment, true)
  updateDraft(sessionId, (draft) => ({
    ...draft,
    attachments: draft.attachments.filter((item) => item.id !== attachmentId),
  }))
}

/** 发送成功后原件与 serverId 已交给会话，释放预览但保留上传完成态。 */
export const clearSentDraft = (sessionId: string | null) => {
  getDraft(sessionId).attachments.forEach((attachment) => releaseAttachment(attachment, false))
  updateDraft(sessionId, () => EMPTY_DRAFT)
  flushDrafts()
}

/** 删除会话或替换历史成功后，释放尚未发送的草稿及上传任务。 */
export const clearDraft = (sessionId: string | null) => {
  getDraft(sessionId).attachments.forEach((attachment) => releaseAttachment(attachment, true))
  updateDraft(sessionId, () => EMPTY_DRAFT)
  flushDrafts()
}

export const clearAllDrafts = () => {
  for (const draft of useDrafts.getState().drafts.values()) {
    draft.attachments.forEach((attachment) => releaseAttachment(attachment, true))
  }
  useDrafts.setState({ drafts: new Map() })
  flushDrafts()
}
