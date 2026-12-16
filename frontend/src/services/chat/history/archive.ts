/**
 * 归档清单：只从 ZIP 中央目录和 `chat_session_index.json` 建索引，不解压任何会话正文。
 *
 * 这样「打开归档」是 O(entry 数)、毫秒级，界面可以立刻给出总数与总量，
 * 真正的正文按会话逐个解压，内存里只留当前这一个。
 */
import { BackupError } from './errors.js'
import {
  LOCAL_ATTACHMENTS_MAP,
  parseAttachmentPath,
  parseSessionPath,
  readSessionId,
  safePathSegment,
  sessionFilesDir,
} from './paths.js'
import { sessionFromArchive, type ArchiveFormat } from './toLocal.js'
import { ZipArchive, ZipError, type ZipSource } from './zip.js'

/** 官方导出格式版本。 */
const OFFICIAL_VERSION = 3
/** 本应用 1.2.6 的本地格式版本，会话 JSON 即本地结构。 */
const LOCAL_VERSION = 4
const LOCAL_MARKER = 'local-v1'

// 会话 id 与附件条目名的规则统一在 paths.ts：导入与导出共用同一套，
// 避免出现「能导出却导不回来」（含点 id）这类单向规则。

const IMAGE_EXTENSIONS: ReadonlySet<string> = new Set([
  'jpg',
  'jpeg',
  'png',
  'webp',
  'gif',
  'bmp',
  'heic',
  'heif',
])

const MIME_BY_EXTENSION: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
  bmp: 'image/bmp',
  heic: 'image/heic',
  heif: 'image/heif',
  pdf: 'application/pdf',
  txt: 'text/plain',
  md: 'text/markdown',
  csv: 'text/csv',
  json: 'application/json',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
}

const extensionOf = (name: string): string => {
  const dot = name.lastIndexOf('.')
  return dot < 0 ? '' : name.slice(dot + 1).toLowerCase()
}

export type ArchiveAttachment = {
  /** 归档内唯一的键，形如 `<会话 id>/<附件 id>` */
  key: string
  sessionId: string
  id: string
  /** 展示用的原始文件名（去掉归档加的前缀） */
  name: string
  path: string
  mimeType: string
  isImage: boolean
  size: number
}

export type ArchiveRef = {
  id: string
  /** 会话正文在包内的路径 */
  path: string
  /** 正文明文字节数，用来排导入顺序与算进度 */
  bytes: number
  /** 旧归档可以不提供消息数。 */
  messageCount?: number
  attachmentBytes: number
  attachmentCount: number
  /** 索引里记录的标题与置顶；索引缺失时为空串 / false，正文解析后以正文为准 */
  title: string
  pinned: boolean
  updatedAt: number
}

export type ArchiveSummary = {
  format: ArchiveFormat
  version: number
  /** 正文 + 附件的明文总量，进度条的分母 */
  totalBytes: number
  attachments: number
  /** 会话数，来自清单 */
  sessions: number
}

type Json = Record<string, unknown>

const object = (value: unknown): Json | null =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Json) : null

const decodeJson = (bytes: Uint8Array): unknown => {
  try {
    return JSON.parse(new TextDecoder('utf-8').decode(bytes))
  } catch {
    throw new BackupError('backupInvalidJson')
  }
}

type IndexEntry = {
  id: string
  title: string
  pinned: boolean
  updatedAt: number
  /** 索引声明的消息条数；旧归档可能没有这个字段 */
  messageCount?: number
}

const indexEntry = (value: unknown): IndexEntry | null => {
  const entry = object(value)
  if (!entry || typeof entry.id !== 'string' || readSessionId(entry.id) === null) {
    return null
  }
  const updated = typeof entry.updated_at === 'string' ? Date.parse(entry.updated_at) : NaN
  return {
    id: entry.id,
    title: typeof entry.title === 'string' ? entry.title : '',
    pinned: entry.pinned === true,
    updatedAt: Number.isFinite(updated) ? updated : 0,
  }
}

