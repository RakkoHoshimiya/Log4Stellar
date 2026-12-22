# PWA 安装与静态应用外壳缓存

本文说明 Log4Stellar Web 端新增的 PWA 清单、图标与同源 service worker 的边界。
它只改善「安装到桌面 / 已加载静态资源复用」，**不改变** Web 端「离线只读、范围仅限当前页面
已加载内容」的产品范围，也不把离线只读升级成离线编辑。离线编辑的既有契约见
[web-offline.md](web-offline.md)，该契约当前仍未接入工作台。

## 文件与路由

| 文件 | 作用 |
|---|---|
| `resources/server/manifest.json` | Log4Stellar 的 Web App Manifest：`name`/`short_name` 为 `Log4Stellar`、`start_url` 与 `scope` 为 `/`、`display: standalone`、主题色/背景色与 192/512 图标 |
| `resources/server/code-192.png`、`code-512.png` | 由 `resources/server/log4stellar.svg` 生成的 Log4Stellar 图标（192×192、512×512 PNG）。文件名沿用上游 `code-*` 是因为 `build/gulpfile.vscode.web.ts` 与工作台模板按该名字引用；内容已替换为品牌图标，不再使用上游 Code 图标 |
| `src/vs/code/browser/workbench/workbench.html` | apple 标题改为 `Log4Stellar`，apple-touch-icon 指向品牌图标，并声明 `theme-color` |
| `apps/web/service-worker.js` | 同源 service worker（以 `type: 'module'` 注册），策略与缓存范围见下 |
| `apps/web/pwa-client.js` | 极小的注册客户端：`navigator.serviceWorker.register('/service-worker.js', { scope: '/', type: 'module' })` |
| `apps/web/pwa-policy.mjs` | 纯策略模块：可缓存路径分类、请求过滤、缓存名与工作台 HTML 注入。worker、网关和测试共用同一份规则 |

`apps/web/auth-gateway.mjs` 在会话闸门**之前**提供以下同源路由（都是公开的代码或品牌资源，
不读取会话、不访问工作区）：

| 路由 | 内容 |
|---|---|
| `/service-worker.js` | service worker 源码；`Cache-Control: no-store`，带 `Service-Worker-Allowed: /` |
| `/pwa-policy.mjs` | worker 导入的纯策略模块；`Cache-Control: no-store` |
| `/pwa-client.js` | 注册客户端；`Cache-Control: no-store` |
| `/manifest.json` | Web App Manifest；`Cache-Control: no-cache` |
| `/code-192.png`、`/code-512.png`、`/favicon.ico` | 品牌图标 |

gateway 在 `/` 的最终工作台 HTML 上（通过会话闸门之后、`await next()` 返回时）改写 apple 标题、
manifest / apple-touch-icon / favicon 链接，并追加 PWA 注册脚本。登录页与账户页不会进入这个分支。

浏览器要求安全上下文（HTTPS 或 localhost）才能注册 service worker；Web 服务本身已经只接受规范
HTTPS origin，因此部署不需要额外开关。

## 缓存范围（白名单）

service worker 只处理同源、GET、非导航的静态资源请求，路径必须位于以下前缀之一：

- `/static/build/`
- `/static/extensions/`
- `/static/resources/`

此外还要求：

- 请求没有 `Range`、没有 `Authorization`，且 `request.cache !== 'no-store'`；
- 不以 `no-cors` 模式发出（排除 opaque 响应）；
- 路径中不含 `%`、反斜杠、空段或 `.`/`..` 段（拒绝编码后的目录穿越，例如
  `/static/build/%2e%2e/static/mount/x`）。

采用**网络优先、失败回退缓存**：在线时总是取最新构建产物，响应为 `200`、`type === 'basic'`、
不含 `Set-Cookie` 且没有 `Cache-Control: no-store` 时写入缓存；断网或网络失败时才回退到已有缓存。
安装（`install`）阶段不预缓存任何文件，避免在尚未加载页面时误缓存未知内容。

普通同源静态请求会按浏览器默认带上 Cookie，因此 Cookie 不构成排除条件；安全性来自前缀白名单
与网关在会话闸门之前提供这些公开资源这一事实。带 `Authorization` 的请求则一律跳过。缓存不按账号
分区，所以任何用户相关内容都绝不能进入这些前缀。

## 永不缓存

以下内容不在白名单内，service worker 不拦截、不读取、不写入 Cache Storage：

- 工作台 HTML、登录页、第二因素页、账户安全/租户管理 HTML（导航请求 `mode === 'navigate'` /
  `destination === 'document'` 直接跳过；路径也不在白名单内）；
- `/api/*`（包括 `/api/session`、账户安全与租户 API）；
- `/static/mount/*`（用户工作区文件）；
- `/sync/*`、`/git/*`、`/login`；
- 任何带 `Range`、`Authorization` 或 opaque/no-cors 的请求，以及 `Cache-Control: no-store` 或带
  `Set-Cookie` 的响应；
- `/static/build/` 等前缀之外的任何路径（含 `/manifest.json`、`/pwa-client.js` 等网关根路由）。

缓存键是完整请求 URL（含查询串）；不缓存 HTML、不存储用户内容、不存储任何会话/令牌。

## 缓存版本与清理

缓存名为 `log4stellar-pwa-static-v1`（`PWA_CACHE_NAME`），清理前缀为 `log4stellar-pwa-`
（`PWA_CACHE_PREFIX`）。worker 激活时删除前缀匹配但名称不等于当前缓存名的旧缓存，并调用
`clients.claim()`；安装时调用 `skipWaiting()`，使新 worker 尽快接管。若以后修改缓存结构或要
强制丢弃旧静态资源，提升 `PWA_CACHE_NAME` 的版本号即可——旧缓存会在下一次激活时清理。

由于网络优先，普通构建产物更新不需要提升版本；断网回退时看到的是上次成功缓存的那一版。

## 与离线只读的关系

- 现有「离线只读」仍只覆盖当前页面已加载的内容；本 service worker 只缓存公开静态资源，
  不缓存工作台 HTML，因此**断网后刷新或重新打开 `/` 不能仅靠它启动完整工作台**。
- 本改动不缓存、不写入任何用户文档、工作区文件或 API 响应，也不安装任何离线写入/回放队列。
- `docs/web-offline.md` 中的离线编辑模块与回放契约仍然未接入工作台；PWA 安装不会改变这一点。

## 发布打包与校验

- `apps/web/build-web-release.mjs` 的 `serverFiles` 已包含 `service-worker.js`、`pwa-client.js`、
  `pwa-policy.mjs`；同时把 `resources/server/` 下的 manifest、图标与 favicon 复制到发布包的
  `server/resources/server/`，供 gateway 以 `./resources/server/` 解析。
- `apps/web/verify-web-release.mjs` 的隔离冒烟会在未登录状态请求 `/service-worker.js`、
  `/pwa-client.js`、`/pwa-policy.mjs`、`/manifest.json`、`/code-192.png`，并在登录后的工作台
  HTML 中断言品牌 apple 元数据与 `log4stellar-pwa-client` 注入。
- 单元测试：`apps/web/pwa-shell.test.mjs`（缓存分类、请求过滤、manifest 与图标尺寸、工作台模板、
  HTML 注入幂等性、预登录路由与 session 闸门）。相关既有测试：`auth-gateway.test.mjs`、
  `web-release.test.mjs`。

```sh
cd apps/web
node --test pwa-shell.test.mjs auth-gateway.test.mjs web-release.test.mjs
```
