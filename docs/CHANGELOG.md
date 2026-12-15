# CHANGELOG（稳定线 release-1.2）

## 未发布 · 主线 1.3.34 后续修复

- 手动压缩按预览范围只请求一次。模型拒答、输入超限、保存失败时保留原上下文。自动压缩仍可在超限时缩小范围重试。
- 清除摘要成功后，下次发送携带完整历史并跳过一次自动压缩，之后沿用原设置。压缩期间从搜索结果跳转不会切换回答分支。
- 修正加载会话时置顶、随后改名会丢失置顶的问题。手动生成或清除摘要在成功落盘后才生效，写入期间的改名和置顶也会保存。
- 恢复私有自动备份时默认保留本机服务商。需要补充配置时，可在确认框勾选恢复服务商配置，密钥不随备份恢复。
- Android 在调用高版本 WebView 和截图接口前检查系统版本，保留对 JS 桥的强引用，修复区域设置可能影响文件类型识别的问题。
- 持续集成新增 `verify-context-safety.mjs` 和 Android `lintDebug`。本地类型检查、Oxlint、生产构建、8 组离线测试、2 组浏览器测试和 Android Debug 编译通过。Android Lint 剩余 4 条警告，无错误。未做真机验证。

## 未发布 · 压缩确认与一致性修复（基于 1.3.32 工作区）

- 手动压缩（用量圆环或 `/compact`）先展示二次确认：摘要轮数、保留轮数、当前压力与来源、一次模型调用与额度提示；本地原文不会删除。压缩中显示「压缩中…」并可在输入框停止；成功落盘后才提示完成。
- 设置 → 实验线设置新增「自动压缩上下文」开关（默认开启，沿用旧行为）。关闭后发送前阈值自动压缩与溢出恢复都不再触发，用量圆环提示标注「自动压缩已关闭」；手动压缩与 `/compact` 不受影响。
- 同一入口可「恢复未压缩」：清除检查点，下次发送重新携带完整历史，并在没有可再压区间时仍可进入恢复。
- 压缩任务登记 epoch 与取消信号，历史替换/删除时取消并丢弃迟到结果，压缩期间禁止发送、编辑、重新生成、切分支；缓存不淘汰压缩中的会话。
- 摘要流只接受 `end_turn` / `stop_sequence` 收尾，拒绝 max_tokens、refusal、pause_turn、tool_use 与中途结束；失败保留旧摘要并给出具体原因。
- 新对话首条 `/compact` 只在本地提示；已有摘要的附件不再补传。
- 私有自动备份恢复改为严格校验：索引与正文集合一致、message_count 匹配、附件完整可读、映射无歧义；失败保留旧库。普通导入保持容错。
- 本地快照新增强制唯一附件路径与 `local_attachments.json` 映射，解决 `f_a`+`b_c.txt` 与 `f_a_b`+`c.txt` 撞名；没有本地原件的声明附件仍可按元数据严格恢复。
- IndexedDB 连接异常终止后下次访问自动重开；置顶改为事务内局部更新（已加载但没有待保存修改的会话也只更新 pinned 与摘要，不重写消息）；未打开会话改名后可搜索到；搜索索引按会话增量更新。
- 历史导入默认不恢复服务商配置；用户明确选回 DeepSeek 后，即使勾选恢复也不被旧配置覆盖。
- Android：移除启动时的麦克风权限请求；minSdk 21 下移除 API 24 的 `Map.getOrDefault` 与 API 26 的 `String.join`；本地 HTTP 服务改有界线程池、8 KiB 流式 chunked 响应、哈希资源长缓存、请求头缓冲与路径穿越校验。
- UI：批量删除二次确认；草稿正文跨页面保留（不含附件）；长分支搜索定位与版本切换分页修复；移动端抽屉内左滑可关闭；朗读结束状态不再卡在播放中。
- 回归：前端 type/lint/生产构建，compaction/confirmation UI/envelope/timeout/search/storage/backup/long-history 脚本，以及 `analysis/review-1.3.32/` 下的 chat、storage、branch 检查全部通过。