/** 索引解析的宽容结果；严格恢复（私有快照）据此决定是否拒绝，普通导入仍可跳过坏条目。 */
type IndexMeta = {
  present: boolean
  isArray: boolean
  rawCount: number
  entries: IndexEntry[]
  invalidEntries: number
  duplicateIds: number
}

type ArchiveOpenMeta = {
  index: IndexMeta
  scannedSessionIds: ReadonlySet<string>
  localAttachmentMap: ReadonlyMap<string, string> | null
  localAttachmentMapInvalid: boolean
}

type BindingReport = {
  /** 本会话声明的附件 id（去重，保持首次出现顺序） */
  declared: string[]
  /** 路径撞车或前缀多解，无法唯一绑定的附件 id */
  ambiguous: string[]
}

export class HistoryArchive {
  readonly summary: ArchiveSummary
  readonly refs: readonly ArchiveRef[]
  private readonly zip: ZipArchive
  private readonly attachmentByKey: ReadonlyMap<string, ArchiveAttachment>
  private readonly attachmentsBySession: ReadonlyMap<string, readonly ArchiveAttachment[]>
  /** 绑定后的 (sessionId/fileId) → 附件；由 `bindFiles` 在读完会话 JSON 后填充 */
  private readonly boundFiles = new Map<string, ArchiveAttachment>()
  private readonly indexMeta: IndexMeta
  private readonly scannedSessionIds: ReadonlySet<string>
  private readonly localAttachmentMap: ReadonlyMap<string, string> | null
  readonly localAttachmentMapInvalid: boolean
  private localValidation: Promise<void> | null = null

  /** 归档的索引与附件表由 `openHistoryArchive` 提供；不要直接 new 出一个半成品。 */
  constructor(
    zip: ZipArchive,
    summary: ArchiveSummary,
    refs: readonly ArchiveRef[],
    attachmentByKey: ReadonlyMap<string, ArchiveAttachment>,
    attachmentsBySession: ReadonlyMap<string, readonly ArchiveAttachment[]>,
    meta: ArchiveOpenMeta
  ) {
    this.zip = zip
    this.summary = summary
    this.refs = refs
    this.attachmentByKey = attachmentByKey
    this.attachmentsBySession = attachmentsBySession
    this.indexMeta = meta.index
    this.scannedSessionIds = meta.scannedSessionIds
    this.localAttachmentMap = meta.localAttachmentMap
    this.localAttachmentMapInvalid = meta.localAttachmentMapInvalid
  }

  /** 清单可引用 ZIP 中缺失的正文。这些会话不在 refs 中，需单独报告。 */
  get missingSessions(): number {
    return this.indexMeta.entries.reduce((n, entry) => n + (this.scannedSessionIds.has(entry.id) ? 0 : 1), 0)
  }

  get invalidIndex(): boolean {
    const meta = this.indexMeta
    return meta.present && (!meta.isArray || meta.duplicateIds > 0 || meta.invalidEntries > 0)
  }

  /** 归档里该会话有原件的附件；没有原件的附件只留元数据。 */
  attachmentsOf(sessionId: string): readonly ArchiveAttachment[] {
    return this.attachmentsBySession.get(sessionId) ?? []
  }

