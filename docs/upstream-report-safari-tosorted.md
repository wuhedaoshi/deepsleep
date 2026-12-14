# 上游缺陷报告：旧版 iPadOS Safari 无法导入历史对话（`Array.prototype.toSorted`）

> 目标仓库：`deepseek-ai/chat-demo`（`DeepSeek-Chat-Demo`）v0.1.3，commit `8ad7b56`
> 状态：**Issues 已关闭**，只能通过 PR 或其它官方渠道反馈
> 本地修复分支：`wuhedaoshi/chat-demo` → `fix/safari-array-copy-methods`（commit `e646b02`）

## 现象

在 **iPadOS 15.x 及更早**的 Safari 上导入历史对话 100% 失败，界面只显示：

> 文件导入失败，可能是文件格式错误或使用了旧版的对话导出 ZIP 文件，请前往 DeepSeek 重新导出历史对话文件后再次导入。

把 `SettingsDialog.tsx:454-458` 的 `catch` 打出来之后，真实异常是：

```
TypeError: e.messages.toSorted is not a function
  (in 'e.messages.toSorted((e,t)=>e.id-t.id)', 'e.messages.toSorted' is undefined)
```

阶段链（加打点后实测）：

```
14:47:49.316  isZipFile = true
14:47:49.360  首条目 = manifest.json (27B)
14:47:49.370  manifest 版本校验通过
14:47:49.399  importArchive: file=…zip size=618475
14:47:49.424  条目 manifest.json (27B)
14:47:49.432  条目 chat_sessions/e4ca62ef-….json (2316355B)
14:47:49.894  importArchive 抛错: TypeError: e.messages.toSorted is not a function
```

## 原因

`src/services/chat/history/toLocal.ts:239`

```ts
const sorted = file.messages.toSorted((a, b) => a.id - b.id)
```

`Array.prototype.toSorted` 是 **ES2023** 方法，iOS/iPadOS Safari **16.0** 起才支持
（<https://caniuse.com/mdn-javascript_builtins_array_tosorted>）；而 `rspack.config.ts:8`
的构建目标写的是 `safari >= 16`，因此打包时不会降级这个调用。旧系统进入 `buildTree` 即抛错。

同类风险点：

- `src/services/chat/store.ts:871` 的 `.toReversed()`（同为 ES2023）
- 源码中 14 处 `Object.hasOwn`（iOS 15.4 起支持）
- `structuredClone`（iOS 15.4 起支持）

## 影响被放大

`SettingsDialog.tsx:454-458` 把所有异常折叠成同一句提示：

```ts
} catch {
  setStatus({ key: 'historyImportFailed', error: true })
}
```

于是「运行时 API 缺失」被显示成「ZIP 是旧版本」，用户会反复重新导出，问题永远不自愈。

## 已排除的因素

同一个归档（4.72 MB、15 个条目、3 个会话、9 张图片）在以下环境全部通过：

- `checkManifest` / `readSessionIndex` / `readSessionFile`（0.1.3 schema）
- `toLocalSession`（含 0.1.3 新增的 `backupInvalidBranches` / `backupInvalidFiles` 校验）
- `readArchive` + `readEntry` 逐条目全量解压，CRC 与大小正确
- 桌面 Chrome / 新版 Safari / Node

即：**归档完全合法**，失败与文件大小、附件、云盘来源无关；按会话拆成 604 KB 的单会话包同样失败。

同一台 iPad 上，给构建产物内联 ES2023 垫片后，同一个 ZIP 导入成功。

## 建议修复

最小改动（本仓库分支已提交）：

```diff
-  const sorted = file.messages.toSorted((a, b) => a.id - b.id)
+  const sorted = [...file.messages].sort((a, b) => a.id - b.id)
```

```diff
-  for (const [user] of getContextRounds(request.history).toReversed()) {
+  for (const [user] of [...getContextRounds(request.history)].reverse()) {
```

更进一步：

1. `historyImportFailed` 拆成可区分的原因（读取失败 / ZIP 结构不符 / 运行时异常），否则同类问题仍会被误导。
2. 若要继续支持 iPadOS 15：入口加最小垫片（`toSorted`/`toReversed`/`toSpliced`/`with`/`at`/`Object.hasOwn`/`structuredClone`），或把 `rspack.config.ts` 的 `targets` 里 safari 调低交给 SWC 降级。

## 复现步骤

1. iPadOS ≤ 15.x 的 iPad，Safari 打开部署版 0.1.3（<https://deepseek-ai.github.io/chat-demo/>）
2. 设置 → 导入历史对话 → 选任意官方导出的 v3 ZIP
3. 点确认 → 立即出现「可能是旧版的对话导出 ZIP 文件」

## 提交 PR 的方式

Issues 已关闭，用 compare 链接一键发起 PR：

<https://github.com/deepseek-ai/chat-demo/compare/main...wuhedaoshi:fix/safari-array-copy-methods?expand=1>