## 1.3.21 · 搜索框原位展开

- 点侧栏搜索框后，从当前搜索框的位置向右展开，直到铺满屏幕。返回时收回到侧栏。
- 展开后再聚焦输入框，保留减少动态效果设置。前端构建与搜索回归已通过，真机动效待验证。

## 1.3.20 · 搜索动画

- 搜索面板滑入后再聚焦输入框，避免键盘在动画途中触发重新布局。
- 搜索结果可直接定位到命中的消息，旧回答可切换到对应分支。
- 前端类型检查、lint、生产构建和搜索定位回归通过；Android 真机帧率未验证。

## 1.3.19 · 实验线（超时收口 + 退后台不断流 + 导入日志脱敏）

= 稳定线 1.2.18 全部内容（沿用 1.3.18 基线），另含：

**本版核心：请求不会半死不活**

- 响应头 **30s** 上限：超时抛 `ApiError('timeout')`，界面提示「等待响应超时，请检查网络后重试」
  （新增 i18n 键 `apiTimeout`）。超时**只覆盖到响应头**，之后读流再久也不掐断正常长回答
- 流式 **空闲 90s** 上限（`SseIdleTimeoutError`）：每次 `read()` 独立续期，正常长流不误判；
  命中即取消连接并结束，**不重连、不重放**
- 错误正文读取有界：**10s + 4096 字符**，修掉「非 2xx / 非 SSE + body 永不结束」把界面吊死
- 上传总预算 **120s**，语音响应头等待预算 **120s**，识别响应体有独立 120s 预算，合成音频流可主动停止；`verify` 15s
- 取消语义分开：用户点停止原样抛 `interrupted`，不报成超时；预取消的 signal 立刻结束，不等计时器
- 同一个 signal 反复复用**不累积监听**（`AbortSignal.any` / `AbortSignal.timeout` 在 Chrome 103
  之前不存在，故手工转发）；读流无论读完、超时、取消都释放 reader 锁

**保留退后台时继续接收回复的策略**

- `MainActivity.onPause()` **继续不调用** `web.onPause()` / `pauseTimers()`（旧版从未调用过，本版只是把这条
  策略写成注释，免得后人「补回来」）：`pauseTimers()` 是进程级的，会把正在跑的流式回复连同它的超时计时
  一起冻住，回来才补，看起来就是「流被打断」。
  代价是后台期间 JS 仍会跑，只有确认「后台不需要继续收流」时才值得换回暂停
- `onResume()` 仍调一次 `web.resumeTimers()`（重复调用无副作用），兜系统长时间后台自行挂起的情况

**导入失败日志不再糊成一条**

- 新增 `BACKUP_ERROR_KEYS` 白名单（8 个键）与 `isBackupErrorKey()`；`errorSummary()` 只记
  `BackupError:<key>`，白名单外的任何字符串（可能是用户内容、也可能是伪造的）一律不落盘
- 效果：ZIP 解析失败 / 缺 manifest / 版本过新 / 空会话在日志里重新可以区分

**新增诊断脚本**（`frontend/tools`，`node --experimental-transform-types --import ./tools/run-ts.mjs`）

- `api-timeout.mjs`（13 项）：响应头超时、主动取消、超时边界、错误正文上限、SSE 空闲、监听清理
- `log-summary.mjs`（4 项）：导入失败只记可信错误码
- `envelope-check.mjs`（4 项）：压缩请求信封与主请求逐项相等

**验收**：`pnpm type` / `pnpm lint` / `pnpm build` 全通过，三个脚本全绿；
APK `com.deepsleep.app`，versionCode **141** / versionName **1.3.19**。
真机弱网及前后台切换未验证。

## 1.3.18 · 实验线（相册选择结果解析修复）