  /**
   * 会话 JSON 声明之后，把「条目路径」绑定到「fileId」。
   *
   * 两条来源：
   * - 官方 v3：`FILE.export_path` 就是条目路径，精确匹配。
   * - 本地 v4：消息里没有 `fragments`，只有 `message.files[]`，按旧命名约定
   *   `chat_sessions/{sessionId}_files/{fileId}_{name}` 拼路径再匹配（v4 导出用的就是这个规则）。
   *   新快照优先读根部的 `local_attachments.json` 精确映射；没有映射的旧快照才走旧规则兜底。
   *
   * 为什么不从文件名拆 id：附件 id 里可能有下划线（`f_a`），懒匹配会截成 `f`。
   */
  private bindFiles(sessionId: string, raw: unknown): BindingReport {
    const report: BindingReport = { declared: [], ambiguous: [] }
    if (raw === null || typeof raw !== 'object') {
      return report
    }
    const messages = (raw as { messages?: unknown }).messages
    if (!Array.isArray(messages)) {
      return report
    }

    // 同一会话可能被解析多次（校验预检 + 正式导入）：先清掉本会话旧绑定，避免残留。
    for (const key of [...this.boundFiles.keys()]) {
      if (key.startsWith(`${sessionId}/`)) {
        this.boundFiles.delete(key)
      }
    }

    const bind = (fileId: string, attachment: ArchiveAttachment): void => {
      ;(attachment as { id: string }).id = fileId
      this.boundFiles.set(`${sessionId}/${fileId}`, attachment)
    }
    const markAmbiguous = (fileId: string): void => {
      if (!report.ambiguous.includes(fileId)) {
        report.ambiguous.push(fileId)
      }
    }

    // 先把本会话声明的所有 (fileId, 原始文件名) 收齐：v4 在 `message.files[]`，v3 在 `FILE.files[]`
    const declared: { id: string; name: string }[] = []
    const declaredSeen = new Set<string>()
    const v3Entries: { id: string; exportPath: string }[] = []
    const declare = (id: string, name: string): void => {
      if (declaredSeen.has(id)) {
        return
      }
      declaredSeen.add(id)
      declared.push({ id, name })
    }
    for (const message of messages) {
      if (message === null || typeof message !== 'object') {
        continue
      }
      const files = (message as { files?: unknown }).files
      if (Array.isArray(files)) {
        for (const entry of files) {
          const file = (entry ?? {}) as { id?: unknown; name?: unknown }
          if (typeof file.id === 'string') {
            declare(file.id, typeof file.name === 'string' ? file.name : '')
          }
        }
      }
      // fragment 是官方 v3 的结构；本地快照只认 message.files，避免异常字段改写绑定。
      if (this.summary.format !== 'official') {
        continue
      }
      const fragments = (message as { fragments?: unknown }).fragments
      if (!Array.isArray(fragments)) {
        continue
      }
      for (const fragment of fragments) {
        const record = fragment as { type?: unknown; files?: unknown } | null
        if (record === null || record === undefined || record.type !== 'FILE' || !Array.isArray(record.files)) {
          continue
        }
        for (const entry of record.files) {
          const file = (entry ?? {}) as { id?: unknown; file_name?: unknown; export_path?: unknown }
          if (typeof file.id !== 'string') {
            continue
          }
          declare(file.id, typeof file.file_name === 'string' ? file.file_name : '')
          if (typeof file.export_path === 'string') {
            v3Entries.push({ id: file.id, exportPath: file.export_path })
          }
        }
      }
    }
    report.declared = declared.map((file) => file.id)

    const dir = sessionFilesDir(sessionId)
    const bound = new Set<string>()
    const claimedPaths = new Set<string>()
    const claimedBy = new Map<string, string>()

    if (this.localAttachmentMapInvalid) {
      // 新格式的映射已损坏时，不再用文件名前缀猜测归属。
      return report
    }
    const localMap = this.summary.format === 'local' ? this.localAttachmentMap : null
    if (localMap !== null) {
      // 新本地快照：映射是权威来源，精确到 (sessionId,fileId)，不再走前缀猜测。
      for (const file of declared) {
        const mapped = localMap.get(`${sessionId}/${file.id}`)
        if (mapped === undefined) {
          continue
        }
        const path = mapped.normalize('NFC')
        const attachment = this.attachmentByKey.get(path)
        if (attachment === undefined || attachment.sessionId !== sessionId) {
          continue
        }
        const owner = claimedBy.get(path)
        if (owner !== undefined && owner !== file.id) {
          markAmbiguous(owner)
          markAmbiguous(file.id)
          continue
        }
        bind(file.id, attachment)
        claimedBy.set(path, file.id)
        claimedPaths.add(path)
        bound.add(file.id)
      }
    } else {
      // ① 精确匹配（id + 文件名）：这是唯一不会串的判据。
      //    为什么不能只靠前缀：`f_x` + 文件名 `y_a.png` 与 `f_x_y` + `a.png` 会拼出同一个路径，
      //    按最长前缀判会把前者判给 `f_x_y`。路径撞车时只让**先声明的**拿到原件，
      //    另一个保持「只有元数据」，不会两个附件读成同一个文件。
      for (const file of declared) {
        if (bound.has(file.id)) {
          continue
        }
        const exact = `${dir}${safePathSegment(file.id)}_${safePathSegment(file.name)}`.normalize('NFC')
        if (claimedPaths.has(exact)) {
          const owner = claimedBy.get(exact)
          if (owner !== undefined && owner !== file.id) {
            markAmbiguous(owner)
            markAmbiguous(file.id)
          }
          continue
        }
        const attachment = this.attachmentByKey.get(exact)
        if (attachment !== undefined) {
          bind(file.id, attachment)
          bound.add(file.id)
          claimedPaths.add(exact)
          claimedBy.set(exact, file.id)
        }
      }

      // ② 还没绑上的，按最长 id 前缀兜底（名字被改过、或旧归档用了别的后缀）。
      //    比较前两端统一 NFC：分解形式的 id（`fe\u0301`）否则永远匹配不上。
      const rest = declared.map((file) => file.id).filter((id) => !bound.has(id))
      const longestFirst = rest.sort((left, right) => right.length - left.length)
      for (const attachment of this.attachmentsBySession.get(sessionId) ?? []) {
        const path = attachment.path.normalize('NFC')
        if (claimedPaths.has(path)) {
          continue
        }
        const owners = longestFirst.filter((id) => {
          if (bound.has(id)) {
            return false
          }
          const prefix = `${dir}${safePathSegment(id)}_`.normalize('NFC')
          return path.startsWith(prefix)
        })
        const owner = owners[0]
        if (owner === undefined) {
          continue
        }
        if (owners.length > 1) {
          // 兼容导入仍按最长 id 绑定；严格恢复会因记下的歧义而拒绝。
          for (const id of owners) {
            markAmbiguous(id)
          }
        }
        bind(owner, attachment)
        bound.add(owner)
        claimedPaths.add(path)
        claimedBy.set(path, owner)
      }
    }

    // ③ v3 的 export_path 是权威来源，最后覆盖；**反向也权威**：
    //    指向的条目不存在时必须清掉前面猜出来的绑定，否则「缺原件」的附件
    //    会被显示成另一个文件的内容（导出的归档若因去重少了某件就会这样）。
    for (const entry of v3Entries) {
      const exact = entry.exportPath.normalize('NFC')
      const attachment = this.attachmentByKey.get(exact)
      if (attachment === undefined) {
        this.boundFiles.delete(`${sessionId}/${entry.id}`)
        bound.delete(entry.id)
        continue
      }
      bind(entry.id, attachment)
    }
    return report
  }

