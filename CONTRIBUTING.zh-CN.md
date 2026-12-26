# 贡献指南

本仓库是 OpenChamber guest 扩展。宿主不编译 TypeScript，只读取已提交的 `panel/main.js` 与 `service/main.js`。如果你有本地检出，运行时契约见 `AGENTS.md`（该文件有意不跟踪）；下面这些公开规则是贡献时必须遵守的部分。

## 范围

本仓库是 OpenChamber guest 扩展：一个沙箱面板加一个本地 Node 服务。改动必须保持面板与服务契约同步。面板只能使用 `host.*`；不能 `fetch`、不能用 XHR、不能碰 `localStorage`、`sessionStorage`、IndexedDB 或 cookie，也不能直连本地服务。它只通过 `host.storage` 存三个实例作用域的值：首开标记、Token 口径与已展开额度卡键集合（见[配置文件](#配置文件)）。

## 本地环境

- Bun 1.4 或更高版本。
- OpenChamber 2.5.0 或更高版本。
- 本仓库的检出。没有开发服务器或监听模式。上游图标自动发版链路见[安装、版本、CI](#安装版本ci)。
- Bun 只用于构建已提交的产物：OpenChamber 不编译 TypeScript，安装时只读取磁盘上的 `panel/main.js` 与 `service/main.js`。
- Node 22+ 必须在 `PATH` 上（本地测试前置）：`tests/service-bundle.test.ts` 用真实 Node 启动磁盘上的 `service/main.js`，找不到 Node 时该测试直接失败而不是跳过。CI 用 `actions/setup-node@v7` 提供 Node 22。宿主安装不需要系统级 Node——服务由宿主 runtime 启动；Bun 只是构建/测试工具，源码级服务测试仍在 Bun 下运行。

```bash
bun install
```

锁文件必须同步。CI 使用 `bun install --frozen-lockfile` 安装。

## 构建

```bash
bun run build          # panel/main.js 与 service/main.js
bun run build:panel    # 只构建面板
bun run build:service  # 只构建服务
bun run typecheck      # tsc --noEmit
bun run icons:sync     # 从 yetone/magpie main 强制同步图标（--force）
bun run icons:release  # 语义图标发版：同步、递增版本、重建（见「安装、版本、CI」）
```

- `panel/main.js` 是 classic IIFE。沙箱 iframe 不能加载 ESM。
- `service/main.js` 用 `--node` 构建；保留 ESM 与 Node 内置模块。
- `jsonc-parser` 必须从 `jsonc-parser/lib/esm/main.js` 显式导入（见 `src/shared/config-document.ts`）。根导入在 Bun 的 `--node` 目标下会解析到 UMD 入口，把内部相对 `require('./impl/*')` 留在单文件产物里，宿主 Node 启动时报 `MODULE_NOT_FOUND`。构建成功不代表产物能在 Node 下运行；`tests/service-bundle.test.ts` 就是这条陷阱的回归测试。
- 两个产物都要提交。改了源码却没有重建产物，视为未完成。
- 构建脚本不创建输出目录。新增输出目录时，先提交其中的第一个产物，或在构建前手动建目录。
- `bun run build` 只产出上面两个 JS 文件。`panel/index.html` 与 `panel/styles.css` 是静态包文件：`index.html` 链接样式表。它们不是构建产物。包内没有字体资产，样式表也没有 `@font-face` 规则；面板在运行时为自带的界面字族声明 `@font-face`，并从已批准的 jsDelivr 源载入字体文件。
- 两份图标生成物是源码输入，不是构建输出，必须提交；同步后自动执行 `bun run build:panel`。`providerIcons` 进入 `/config` 与配置模板，所以 `bun run build` 里 `service/main.js` 也会重建。
- 面板产物 `panel/main.js` 必须小于 1.5 MiB（`1536 * 1024` 字节），由测试断言（2026-12-14 随面板携带网关完整图标集从 900KB 上调）。

### 图标同步

- `bun run icons:sync` 强制执行 `bun tools/icons/sync.ts --force`；没有环境变量开关。
- `tools/icons/sync.ts` 从 yetone/magpie 的 `main` 分支真实拉取：先请求 GitHub API `commits/main` 条件请求，ETag 或 sha 未变就跳过；失败时依次回退 `git ls-remote` → HTTP `info/refs` 与 commits atom 的备用解析 → 完整 codeload 快照并按固定 sha 取源 → 仓库里已提交的旧完整生成对。这是实现全量回退的手段，不是新的同步入口。HTTP 拉取在 `Content-Length` 与流式响应体上均强制执行 `DEFAULT_FETCH_MAX_BYTES`（16 MiB，`tools/icons/cache.ts`），codeload 流式白名单归档解压强制执行 `MAX_ARCHIVE_COMPRESSED_BYTES`（256 MiB）、`MAX_ARCHIVE_STREAM_BYTES`（512 MiB）、`MAX_ARCHIVE_RETAINED_BYTES`（64 MiB）、`MAX_TAR_ENTRIES`（50,000）与 `MAX_TAR_ENTRY_BYTES`（8 MiB，`tools/icons/cache.ts`、`tools/icons/sync.ts`）。
- `tools/icons/sync.ts` 会读取可选环境变量 `GITHUB_TOKEN` 或 `GH_TOKEN`，经 `fetchCommit`（`tools/icons/cache.ts`）附加 `Authorization: Bearer` 请求头。仅在未提供 Token 时才匿名发出条件请求，此时仍受 GitHub 出口 IP 配额限制；官方只保证正确带 `Authorization` 头的 304 不计入 primary rate limit，secondary 限制仍适用（[官方说明](https://docs.github.com/en/rest/using-the-rest-api/best-practices-for-using-the-rest-api#use-conditional-requests)）。
- 下载并发 8–16；SVG 404 时改取同名 PNG。
- 解析 magpie 的 presets、market、agent、googleApps、accountCards，以及 2026-12-14 新增的 `internal/provider/plugin_usage.go` 的 `movedCards`（12 个内置渠道映射）与 `internal/gui/assets/providericons.js` 的 `MORE_ICONS`（92 个自定义渠道可选图标，仅进入 `ICON_NAMES`/`GENERATED_LOGOS`，不写入 `PROVIDER_ICONS`）；解析阶段通过 `parseStringConstants`（`tools/icons/parse.ts`）解析包级与跨包导出字符串常量，并通过 `parsePackageAgentIcons`（`tools/icons/parse.ts`，由 `tools/icons/sync.ts` 调用）跨文件解析 `internal/agent/*.go` 中的辅助结构体、工厂函数与字段赋值；数量下限不变：presets ≥ 40、agent ≥ 30、market provider ≥ 10、下载图标 ≥ 40，不为 googleApp/accountCards 新增门槛；任一步失败整体回退到上一次结果，只发一条告警。GitHub Contents API 单目录返回 1,000 项时切换 `git/trees/<sha>?recursive=1`，再失败回退 codeload 快照。
- 生成物是 `src/shared/provider-icons.generated.ts` 与 `src/panel/logos.generated.ts`：固定排序，内嵌来源仓库、`main` 分支与提交 sha（以生成物头部为准），以及「图标归各自所有者，MIT 来自 yetone/magpie」的归属声明，不含时间戳。不要手改，改动只能来自 `bun run icons:sync`。
- 缓存在 `.cache/magpie-icons/`，已被 `.gitignore` 排除，不提交。
- 渲染：PNG 与带 `-color` 后缀的图标是彩色（data URI `<img>`），其余图标用 `currentColor` 遮罩；彩色图标没有 `-color` 变体时显示为剪影，这是选定的代价。`<img>` 渲染的图标经 `src/panel/app.ts` 的 `markNode` 内 `toneCheck` 处理：以 24×24 canvas 检测单色近黑/近白图像（如 `voyage-color`），在 `load` 时原地替换为 `currentColor` 遮罩以适配浅/深色主题；无 2D canvas 环境静默保留原图。`generic` 是本项目自绘的兜底字形，不来自生成物。
- 解析链（`src/shared/quotas-view.ts` 的 `logoFor`，共五步）：`providerIcons` 覆盖（`config.jsonc`）→ 网关卡片 `icon`（解码自 `GET /v1/magpie/quotas` 的 `SubscriptionQuota.icon`；仅当打包产物确实带该名字才生效，尾随 `.svg` 忽略；未打包名如 `file:...` 静默跳过）→ 生成的映射 → 与 id 同名的打包文件（`id`、`id-color`、`id.png`；PNG 图标 `base` 与 `base.png` 两种别名都可命中）→ `generic`。每一步只有已打包的图标名能生效，坏名静默落到下一步。本机自定义渠道（例如自建 OpenAI 兼容端点）若网关未给出 `icon`，需要时在 `providerIcons` 里自行覆盖。

面板入口是 `src/panel/main.ts`（`connectHost()` 与挂载）。面板实现是 `src/panel/app.ts`（`mountPanel`）。运行时语言包由 `app.ts` 导入，并在构建期内联进 `panel/main.js`。在 `app.ts` 中，各类面板错误（用量、配额、配置读取与卡片排序写盘失败）统一以结构化 `ErrorDescriptor` 保存并经 `formatErrorDescriptor` 格式化，确保语言切换时错误横幅、内联 `.usage-error` 卡片与状态提示无需重拉即可实时重译。

## 字号（fontScale）

面板使用宿主的字体栈：`--oc-font` 与 `--oc-mono` 来自 OpenChamber 的主题。由于 guest iframe 无法看到宿主文档的 `FontFace` 集合，扩展包本身不附带任何字体文件或字体许可，静态样式表也不含 `@font-face` 规则，而是由 `src/panel/fonts.ts` 在运行时为 OpenChamber 内置字族（Inter、Noto Sans、Fira Code 等）动态声明对应的 `@font-face` 规则，并从 `contributes.origins` 声明的 jsDelivr 源加载 Latin WOFF2（安装弹窗会提示用户批准该源）；自定义或系统字族回退本地字体。`fontScale` 只控制大小，不决定用哪款字体。

`config.jsonc` 接受 `fontScale`：50–200 的整数，默认 100。样式表默认根字号为 `87.5%`（在 `16px` 浏览器默认字号下等效 `14px`，并随浏览器默认字号缩放）；字号按 12px 设计稿编写，因此 100 是旧尺寸的 14/12。根字号为 `87.5% × fontScale / 100`，面板所有字号均为 rem。

```json
{
  "baseUrl": "http://127.0.0.1:3425",
  "refreshSeconds": 60,
  "fontScale": 100,
  "language": "auto"
}
```

它是面板对 OpenChamber 界面字号设置的手动等价物：SDK 2.5.1 的 `HostReadyContext` 只传 font、mono 与 radius，`applyHostReady` 给 guest 根写 `0.875rem`，面板随后在每次 `onReady` 后按缩放值覆盖；设置弹窗直接通过滑块与数字输入框调整 `fontScale` 百分比。

契约：

- 非法值（非整数或越界）回退 100 并置 `fontScaleInvalid`。`GET /config` 回传 `fontScale` 与 `fontScaleInvalid`，设置弹窗显示可见提示，端点与 API 密钥不受影响。
- `POST /config/order` 只合并 `cardOrder`，保留 `fontScale`；`POST /config/save` 保存后立即应用新的 `fontScale`。
- 图表标签与 `fontScale` 无关：30 天 7 个 `MM-DD` 标签，24 小时 6 个 `HH` 标签。
- 覆盖：`tests/config.test.ts`（解析与回退）、`tests/service.test.ts`（`/config` 回报）、`tests/panel-host.test.ts`（重复 ready 后的根字号、无效提示、图表标签的文本、固定数量与 `fontScale` 无关）。

## 配置文件

唯一的配置文件是 `$XDG_CONFIG_HOME/openchamber-magpie-usage/config.jsonc`；没有 `XDG_CONFIG_HOME` 时是 `~/.config/openchamber-magpie-usage/config.jsonc`。Windows 使用同一 `~/.config` 布局，例如 `%USERPROFILE%\.config\openchamber-magpie-usage\config.jsonc`。旧的 `config.json` 从不被读取、复制、改名或迁移；两者同时存在时只用 `config.jsonc`。从旧文件名迁移必须手动完成，见 [docs/config-migration.md](docs/config-migration.md)。

文件是 JSONC：

- 允许 `//` 行注释与 `/* */` 块注释；字符串里的 `//` 与 `/*` 不算注释。
- 拒绝尾随逗号。拒绝重复的顶层键（更深层的重复允许）。所有语法错误都会被收集；不检查 `errors` 就绝不信任容错解析器给出的半截值。
- 允许单个前导 UTF-8 BOM，`cardOrder` 编辑会保留它。第二个前导 BOM，或第一个字符之后任何位置出现 BOM，仍按语法错误处理。
- 未知顶层键解析时被忽略，在 `cardOrder` 编辑时逐字节保留。
- 严格 JSON 原样有效，不会被重排格式。`POST /config/order` 只替换根级 `cardOrder` 的值；`POST /config/save`（`mode: 'form'`）使用 `setConfigValuesText` 就地更新 9 个字段（或 `mode: 'raw'` 在 `validateRawConfigText` 校验后按原文本写入）。两者均用 `jsonc-parser` 编辑，被替换值之外的注释、未知键、缩进与 CRLF/LF 换行逐字节保留；`cardOrder` 数组内部的注释可能丢失，生成的模板对此有说明。
- `apiKeyEnv` 接受 `null` 或匹配 `/^[A-Za-z_][A-Za-z0-9_]*$/` 且最长 `128` 字符的合法环境变量名（`parseApiKeyEnvValue`）。运行时 `resolveEffectiveApiKey` 优先读取 `env[apiKeyEnv]`（去首尾空白并校验），未设置或为空时回退使用 `apiKey`。

创建与存储：

- 首次打开：文件确实缺失且实例作用域的宿主存储标记 `openchamber-magpie-usage:v1:config-initialized` 不存在时，面板调用一次 `POST /config/create`，拿到完整的双语模板。标记已存在而文件后来被删除时，面板不会重建，设置弹窗改为显示创建按钮。
- 面板仅通过 `host.storage` 保存三个实例作用域键：首开标记 `openchamber-magpie-usage:v1:config-initialized`、Token 口径偏好 `openchamber-magpie-usage:v1:tokens-with-cache`（同时驱动 TOKEN 指标与趋势图的输入柱高、图例和柱提示框渲染）与已展开额度卡键集合 `openchamber-magpie-usage:v1:open-cards`。没有 `localStorage`、`sessionStorage`、IndexedDB 或 cookie；`open-cards` 仅保存已展开的卡片键集合，三者都绝不存配置内容、路径、API 密钥或卡片排序。首开标记读写失败时，面板既不自动创建，也不当作首次安装；设置弹窗里的手动按钮照常可用。Token 口径偏好读写失败时，面板静默回退默认值（默认含缓存），不阻塞使用。`open-cards` 读写失败时，面板静默回退默认行为（默认展开前 2 张卡片），不阻塞面板使用。
- 文件缺失时重排卡片或保存设置是明确的例外：它们会按当前顺序/设置创建模板。
- 面板读取 `/config` 失败（服务错误或结构异常）时，设置弹窗状态显示 `config.status.unchecked`（`Unable to check`/「无法检查」，warning 色调，且顶部齿轮按钮显示提示圆点）而不是文件 `invalid`；`config.loadFailed` 显示原因，不回显上游原文。失败优先于上一次的有效性：旧的 `Valid` 不会存活到证明它的失败之后，下一轮读取成功即恢复真实状态。usage/quotas 请求失败不会把有效配置变成 `Unable to check`；失败期间不写存储、不触发创建，也不用陈旧的 `missing` 报告发起创建。

写入与恢复：

- 同一服务进程内的所有写入跑在同一条 promise 链上。文件保留原权限（读不到时 0600）；服务新建的文件在平台支持时为 0600。
- `POST /config/order` 只编辑根级 `cardOrder` 的范围；`POST /config/save`（`mode: 'form'`）通过 `setConfigValuesText` 就地编辑 9 个字段，`mode: 'raw'` 经 `validateRawConfigDocument` / `validateRawConfigText` 校验后按原文本写入（请求体上限 256 KiB）。其他字段、未知键、数组之外的注释、缩进与 CRLF/LF 换行逐字节保留。
- 新建是排他的（硬链接，失败时回退到排他 `wx` 打开），期间出现的文件绝不会被覆盖。发布前重读文件：`POST /config/order` 按原文本比对，`POST /config/save` 支持 `expectedRevision`（UTF-8 原文的 SHA-256 十六进制摘要）与 `expectedText`（传 `null` 要求文件仍缺失），不一致就返回 409 `config-conflict`；与其他进程的竞态无法被绝对排除。
- 若 `POST /config/save` 修改了 `baseUrl`、`apiKey` 或 `apiKeyEnv`，服务立即清空内存中的额度卡片缓存（`lastGoodCards`、`lastGoodAt`、`lastFreshAt`），面板在关闭弹窗后立即重拉用量与配额。
- 结构损坏的文档（语法错误、重复顶层键、根不是对象）在 `POST /config/order` 或 `POST /config/save`（`mode: 'form'`）时原地重建：完整九字段模板 + 提交的值/顺序（其中 `baseUrl`、`apiKey`、`apiKeyEnv` 作为同一保守恢复组处理），再把旧原文经 `redactApiKeysInText` 将明文 `apiKey` 字符串替换为 `"[REDACTED]"`（保留 `null` 与 `apiKeyEnv`）后，逐行追加为带双语脱敏标记（`apiKey redacted` / `apiKey 已脱敏`）的 `//` 注释。不生成 `.bak`，也不删除旧备份。有效 JSONC 上的字段值错误不重建——只改对应字段。读不到、权限不足或非普通文件的路径绝不被覆盖，也绝不报成功。
- 服务把 `{ at, restored, defaulted, previousText: 'appended-comments' }` 记在内存里直到重启；回报中绝不含旧原文，也绝不含任何由密钥推导出的内容。
- 安全边界：`GET /config` 与 `/v1/magpie/*` 只给出 `apiKeyConfigured` 布尔值及密钥来源元数据（`apiKeyEnv`、`apiKeySource`、`apiKeyEnvPresent`），绝不返回密钥原文或环境变量值；`GET /config/raw` 与 `POST /config/save` 是供设置弹窗编辑使用的授权配置接口，传输 `values.apiKey` 与 `rawText`，`POST /config/test` 是授权设置草稿检测端点，仅在当次探测中使用提交的草稿凭据，绝不记录或回传密钥与上游响应体。面板只在设置弹窗打开期间把 `apiKey` 保存在弹窗内存中，关闭、取消、保存或销毁时立即清除。

厂商标识（`providerIcons`）：

- 根级宽松映射：键是 provider 名最后一个 `/` 之后的部分，值是已打包的图标名。最多 200 项，键与值各不超过 80 字符；键可以是任意 own 字符串键（`__proto__`、`constructor` 只作普通映射），值不是对象时整体丢弃，坏项静默丢弃，未知图标名由面板静默忽略。它不产生新的 `invalid`，不改变设置弹窗状态头。
- 新建文件的九字段模板默认带 `{ "~keys": "magpie" }`。已有有效文件不会被自动加上该字段，缺该字段的文件生效值为空映射；需要时可在设置弹窗或配置文件中自行添加。结构损坏重建时，旧 `providerIcons` 映射能从原文证明完整就原样保留，只有无法恢复时才回退模板默认 `{ "~keys": "magpie" }`。
- `GET /config` 回报 `providerIcons`，内容不含任何由密钥推导的信息。
- 结构损坏重建时，`providerIcons` 只从可证明完整的根级对象恢复并只保留其中的有效字符串项，否则回退模板默认；其余字段的恢复行为不变。

低配额预警阈值（`lowQuotaThresholds`）：

- 根级宽松映射：键是 provider 名最后一个 `/` 之后的部分，值是剩余配额低额度预警百分比（`0` 到 `100` 的有限数值，支持小数）；未单独配置的供应商回退 `10%`。最多 200 项，单键不超过 80 字符；键可以是任意 own 字符串键（`__proto__`、`constructor` 只作普通映射），宽松读取时非对象整体丢弃、坏项静默丢弃且不产生新的 `invalid`，而在表单或原始配置严格校验时会拒绝非法项。
- 新建文件的九字段模板默认带 `{}`。已有有效文件不会被自动加上该字段，缺该字段时生效值为 `{}`（所有供应商使用 `10%`）。结构损坏重建时，`lowQuotaThresholds` 只从可证明完整的根级对象恢复并保留其中的有效数值项，无法恢复时回退模板默认 `{}`。
- `GET /config` 回报 `lowQuotaThresholds`，内容不含任何由密钥推导的信息。

覆盖：`tests/config.test.ts`（`providerIcons` 宽松对象解析）、`tests/config-document.test.ts`（检查、恢复、`setCardOrderText`、`setConfigValuesText`、`validateRawConfigDocument`）、`tests/icons-parse.test.ts`（图标同步：Go/JSON 五源的解析夹具（`tests/fixtures/icons/`），外加 `movedCards`、`MORE_ICONS` 的内联夹具、`parseStringConstants` 包级与跨包字符串常量解析及 `parsePackageAgentIcons` 跨文件 `internal/agent/*.go` 辅助结构体/工厂函数/字段赋值解析、Contents API 1,000 项截断切换 `git/trees` 的回退、HTTP 与流式白名单归档安全上限（`DEFAULT_FETCH_MAX_BYTES` 16 MiB、`MAX_ARCHIVE_COMPRESSED_BYTES` 256 MiB、`MAX_ARCHIVE_STREAM_BYTES` 512 MiB、`MAX_ARCHIVE_RETAINED_BYTES` 64 MiB、`MAX_TAR_ENTRIES` 50,000、`MAX_TAR_ENTRY_BYTES` 8 MiB）、缓存/ETag/未变跳过/失败回退、并发文件锁、SVG 转 PNG、来源数量阈值、生成物变更后的构建与原子回滚、可复现性）、`tests/icons-release.test.ts`（发版驱动：语义 diff、semver、双语说明、快照恢复、dry-run、构建失败回滚；离线内存运行时）、`tests/service.test.ts`（`GET /config` 密钥来源上报、`GET /config/raw`、`POST /config/create`、`POST /config/order`、`POST /config/test`、`POST /config/save` 含 `apiKeyEnv` 缓存失效）、`tests/service-bundle.test.ts`（真实 Node 启动产物后的 `/config`、`/config/raw`、创建、顺序写盘与 `/config/save`）、`tests/quotas-view.test.ts`（`logoFor` 五步图标解析链与 `icon` 解码）、`tests/panel-bundle.test.ts`（面板产物断言）、`tests/panel-host.test.ts`（顶部设置触发器与弹窗、面板配置与配置代码双视图、分组卡片与默认折叠高级区及自定义项计数、校验失败自动展开、共享 `#settings-active-providers` datalist、动态行 `aria-invalid`/`aria-describedby` 绑定、密钥来源状态栏与连接测试按钮/结果卡片、`cardOrder` `orderHint` 提示与图标按钮、帮助链接与校验结果卡片、保存与立即生效、冲突与创建流程、读取失败状态与面板时序）。

## 测试

```bash
bun test
bun test tests/quotas.test.ts
bun run check   # 类型检查 -> 构建 -> 全部测试
```

`bun run check` 的顺序由 `package.json` 固定为 typecheck → build → test：先构建再测试，让测试（尤其是产物测试）验证的是本次源码生成的产物。测试总数以本次 `bun run check` 输出为准，不再在文档里写死。

测试主体离线：假网关、临时配置目录，以及测试客户端与 `src/service/server.ts` 服务模块之间的真实 HTTP 往返。面板测试使用 fake host 与 happy-dom；不启动 HTTP server、不连接真实宿主、不读写用户配置目录。唯一可能联网的是图标预载：`bunfig.toml` 的 `[test] preload = ["./tools/icons/preload.ts"]` 让每次 `bun test`（含单文件）先执行图标同步，可能联网、改写生成物并重建面板产物；文件锁防止并发互相踩踏；`bun test` 是 Bun 内置命令，不执行 `pretest`/`posttest`；断网时回退到已提交的生成物，测试继续。除 `tests/service-bundle.test.ts` 外，源码级服务测试在 Bun 下加载 `src/` 服务模块——它们加起来只覆盖源码/桥接与部分本地 HTTP，不证明磁盘上的 `service/main.js` 能在 Node 下启动。

提交前 `bun run check` 必须通过。CI 还会运行：

```bash
git diff --exit-code -- panel/main.js service/main.js
```

CI 与 `main` 同步：上游图标更新会让这条 diff 变红。处理顺序是 `bun run icons:sync` → 审查两份生成物与产物 diff → 提交它们，不手改生成物。`tests/service-bundle.test.ts`（真实 Node 启动磁盘产物）的职责不变，只是产物会随图标同步重建。

### 测试覆盖

| 文件 | 内容 |
| --- | --- |
| `tests/config.test.ts` | 经 `parseConfigText` 的配置校验：文档级失败（JSON 损坏、根不是对象）、http/https 规则、环回判定、凭据与查询串、密钥字符、刷新区间、未知键；`cardOrder` 宽松解析、顺序键编码、`#2` 后缀、已知/未知/过期键的排序；`language` 默认值、显式值、坏值回退且不降级端点；`fontScale` 默认值、50–200 区间与坏值回退且不降级端点；`providerIcons` 宽松对象解析（非对象整体丢弃、坏项静默丢弃、200 项与 80 字符上限、任意 own 键、未知图标名静默忽略、不产生新 `invalid`）。 |
| `tests/config-document.test.ts` | 严格 JSONC 检查：行/块注释、字符串内的 `//` 与 `/*`、尾随逗号、截断的字符串、空内容、重复顶层键（允许嵌套重复）、根不是对象；单个前导 UTF-8 BOM 被接受且本地 `cardOrder` 编辑保留，第二个/中途 BOM 仍无效；宽松字段错误保留端点而致命错误整体回退；`baseUrl + apiKey + apiKeyEnv` 成组的保守恢复、重复字段、无法证明的值、`auto`/`en`/`zh-CN` 语言白名单；`setCardOrderText` 只改 `cardOrder`、`setConfigValuesText` 就地更新 9 个字段（均保留注释、未知键、缩进与 CRLF）；`validateRawConfigDocument` / `validateRawConfigText` 严格校验原始 JSONC；`redactApiKeysInText` 与 `renderRebuiltConfig` 对损坏重建追加注释中的明文 `apiKey` 脱敏（保留 `null` 与 `apiKeyEnv`）；生成的模板本身是合法 JSONC 且包含九个生效键（含 `apiKeyEnv`、`providerIcons` 与 `lowQuotaThresholds`）。 |
| `tests/i18n.test.ts` | 注册表合法性、键齐全、占位符一致、CLDR 复数类别（en 的 `one/other`、zh-CN 的 `other`）、插值/回退、`resolveLocale` 的精确匹配与 unsupported 标记；阿拉伯语 `test` 夹具是 RTL 但绝不是运行时匹配。 |
| `tests/format.test.ts` | 数字/成本/积分/百分比/时间格式化，命中率分母为 0，窗口百分比回退链，金额行优先级。 |
| `tests/quotas-view.test.ts` | pool 分组与分层折叠（Antigravity 3 行、9 个分层隐藏）、时长排序、无 pool 窗口共用一行、剩余口径金额行、余额拆分、最紧剩余、`logoFor` 五步图标解析链（`providerIcons` → 网关卡片 `icon` → 生成映射 → id 同名打包文件 → `generic`）与兜底，以及配额载荷中的 `icon` 解码。 |
| `tests/icons-parse.test.ts` | 图标同步工具 `tools/icons/` 的解析：Go/JSON 五源的解析夹具（`tests/fixtures/icons/`），外加 `plugin_usage.go`（`movedCards`）与 `providericons.js`（`MORE_ICONS`）的内联夹具、包级与跨包字符串常量解析（`parseStringConstants`）及跨文件 `internal/agent/*.go` 辅助结构体/工厂函数/字段赋值解析（`parsePackageAgentIcons`）、Contents API 单目录 1,000 项截断时切换到 `git/trees/<sha>?recursive=1`（失败回退 codeload 快照）、HTTP 与流式白名单归档安全上限（`DEFAULT_FETCH_MAX_BYTES` 16 MiB、`MAX_ARCHIVE_COMPRESSED_BYTES` 256 MiB、`MAX_ARCHIVE_STREAM_BYTES` 512 MiB、`MAX_ARCHIVE_RETAINED_BYTES` 64 MiB、`MAX_TAR_ENTRIES` 50,000、`MAX_TAR_ENTRY_BYTES` 8 MiB）、缓存/ETag/未变跳过/失败回退、并发文件锁、SVG 404 转 PNG、来源数量阈值、生成物变更后的构建与原子回滚、同步可复现。 |
| `tests/icons-release.test.ts` | `tools/icons/release.ts` 在内存运行时 + 注入假 `runIconSync` 下的测试：两个生成物解析、语义 diff（忽略 `SOURCE_SHA`；新增/变更/移除渠道与图标逐项报告）、`bumpSemver`（仅 `X.Y.Z`，1.0.0→1.0.1 / 1.2.9→1.3.0）、列出 sha 与版本的双语说明、失败/锁占用/无语义变化时恢复快照、`--dry-run`、语义变化路径（递增版本、重建、写输出）、构建失败回滚、`--bump minor`。不联网、不碰真实文件。 |
| `tests/service.test.ts` | Bearer 校验、`/health` 契约、`/config` 回报（路径、端点、不含密钥的 `apiKeyConfigured`、`apiKeyEnv`/`apiKeySource`/`apiKeyEnvPresent` 密钥来源上报及 `apiKeyEnv` 优先/`apiKey` 回退、`fontScale`/`fontScaleInvalid`、`providerIcons`、`lowQuotaThresholds`、`validity`、`recovery`、旧 `config.json` 被忽略、BOM 前缀文件保留端点/密钥）、`GET /config/raw`（返回 `rawText`、`revision`、`apiKeySource`/`apiKeyEnvPresent`、含 `apiKey` 与 `apiKeyEnv` 的 `values` 及损坏恢复值）、改文件即时生效、方法与路径组合 405/404；`POST /config/create`（双语九字段模板、空体、显式顺序、已有文件原样保留、坏体、拒绝非普通路径）；`POST /config/order`（只改 `cardOrder`、保留未知键与权限、保留 BOM 与数组外注释、缺失时新建、原地重建且无 `.bak` 并在磁盘与 `/config/raw` 中脱敏旧明文 `apiKey`、BOM 文件重建保留 BOM 并注释去 BOM 的旧正文、字段错误不重建、拒绝坏体与超大体积、并发写入、401）；`POST /config/test`（Bearer 鉴权、已保存与未保存草稿凭据及 `apiKeyEnv` 优先/`apiKey` 回退、`ConnectionTestReport` 对 `ok`/`env-missing`/`auth-failed`/`timeout`/`unreachable`/`upstream-error` 的状态分类——含上游 HTTP `502`（`upstream-status`）与 HTTP `429`（`upstream-rate-limited`）下的 `httpStatus` 与 `errorKind` 断言——及非法草稿载荷）；`POST /config/save`（`mode: 'form'` 就地编辑与带旧明文 `apiKey` 脱敏的损坏重建、`mode: 'raw'` 校验与原文本写入、256 KiB 请求体上限、`expectedRevision` / `expectedText` 含 `null` 缺失基线与 409 `config-conflict`、变更 `baseUrl` / `apiKey` / `apiKeyEnv` 时清空额度缓存）；`GET /v1/magpie/snapshot`（单次读盘加载配置、并行拉取 usage 与 quotas、返回含 `config`/`usage`/`quotas` 与 `apiKeyConfigured` 且不泄露 `apiKey` 的 `SnapshotReport`、非法 `period` 返回 `400 bad-request` 与非 `GET` 返回 `405`、单路失败隔离仍以 HTTP 200 返回 `SnapshotResult<T>`、`refresh=1` 节流以及 `kept=1` 冷/热空缓存回退）。全部在 Bun 下从 `src/` 加载服务模块。 |
| `tests/service-bundle.test.ts` | 磁盘产物 `service/main.js` 的真实 Node 回归：把 bundle 复制到没有 `node_modules` 的隔离临时目录，用 `PATH` 上的真实 Node 子进程（绝不用 Bun 的 `process.execPath`）启动，覆盖 Bearer 鉴权、`/health` 契约、文件缺失回退、`POST /config/create` 的双语模板、`config.jsonc` 字段到达 `/config`、`GET /config/raw`、usage/quotas 经真实 HTTP 转发到假网关、`POST /config/order` 与 `POST /config/save` 保存后保留注释与未知键。仍解析 `./impl/*` 的 bundle 会在这里失败而不是只在宿主上失败。找不到 Node 时测试直接失败，不跳过。 |
| `tests/usage.test.ts` | 周期与密钥转发、缺省周期、非法周期、缺失字段不产生 NaN、401/403/500/超时/连不上/非 JSON/结构不符，以及并发请求单飞合并（并发 `/usage` 与 `/snapshot` 请求合并且不做顺序请求缓存、不同 `period` 隔离、401 与超时错误合并及重试恢复、配置保存切换 `baseUrl` 或 `apiKey` 时的在途隔离）。 |
| `tests/quotas.test.ts` | 全部卡片变体、`kept`/`refresh` 转发、节流、并发请求单飞合并（含配置变更时的旧在途响应隔离）、空缓存回退、跨源重定向拒绝、同源重定向跟随。 |
| `tests/secret.test.ts` | 密钥不出现在 `/config`、`/config/test`、`/v1/magpie/*`、日志与构建产物，环境变量来源的密钥亦不泄露到 `/config`、`/config/raw`、`/config/test`、`/v1/magpie/*` 或日志；源码无密钥字面量（`/config/raw` 与 `/config/save` 为授权设置接口，按设计携带 `apiKey` 供设置弹窗编辑，`/config/test` 仅在当次探测中接收草稿凭据且不回传密钥，均由服务测试覆盖）。 |
| `tests/panel-bundle.test.ts` | 面板是 classic IIFE、无 fetch/XHR、不用 `localStorage`/`sessionStorage`/IndexedDB/cookie 且只用宿主实例存储保存三个键（`config-initialized`、`tokens-with-cache` 与 `open-cards`，后者仅保存展开的卡片键集合，三者绝不存配置内容、路径、API 密钥或卡片排序）、只用 `--oc-*`、控件不在 `onReady` 内挂载且只挂一次、图标以 data URI 内联、包体积不超 1.5 MiB（`1536 * 1024` 字节）上限、两列网格与容器查询存在。 |
| `tests/panel-host.test.ts` | 用 fake host 挂载面板：首屏 `/config`、usage、`kept=1` 请求与 KPI/额度卡；Token 口径的含缓存与不含缓存数值及其保存的选择；`HostRequestError` 各 code、服务错误词汇表、非 JSON 与响应形状错误且不回显上游原文；周期切换只重拉 usage；手动刷新带 `refresh=1`；throttled/stale 文案；键盘排序写入 `/config/order`、写失败显示 `order not saved`、展开/折叠；重复 `onReady` 不重复挂载、`serviceStatus` 五种徽章（含 `degraded` 降级态 / `badge.degraded`）、stale-while-error 陈旧数据保留恢复（保留已缓存数据并显示陈旧提示与 `warning` 级别横幅）以及 HTTP 429 `upstream-rate-limited` 退避（`retryAfterSeconds`）；`language` 与宿主 locale 的选择、回退与 `languageInvalid`；阿拉伯语回退英文且 `dir=ltr`；重复 ready 后的根字号；无效 `fontScale` 提示；图表标签：MM-DD 与 HH 文本、固定数量、各标签所在格，与 `fontScale` 无关，以及趋势图单 Tab 键盘无障碍交互（`role="listbox"`、`aria-activedescendant`、`aria-describedby`、`ArrowLeft`/`ArrowRight`/`Home`/`End`/`Escape` 与可访问提示框）；顶部设置齿轮触发器（含提示圆点）与模态设置弹窗（替换旧版底部配置卡、状态头只看文件有效性、路径复制按钮的成功与失败反馈、恢复详情、面板配置与配置代码双视图切换（面板配置按语义化的「连接与鉴权」「显示与刷新」分组卡片与默认折叠并显示自定义项计数的「高级自定义」`<details>` 组织且无 `.field-key` 气泡、共享 `#settings-active-providers` datalist、校验失败时自动展开折叠区并统一绑定动态行控件的 `aria-invalid` 与 `aria-describedby`、`apiKeyEnv` 校验/保存、展示 `env`/`config`/`none`/草稿密钥来源状态栏、提供调用 `POST /config/test` 验证未保存草稿并在编辑时清空的可访问连接测试按钮与结果卡片，以及附带 `orderHint` 排序提示且已匹配行不显示 `.order-key` 原始键名的图标化 `cardOrder` 上移/下移/移除控件；配置代码视图上方提供通过 `host.openUrl` 打开的 GitHub 帮助链接与「校验」按钮并在最下方弹出通过/完整错误结果卡片，附简洁复制/粘贴引导）、掩码 `apiKey` 显示/隐藏/清除并在关闭/取消/保存/销毁时清零、底部仅保留保存与取消按钮、`expectedRevision` 与 409 冲突提示、保存后立即生效且端点/密钥/`apiKeyEnv` 变化时重拉）；配置创建（首开只创建一次并记住、已有文件绝不覆盖、存储失败既不自动创建也不挡住手动按钮、确认/取消流程只发意图与顺序、创建失败可重试、标记写入失败绝不回滚文件）；配置读取失败（`/config` 失败或结构异常时状态显示 `Unable to check`/`无法检查` 而不是 `Invalid`/`Checking`，`config.loadFailed` 显示原因且不回显上游原文，下一轮读取成功后恢复真实有效性，usage/quotas 失败不会把有效配置变成 `Unable to check`，失败期间不写存储、不触发创建）；单次往返 `/v1/magpie/snapshot` 刷新（首屏与自动刷新带 `kept=1`，手动刷新及端点/密钥变更或数据缺失时的保存后刷新带 `refresh=1`，已有数据时的纯本地设置保存仅请求 `/config`）、单路 `usage` 或 `quotas` 失败时的局部错误渲染，以及 `404` 时平滑回退到 `/config`、`/v1/magpie/usage` 与 `/v1/magpie/quotas`；可见性轮询节流与延迟重绘（`effectiveRefreshSeconds` 计算、`visibilitychange` 前后台轮询周期切换、隐藏态更新内存快照并延迟 DOM 重绘、恢复可见时立即渲染缓存与过期补刷、配置变更后按可见性重调度，以及 `dispose` 清理 `visibilitychange` 监听与定时器）；`refresh=1` 额度节流冷却（`quotaThrottleUntil`）与 HTTP `429` 退避（`rateLimitUntil`）的 1 秒实时倒计时（`countdownTimer`、`document.hidden` 隐藏态暂停与 `visibilitychange` 可见恢复立即重算、已可见横幅使用 `aria-live="off"` 静默更新而首次显示或状态变化保持 `aria-live="assertive"`，以及 `dispose` 与配置保存时的清理）；连接测试生命周期与错误语义（通过 `AbortController` / `settingsTestController` 在编辑或清空连接字段、编辑原始配置、切换标签页、关闭弹窗与 `dispose` 时取消在途请求、上游 HTTP `429` 专属限流文案 `settings.test.rateLimited`、`(HTTP {status})` 状态码附加，以及预检校验文案 `settings.test.validation` 及其在编辑或重新测试时的清除）；趋势图缓存口径联动（输入柱高、图例 `输入（含缓存）` / `输入` 与柱提示框随 `tokensWithCache` 与语言切换实时同步，以及零非缓存输入防 `NaN`）；周期切换状态机（`pendingPeriod` / `failedPeriod`、`data-pending="true"`、`data-loading="true"`、`aria-busy="true"`、失败时保留上一周期并重试失败目标周期）、首屏无缓存失败时的内联 `.usage-error` 卡片（`用量不可用` / `Usage unavailable`，含重试与打开设置按钮）以及切换语言时基于结构化 `ErrorDescriptor` 的各类错误文案实时重译。 |
| `tests/manifest.test.ts` | 清单路径、必需构建产物与包元数据。 |
| `tests/harness.ts`、`tests/fixtures.ts` | 假网关与抓取载荷夹具；支撑文件，不是测试套件。 |

## 验证

本记录支撑 README 的行为与截图说明。2026-11-01 验证；该记录早于 `fontScale`、语言回退改动与 `config.jsonc` 切换。套件的测试总数以本次 `bun run check` 输出为准（历史记录为 280 个/13 个文件），`bun run check` 仍是门禁。自 2026-11-09 起套件还覆盖厂商图标与宿主字体，自 2026-12-14 起还覆盖五步图标解析链与上游图标发版驱动。下面的哈希与字节数属于那次 2026-11-01 的构建，已不能描述当前产物——产物后来为 JSONC 改动重建过：

- `bun run check` 全绿：类型检查、12 个文件共 211 个测试（0 失败、1,783 次断言）、两次构建。
- 连续两次构建字节一致。SHA-256：
  - `panel/main.js`：`EC65B475AE7FAFBD90C639B64EBB2FBCD22C7EA1B9CD1C6DFAF2FD9EEFB4DA81`（110,454 字节）
  - `service/main.js`：`A0535553EF5DE80055BC668721EB1AE9A8C47697E3B403CCFCABF6E8E50C6E95`（28,078 字节）
- 检查后运行 `git diff --exit-code -- panel/main.js service/main.js`，退出码 0。
- 截图：`docs/images/` 共 24 张，覆盖全部 8 个功能组。用量（今天/7 天/30 天）、7 天趋势、额度卡、余额卡、配置/语言均与 magpie 桌面端并排。账户邮箱、API key 片段、绝对配置路径已用实心色块覆盖或裁出画面。
- 真实网关：12 张卡全部渲染，无脚本错误。Antigravity 折成 3 个 pool 行（Claude & GPT、Gemini、Gemini 4 Argon），9 个 `(High)/(Low)/(Medium)` 分层全部隐藏；窗口按 5 小时 → 7 天排序。
- 自定义 OpenAI 兼容端点的余额串拆成 14 行标签/数值；单段余额 `¥21.08` 整体显示；`unlimited`、4 张余额卡与 2 张错误卡行为正确；所有金额行无 `NaN`。
- 容器查询：卡宽约 340px 时 `grid-template-columns` 为 `154px 154px`；240px 时降为单列 `220px`。
- 拖拽第一张卡到第三位：`config.json` 写入 `cardOrder`，`baseUrl` 原样保留，重新打开面板顺序不变；键盘 `End` 移动生效，`aria-live` 播报「moved to position 12 of 12」。
- 手工把 `config.json` 写成非法 JSON 后再拖一张卡：原文逐字复制到 `config.json.bak`，文件被重写为只含 `cardOrder` 的合法 JSON（2 空格缩进、结尾换行），配置卡显示 `config.json was invalid; saved as … and reset`。这一条记录的是 JSONC 之前的行为：当前代码会在原地重建 `config.jsonc`，把旧原文以 `//` 注释追加在同一个文件末尾，不生成 `.bak`，且该路径只有自动化测试覆盖。
- 让写盘失败（配置路径被目录占用）：面板保留新顺序，配额标题旁出现 `order not saved`，提示里带服务给出的原因。
- 2026-11-08 服务启动故障修复验证：`bun run check`（typecheck → build → test）全绿，293 个测试/14 个文件通过，两次构建字节一致；`tests/service-bundle.test.ts` 把 `service/main.js` 复制到无 `node_modules` 的隔离目录，由 `PATH` 上的真实 Node 启动，覆盖鉴权、`/health`、`/config`、`POST /config/create`、假网关 usage/quotas 转发与 `POST /config/order` 写盘。面板回归也覆盖异步初始化等待后重新检查配置新鲜度，以及手动创建成功后清除已解决的自动创建错误。
- 同次修复还用临时目录中的服务产物在 Node 22.23.4 下连接真实环回 Magpie 网关（`127.0.0.1:3425`）：`/config`、用量、配额均返回 200，配额返回 14 张卡。未读取用户配置或使用真实密钥；这不等于验证了 OpenChamber 安装或侧栏外观。
- 2026-11-09 图标轮（主控提供）：`bun install --frozen-lockfile` 与 `bun run build` 均 exit 0（锁文件未变、两份产物已构建）；Node 22.23.4 把磁盘服务产物复制到无 `node_modules` 的隔离目录，用临时新配置（不读真实用户文件、不用真实密钥）验证创建、`/config` 与配额均为 200、15 张卡：生成映射自动命中 9 卡 + 新模板 `~keys` 1 卡，5 个自定义渠道（ai-studio、gemini-web、our-free-model、openai-mm、corecode）回退 `generic`。这不是真实宿主外观验证。同轮把该隔离服务经真实 HTTP 桥接到 happy-dom 挂载的当前 `mountPanel`（fake `host.serviceRequest`）：15 个 DOM 卡与 `data-logo` 均与解析结果一致、没有外链 `img`，exit 0；两份产物重复构建哈希一致。这仍不是 Electron/OpenChamber 真实宿主，也不是像素验证，截图未动。正式 `bun run check`（未绕过 preload）exit 0：394 通过、0 失败、4312 断言、15 个文件，顺序 typecheck → build → test（日志：主控 `temp/check-full.txt`）；随后 `bun run build` exit 0，`panel/main.js` 537,505 字节、SHA-256 `FC0EA237A246FC084E5500B7751B4B6EAC40F2C3DA2D4A4B8361C8372156D22F`，`service/main.js` 80,202 字节、SHA-256 `B2EED0ED29E0BDD20304D576D7732D80080E9EC6AE13566D82FC3B2A029CCA62`，与前一次构建字节相同；`git diff --check` exit 0；生成物 source sha 仍为 `4436b7d98f7abd0ca1b54d76ef1c7afc87367531`（以生成物为准）。另有正式单文件 `bun test tests/config.test.ts` 49 通过 0 失败，以及隔离副本断网 + git 不可用下 preload 1 通过 1 警告、两生成物与 `panel/main.js` 字节不变的回退证据。

- 设置弹窗与 `/config/raw`、`/config/save` 早期轮次（历史记录）：`bun run check`（typecheck → build → test）全绿，16 个文件共 490 个测试通过、0 失败；`panel/main.js` 为 903,024 字节（在 `tests/panel-bundle.test.ts` 断言的 `900 * 1024` = 921,600 字节上限内），`service/main.js` 为 111,908 字节。
- 设置弹窗精简与 `1.0.0` 文档/图标同步检查：**配置代码** 标签页、GitHub **帮助** 链接、**校验** 按钮与底部校验结果卡片、7 项键名气泡、`cardOrder` 图标按钮、底部仅保留 **保存** / **取消**，以及精简后中英文文档检查；`bun run check`（typecheck → build → test）全绿，16 个文件共 497 个测试通过、0 失败（6,398 次断言）；`src/shared/provider-icons.generated.ts` 的 `SOURCE_SHA` 为 `003ea565e1e3097cc60c3c581a3c295c1b640778`（精确值以生成物头部为准），`panel/main.js` 为 899,221 字节（在 `900 * 1024` = 921,600 字节上限内），`service/main.js` 为 111,908 字节。
- 双语文档截图更新（`docs/images/` 共 46 张，覆盖全部 8 组）：`README.md` 的扩展面板截图全部使用英文界面（18 张 `*-en-openchamber.png` 与 `config-english-openchamber.png`），`README.zh-CN.md` 全部使用中文界面（18 张 `*-openchamber.png` 与 `config-zh-cn-openchamber.png`）。在 `v1.4.1` 刷新轮中，30 张面板截图——包括全部 6 张用量截图（`usage-{today,7d,30d}-{en-,}openchamber.png`）、4 张配置与即时生效提示截图（`config-{,en-,english-,zh-cn-}openchamber.png`）、4 张设置弹窗截图（`settings-order-{en-,}openchamber.png`、`settings-code-error-{en-,}openchamber.png`）、6 张配额卡与折叠列表截图（`quota-command-code-{en-,}openchamber.png`、`quota-opencode-go-{en-,}openchamber.png`、`quota-collapsed-{en-,}openchamber.png`）、4 张余额卡截图（`balance-deepseek-{en-,}openchamber.png`、`balance-openai-compatible-{en-,}openchamber.png`）、4 张排序前后截图（`sort-{before,after}-{en-,}openchamber.png`）与 2 张错误卡截图（`error-cards-{en-,}openchamber.png`）——均基于已提交的 `v1.4.1` `panel/main.js` 与 `service/main.js` 在本地无头浏览器夹具（假宿主桥接与假网关）中重新渲染截取，`configPath` 与自定义供应商名称均已用不可逆实心黑条遮盖。在 `v1.5.0` 刷新轮中，4 张设置弹窗面板配置截图（`settings-panel-{en-,}openchamber.png`、`settings-order-{en-,}openchamber.png`）基于已提交的 `v1.5.0` `panel/main.js`、`panel/styles.css` 与 `service/main.js` 在同一本地无头浏览器夹具中重截（`configPath` 延续不可逆实心黑条遮盖），以同步分组卡片、默认折叠并带自定义项计数的「高级自定义」区、`orderHint` 提示以及 `.field-key`/`.order-key` 的移除；其余 2 张保留自 `v1.3.0` 的配置代码页截图（`settings-code-valid-{en-,}openchamber.png`）、2 张趋势截图（`trend-7d-{en-,}openchamber.png`）以及 10 张外部宿主/桌面对照截图（`install-openchamber-extensions.png` 与 9 张 `*-magpie.png`）保持原样。
- 2026-12-14 渠道图标对齐与上游自动同步/发版：`bun run check`（typecheck → build → test）实测 526 通过 / 0 失败、17 个文件、7,143 次断言；`panel/main.js` 约 1.00 MiB，在 `tests/panel-bundle.test.ts` 现断言的 `1536 * 1024` 上限内。图标同步新增 `internal/provider/plugin_usage.go` 的 `movedCards`（12 个内置渠道映射）与 `internal/gui/assets/providericons.js` 的 `MORE_ICONS`（92 个自定义渠道可选图标，仅进 `ICON_NAMES`/`GENERATED_LOGOS`，不写入 `PROVIDER_ICONS`）解析，并修复 Contents API 单目录 1,000 项截断（切换 `git/trees/<sha>?recursive=1`，再失败回退 codeload 快照）。面板卡片图标改为解码网关 `GET /v1/magpie/quotas` 返回的 `icon` 字段；`logoFor` 解析链更新为 `providerIcons` → 网关卡片 `icon` → 生成映射 → 同名打包文件 → `generic`；`markNode` 新增与上游 `app.js` 一致的 `toneCheck`（24×24 canvas 检测单色近黑/近白彩色图标，如 `voyage-color`，原地转为 `currentColor` 遮罩，无 2D canvas 环境静默保留原图）。新增 `bun run icons:release`（`tools/icons/release.ts`）与 `.github/workflows/upstream-icon-release.yml` 用于接收上游更新与小版本自动发布；`tests/icons-release.test.ts` 在离线假运行时下覆盖发版驱动。这不是 OpenChamber 真实宿主或侧栏像素验证。

未验证：

- `docs/images/` 的 46 张截图中，基于 `v1.5.0` 重截的 4 张设置弹窗面板配置截图（`settings-panel-{en-,}openchamber.png`、`settings-order-{en-,}openchamber.png`）、其余 28 张 `v1.4.1` 重截的面板截图、保留自 `v1.3.0` 的 2 张配置代码页截图（`settings-code-valid-{en-,}openchamber.png`）与 `trend-7d-en-openchamber.png` 均在本地无头浏览器夹具（假宿主桥接与假网关）中渲染截取；`trend-7d-openchamber.png` 仍保留早期 Electron 实机截图，`install-openchamber-extensions.png` 与 9 张 `*-magpie.png` 桌面端对比截图在两篇文档中共用原始中文实机截图。
- 真实 Electron 右侧栏外壳、权限批准弹窗、`--oc-*` 深色主题矩阵与 `1.0.0` 实机交互未做全量实机检查。
- 上游图标发版工作流（`.github/workflows/upstream-icon-release.yml`）尚未在 GitHub Actions 上端到端实跑验证（schedule、`repository_dispatch`、`workflow_dispatch`、打 tag、推送与 `gh release create`）；只有 `tools/icons/release.ts` 在离线 `tests/icons-release.test.ts` 夹具与本地 `bun run check` 中得到验证。新图标链（含 `toneCheck` 在 Electron 中的效果）的真实 OpenChamber 侧栏外观未验证。
- 其他 magpie 版本的窗口命名与 `kept=1` 语义、Windows 超时行为、以及跨进程同时写入（读取与 `rename` 之间）的竞态未验证。
- 图标同步的未解决风险：锁崩溃后 PID 被无关活进程复用可能让 `.cache/magpie-icons/` 锁持续 locked（确认无同步进程后手动清理）；pax 头 sha 格式不可证时安全保留旧生成物。

## 调试

没有开发服务器，调试循环为：构建 → 作为本地扩展安装目录 → 打开面板与设置弹窗查看状态。

常用命令与接口：

- `bun test tests/service.test.ts`：检查服务契约。
- `bun test tests/service-bundle.test.ts`：检查磁盘 `service/main.js` 可由真实 Node 启动。
- `bun test tests/panel-host.test.ts`：检查面板与宿主桥接及设置弹窗行为。
- 服务端点（仅绑 `127.0.0.1`，需 `Authorization: Bearer $OPENCHAMBER_SERVICE_TOKEN`）：
  - `GET /health`：返回 `{ ok, name, apiVersion }`。
  - `GET /config`：返回当前配置、`validity`、`issues`、`recovery`、布尔值 `apiKeyConfigured`、`apiKeyEnv`、`apiKeySource`（`env` | `config` | `none`）与 `apiKeyEnvPresent`（绝不返回密钥原文或环境变量值）。
  - `GET /config/raw`：返回 `rawText`、`revision`、`apiKeySource`、`apiKeyEnvPresent` 与含 `apiKey` 和 `apiKeyEnv` 的 `values`。
  - `POST /config/create`、`POST /config/order`、`POST /config/test`（`64 KiB` 上限；以已保存或草稿 `baseUrl`/`apiKey`/`apiKeyEnv` 探测上游 `/v1/magpie/usage?period=today` 并返回脱敏 `ConnectionTestReport`）与 `POST /config/save`（`256 KiB` 上限）；Bearer 鉴权通过后，非法请求 URL 返回 `400 bad-request`，其余组合返回 `404` / `405`。
  - `GET /v1/magpie/snapshot?period=today|7d|30d&kept=1|refresh=1`：读取一次配置后并行拉取用量与额度，返回 `SnapshotReport`（`{ config, usage, quotas }`）；`period` 默认为 `today`（非法值返回 `400 bad-request`，非 `GET` 返回 `405`），`usage` 与 `quotas` 使用 `SnapshotResult<T>`（`{ ok: true, value }` 或 `{ ok: false, error }`），`config` 仅暴露 `apiKeyConfigured`、`apiKeyEnv`、`apiKeySource` 与 `apiKeyEnvPresent`（绝不返回 `apiKey` 或环境变量值）。
- 环回上游可直接探测：`GET http://127.0.0.1:3425/v1/magpie/usage?period=today` 与 `/v1/magpie/quotas`。

服务每次请求先检查 `config.jsonc` 的 `stat`（`lstat`）元数据（`mtimeMs`、`ctimeMs`、`size`、`ino`），未变更时复用内存 LRU 缓存（上限 `64` 条），检测到变更即热重载，无需重启服务或应用；勿在日志、issue 或提交中粘贴 token 或密钥。

## 安装、版本、CI

在 OpenChamber 的 **Settings → Extensions** 里用文件夹、ZIP 或 Git URL 安装。宿主更新时会整体替换 Git 安装的包目录，所以用户设置必须放在包外。部署就是同一次安装：没有单独的部署或发布步骤；上游图标发版工作流（见下文）是唯一的自动发版途径，且只在上游图标出现语义变化时触发。

版本流程：

1. 修改 `package.json` 的 `version`。
2. 运行 `bun run build`。面板导入了 `package.json`，显示的版本跟随构建。
3. 运行 `bun run check`。
4. 提交 `package.json`、`panel/main.js` 与 `service/main.js`。

上游图标发版：

- `tools/icons/release.ts`（`bun run icons:release`）驱动上游图标更新路径。它先快照工作区（两份生成物、两个产物、`package.json`），跑一次不重建面板的图标同步，再对两份生成物做语义 diff——`SOURCE_SHA`、头部注释、排序与格式都忽略，只看渠道映射与图标定义。只有真正出现变化（渠道新增/移除/改映射，或图标新增/移除/内容变化）且非 `--dry-run` 时，才递增 `package.json` 版本（默认 `patch`；`--bump minor` 可选）、用 `bun run build` 重建两个产物、写入中英双语变更说明（`--notes-file`，标注上游 sha 与可选的 `yetone/magpie-releases` tag，经 `--upstream-release` 记录）并保持工作区可提交；若回滚失败会向结果与警告报错而非静默吞掉。同步返回 `failed`、`locked` 或 `fallback`（回退到旧生成物）时，会恢复全部工作区快照并令 CLI 返回非零退出码 `1`，防止 CI 静默通过；无语义变化或 `--dry-run` 时同样恢复全部快照，不留下修改；`--dry-run` 只打印报告并写 `$GITHUB_OUTPUT`（`publish=false`），不递增版本、不重建、不写 `--notes-file`；`--force` 走全量下载而非条件请求。
- `.github/workflows/upstream-icon-release.yml` 把这条链路接到 GitHub。触发方式：每 6 小时 `schedule`（`17 */6 * * *`）、`repository_dispatch`（`upstream-magpie-update` / `upstream-update`）与 `workflow_dispatch`（可选 `bump: patch|minor`、`dry_run`、`force`）；`checkout` 仍设置 `persist-credentials: false`，将 Git 推送凭据配置（`gh auth setup-git`）延迟到推送与补建 Release 步骤，但 `Sync icons and compute the release` 步骤会显式注入 `GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}` 用于图标同步请求。仅当 `steps.release.outputs.publish == 'true'` 时，工作流装 Node 22 与 Bun 1.4.2，跑 `bun run check` 与 `bun run build`，校验 `SOURCE_SHA` 与 `package.json` 版本未被测试预载同步漂移，再提交 `package.json`、两份生成物与两个产物，重新构建并 `git diff --exit-code` 校验，使用 `git push --atomic` 原子推送 `main` 与 `vX.Y.Z` tag，并用 `gh release create` 发布 GitHub Release（附双语说明）；若先前自动发版 tag 已推送但 Release 缺失，非 dry-run 运行会自动幂等补建 Release。需要 `contents: write`；并发组 `upstream-icon-release`，不取消进行中的运行。该工作流尚未在 GitHub Actions 上端到端实跑验证；驱动本身由 `tests/icons-release.test.ts` 离线覆盖。

CI（`.github/workflows/ci.yml`）先用 `actions/setup-node@v7` 装 Node 22（产物测试需要真实 Node），再装 Bun 1.4.2，然后在推送到 `main` 和拉取请求时运行：

```text
bun install --frozen-lockfile
bun run check
git diff --exit-code -- panel/main.js service/main.js
```

清单是 `package.json` 的 `openchamber` 字段；`panel.id`、`panel.entry`、`service.entry` 由宿主解析。`engines.openchamber` 为 `>=2.5.0`；`@openchamber/sdk` 固定在 `2.5.1`。两者一起升级。

## 截图

截图放在 `docs/images/`，两篇 README 用相对路径与 alt 文本嵌入。

规则：

- 只用本机的真实截图。不要用示意图、mockup、旧图或无关截图。
- 覆盖 8 组（每篇 README 各 28 个图片位，`docs/images/` 共 46 张）：英文版 `README.md` 的面板截图使用英文界面（`-en-openchamber.png` / `config-english-openchamber.png`），中文版 `README.zh-CN.md` 使用中文界面（`-openchamber.png` / `config-zh-cn-openchamber.png`），安装页与桌面端对比图共用实机中文截图。
- Magpie 桌面端有同一界面时，必须两应用并排：同一功能，尽量同一周期/供应商。确实没有对应界面时，只截 OpenChamber，并在图注说明。
- 裁到相关面板、卡片或设置页。不要带无关项目、会话、终端或桌面。
- 邮箱、账户 ID、API key 片段、本机绝对路径等个人信息用不可逆的实心色块或像素化去掉。不要用可逆效果或假占位。
- 排序的静态图可以只展示可见拖拽手柄与最终顺序，不必捕捉拖动瞬间。
- 文件名为 `<feature>-<app>.png`，`app` 为 `openchamber` 或 `magpie`；需要时加 `-collapsed`、`-en`、`-english`、`-zh-cn` 等状态与语言后缀。
- 按 GitHub 正文宽度缩放：成对图片每张约 420px，单张约 860px。保证文字可读。
- 每张图都要有描述性 alt 文本，写明应用、界面、周期与状态。
- 脱敏后按 100% 检查；只要还能看见密钥的一个字符，就视为失败。

## 翻译

面板的用户可见文案来自 `panel/locales/`。面板源码里不得硬编码 UI 文案。

### 布局

| 路径 | 用途 |
| --- | --- |
| `panel/locales/index.json` | 注册表：`code`、本地名称 `name` 与文本方向 `dir`。 |
| `panel/locales/en.json` | 英文包，也是所有缺失键的回退。 |
| `panel/locales/zh-CN.json` | 简体中文包。 |
| `src/i18n/messages.ts` | 插值、复数选择、回退链。 |
| `src/i18n/locale.ts` | 注册表解析（`readRegistry`）、locale 解析（`resolveLocale`）。 |
| `src/panel/app.ts` | 导入所有语言包并持有当前 translator。 |
| `tests/i18n.test.ts` | 注册表、键、占位符、复数与解析测试。 |

### 构建期内联

面板打包给沙箱 iframe，bundle 测试禁止 `fetch` 与 `XMLHttpRequest`。因此每个运行时语言文件都在构建时导入：

```ts
import en from '../../panel/locales/en.json';
import localeIndex from '../../panel/locales/index.json';
import zhCN from '../../panel/locales/zh-CN.json';
```

只导入 `en` 与 `zh-CN`。`panel/locales/ar.json` 在注册表里标了 `"test": true`，有意不导入：`src/panel/app.ts` 的 `localeCodes()` 会把 `test` 条目从运行时注册表里过滤掉，测试夹具因此永远不会进入 `MESSAGES` 或产物。夹具仍通过 `tests/i18n.test.ts` 参与键、复数与方向检查。

新增语言是数据改动，**加上 `src/panel/app.ts` 里的 import 与一个 map 条目**，然后重建 `panel/main.js`。它不是 Web 应用那种运行时投放。注册表仍是 `code`/`name`/`dir` 的唯一列表；不在 map 里的 code 无法解析。标了 `test: true` 的条目是例外：永远不加 import，也不加 map 条目。

### 键

键是扁平的、点分隔的，例如 `panel.subtitle` 或 `quota.remaining`。没有嵌套。

占位符写成 `{name}`，由 `vars` 参数填充。没有值的占位符保持原样。

每个包必须与 `en.json` 含有完全相同的非复数键。多余键、缺失键、占位符集合不一致都会让 `bun test` 失败。

### 复数

复数文案使用 `key.one`、`key.other`，以及该语言需要的其他 CLDR 类别。`Intl.PluralRules` 是唯一判据。查找顺序是 `key`、`key.<category>`、`key.other`，然后在英文里走同一条链，最后回退到键本身。

| Locale | 类别 |
| --- | --- |
| `en` | `one`、`other` |
| `zh-CN`、`zh-TW`、`ja`、`ko` | `other` |
| `de`、`nl` | `one`、`other` |
| `fr`、`pt-BR`、`es` | `one`、`many`、`other` |
| `pl`、`uk` | `one`、`few`、`many`、`other` |
| `ar` | `zero`、`one`、`two`、`few`、`many`、`other` |

测试在运行时从 `Intl.PluralRules` 读取类别，上表只是方向性参考。

### 新增语言

1. 把 `panel/locales/en.json` 复制为 `panel/locales/<code>.json`，翻译值。键与占位符保持不变。
2. 在 `panel/locales/index.json` 增加一行。
3. 在 `src/panel/app.ts` 导入 JSON，加入 `MESSAGES` map，并把它的 `code` 加入由注册表驱动的解析。这个 map 是唯一知道哪些语言包被打进产物的地方。
4. 运行 `bun install && bun run check`。

测试强制键齐全、复数覆盖、占位符一致与注册表合法。`panel/main.js` 必须重建并提交；CI 检查产物 diff。

### 语言配置

语言可以在设置弹窗的 **面板配置** 视图中直接切换，也可以直接编辑包外的配置文件（宿主更新时会替换 Git 安装的包目录，因此用户设置保存在包外）：

- `$XDG_CONFIG_HOME/openchamber-magpie-usage/config.jsonc`，或
- 没有 `XDG_CONFIG_HOME` 时的 `~/.config/openchamber-magpie-usage/config.jsonc`。Windows 使用同一 `~/.config` 布局，例如 `%USERPROFILE%\.config\openchamber-magpie-usage\config.jsonc`。

文件已经保存 Magpie 端点设置；加上 `language`：

```json
{
  "baseUrl": "http://127.0.0.1:3425",
  "refreshSeconds": 60,
  "language": "auto"
}
```

`language` 为 `auto`、`en` 或 `zh-CN`。大小写敏感，必须等于 `index.json` 中非 `test` 的 `code`；标了 `test` 的条目（如 `ar`）不是运行时语言。`auto` 跟随宿主 locale 的精确匹配（`zh-CN` 显示简体中文）；其他宿主 locale 都显示英文——包括 `ar`，它解析为英文、`dir=ltr`。文字用宿主字体栈渲染，动态数据里显示什么，取决于宿主字体支持什么。

服务每次请求先检查文件的 `stat` 元数据（`mtimeMs`、`ctimeMs`、`size`、`ino`），未变更时复用内存 LRU 缓存，检测到变化即重新加载，并在 `GET /config` 返回 `language` 与 `languageInvalid`。在设置弹窗保存会立即应用新语言；手动修改磁盘文件则会在面板下一轮刷新（默认 60 秒）重读 `/config` 时生效，不用重启服务或应用。

| 情况 | 行为 |
| --- | --- |
| `language` 缺失 | `auto`；无提示。 |
| `language` 不是非空字符串 | `auto`；`languageInvalid` 为 true，设置弹窗显示带路径的提示。端点与密钥照常生效。 |
| 合法字符串但不是运行时 code（未知，或 `ar` 这类 `test` 夹具） | `auto`；设置弹窗显示带路径的 `config.language.unsupported`。 |
| 宿主 locale 为 `ar`（测试夹具） | `auto` 解析为英文、`dir=ltr`；无提示。 |
| 文件缺失 | `auto`；原有的「No config file yet」说明使用宿主语言，设置弹窗同时给出「创建配置文件」按钮。 |
| JSONC 文档非法（语法错误、重复顶层键、根不是对象） | `auto`；原有配置问题说明使用宿主语言。 |
| 服务不可用 | 面板保持英文；服务卡显示原有错误。 |

卸载扩展会留下配置目录。

### 从右到左的布局

`ar` 夹具仍参与 `tests/i18n.test.ts` 的方向检查：键齐全、阿拉伯语的六种 CLDR 复数类别、与英文一致的占位符。`panel/styles.css` 在 `[dir='rtl']` 下会去掉拉丁文案使用的字距（字距会拆开阿拉伯语连写），但当前没有任何运行时语言解析为 `dir="rtl"`。

未覆盖：阿语文案是为测试排版而写，未经母语校对；在只有 `en` 与 `zh-CN` 运行期间，镜像布局无法通过配置触达。原先面板级的阿拉伯语 RTL 测试已被回退测试取代。

## 提交检查

- `bun run check` 通过。
- `git diff --exit-code -- panel/main.js service/main.js` 退出码为 0。
- 新增 UI 文案同时进入 `en.json` 与 `zh-CN.json`（以及其他已注册语言包）。
- 新行为有测试覆盖，没有 skip。
- 截图符合命名、配对、裁切、脱敏与宽度规则。
- tracked 文件里没有密钥、token、邮箱、账户 ID 或本机绝对路径。
- 两篇 README 与两篇 CONTRIBUTING 在命令、路由、限制与行为上一致。
- 图标生成物只由 `bun run icons:sync` 更新：不手改 `src/shared/provider-icons.generated.ts` 与 `src/panel/logos.generated.ts`。
- 产物 diff 因上游图标更新而失败时：`bun run icons:sync` → 审查生成物与产物 diff → 提交。

## 许可

提交贡献即表示你同意按本仓库的 MIT 许可授权。厂商标识由 `tools/icons/sync.ts` 从 yetone/magpie（MIT）同步进两份生成物，生成物头部记录来源仓库、分支与提交 sha（以生成物头部为准）；商标与标识归各自所有者，仅用于标注额度卡对应的供应商。
