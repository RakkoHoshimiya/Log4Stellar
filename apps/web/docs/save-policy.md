# 网页端保存策略与版本历史窗口

本文件记录 Web 端「什么时候写服务端、什么时候产生版本」以及版本历史接口的有界读取行为。
桌面端不受影响：下面的保存默认值只由 `serve-demo.mjs` 注入到 Web 工作台。

## 1. 背景

- 服务端每次文件写入都会在 `storage_file_versions` 插入一个新版本
  （`rustfs-workspace.mjs` 的 `writeVersion`），历史链没有合并或去重。
- VS Code 在 Web 上把 `files.autoSave` 默认成 `afterDelay`，延迟 1000 ms
  （`src/vs/workbench/contrib/files/browser/files.contribution.ts`）。
  两者叠加的结果是：输入时每停顿一秒就多一个服务端版本，一篇长期编辑的笔记能积累出
  几百上千个版本，历史面板也会尝试一次拉取整条链。

## 2. 保存策略（Web 产品默认）

`apps/web/serve-demo.mjs` 在注入工作台配置时把 `configurationDefaults` 设为：

```js
'files.autoSave': 'onFocusChange'
```

这是**默认值**而不是强制设置：用户在设置里显式选择的其他值（包括同步过来的用户设置）
仍然优先。选择的语义如下：

| 场景 | 行为 |
|---|---|
| 普通打字（持续编辑、停顿） | 不写服务端，不产生新版本 |
| 编辑器失去焦点（切换标签/编辑器、点击资源管理器、打开其他面板等） | 自动保存一次，形成一个自然的检查点/版本 |
| `Ctrl+S`、Save All、菜单/命令保存 | 立即写入并产生版本，与以前一致 |
| 浏览器刷新、关闭标签或关闭浏览器 | 未保存的编辑由 hot exit 草稿恢复；浏览器端 `files.hotExit` 默认 `onExitAndWindowClose`，草稿备份存放在本地，不依赖自动保存，也不依赖服务器 |

没有修改 `files.autoSaveDelay`。用户如果明确把 `files.autoSave` 改回 `afterDelay`，
仍按该设置（默认 1000 ms）工作，也仍会在每次保存时产生版本——这是用户显式选择的结果，
设置页里可以自行调大延迟以配合版本历史窗口。

以下数据安全行为未改变：

- 显式保存（`Ctrl+S` 等）直接写入服务端；
- 每次写入仍执行 `If-Match` / 期望版本冲突检测，冲突时保留双方内容为冲突副本；
- 恢复历史版本仍然创建新版本，不回退指针；
- 删除仍进入回收站，不产生破坏性数据丢失。

## 3. 有界版本历史读取

### 接口

`GET`/`HEAD /static/mount/<path>?versions=1[&limit=N]`

| 请求 | 响应 |
|---|---|
| 不带 `limit` | 与旧行为完全一致：从当前版本沿父链回溯到初始版本，返回完整数组（当前版本在下标 0） |
| 带 `limit=N`（`1 ≤ N ≤ 1000`） | 只返回最近 N 个版本。下标 0 **始终是当前版本**（`current: true`），之后依次是更早的父版本 |
| 非法 `limit`（非整数、`< 1`、`> 1000`） | `400 InvalidLimit`（与 `?files=1&limit=...` 的校验一致） |

截断信号：当 `limit` 生效且窗口外还有更早版本时，响应带
`X-Log4Stellar-Versions-Truncated: 1`；没有更多版本时不带该响应头。
服务端只向存储端多取 1 行来判断是否截断，并把多取的那行去掉后再返回；
递归 CTE 同时在深度上设界，不会先把整条链物化出来。后端 `listVersions(path, limit)`
本身也保持对老调用者的兼容：省略 `limit` 仍是完整链。

超过 1000 的显式 `limit` 被拒绝而不是截断，这样调用方不会误以为自己拿到了想要的窗口。
不传 `limit` 的老调用者仍是完整的旧契约；需要上限的调用方（Web 工作台）总是显式传 `limit`。

### 工作台行为

- **版本历史面板**（`extensions/markdown-language-features/src/documentHistory.ts`）
  请求最近 **100** 个版本；如果响应表明被截断，视图顶部显示本地化提示：
  「仅显示最近 100 个版本，更早的版本仍保留但未在此列出。」（en / zh-cn / zh-tw / ja）。
- **历史版本对比**只需要当前版本的元数据，因此请求 `limit=1`，不拉整条链。
- **Office 预览的版本选择器**（`apps/web/workspace-extension/extension.js` 的
  `choosePreviewVersion`）同样只请求最近 100 个版本；被截断时在列表末尾加一个不可选的
  提示行，说明只显示最近 100 个版本。
- 命令 `log4stellar.workspace.versions` 不传 `limit` 时保持返回版本数组（兼容旧调用方）；
  传了 `limit` 时返回 `{ versions, truncated }`，`truncated` 来自上面的截断响应头。

### 明确不做的事

本次**不删除、不清理**已有版本。窗口外的版本仍完整保留在数据库中，仍可以通过
`?revision=<id>` 读取，也可以由显式不传 `limit` 的接口列出。版本存储的长期增长和保留/清理策略
是单独的后续问题，不在本次改动里引入自动删除，以免影响「恢复任意历史版本」的可恢复性。

## 4. 代码位置

- `apps/web/serve-demo.mjs`：Web 的 `files.autoSave` 默认值注入。
- `apps/web/rustfs-workspace.mjs`：`listVersions(path, limit)`，按深度和行数双限界的递归 CTE。
- `apps/web/workspace-files.mjs`：`?versions=1&limit=N` 的参数校验、多取一行与截断响应头。
- `apps/web/workspace-extension/extension.js`：版本命令与预览版本选择器的有界窗口。
- `extensions/markdown-language-features/src/documentHistory.ts`：面板请求窗口、截断提示。

## 5. 测试

- `apps/web/save-policy.test.mjs`：锁住 `serve-demo.mjs` 注入的 `files.autoSave` 默认值。
- `apps/web/workspace-files.test.mjs`：路由对 `limit` 的转发、多取一行、截断头、非法值 400、
  以及省略 `limit` 时的旧行为。
- `apps/web/version-history-ui.test.mjs`：在 VM 中驱动 `extension.js`，验证版本命令与预览
  版本选择器确实请求有界窗口，以及命令在带/不带 `limit` 时的返回形状；同时锁定历史面板的
  窗口大小与四语言的截断提示。
- `apps/web/attachment-versions.test.mjs`：真实 PostgreSQL 场景下验证 `?versions=1&limit=N`
  的窗口、当前版本始终在内、截断头与无 `limit` 兼容（需要 `LOG4STELLAR_IT=1` 与存储配置）。