  fileOf(sessionId: string, fileId: string): ArchiveAttachment | undefined {
    return this.boundFiles.get(`${sessionId}/${fileId}`)
  }

  /**
   * 严格恢复时该声明附件是否应绑定原件。
   * 新快照的映射只列出实际写出的原件，未列出的是本来就只有元数据的附件；
   * 旧快照没有映射，无法区分，仍按“应有原件”处理。
   */
  expectsAttachment(sessionId: string, fileId: string, strict: boolean): boolean {
    return this.localAttachmentMapInvalid ||
      (this.localAttachmentMap?.has(`${sessionId}/${fileId}`) ?? strict)
  }

  /** 会话正文的 MIME 建议值：按归档内的原始文件名推，取不到时为空串。 */
  mimeTypeOf = (sessionId: string) => (fileId: string): string =>
    this.fileOf(sessionId, fileId)?.mimeType ?? ''

  /** 读并解析一个会话正文；形状不对由 `sessionFromArchive` 抛 `BackupError`。 */
  async readSession(ref: ArchiveRef): Promise<unknown> {
    const bytes = await this.zip.read(ref.path)
    return decodeJson(bytes)
  }

  /** 会话正文 → 本地 `Session`。 */
  async sessionOf(ref: ArchiveRef, localSnapshot = false) {
    const raw = await this.readSession(ref)
    // 以原始消息数组核对索引，转换器会处理分支，不能改用当前可见消息数。
    const json = object(raw)
    if (!json || json.id !== ref.id || !Array.isArray(json.messages) ||
        (ref.messageCount !== undefined && json.messages.length < ref.messageCount)) {
      throw new BackupError('backupIncomplete')
    }
    // 先按 export_path 绑定附件 id，再转换：mimeTypeOf(fileId) 依赖这次绑定
    this.bindFiles(ref.id, raw)
    const session = sessionFromArchive(raw, this.summary.format, this.mimeTypeOf(ref.id))
    if (localSnapshot) {
      if (this.summary.format !== 'local' || session.id !== ref.id) {
        throw new BackupError('backupIncomplete')
      }
      // Native snapshots were produced from our own database. Preserve local fields and message IDs.
      return raw as typeof session
    }
    return session
  }