= 稳定线 1.2.18 全部内容。本版修的是**「相册选完图什么都没发生」**的根因：
`FileChooserParams.parseResult` 在我们自建的 chooser 上会返回 null（真机日志 `code=-1 uris=null`），
现改为手工解析 `ClipData` / `data`，相册走系统 Photo Picker，回调先清空再解析。
## 1.3.17 · 实验线（无扩展名图片 + 版本行）

= 稳定线 1.2.17 全部内容（含压缩相关保持 1.3.16 状态）：

- 按 MIME 接受无扩展名的图片（`IMG_0001` / `temp` 这类名字）
- 设置面板底部显示真实版本号
## 1.3.16 · 实验线（选图不再静默失败 + 图片按真实字节判型 + 全链路诊断）

= 稳定线 1.2.16 全部内容，另含：

- 用量圆环点击压缩的结果提示与 `/compact` 共用（1.3.15 起），本版保持不变
- 诊断链路覆盖压缩相关日志（`compacting` 状态、`compactWithFeedback` 结果）

**本版核心**

- 图片放行与改名按**真实字节格式**判定（修「小红书存图是 WebP 却命名 .jpg」被原样上传）
- `partitionFiles` 逐文件判定 + 四类具体失败文案；chooser 扩展名→MIME 映射；上传 120s 超时与 abort 自查
- 启动记录 Android/WebView 版本与能力位；每次选图一个诊断 ID 串联全链路
## 1.3.15 · 实验线（圆环压缩反馈 + 暂停语义 + 图片通路加固）

= 稳定线 1.2.15 全部内容，另含：

- **点用量圆环即可压缩**：`<span>` → `<button>`，触控区 28px、抑制长按选字；`/compact` 与点击共用
  `compactWithFeedback`（同一条结果提示，重复点击静默）。原来点了没有任何反应
- 压缩进行中禁用按钮；命中「无可压区间」时给出明确提示而不是静默
## 1.3.14 · 实验线（圆环点击压缩 + 图片兜底 + 暂停语义）

- **用量圆环可点击触发压缩**：`ContextMeter` 由 `<span>` 改成 `<button>`，点击立刻 `compactNow`
  （原来只有显示，点了没反应）；压缩中禁用，补 hover / focus-visible
- **老 WebView 图片兜底**：`loadDrawable()` 先 `createImageBitmap`，缺失或失败退回 `<img>` + canvas
- **`pause_turn` / `stop_sequence`**：收白名单；暂停结算为 `stopped`；续写把工具调用与结果原样带上
  （纯工具块的暂停也能续）；报错状态仍不可续；缺 `message_stop` 的兜底同样按暂停处理
## 1.3.13 · 实验线（导入/导出保真收口；与稳定线 1.2.13 同补丁号）

在稳定线 1.2.13 的全部内容之上，含上下文压缩。本轮补的是**导入/导出保真**（两边同源）：

**导出**：拓扑编号（父先于子）、老会话 normalize、树与角色校验、路径安全与去重（含 NFC）、
官方 `nullable` 必填键补齐、`archivedFragments` 原样留存还原（保住 `TIP`/`CONTENT_RISK`/
`PARTIAL_FILE_READ`/`TOOL_IMAGE_SEARCH`/工具状态/`snippet`/图片尺寸）。

**导入**：新增 `paths.ts` 统一 id 规则；附件改按 `export_path` 绑定（不再拆文件名，
`f_a` 曾被截成 `f`）；三阶段绑定（精确 → 前缀兜底 → export_path 权威且缺失时清除猜测）；
NFC 统一与路径占用；v4 无 `fragments` 时按 `message.files[]` 补绑；导入管线改走 `archive.sessionOf`。

**验收**：官方 10 段片段往返全保留；`s.1`、`f_a`、撞名路径、缺原件、NFC 等价名、v4 无 fragments 全通过。
## 1.3.13 · 实验线（导出结构性修复；与稳定线 1.2.13 同补丁号）

