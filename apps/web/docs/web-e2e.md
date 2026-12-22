# 工作台真实浏览器冒烟（web-e2e）

[`web-e2e.browser.test.mjs`](../web-e2e.browser.test.mjs) 用 Playwright 驱动真实 Chromium/Firefox/WebKit
打开一个**已部署或本地构建的** Log4Stellar 工作台，覆盖主流程：

1. 打开 `/login` 并登录；
2. 等 Files Explorer 出现，在资源管理器里打开一篇 Markdown 笔记；
3. 确认 Markdown 预览 iframe 渲染出正文；
4. 用编辑器标题栏的一次点击命令（`Reopen as source file` / `Open Source File`）切到源码编辑，
   不可用时退回命令面板（`Reopen as source file`）或 Markdown「Toggle Preview」快捷键；
5. 在正文末尾输入唯一标记，等待自动保存或 `Ctrl/Cmd+S` 成功的文件写入请求；
6. 刷新页面，重新打开同一篇笔记，确认标记仍在（证明写入落到了服务端，而不是只留在编辑器缓冲区）；
7. `LOG4STELLAR_WEB_E2E_LOGOUT=1` 时再走一遍 Accounts → Sign Out。

这个测试**默认跳过**，仅在同时满足以下条件时运行：

- `LOG4STELLAR_BROWSER_IT=1`；
- 提供 `LOG4STELLAR_WEB_E2E_URL`、`LOG4STELLAR_WEB_E2E_USER`、`LOG4STELLAR_WEB_E2E_PASSWORD`。

跳过原因会写进 TAP（`# SKIP ...`），供 CI 的跳过检查识别。CI 现有的 `Web / Browser` 作业只设置
`LOG4STELLAR_BROWSER_IT=1`、不提供部署地址，因此该套件在那里保持跳过，直到接入真实部署 fixture。

## 前置条件

- 仓库根已安装 Playwright（`node_modules/playwright`）和对应浏览器：`pnpm exec playwright install chromium`
  （可选 `firefox` / `webkit`）。`apps/web` 目录内的测试通过 Node 的模块向上解析复用仓库根的
  Playwright，沿用现有 `account-security.browser.test.mjs` 的方式。
- 测试账户**不能开启两步验证**：登录页进入两步验证表单时测试会失败并提示不支持。
- 浏览器必须能解析工作台预览 webview 使用的通配主机并把 TLS 证书当成可信：
  - 服务端由 `LOG4STELLAR_WEBVIEW_HOST` 生成 `https://<uuid>.<host>/...` 的 webview iframe；
  - 自签证书或内网 sslip.io 地址常需要 `LOG4STELLAR_WEB_E2E_INSECURE_TLS=1`（仅 Chromium，给
    Chromium 加 `--ignore-certificate-errors`，否则预览的 service worker 拉取脚本会失败，预览空白）；
  - 无法解析通配域名时（例如工作台本身是 IP 地址），给 Chromium 传
    `LOG4STELLAR_WEB_E2E_HOST_RESOLVER_RULES="MAP *.127.0.0.1.sslip.io 127.0.0.1"`。
- 准备一个**可丢弃的工作区/账号**：测试会向选中的笔记末尾追加 `l4s-e2e-...` 标记，**不会删除**它。
  不要指向真实用户内容。默认选资源管理器根目录第一篇 `.md`/`.markdown`；用
  `LOG4STELLAR_WEB_E2E_NOTE=Welcome.md` 指定根目录下的一篇（子目录里的笔记需要先手动展开，测试只
  从已渲染的树节点里点选）。
- 工作台 UI 语言为英文。测试的浏览器 context 强制 `locale=en-US`，但工作台若被部署配置成别的语言，
  标题栏按钮/菜单文案会改变（命令面板/快捷键兜底也依赖英文标题），此时需先改回英文或用
  `LOG4STELLAR_WEB_E2E_LOCALE` 对齐语言（仅影响页面 locale，不翻译工作台文案）。

## 环境变量

| 变量 | 必需 | 作用 |
|---|---|---|
| `LOG4STELLAR_BROWSER_IT` | 是（`1`） | 打开所有浏览器套件；单独运行本文件也要设 |
| `LOG4STELLAR_WEB_E2E_URL` | 是 | 工作台 origin，如 `https://127.0.0.1:18991`（不带路径） |
| `LOG4STELLAR_WEB_E2E_USER` / `LOG4STELLAR_WEB_E2E_PASSWORD` | 是 | 测试账号；只从环境读取，不写入仓库 |
| `LOG4STELLAR_WEB_E2E_NOTE` | 否 | 工作区根目录下要打开的 Markdown 文件名；不设则取树里第一篇 Markdown |
| `LOG4STELLAR_WEB_E2E_BROWSER` | 否 | `chromium`（默认，Playwright 自带）、`chrome`、`msedge`、`firefox`、`webkit`（Safari 引擎）；`edge`/`safari` 为别名 |
| `LOG4STELLAR_WEB_E2E_LOGOUT` | 否 | `1` 时在最后执行 Accounts → Sign Out 并断言回到 `/login` |
| `LOG4STELLAR_WEB_E2E_INSECURE_TLS` | 否 | `1` 时给 Chromium 加 `--ignore-certificate-errors`，用于自签证书 |
| `LOG4STELLAR_WEB_E2E_HOST_RESOLVER_RULES` | 否 | 原样作为 Chromium `--host-resolver-rules=...`，用于 webview 通配主机名 |
| `LOG4STELLAR_WEB_E2E_HEADED` | 否 | `1` 时以有头浏览器调试；默认无头 |
| `LOG4STELLAR_WEB_E2E_ARTIFACTS` | 否 | 指定失败截图/诊断留存目录；不设时用系统临时目录，成功后自动删除 |
| `LOG4STELLAR_PLAYWRIGHT_MODULE` | 否 | 指定另一份 Playwright 模块，沿用 `account-security.browser.test.mjs` 的约定 |