  /**
   * 私有本地快照的完整校验（仅 `localSnapshot: true`，即自动备份恢复使用）。
   *
   * 与普通导入的容错口径相反：索引缺失/非法/重复、索引与实际会话集合不一致、
   * message_count 不符、会话解析失败、附件缺失或损坏、旧快照路径歧义都抛 `BackupError`，
   * 调用方必须在替换旧历史之前完成校验。结果缓存，预检与 runImport 内只解析一遍。
   */
  validateLocalSnapshot(): Promise<void> {
    if (this.localValidation === null) {
      this.localValidation = this.checkLocalSnapshot()
    }
    return this.localValidation
  }

  private async checkLocalSnapshot(): Promise<void> {
    try {
      await this.checkLocalSnapshotContent()
    } catch (error) {
      if (error instanceof BackupError) {
        throw error
      }
      throw new BackupError('backupIncomplete')
    }
  }

  private async checkLocalSnapshotContent(): Promise<void> {
    const fail = (): never => {
      throw new BackupError('backupIncomplete')
    }
    if (this.summary.format !== 'local' || this.summary.version !== LOCAL_VERSION) {
      fail()
    }
    const meta = this.indexMeta
    if (
      !meta.present ||
      !meta.isArray ||
      meta.rawCount === 0 ||
      meta.entries.length === 0 ||
      meta.invalidEntries > 0 ||
      meta.duplicateIds > 0 ||
      meta.entries.length !== this.scannedSessionIds.size
    ) {
      fail()
    }
    if (this.localAttachmentMapInvalid) {
      fail()
    }
    const refsById = new Map(this.refs.map((ref) => [ref.id, ref]))
    if (refsById.size !== this.refs.length || refsById.size !== meta.entries.length) {
      fail()
    }
    for (const id of this.scannedSessionIds) {
      if (!refsById.has(id)) {
        fail()
      }
    }
    const declaredBySession = new Map<string, Set<string>>()
    for (const entry of meta.entries) {
      const ref = refsById.get(entry.id) ?? fail()
      const raw = await this.readSession(ref)
      const json = object(raw) ?? fail()
      if (json.id !== ref.id || !Array.isArray(json.messages)) {
        fail()
      }
      const binding = this.bindFiles(ref.id, raw)
      const session = sessionFromArchive(raw, this.summary.format, this.mimeTypeOf(ref.id))
      if (session.id !== ref.id) {
        fail()
      }
      if (entry.messageCount !== undefined && entry.messageCount !== session.messages.length) {
        fail()
      }
      if (binding.ambiguous.length > 0) {
        fail()
      }
      const declared = new Set<string>()
      for (const message of session.messages) {
        if (message.role !== 'user') {
          continue
        }
        if (!Array.isArray(message.files)) {
          fail()
        }
        for (const value of message.files as unknown[]) {
          const file = object(value) ?? fail()
          const id = file.id
          declared.add(typeof id === 'string' ? id : fail())
        }
      }
      // bindFiles 处理的就是 message.files；两处集合必须一致，避免声明被静默漏掉。
      if (declared.size !== binding.declared.length) {
        fail()
      }
      for (const id of binding.declared) {
        if (!declared.has(id)) {
          fail()
        }
      }
      const usedPaths = new Set<string>()
      for (const fileId of declared) {
        const key = `${ref.id}/${fileId}`
        // 新版快照里没有映射的声明附件本来就没有本地原件（例如导入时未选附件），不算缺失。
        if (this.localAttachmentMap !== null && !this.localAttachmentMap.has(key)) {
          continue
        }
        const attachment = this.boundFiles.get(key) ?? fail()
        if (attachment.sessionId !== ref.id) {
          fail()
        }
        const path = attachment.path.normalize('NFC')
        if (usedPaths.has(path)) {
          fail()
        }
        usedPaths.add(path)
        if ((await this.attachmentBlob(attachment, true)) === undefined) {
          fail()
        }
      }
      declaredBySession.set(ref.id, declared)
    }
    if (this.localAttachmentMap !== null) {
      const mappedPaths = new Set<string>()
      for (const [key, value] of this.localAttachmentMap) {
        const slash = key.indexOf('/')
        if (slash <= 0) {
          fail()
        }
        const sessionId = key.slice(0, slash)
        const fileId = key.slice(slash + 1)
        const declared = declaredBySession.get(sessionId) ?? fail()
        if (!declared.has(fileId)) {
          fail()
        }
        const path = value.normalize('NFC')
        const attachment = this.attachmentByKey.get(path) ?? fail()
        if (attachment.sessionId !== sessionId || mappedPaths.has(path)) {
          fail()
        }
        mappedPaths.add(path)
        const boundAttachment = this.boundFiles.get(`${sessionId}/${fileId}`)
        if (boundAttachment === undefined || boundAttachment.path.normalize('NFC') !== path) {
          fail()
        }
      }
    }
  }