导出侧七轮复审后的全部修复（与稳定线同源）：

- **父节点后置**：改为拓扑排序后编号，保证父 id < 子 id
- **老线性会话**：导出前 `normalizeSession()`，避免多个根节点
- **导出前校验**：id 唯一 / 父存在 / 无环 / 根必须 USER / 父子角色交替，脏数据明确报错
- **路径安全**：过滤 NUL 与控制字符、`session.id` 与 `file.id` 白名单
- **路径撞名**：统一分配路径，冲突加序号；`export_path` 与 ZIP 条目严格对应
- **NFC 与扩展名边界**：路径先归一化再去重；扩展名只在最后一段路径查找
- **空附件收尾**、**ZIP32 上限**、**时间合法性**

压缩修复（1.3.12 起）：usage 部分字段可解析、`mergeUsage` 按字段合并、缺 usage 走估算兜底、
窗口可设置（`1400000` / `1.4m` / `300k`）、图文会话可压、`not-shrinking` 修正、判定可解释。
## 1.3.12 · 实验线（压缩修复；与稳定线 1.2.12 同补丁号）

首次 1.3.12 构建复审又发现两处，本版（同一 1.3.12，versionCode 128）修掉：

- **压缩可能越压越大**：`savedTokens` 原用 `Math.max(文本缩减, 附件下限)`，只要有附件结果恒为正，
  任意长摘要都会被接受。改为把附件计入「被替换掉的原文总量」：`textBefore + attachmentFloor - textAfter`。
- **打错字会把窗口设置清掉**：非法输入被解析成 `null` 并写回，等于恢复默认 1M，让 300k 窗口的模型推迟压缩。
  现在只有**空输入**才恢复默认，非法输入保留原设置。

验收脚本补了三条断言：空串→null、非法→null、`1.4m`→1,400,000。

规则：**实验线与稳定线共用补丁号**——稳定线 1.2.12 ↔ 实验线 1.3.12；同一补丁号内用 versionCode 递增区分构建。
## 1.3.12（实验线：修「压缩在部分机型上不起作用」）

三个叠加的原因，全都不是机型性能问题：

1. **`usage` 缺一个字段就整体丢弃**：`parseEvent` 原来要求四个用量字段全是数字，少一个就得到
   `undefined`；而判定遇到 `undefined` 直接判「不压」。现在只要有一个数值字段就接受，缺的补 0 并记下字段名。
2. **导入的历史没有 usage**：官方归档导入的 assistant 消息不带 `usage`，导致这些会话的自动压缩永久失效。
   现在 `usage` 缺失时**复用字符估算**兜底，并标注 `source=estimate`。
3. **窗口写死 1M、没有设置项**：用户把窗口当 300k 或 1.4M 用，代码从未读取。
   现在窗口单一来源 `resolveWindow(model, override)`，设置里可填任意值（留空 = 模型默认，1.4M 写作 `1.4m` 也认）。

配套改动：

- 判定改为可解释的 `evaluateCompaction`：返回 `pressure / threshold / source / triggered / reason`
  （`below-threshold` / `nothing-to-compact` / `already-compacted` / `no-estimate`）
- 防重复压缩从「比时钟」改成「比最后轮次 id」，并兼容旧存档
- 压缩失败不再静默：记录原因，发送照常继续
- 上下文用量仪表复用同一判定，tooltip 显示压力、阈值与来源
- 阈值边界统一为 **严格大于**（`pressure > threshold` 才压），仪表与判定同口径

验收脚本 `frontend/tools/verify-compaction.mjs`（本地跑，不访问真实 API）：
窗口 300k → 阈值 201,696 / 1.4M → 1,120,000；阈值边界、部分 usage、缺 usage 走估算、
压后不重复、切分支隔离、设置持久化、store 集成 共 9 组断言全过。
## 1.3.11（实验线：并入稳定线全部修复 + 上下文压缩）