成功时测试只留下 TAP 日志；失败时错误信息末尾带 `--- web-e2e diagnostics ---`（当前阶段、URL、
标签页、alert、资源管理器文本、所有 frame URL、最近页面错误、截图路径、artifacts 目录）。artifacts
不写进仓库。输出中的 `[web-e2e]` 诊断行会说明实际走到的是哪个浏览器、一次点击命令还是命令面板/
快捷键、以及保存是否由自动保存或 `Ctrl/Cmd+S` 触发。

## 运行

单个浏览器（以 Chromium 为例）：

```sh
LOG4STELLAR_BROWSER_IT=1 \
LOG4STELLAR_WEB_E2E_URL=https://127.0.0.1:18991 \
LOG4STELLAR_WEB_E2E_USER=alice \
LOG4STELLAR_WEB_E2E_PASSWORD='<test account password>' \
LOG4STELLAR_WEB_E2E_INSECURE_TLS=1 \
node --test apps/web/web-e2e.browser.test.mjs
```

在 `apps/web` 目录里也可以使用脚本（`test:e2e` 会替你设置 `LOG4STELLAR_BROWSER_IT=1`，仍需
`LOG4STELLAR_WEB_E2E_*` 变量；`test:e2e:matrix` 等同一次矩阵运行）：

```sh
LOG4STELLAR_WEB_E2E_URL=... LOG4STELLAR_WEB_E2E_USER=... LOG4STELLAR_WEB_E2E_PASSWORD=... \
  pnpm --dir apps/web test:e2e
```

浏览器矩阵（Chrome/Edge 默认，Firefox/Safari 可选）：

```sh
LOG4STELLAR_BROWSER_IT=1 \
LOG4STELLAR_WEB_E2E_URL=https://workbench.example.test \
LOG4STELLAR_WEB_E2E_USER=alice \
LOG4STELLAR_WEB_E2E_PASSWORD='<test account password>' \
node apps/web/test-support/e2e-matrix.mjs chrome,msedge,firefox,webkit
```

- 不传浏览器参数时矩阵是 `chrome,msedge`；也可用 `LOG4STELLAR_WEB_E2E_MATRIX` 指定。
- 未安装的浏览器/通道（例如 Linux 上的 `msedge`）会被标为 `unavailable` 并跳过，不算失败；一个浏览器
  都没跑成时矩阵以非零退出。
- 矩阵使用 `node --test --test-reporter=spec`，逐个浏览器串行运行，每个浏览器都会单独打印
  `=== workbench browser smoke: <browser> ===` 和结果汇总。

`LOG4STELLAR_BROWSER_IT=1` 单独运行全量浏览器文件时，本套件因缺少 E2E 变量会按第二条跳过原因跳过，
不会影响 `account-security.browser.test.mjs`：

```sh
LOG4STELLAR_BROWSER_IT=1 node --test apps/web/account-security.browser.test.mjs apps/web/web-e2e.browser.test.mjs
```

## 对接本地构建/已有发布包

测试本身只认 `LOG4STELLAR_WEB_E2E_URL`，不写死任何本机路径。要对着本地发布包练习，按
[README](../README.md#隔离环境最小启动) 临时起一个隔离实例即可：

1. 用 Node 24 运行发布包里的 `server/create-account.mjs` 建一个临时账号（密码走 stdin，只放环境变量，
   不落仓库）。
2. 临时目录里放笔记（例如根目录 `Welcome.md`）、证书和 auth 目录，起 `server/serve-demo.mjs`；设置
   `LOG4STELLAR_STORAGE_BACKEND=local`、`LOG4STELLAR_WORKSPACE_ID`、`LOG4STELLAR_WEBVIEW_HOST=127.0.0.1.sslip.io`
   （让预览走可解析的通配主机）。
3. 运行上面的单浏览器命令，指向该临时实例的地址，并带上
   `LOG4STELLAR_WEB_E2E_INSECURE_TLS=1` 与
   `LOG4STELLAR_WEB_E2E_HOST_RESOLVER_RULES="MAP *.127.0.0.1.sslip.io 127.0.0.1"`。
4. 结束时停止测试服务并删除临时目录；不要留下运行中的服务或带凭据的脚本。

若测试只报「markdown preview webview did not render」而登录、资源管理器都正常，先检查
`LOG4STELLAR_WEBVIEW_HOST` 生成的通配主机能否解析、证书是否被浏览器信任（见「前置条件」），这通常
是部署/本地 TLS 环境问题，而不是工作台功能问题。