  providerSnapshot(): Promise<unknown> {
    return readProviderSnapshot(this.zip)
  }

  /** 附件原件；缺失或损坏（解压失败）时返回 undefined。 */
  async attachmentBlob(attachment: ArchiveAttachment, verify = false): Promise<Blob | undefined> {
    try {
      // 图片在归档里是 store 条目：直接切 Blob，302 MB 原件不进 JS 堆。
      if (verify) {
        return await this.zip.verifiedBlob(attachment.path, attachment.mimeType)
      }
      const stored = await this.zip.storedBlob(attachment.path, attachment.mimeType)
      if (stored !== undefined) {
        return stored
      }
      const bytes = await this.zip.read(attachment.path, false)
      return new Blob([bytes], { type: attachment.mimeType })
    } catch (error) {
      if (error instanceof ZipError && (error.code === 'corrupt' || error.code === 'noEntry')) {
        return undefined
      }
      throw error
    }
  }
}

type Scan = {
  sessions: Map<string, { path: string; size: number }>
  attachments: Map<string, ArchiveAttachment>
  bySession: Map<string, ArchiveAttachment[]>
}

/** 扫一遍 entry 名：会话正文与附件各自归档，附件按 `<会话 id>/<附件 id>` 建键。 */
const scanEntries = (zip: ZipArchive): Scan => {
  const sessions = new Map<string, { path: string; size: number }>()
  const attachments = new Map<string, ArchiveAttachment>()
  const bySession = new Map<string, ArchiveAttachment[]>()
  for (const name of zip.names) {
    const entry = zip.entry(name)
    if (entry === undefined) {
      continue
    }
    const sessionId = parseSessionPath(name)
    if (sessionId !== null) {
      sessions.set(sessionId, { path: name, size: entry.size })
      continue
    }
    const attachmentPath = parseAttachmentPath(name)
    if (attachmentPath === null) {
      continue
    }
    const { sessionId: fileSessionId, tail } = attachmentPath
    const extension = extensionOf(tail)
    const attachment: ArchiveAttachment = {
      // 不再从文件名拆 id（`f_a` 会被截成 `f`）：真正的 fileId 以会话 JSON 的
      // FILE.export_path 为准，这里先按路径登记，绑定阶段再补 id。
      key: name,
      sessionId: fileSessionId,
      id: '',
      name: tail,
      path: name,
      mimeType: MIME_BY_EXTENSION[extension] ?? '',
      isImage: IMAGE_EXTENSIONS.has(extension),
      size: entry.size,
    }
    attachments.set(attachment.key, attachment)
    const existing = bySession.get(fileSessionId)
    if (existing === undefined) {
      bySession.set(fileSessionId, [attachment])
    } else {
      existing.push(attachment)
    }
  }
  return { sessions, attachments, bySession }
}