- 并入 1.2.12 的全部修复：白屏根因（`var()` 内 `dvh` 导致 height=auto）、导入官方归档保留分叉、回车键行为可设置、上传失败归因、日志系统完善与审计修正
- 保留上下文压缩（`/compact`、手动压缩入口、checkpoint 摘要）
- 与稳定线的唯一差别就是压缩功能；其余代码一致
## 1.2.12（白屏根因、分支导入、回车设置、日志完善）

### 白屏（真因已在真机日志上闭环）

- **根因**：`height: var(--app-viewport-height, 100dvh)`。`var()` 的替换在计算值阶段发生，
  引擎不支持 `dvh` 时整条声明「计算值阶段无效」，`height` 取初始值 `auto` —— **不会回退到上一条 `100vh` 声明**。
  `.frame` 是 `position:fixed; bottom:auto; overflow:hidden`，`auto` 高度塌成 0，内容被整块裁掉；
  设置弹窗走 portal 挂在 `body` 上不受裁剪，于是出现「弹窗看得见、底层全白、关掉弹窗全白」
- **最小实验**：`height:123px; height:var(--x,100furlong)` 计算结果是 **0px**（123px 被丢弃）；
  只有把不支持的单位直接写在属性上（非 `var`）才会回退
- **修法**：`100vh` 保留，`dvh` 版本挪进 `@supports (height: 100dvh)`；同样写法在
  `ChatInput.module.css`、`Settings.module.css` 一并修正
- 撤掉此前所有基于错误判据的自动恢复（`recreate()` 阶梯、`web.onPause()`、`INVISIBLE→VISIBLE` 重挂、`LAYER_TYPE_HARDWARE`）

### 回车键行为可设置

- 设置里可选「回车发送」或「回车换行」，`Ctrl/⌘+Enter` 始终发送
- 中文输入法选词不再误发送：`isComposing` + `keyCode 229` 双重判断

### 导入官方归档保留分叉

- 此前只沿 `current_message_id` 取一条链，**重新生成产生的兄弟消息在导入时就被丢弃**
- 现在导入全部消息建树：`parentId` 连父子、沿当前路径写 `selectedChildId`、`rootMessageId` 指向路径根
- 校验：父子角色交替、所有根必须是 USER、id 唯一、无环（迭代标记，非 O(n²)）、深链不递归
- 缺 `current_message_id` 时按同父最大 id 选当前分支（与官方一致）

### 「发你好回报上传失败」

- 错误按 401/402/413/429/网络细分，不再一律叫「上传失败」
- 只有真要传附件时才归到上传；无附件时的运行时缺失（方法不存在/不可迭代）才提示运行环境问题
- Key 校验加 15 秒超时，超时按网络异常提示（此前真机出现 37 秒才报 `Failed to fetch`）

### 清理：稳定线不再携带实验版文案

i18n 里混进了 `compactNow` / `contextCompacting` 等 7 个上下文压缩的键（代码从未引用，是跨分支同步时带过来的）。
稳定线不含压缩功能，这些键已删除，避免用户看到「压缩上下文」却找不到入口。

### 运行日志（按诊断方案完善）### 运行日志（按诊断方案完善）

- 每条带单调序号 `#seq`，前端段与原生段可对齐
- 环形缓冲挤出时记 `dropped`，导出文件开头**声明缺口**
- 异常只记类型名与错误码，不记原文；九宫格只记 `tag.class`，不含元素文本
- 新增 `DiagnosticSnapshot`：视图链 / 窗口层级 / 兄弟视图 / 绘制计数与 `commitVisible` /
  自绘非白‰ / PixelCopy 非白‰ / 地标像素 `minLum+std` / `frameRect`
- 采集约束：主线程只做视图读取，像素统计走后台线程；抓屏限流；`onDestroy` 前 dispose，回调带 `disposed` 检查
## 1.2.11（运行日志 + 白屏修复）

### 运行日志（便于排查）