/** 把 `chat_session_index.json` 与 JSON entry 合并成导入清单：索引提供顺序与置顶，entry 提供大小。 */
const buildRefs = (
  scan: Scan,
  index: readonly IndexEntry[]
): ArchiveRef[] => {
  const jsonEntries = scan.sessions
  const totals = new Map<string, { bytes: number; count: number }>()
  for (const attachment of scan.attachments.values()) {
    const current = totals.get(attachment.sessionId) ?? { bytes: 0, count: 0 }
    current.bytes += attachment.size
    current.count += 1
    totals.set(attachment.sessionId, current)
  }
  const refs: ArchiveRef[] = []
  const seen = new Set<string>()
  for (const entry of index) {
    const json = jsonEntries.get(entry.id)
    if (json === undefined || seen.has(entry.id)) {
      continue
    }
    seen.add(entry.id)
    const total = totals.get(entry.id)
    refs.push({
      id: entry.id,
      path: json.path,
      bytes: json.size,
      messageCount: entry.messageCount,
      attachmentBytes: total?.bytes ?? 0,
      attachmentCount: total?.count ?? 0,
      title: entry.title,
      pinned: entry.pinned,
      updatedAt: entry.updatedAt,
    })
  }
  // 索引里没有的会话（导出中断、或第三方生成的包）也要导进来，标题与时间在解析正文时再补。
  for (const [id, json] of jsonEntries) {
    if (seen.has(id)) {
      continue
    }
    const total = totals.get(id)
    refs.push({
      id,
      path: json.path,
      bytes: json.size,
      attachmentBytes: total?.bytes ?? 0,
      attachmentCount: total?.count ?? 0,
      title: '',
      pinned: false,
      updatedAt: 0,
    })
  }
  return refs
}

const readVersion = (manifest: Json): { format: ArchiveFormat; version: number } => {
  const version = manifest.export_format_version
  if (typeof version !== 'number' || !Number.isInteger(version)) {
    throw new BackupError('backupInvalidVersion')
  }
  if (version > LOCAL_VERSION) {
    throw new BackupError('backupNewerVersion')
  }
  if (version === LOCAL_VERSION) {
    if (manifest.sessions_format !== LOCAL_MARKER) {
      throw new BackupError('backupUnrecognized')
    }
    return { format: 'local', version }
  }
  if (version !== OFFICIAL_VERSION) {
    throw new BackupError('backupInvalidVersion')
  }
  return { format: 'official', version }
}

/**
 * 无映射的旧包仍可按文件名绑定。坏映射只能抢救正文，读源 I/O 错误必须中止整次导入。
 */