- **只记事件与计数**：启动、导入进度、请求状态码、错误摘要、渲染进程被杀；**不含对话正文、图片内容、API Key**
- 写盘前脱敏：`sk-…`、`Bearer …`、长 base64、`/data/user/0/…` 与 `C:\Users\<name>` 一律替换
- 三种看法：设置 → 数据管理 →「运行日志」（查看/刷新/复制/导出）；文件 `Android/data/com.deepsleep.app/files/logs/deepsleep.log`；面板里的「导出」走系统保存对话框
- 体积有上限：单文件 2 MB 封顶，超过滚成 `.1`（旧的一份直接删），磁盘占用最多约 4 MB；实测一次十分钟的正常操作约 6.6 KB
- 兜底：渲染期异常由错误边界接管（显示摘要 + 复制），不再留一片白；连续两次启动没走完会进恢复界面（不加载历史，可导出日志 / 清空会话 / 再试一次）

### 白屏修复

- 移动端框架高度补 `100vh` 兜底：老 WebView 不认 `dvh` 时 `height` 会退化成 `auto`，`position: fixed` 的框架塌成 0 高度
- 去掉全部常驻 `will-change: transform`：整页合成层在 `onStop → onResume` 后可能不重绘，DOM 正常但屏幕全白
- 原生：显式 `LAYER_TYPE_HARDWARE`；`onPause/onResume` 驱动 WebView；从后台回来重新挂载一次视图，逼它重建 surface
- 整屏 `backdrop-filter` 移除（Mali GPU 上同样有整层渲染成白的风险）
## 1.2.10（修：历史里有 webp 时长会话发不出去）

从 1.3.x 回移。群里有反馈：长对话报 `messages.40.content.0: You have uploaded an unsupported image`，短对话没事。

- **根因**：图片按 Files API 的 `file_id` 以 `image` 块引用，服务端只认 JPEG/PNG；而客户端接受 webp/bmp/gif 并原样上传。坏 `file_id` 会跟着历史一直重发，所以那个会话再也发不出去；短会话没图，看不出来。
- **修法**：① 上传前用 canvas 把非 JPEG/PNG（以及长边 > 2048）转成 JPEG；② 把「unsupported image」归入附件失效一类，命中后清掉可疑图片的 `serverId` 再重试一次，仍不行就把该会话的图片从上下文里摘掉——本地原图仍在、界面照常显示，只影响上下文；③ 中文提示说明原因。
- **验证**：`tools/unsupported-image-e2e.mjs` 六条断言全过（`chat(0 img) → chat(1 img, 400) → chat(0 img, 成功)`）；转码在浏览器里验过 webp 3000×1500 → jpeg 2048×1024。
本分支是 **1.2.x 稳定线**：功能停在 1.2.8，只随 1.3.x 主线修复严重缺陷回移。
当前版本 **1.2.9**。

## 1.2.9（修：点开图片黑屏、返回键退回新对话）

从 1.3.9 回移。正式线与实验线共用这段代码，两个版本都有这个问题。

- 消息里的图片原本是 `<a href="blob:…" target="_blank">`：WebView 要开新窗口，而
  `onCreateWindow` 只处理 `http(s)`，blob 落到 `return false` —— 新窗口建出来但没有内容，
  于是黑屏；返回键再把页面历史弹掉、SPA 重新加载，表现为「回到新对话」。
- 改为应用内浮层 `MediaViewer`（图片 `img` / 其他 `iframe`），遮罩、✕、返回键都能关；
  返回键用 `pushState + popstate`，关浮层时页面不动、会话还在。普通附件同样走浮层。
- 原生兜底：`onCreateWindow` 对非 `http(s)` 地址改为静默丢弃，不再让 WebView 建空窗口。
- 验证：`frontend/tools/viewer-check.mjs` 在真实浏览器跑完整链路，六条断言全过。

## 1.2.8 及更早

见 `main` 分支的 `docs/CHANGELOG.md`（1.2.8 一节起）。