const readLocalAttachmentMap = async (
  zip: ZipArchive
): Promise<{ map: Map<string, string> | null; invalid: boolean }> => {
  if (!zip.has(LOCAL_ATTACHMENTS_MAP)) {
    return { map: null, invalid: false }
  }
  try {
    const parsed = decodeJson(await zip.read(LOCAL_ATTACHMENTS_MAP))
    const json = object(parsed)
    if (json === null) {
      return { map: null, invalid: true }
    }
    const map = new Map<string, string>()
    const paths = new Set<string>()
    for (const [key, value] of Object.entries(json)) {
      const slash = key.indexOf('/')
      if (slash <= 0 || slash === key.length - 1 || typeof value !== 'string' ||
          parseAttachmentPath(value)?.sessionId !== key.slice(0, slash) || paths.has(value.normalize('NFC'))) {
        return { map: null, invalid: true }
      }
      paths.add(value.normalize('NFC'))
      map.set(key, value)
    }
    return { map, invalid: false }
  } catch (error) {
    if (error instanceof BackupError || (error instanceof ZipError && error.code === 'corrupt')) {
      return { map: null, invalid: true }
    }
    throw error
  }
}

/**
 * 打开归档：读中央目录、清单与索引，不做解压。
 * 版本不认识或结构不对时抛 `BackupError`，此时还没有动过本地数据。
 */
export const openHistoryArchive = async (source: ZipSource): Promise<HistoryArchive> => {
  let zip: ZipArchive
  try {
    zip = await ZipArchive.open(source)
  } catch (error) {
    if (error instanceof ZipError) {
      throw new BackupError('backupUnrecognized')
    }
    throw error
  }
  if (!zip.has('manifest.json')) {
    throw new BackupError('backupUnrecognized')
  }
  const manifest = object(decodeJson(await zip.read('manifest.json')))
  if (manifest === null) {
    throw new BackupError('backupUnrecognized')
  }
  const { format, version } = readVersion(manifest)
  const indexMeta: IndexMeta = {
    present: zip.has('chat_session_index.json'),
    isArray: false,
    rawCount: 0,
    entries: [],
    invalidEntries: 0,
    duplicateIds: 0,
  }
  const index = indexMeta.entries
  if (indexMeta.present) {
    const parsed = decodeJson(await zip.read('chat_session_index.json'))
    indexMeta.isArray = Array.isArray(parsed)
    if (Array.isArray(parsed)) {
      indexMeta.rawCount = parsed.length
      const seenIds = new Set<string>()
      for (const value of parsed) {
        const entry = indexEntry(value)
        if (entry === null) {
          indexMeta.invalidEntries += 1
          continue
        }
        const rawEntry = object(value) as Json
        if (rawEntry.message_count !== undefined) {
          const messageCount = rawEntry.message_count
          if (
            typeof messageCount === 'number' &&
            Number.isSafeInteger(messageCount) &&
            messageCount >= 0
          ) {
            entry.messageCount = messageCount
          } else {
            indexMeta.invalidEntries += 1
          }
        }
        if (seenIds.has(entry.id)) {
          indexMeta.duplicateIds += 1
          continue
        }
        seenIds.add(entry.id)
        index.push(entry)
      }
    }
  }
  const localMapInfo = format === 'local'
    ? await readLocalAttachmentMap(zip)
    : { map: null, invalid: false }
  const scan = scanEntries(zip)
  const refs = buildRefs(scan, index)
  if (refs.length === 0) {
    throw new BackupError('backupIncomplete')
  }
  const totalBytes = refs.reduce((sum, ref) => sum + ref.bytes + ref.attachmentBytes, 0)
  return new HistoryArchive(
    zip,
    {
      format,
      version,
      totalBytes,
      attachments: scan.attachments.size,
      sessions: refs.length,
    },
    refs,
    scan.attachments,
    scan.bySession,
    {
      index: indexMeta,
      scannedSessionIds: new Set(scan.sessions.keys()),
      localAttachmentMap: localMapInfo.map,
      localAttachmentMapInvalid: localMapInfo.invalid,
    }
  )
}


/** Read only the allowlisted configuration entry when importing a provider backup. */
export const readProviderSnapshot = async (zip: ZipArchive): Promise<unknown> => {
  const name = 'deepsleep-provider-settings.json'
  const entry = zip.entry(name)
  if (!entry || entry.size > 256 * 1024) {
    return undefined
  }
  try {
    return decodeJson(await zip.read(name))
  } catch {
    return undefined
  }
}
