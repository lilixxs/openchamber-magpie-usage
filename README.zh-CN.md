# openchamber-magpie-usage

[English](README.md) | **简体中文**

OpenChamber 右侧栏扩展，用于查看 [Magpie](https://usemagpie.ai) 的用量汇总、趋势，以及网关返回的全部额度卡与余额卡。

- 面板通过 `host.serviceRequest()` 调用本地服务获取数据，不直接请求外部应用接口。
- 本地服务对配置的 Magpie 端点发起只读 `GET` 请求并规范化结果；浏览器仅从已批准的 jsDelivr 源按需加载界面字体（见[排版与字体](#排版与字体)）。

## 目录

- [安装](#安装)
- [面板显示什么](#面板显示什么)
- [配置](#配置)
- [服务接口](#服务接口)
- [边界与安全](#边界与安全)
- [贡献](#贡献)
- [许可](#许可)

## 安装

1. 在 OpenChamber 中打开 **Settings → Extensions**。
2. 在 *Folder, ZIP, or URL* 中填入仓库地址，然后选择 **Add**：

   ```text
   https://github.com/lilixxs/openchamber-magpie-usage.git
   ```

3. 批准 **Run a local service**。
4. 点击右侧栏的柱状图图标打开面板。

<img src="docs/images/install-openchamber-extensions.png" alt="OpenChamber 的 Settings → Extensions 页面：添加扩展卡片和已安装的 Magpie Usage 扩展" width="860">

<p><sub><b>OpenChamber</b> 的扩展管理页（显示为 <b>Magpie Usage</b>）；magpie 桌面端无对应界面。</sub></p>

- 本地安装可在同一页面选择仓库目录；由于宿主不编译 TypeScript，仓库中需保留已构建的 `panel/main.js` 与 `service/main.js`（开发与构建流程见 [CONTRIBUTING.zh-CN.md](CONTRIBUTING.zh-CN.md)）。
- 兼容性要求：`engines.openchamber >= 2.5.0`，`@openchamber/sdk` 固定为 `2.5.1`。

## 面板显示什么

数据来源于本地服务统计的本机网关请求，不包含其他客户端直连端点的请求。

### 用量

`today` / `7d` / `30d` 切换上游统计周期：

- **TOKEN**：输入 + 输出，或再加上缓存读取与写入。标签本身是一键切换，选择经宿主实例存储键 `openchamber-magpie-usage:v1:tokens-with-cache` 持久化（默认含缓存），并同步更新趋势图的输入柱高度、图例（`输入（含缓存）` / `输入`）与柱提示框。缓存流量在 **缓存命中** 中仍单独展示。
- **缓存命中**：`cache_read / (input + cache_read + cache_write)`，分母为 0 时显示 `—`。
- **调用**：包含失败、重试与循环调用。
- **成本（估算）** 与未计价调用数。
- **积分** 与报告积分的调用数。
- 上游给出的 `since` 统计起点。
- **周期切换与首屏失败**：切换统计周期在途时，目标周期按钮标记加载态（`data-pending="true"`），用量卡进入加载/忙状态（`data-loading="true"`、`aria-busy="true"`）。若切换失败且已有缓存数据，面板会保留上一周期的用量与趋势，点击 **重试** 时直接重拉失败周期；若首次加载无缓存即失败，则在用量区渲染内联 `.usage-error` 卡片（标题 **用量不可用**，附带 **重试** 与 **打开设置** 按钮）。

<table>
<tr>
<td width="50%"><img src="docs/images/usage-today-openchamber.png" alt="OpenChamber Magpie Usage 面板，今天（中文界面）：12.81M Token（含缓存）、47.4% 缓存命中、1,284 次调用、约 4.18 美元、92.4 积分，含顶部设置按钮与小时趋势图" width="420"></td>
<td width="50%"><img src="docs/images/usage-today-magpie.png" alt="magpie 桌面端用量页，今天：Token、请求、费用、缓存命中与输出速度卡片" width="420"></td>
</tr>
<tr>
<td><sub><b>OpenChamber</b>，今天。</sub></td>
<td><sub><b>magpie 桌面端</b>，今天（Token 含缓存读取；面板默认开启含缓存口径，同时计入缓存读取与写入，点击 Token 标签可切换）。</sub></td>
</tr>
</table>

<table>
<tr>
<td width="50%"><img src="docs/images/usage-7d-openchamber.png" alt="OpenChamber Magpie Usage 面板，7 天（中文界面）：1.45B Token（含缓存）、94.6% 缓存命中、7,579 次调用、约 55.44 美元、412.8 积分，含顶部设置按钮与 7 天趋势图" width="420"></td>
<td width="50%"><img src="docs/images/usage-7d-magpie.png" alt="magpie 桌面端用量页，7 天：Token、请求、费用、缓存命中与输出速度卡片" width="420"></td>
</tr>
<tr>
<td><sub><b>OpenChamber</b>，7 天。</sub></td>
<td><sub><b>magpie 桌面端</b>，7 天（读取时刻与聚合口径略有差异）。</sub></td>
</tr>
</table>

<table>
<tr>
<td width="50%"><img src="docs/images/usage-30d-openchamber.png" alt="OpenChamber Magpie Usage 面板，30 天（中文界面）：1.8B Token（含缓存）、94% 缓存命中、10,208 次调用、约 87.94 美元、685 积分，含顶部设置按钮与 30 天趋势图" width="420"></td>
<td width="50%"><img src="docs/images/usage-30d-magpie.png" alt="magpie 桌面端用量页，30 天：Token、请求、费用、缓存命中与输出速度卡片" width="420"></td>
</tr>
<tr>
<td><sub><b>OpenChamber</b>，30 天。</sub></td>
<td><sub><b>magpie 桌面端</b>，30 天。</sub></td>
</tr>
</table>

### 趋势

- 按上游 `series` 分桶绘制柱状图，每根柱拆分为**输入**与**输出**。输入柱高度、图表图例（`输入（含缓存）` / `输入`）与柱提示框均随 **TOKEN** 缓存开关与当前界面语言实时联动。
- 横轴标签数量固定且不随 `fontScale` 缩放：30 天显示 7 个 `MM-DD` 标签，24 小时显示 6 个 `HH` 标签（首尾贴边，其余居中）。
- **键盘无障碍交互**：非空趋势图采用单 Tab 聚焦（`role="listbox"`、`aria-orientation="horizontal"`、`tabIndex = 0`），每根柱子标记为 `role="option"` 并通过 `aria-activedescendant` 与 `aria-describedby` 联动可访问提示框；支持使用 <kbd>ArrowLeft</kbd>、<kbd>ArrowRight</kbd>、<kbd>Home</kbd>、<kbd>End</kbd> 切换分桶，并按 <kbd>Escape</kbd> 关闭提示框。

<table>
<tr>
<td width="50%"><img src="docs/images/trend-7d-openchamber.png" alt="OpenChamber 面板 7 天趋势：10 月 26 日到 11 月 1 日逐日输入与输出柱" width="420"></td>
<td width="50%"><img src="docs/images/trend-7d-magpie.png" alt="magpie 桌面端 7 天用量图：按模型堆叠的彩色柱，下方带 53 周热力图" width="420"></td>
</tr>
<tr>
<td><sub><b>OpenChamber</b>，7 天趋势（示例为默认含缓存模式）。</sub></td>
<td><sub><b>magpie 桌面端</b>，7 天用量图（按模型堆叠并附热力图；面板保留两段柱状视图）。</sub></td>
</tr>
</table>

### 额度卡

- **区块头部**：状态栏在存在触发低配额阈值的非错误卡时追加 `{count} 张低配额`（英文为 `{count} low`）摘要，并提供 `.quota-toggle` 全局展开/收起按钮（**全部展开** / **全部折叠**），支持一键展开或收起全部可折叠卡片并将结果持久化到 `openchamber-magpie-usage:v1:open-cards`。
- **卡片头部**：显示厂商标识（拖拽手柄）、名称、套餐标签与最紧剩余百分比；点击头部或箭头展开/收起（默认展开前 2 张，已展开卡片键集合通过宿主实例存储键 `openchamber-magpie-usage:v1:open-cards` 持久化，读写失败时静默回退默认展开前 2 张且不阻塞面板；**错误卡始终展开**）。当卡片最紧剩余百分比小于等于该供应商的 `lowQuotaThresholds` 阈值（默认 `10%`）时，摘要数字标记 `data-low="true"`、追加可见 `.quo-low` 徽章，并写入带剩余百分比的 `aria-description`。
- **图标解析**：按 `config.jsonc` 中的 `providerIcons` → 网关卡片自带的 `icon`（仅当产物打包了该名字才生效，尾随 `.svg` 忽略；未打包名如 `file:...` 静默跳过）→ 上游图标映射 → 同名打包图标（`id`、`id-color`、`id.png`）→ `generic` 顺序匹配；自定义渠道可通过 `providerIcons` 指定图标。同步时会自动为缺少 `viewBox` 且具备正数 `width`/`height` 的 SVG 补齐 `viewBox`，图标以 `rem` 随 `fontScale` 缩放；近黑/近白的单色彩色图标经 24×24 canvas 亮度检测后原地转为 `currentColor` 遮罩，浅/深色主题下均可辨认。
- **窗口布局**：按上游 `pool` 分组，单 `pool` 一行两列（卡片宽度 `< 260px` 自动切换单列）；同 `pool` 内尾缀为 `(High)` / `(Low)` / `(Medium)` 的分层模型自动折叠（无时长窗口时保留用量最高的一层）。
- **窗口格内容**：
  - 窗口名与 `N% left`
  - 4px 剩余进度条（轨道带 `role="progressbar"` 及 `aria-valuemin`/`aria-valuemax`/`aria-label`/`aria-valuenow` 与低配额 `aria-valuetext`；剩余额度小于等于该供应商的 `lowQuotaThresholds` 阈值时——默认 `10%`——除使用 warning 色外还会渲染可见文本徽章 `.q-win-low`）
  - `剩余 / 上限 单位`（由 `limit − amount` 算出，无法计算时直接显示上游 `display`）
  - `resets …`、`runs out …` 与 `pool …`

> 下方示例（OpenCode Go、Command Code）不含 `pool`；`pool` 分组与分层折叠测试覆盖见 [CONTRIBUTING.zh-CN.md](CONTRIBUTING.zh-CN.md#验证)。

<table>
<tr>
<td width="50%"><img src="docs/images/quota-command-code-openchamber.png" alt="OpenChamber Command Code 额度卡：5 小时、Weekly、积分三个窗口，两列；积分行原样显示上游的 43.21 / 70.00 credits" width="420"></td>
<td width="50%"><img src="docs/images/quota-command-code-magpie.png" alt="magpie 桌面端 Command Code 额度卡：5 小时、每周、积分三个窗口" width="420"></td>
</tr>
<tr>
<td><sub><b>OpenChamber</b>：三个窗口两列排布，积分行原样显示上游 <code>display</code>。</sub></td>
<td><sub><b>magpie 桌面端</b>：同供应商与窗口（桌面端底部走势图在面板中省略）。</sub></td>
</tr>
</table>

<table>
<tr>
<td width="50%"><img src="docs/images/quota-opencode-go-openchamber.png" alt="OpenChamber OpenCode Go 额度卡：5 小时、7 天、Month 三个窗口，两列" width="420"></td>
<td width="50%"><img src="docs/images/quota-opencode-go-magpie.png" alt="magpie 桌面端 OpenCode Go 额度卡：5 小时、7 天、月度窗口" width="420"></td>
</tr>
<tr>
<td><sub><b>OpenChamber</b>：OpenCode Go 的三个窗口，两列排布。</sub></td>
<td><sub><b>magpie 桌面端</b>：同供应商与窗口（桌面端底部走势图在面板中省略）。</sub></td>
</tr>
</table>

<img src="docs/images/quota-collapsed-openchamber.png" alt="OpenChamber 额度列表七张卡全部折叠：厂商标识、卡名、套餐标签、剩余百分比与余额" width="860">

<p><sub>7 张卡片全部折叠，厂商标识保留为拖拽手柄（错误卡不可折叠）。</sub></p>

### 余额卡

- 按 ` · ` 拆分上游余额字符串为「标签 / 数值」行（取最后一个空格前作为标签）；单段字符串整行显示。
- 缺失数字统一显示为 `—`（不会出现 `NaN`）。

<table>
<tr>
<td width="50%"><img src="docs/images/balance-deepseek-openchamber.png" alt="OpenChamber DeepSeek 余额卡：21.08 元与读取时间" width="420"></td>
<td width="50%"><img src="docs/images/balance-deepseek-magpie.png" alt="magpie 桌面端 DeepSeek 余额卡：21.08 元、读取时间与剩余额度走势" width="420"></td>
</tr>
<tr>
<td><sub><b>OpenChamber</b>：单段余额整体显示为 <code>¥21.08</code>。</sub></td>
<td><sub><b>magpie 桌面端</b>：同一供应商，附带剩余额度走势。</sub></td>
</tr>
</table>

<table>
<tr>
<td width="50%"><img src="docs/images/balance-openai-compatible-openchamber.png" alt="OpenChamber 自定义 OpenAI 兼容端点余额卡，供应商名称已遮盖：余额、已用额度、剩余百分比、今日花费、配额模式与请求计数" width="420"></td>
<td width="50%"><img src="docs/images/balance-openai-compatible-magpie.png" alt="magpie 桌面端同一自定义 OpenAI 兼容端点余额卡，供应商名称已遮盖：余额、已用额度、剩余百分比、今日花费、配额模式与请求计数" width="420"></td>
</tr>
<tr>
<td><sub><b>OpenChamber</b>：自定义 OpenAI 兼容端点（供应商名称已遮盖），余额串拆为独立行列。</sub></td>
<td><sub><b>magpie 桌面端</b>：同一端点（读取时刻不同，仅作布局对比）。</sub></td>
</tr>
</table>

### 排序

- 拖动厂商标识，或聚焦标识后按 <kbd>↑</kbd>、<kbd>↓</kbd>、<kbd>Home</kbd>、<kbd>End</kbd> 调整顺序，结果写入 `config.jsonc` 的 `cardOrder`。
- 键盘操作通过 `aria-live` 播报；写盘失败时保留界面顺序并在标题旁显示 `order not saved`，下次调整时重试。

<table>
<tr>
<td width="50%"><img src="docs/images/sort-before-openchamber.png" alt="OpenChamber 额度列表排序前：Command Code 第一、OpenCode Go 第二、Command Code 余额第三" width="420"></td>
<td width="50%"><img src="docs/images/sort-after-openchamber.png" alt="OpenChamber 额度列表排序后：OpenCode Go 第一、Command Code 第二、Command Code 余额第三" width="420"></td>
</tr>
<tr>
<td><sub><b>排序前</b>：Command Code 位于首位，厂商标识即拖拽手柄。</sub></td>
<td><sub><b>排序后</b>：通过键盘将 OpenCode Go 移至首位（magpie 桌面端无对应排序控件）。</sub></td>
</tr>
</table>

### 错误卡

上游配额失败时会单独生成错误卡，仅显示错误类别、状态码与端点（不透传上游响应体）。当用量接口在首次加载无缓存时失败，用量区会渲染内联 `.usage-error` 卡片（标题 **用量不可用**，附带 **重试** 与 **打开设置** 按钮）；若已有缓存数据时切换统计周期失败，面板会保留上一周期数据并由 **重试** 直接重拉失败周期。

<img src="docs/images/error-cards-openchamber.png" alt="OpenChamber 的 Our Free Model 与 OpenRouter 错误卡，显示错误文案与来源端点" width="860">

<p><sub>单个端点报错不影响其余卡片渲染（magpie 桌面端无对应错误卡）。</sub></p>

### 排版与字体

- **字体栈**：面板使用宿主 `--oc-font` 与 `--oc-mono`；当首项为 OpenChamber 自带字族（如 Inter、Noto Sans、Fira Code）时，`src/panel/fonts.ts` 从声明的 `https://cdn.jsdelivr.net` 源载入 Latin WOFF2，其余字族回退本地系统字体。扩展本身不打包字体文件或字体许可。
- **字号缩放**：所有字号使用 `rem`，根字号由 `fontScale` 计算为 `87.5% × fontScale / 100`（默认 `100` 在 `16px` 浏览器默认字号下等效于 `14px`，并随浏览器字号设置按比例缩放）；`fontScale` 非法时回退 `100` 并给出提示，不影响端点与密钥。图表标签数量固定，不随字号变化。

### 配置与语言

点击顶部右上角紧邻 `serviceStatus` 徽章的齿轮按钮打开设置弹窗；当配置文件缺失、损坏、无法读取或检查失败时，按钮右上角显示提示圆点。

设置弹窗包含以下区域：

- **头部状态与路径**：显示文件状态（**正在检查…** / **无法检查** / **未创建** / **有效** / **无效** / **无法读取**，仅反映配置文件状态）、未保存标记，以及可换行并点击复制的完整 `configPath` 按钮。
- **诊断、恢复与创建**：展示校验问题与损坏重建后的恢复详情；文件缺失时提供带确认/取消步骤的 **创建配置文件** 按钮。
- **面板配置**：按 **连接与鉴权** 与 **显示与刷新** 两个分组卡片以及默认折叠的 **高级自定义** 折叠区组织全部 9 项设置（`baseUrl`、`apiKey`、`apiKeyEnv`、`refreshSeconds`、`fontScale`、`language`、`providerIcons`、`lowQuotaThresholds`、`cardOrder`）；折叠区显示当前自定义项计数，并在内部字段校验失败时自动展开。
  - `apiKey` 默认掩码输入，支持显示/隐藏与清除，不配置时留空。
  - `apiKeyEnv` 用于指定存放网关密钥的环境变量名；优先读取，当环境变量未设置或为空时自动回退使用 `apiKey`。
  - **密钥来源与连接测试**：展示当前生效的密钥来源状态栏（环境变量、配置文件或未配置）、**测试连接**按钮与可访问的结果反馈卡片（`role="status"`、`aria-live="polite"`）；测试前先对连接字段执行预检校验（校验失败时渲染专属 `settings.test.validation` 提示，并在编辑字段或重新测试时自动清除），通过后再经 `POST /config/test` 使用已保存或未保存的草稿凭据探测网关，绝不回传或泄露密钥原文。在途探测由 `AbortController`（`settingsTestController`）管理，编辑或清空连接字段、编辑原始配置、切换设置标签页、关闭弹窗或销毁面板（`dispose`）时会立即取消在途请求并丢弃过期响应。上游返回 HTTP `429`（`upstream-rate-limited`）时渲染专属限流文案（`settings.test.rateLimited`），其他上游错误若携带 `httpStatus` 且基础文案未包含该状态码，则附加 `(HTTP {status})` 详情。
  - `lowQuotaThresholds` 支持按供应商配置低额度警告百分比（`0–100`，未配置时默认 `10%`）。
  - `cardOrder` 支持通过上移、下移、移除、填入当前配额卡及清空顺序图标按钮维护，并附带提示说明用户也可直接在主面板通过拖拽或键盘方向键调整配额卡顺序。
- **配置代码**：直接编辑完整 `config.jsonc` 文本，支持通过复制与粘贴导入或导出配置。
  - 编辑器上方提供 **帮助** 链接（跳转 GitHub 文档）与 **校验** 按钮。
  - 点击 **校验** 后在底部弹出结果卡片，显示校验通过或完整错误信息。
- **保存与取消**：底部提供 **保存** 与 **取消**。保存通过 `expectedRevision` 防止并发覆盖（冲突时返回 `409` 并保留草稿）；保存成功后立即应用全部配置，若 `baseUrl`、`apiKey` 或 `apiKeyEnv` 变更会立即清空额度缓存并重拉数据。

<table>
<tr>
<td width="50%"><img src="docs/images/config-openchamber.png" alt="OpenChamber 面板头部与用量页：右上角显示就绪徽章与齿轮设置按钮" width="420"></td>
<td width="50%"><img src="docs/images/config-magpie.png" alt="magpie 桌面端设置·常规：语言菜单展开，包含跟随系统、English、简体中文、繁體中文" width="420"></td>
</tr>
<tr>
<td><sub><b>OpenChamber</b>：右上角设置齿轮入口与就绪徽章。</sub></td>
<td><sub><b>magpie 桌面端</b>：常规设置与语言菜单（配置各自独立保存）。</sub></td>
</tr>
</table>

<table>
<tr>
<td width="50%"><img src="docs/images/settings-panel-openchamber.png" alt="OpenChamber 设置弹窗「面板配置」标签页默认状态：有效状态徽章、脱敏遮盖的 config.jsonc 路径按钮、「连接与鉴权」分组卡片（baseUrl、掩码 apiKey 含显示与清除按钮、apiKeyEnv 环境变量输入框含清除按钮、当前密钥来源状态行与测试连接按钮）、「显示与刷新」分组卡片（refreshSeconds、fontScale 滑块与 language 选择器），以及默认折叠并显示自定义项计数的「高级自定义」折叠区" width="420"></td>
<td width="50%"><img src="docs/images/settings-order-openchamber.png" alt="OpenChamber 设置弹窗「面板配置」标签页展开「高级自定义」折叠区视图：带图标预览的 providerIcons 映射、lowQuotaThresholds 低配额预警分组（含默认阈值说明与添加阈值按钮）、cardOrder 区域（含主面板拖拽/键盘方向键排序提示、使用上移/下移/移除图标按钮的列表、填入当前配额卡与清空顺序按钮），以及取消/保存底部操作栏" width="420"></td>
</tr>
<tr>
<td><sub><b>面板配置（核心分组与折叠高级区）</b>：状态头、路径复制按钮、<b>连接与鉴权</b>与<b>显示与刷新</b>分组卡片（掩码密钥、<code>apiKeyEnv</code>、密钥来源状态、<b>测试连接</b>、刷新周期、字号与语言），以及默认折叠并显示自定义项计数的<b>高级自定义</b>区。</sub></td>
<td><sub><b>面板配置（展开「高级自定义」）</b>：带图标预览的 <code>providerIcons</code> 映射、<code>lowQuotaThresholds</code> 低配额预警，以及附带主面板拖拽/方向键排序提示的图标化 <code>cardOrder</code> 控件。</sub></td>
</tr>
</table>

<table>
<tr>
<td width="50%"><img src="docs/images/settings-code-valid-openchamber.png" alt="OpenChamber 设置弹窗「配置代码」标签页（校验通过）：复制粘贴导入导出提示、帮助链接、校验按钮、包含全部 9 个顶层字段（含 apiKeyEnv 与 lowQuotaThresholds）的 config.jsonc 原文编辑器与绿色底部校验通过卡片" width="420"></td>
<td width="50%"><img src="docs/images/settings-code-error-openchamber.png" alt="OpenChamber 设置弹窗「配置代码」标签页（校验失败）：红色高亮编辑器与底部红色校验未通过卡片，完整显示 baseUrl 非绝对 URL 错误原因" width="420"></td>
</tr>
<tr>
<td><sub><b>配置代码（校验通过）</b>：编辑 9 字段 JSONC 原文（含 <code>apiKeyEnv</code> 与 <code>lowQuotaThresholds</code>），通过复制/粘贴导入导出；上方提供 <b>帮助</b> 与 <b>校验</b>，底部展示通过卡片。</sub></td>
<td><sub><b>配置代码（校验失败）</b>：高亮异常编辑器，并在底部卡片中完整显示错误原因。</sub></td>
</tr>
</table>

语言支持与生效机制：

- **运行时语言**：仅提供英文（`en`）与简体中文（`zh-CN`），`language` 默认为 `auto`（仅精确匹配宿主 `zh-CN` 时显示中文，其余或未知值回退英文、`dir=ltr`；`panel/locales/ar.json` 仅作仓库测试夹具）。
- **生效方式**：通过设置弹窗保存立即生效；手动修改磁盘文件于下一次刷新重读 `/config` 时生效。
- **实时重译**：切换宿主语言或在设置弹窗保存语言后，当前显示的各类错误横幅、内联 `.usage-error` 用量错误卡片、配置读取失败提示、配额与排序错误文案，以及趋势图图例与柱提示框均会基于结构化 `ErrorDescriptor` 与本地化键实时重译，无需刷新页面或重新拉取数据。

<table>
<tr>
<td width="50%"><img src="docs/images/config-zh-cn-openchamber.png" alt="OpenChamber 在设置弹窗保存 language 为 zh-CN、fontScale 为 110%、refreshSeconds 为 30 秒后立即应用中文界面、字号缩放并显示底部保存提示" width="420"></td>
<td width="50%"><sub><b>保存立即生效</b>：保存 <code>language: "zh-CN"</code>、<code>fontScale: 110</code>、<code>refreshSeconds: 30</code> 后立即应用界面、字号与刷新周期，并提示 <code>设置已保存 · 字号 110% · 每 30 秒刷新</code>。</sub></td>
</tr>
</table>

## 配置

> **从 `config.json` 升级？** 扩展现在只读 `config.jsonc`，不会自动迁移旧文件；升级说明见 [docs/config-migration.md](docs/config-migration.md)。

- **配置文件路径**：`$XDG_CONFIG_HOME/openchamber-magpie-usage/config.jsonc`（无 `XDG_CONFIG_HOME` 时为 `~/.config/openchamber-magpie-usage/config.jsonc`，Windows 为 `%USERPROFILE%\.config\openchamber-magpie-usage\config.jsonc`）。旧 `config.json` 不会被读取。
- **格式规范**：支持 JSONC（允许 `//` 行注释与 `/* */` 块注释，允许单个前导 UTF-8 BOM）；禁止尾随逗号与重复顶层键，未知顶层键解析时忽略并在局部更新时保留。
- **文件权限**：平台支持时新建文件默认权限为 `0600`；由扩展生成的模板带双语注释，严格 JSON 原样兼容。

```jsonc
{
  // 允许注释；不允许尾随逗号。
  "baseUrl": "http://127.0.0.1:3425",
  "apiKey": null,
  "apiKeyEnv": null,
  "refreshSeconds": 60,
  "fontScale": 100,
  "cardOrder": [],
  "language": "auto",
  // 新建模板仅包含 "~keys"；下面 "openai-mm" 为自定义映射示例。
  "providerIcons": { "~keys": "magpie", "openai-mm": "openai" },
  // 按供应商配置的低额度警告阈值（剩余百分比 0–100，默认 10）。
  "lowQuotaThresholds": { "claude": 20 }
}
```

### 配置字段

| 字段 | 必填 | 规则 |
| --- | --- | --- |
| `baseUrl` | 否 | 绝对 http(s) URL，不得带凭据、查询串或片段；非环回主机必须用 `https`，允许路径前缀（默认 `http://127.0.0.1:3425`）。 |
| `apiKey` | 否 | 非空字符串（不含空白与控制字符）或 `null`；仅经 `Authorization: Bearer` 发送，绝不拼入 URL。 |
| `apiKeyEnv` | 否 | 合法环境变量名（匹配 `/^[A-Za-z_][A-Za-z0-9_]*$/`，最长 `128` 字符）或 `null`（默认 `null`）；优先读取 `env[apiKeyEnv]`，未设置或为空时自动回退使用 `apiKey`。 |
| `refreshSeconds` | 否 | 整数 `5–3600`，默认 `60`；面板处于隐藏态（`document.hidden`）时自动节流为 `Math.max(refreshSeconds * 5, 300)` 秒。 |
| `fontScale` | 否 | 整数 `50–200`，默认 `100`（根字号 `87.5% × fontScale / 100`，`100` 在 `16px` 浏览器默认字号下等效于 `14px` 并随浏览器字号设置缩放）；非法时回退 `100` 并提示，不影响端点与密钥。 |
| `cardOrder` | 否 | 字符串数组，最多 `500` 项、每项 `1–200` 字符；宽松解析，异常项静默丢弃。 |
| `language` | 否 | `auto`（默认）、`en` 或 `zh-CN`（区分大小写）；非法或非运行时语言回退 `auto` 并提示，不影响端点与密钥。 |
| `providerIcons` | 否 | `provider` 末段名到打包图标名的映射，最多 `200` 项（键值各限 `80` 字符）；异常项与未知图标静默忽略，不影响配置有效状态。新建模板默认 `{ "~keys": "magpie" }`。 |
| `lowQuotaThresholds` | 否 | `provider` 末段名到低额度警告阈值（剩余百分比 `0–100`，支持小数）的映射，最多 `200` 项（键限 `80` 字符）；未配置的供应商默认使用 `10%`。宽松读取时异常项静默忽略，严格校验时拒绝。新建模板默认 `{}`。 |

### 运行行为与首次打开

- **缺省回退**：文件缺失、损坏或不可读时使用 `http://127.0.0.1:3425` 且不带密钥，面板保持可用；权限异常或非常规文件报为 `unreadable`，绝不覆盖。
- **热读取**：服务在读盘前先经 `lstat` 检查配置文件元数据（`mtimeMs`、`ctimeMs`、`size`、`ino`），并维护容量上限为 `64` 条的内存 LRU 缓存；四项元数据均未变化时直接复用已解析结果而不重复读盘解析，文件变动后仍无需重启即可在下一次请求热生效。
- **排序键格式**：`cardOrder` 条目为 `encodeURIComponent(provider)|encodeURIComponent(kind)|encodeURIComponent(user)`（同三元组多张卡追加 `#2`、`#3`）；失效键忽略，新卡排在末尾。
- **就地编辑与损坏重建**：正常文件按字段就地更新并保留注释与未知键；结构损坏（语法错误/重复顶层键/非对象根）保存顺序或面板表单时原地用模板重建，并将旧原文以 `//` 注释追加在文件末尾（不生成 `.bak`）。追加前会通过 `redactApiKeysInText` 将旧原文中的明文 `apiKey` 字符串替换为 `"[REDACTED]"`，同时保留 `null` 与 `apiKeyEnv`。字段值错误不触发重建。
- **首次打开与存储**：面板禁用 `localStorage`、`sessionStorage`、IndexedDB 与 cookie，仅通过宿主存储记录三个实例作用域的值：首开标记 `openchamber-magpie-usage:v1:config-initialized`、Token 口径 `openchamber-magpie-usage:v1:tokens-with-cache` 与已展开额度卡键集合 `openchamber-magpie-usage:v1:open-cards`（仅保存展开的卡片键集合，绝不存储配置内容、路径、API 密钥或卡片排序；读写失败时静默回退默认展开前 2 张卡片，不阻塞面板使用）。文件确实缺失且无标记时自动调用 `POST /config/create` 生成模板；已有文件绝不覆盖，后续删文件也不再自动重建。
- **密钥驻留边界**：`apiKey` 仅在设置弹窗打开期间存于弹窗内存，关闭、取消、保存或销毁时立即清除；在「配置代码」视图复制原文时会包含已配置的密钥。
- **后台轮询节流与延迟重绘**：当 `document.hidden` 为 `true` 时，面板将自动轮询间隔节流为 `Math.max(refreshSeconds * 5, 300)` 秒（原周期的 5 倍且至少 `300` 秒），暂停 `refresh=1` 额度节流冷却（`quotaThrottleUntil`）与 HTTP `429` 退避（`rateLimitUntil`）的 1 秒实时倒计时器（`countdownTimer`），后台轮询仍继续更新内存快照（`config`、`usage` 与 `quotas`），但跳过并延迟 DOM 重绘；当 `visibilitychange` 恢复可见时，立即从内存缓存补刷待渲染视图、基于当前时间立即重算剩余倒计时秒数并恢复计时、恢复原 `refreshSeconds` 轮询周期，并仅在尚未完成首刷或距上次刷新已超过 `refreshSeconds` 时补发一次自动刷新（`kept=1`）。

## 服务接口

本地服务仅绑定 `127.0.0.1:<port>`，所有请求须携带 `Authorization: Bearer $OPENCHAMBER_SERVICE_TOKEN`；Bearer 鉴权通过后，非法请求 URL 返回 `400 bad-request`，未匹配的路由或方法返回 `404` / `405`。

| 路径 | 作用 |
| --- | --- |
| `GET /health` | 返回 `{ ok, name, apiVersion }`。 |
| `GET /config` | 返回当前生效配置、路径、`validity`、`issues`、`recovery`、布尔值 `apiKeyConfigured`、`apiKeyEnv`、`apiKeySource`（`env` \| `config` \| `none`）与 `apiKeyEnvPresent`（绝不返回密钥原文或环境变量值）。 |
| `GET /config/raw` | 授权设置读取接口：返回 `rawText`、`revision`（UTF-8 SHA-256 十六进制摘要）、`apiKeySource`、`apiKeyEnvPresent` 与含 `apiKey`、`apiKeyEnv` 的当前 9 项 `values`。 |
| `POST /config/create` | 请求体 `{}` 或 `{ "order"?: string[] }`（上限 `64 KiB`）；幂等创建模板，文件已存在时原样保留并返回 `created: false`。 |
| `POST /config/order` | 请求体 `{ "order": string[] }`（上限 `64 KiB`）；只就地更新 `cardOrder`（结构损坏时原地重建）。 |
| `POST /config/test` | 请求体 `{}` 或包含可选草稿 `baseUrl`、`apiKey`、`apiKeyEnv` 的 JSON 对象（上限 `64 KiB`）；服务端探测上游 `/v1/magpie/usage?period=today` 并返回脱敏的 `ConnectionTestReport`（状态为 `ok` \| `env-missing` \| `auth-failed` \| `timeout` \| `unreachable` \| `upstream-error`），绝不返回密钥原文或上游响应体。 |
| `POST /config/save` | 请求体 `{ mode: 'form' \| 'raw', ..., expectedRevision?, expectedText? }`（上限 `256 KiB`）；校验基线防并发冲突（不一致返回 `409 config-conflict`），变更 `baseUrl`、`apiKey` 或 `apiKeyEnv` 后立即清空额度缓存。 |
| `GET /v1/magpie/usage?period=today\|7d\|30d` | 获取规范化后的用量汇总。 |
| `GET /v1/magpie/quotas?kept=1` | 优先读取上游缓存。 |
| `GET /v1/magpie/quotas?refresh=1` | 拉取最新额度读数（30 秒节流窗口内重复请求返回 `throttled`、`stale` 及剩余冷却秒数 `retryAfterSeconds`，驱动面板的 1 秒实时倒计时器 `countdownTimer` / `quotaThrottleUntil`——在 `document.hidden` 为 `true` 时暂停、经 `visibilitychange` 恢复可见时立即重算，并在 `dispose` 或保存配置变更时清理）。 |
| `GET /v1/magpie/snapshot?period=today\|7d\|30d&kept=1\|refresh=1` | 读取一次配置后并行拉取用量与额度，返回 `SnapshotReport`（`{ config, usage, quotas }`）；`period` 默认为 `today`（非法值返回 `400 bad-request`，非 `GET` 方法返回 `405`）。 |

- **快照契约与面板回退**：在 `SnapshotReport` 中，`config` 与 `GET /config` 一致（暴露 `apiKeyConfigured`、`apiKeyEnv`、`apiKeySource` 与 `apiKeyEnvPresent`，绝不返回 `apiKey` 或环境变量值），`usage` 与 `quotas` 各自封装为 `SnapshotResult<T>`（`{ ok: true, value }` 或 `{ ok: false, error }`），单路失败不会阻断其余字段返回。面板在首屏、定时刷新、手动刷新以及保存后需要重拉数据时默认请求 `/v1/magpie/snapshot`（自动刷新带 `kept=1`，手动刷新与保存后重拉带 `refresh=1`），仅在旧版服务返回 `404` 时回退至 `/config`、`/v1/magpie/usage` 与 `/v1/magpie/quotas`。

### 写入与上游策略

- **串行与原子写入**：进程内所有配置写入经单条 promise 链串行执行，写临时文件并保留原权限后校验文件基线，最后通过 `rename` 原子替换；新建文件使用排他写入。
- **上游单飞合并**：并发到达的 `GET /v1/magpie/quotas` 请求按模式（`refresh`、`kept` 或 `plain`）、上游端点（`baseUrl`）与 `apiKey` 的 SHA-256 摘要（未配置密钥时为 `none`）进行单飞合并，复用同一条在途上游请求；配置变更清空额度缓存时递增缓存代次，隔离旧的在途响应以防污染新缓存与节流状态。并发到达的 `GET /v1/magpie/usage` 请求（含 `GET /v1/magpie/snapshot` 触发的用量拉取）同样按周期（`period`）、上游 `baseUrl` 与 `apiKey` 的 SHA-256 摘要（未配置密钥时为 `none`）合并为同一条在途上游请求，结算后即释放且不做持久化或 TTL 缓存（顺序请求仍会访问上游）；当 `baseUrl` 或 `apiKey` 变更时同步清空在途用量映射表（不取消已发出的上游请求），使新端点或新密钥的后续请求立即独立发起，旧请求结算时仅在引用匹配时删除映射项。
- **额度空缓存回退**：当上游对 `?kept=1` 返回空数组时（实测部分版本如此），服务回退至最近一次成功读数并标记 `stale`，无历史读数时改为普通请求一次。
- **安全重定向、体积上限与脱敏错误**：上游请求使用 `redirect: "manual"`，仅允许同源重定向（最多 3 次），跨源重定向直接拒绝；响应体默认限制 `4 MiB`（`Content-Length` 预检与流式截断，`3xx`、非 `2xx` 或超限时及时取消响应体）；上游错误体不透传给面板，统一映射为以下分类返回 HTTP `502`/`504`：

```text
upstream-unauthorized (401)
upstream-forbidden (403)
upstream-rate-limited (429，解析 Retry-After 并透传 retryAfterSeconds)
upstream-status (其他状态码)
upstream-timeout (504)
upstream-network (连不上)
upstream-not-json
upstream-schema (结构不符)
upstream-redirect (跨源重定向被拒)
upstream-too-large (502，超过 4 MiB，面板多语言提示)
```

- **限流退避与陈旧数据降级恢复**：上游返回 HTTP `429` 时，服务解析 `Retry-After` 请求头（整数秒或 HTTP-date）得到 `retryAfterSeconds` 并随 `upstream-rate-limited` 透传给面板；面板按该退避窗口暂缓自动刷新，同时仍允许用户手动重试，并与 `refresh=1` 额度节流冷却（`quotaThrottleUntil`）一样由 1 秒实时倒计时器（`countdownTimer` / `rateLimitUntil`）驱动界面更新。两类倒计时均在 `document.hidden` 为 `true` 时暂停、在 `visibilitychange` 恢复可见时立即重算剩余秒数；静默刷新已可见横幅文案时将 `aria-live` 设为 `"off"`（避免屏幕阅读器每秒重复播报，首次显示或状态变化时仍保持 `aria-live="assertive"`），并在面板 `dispose` 或保存配置变更时清理计时器与截止时间戳。当面板已缓存用量或额度数据且后续请求失败时，会保留已缓存数据并显示陈旧提示，同时展示 `warning` 级别横幅并将宿主 `serviceStatus` 徽章切换为 `degraded` 降级态（`badge.degraded`，即 stale-while-error 恢复），直至下一次拉取成功。切换统计周期失败且已有缓存时，面板保留上一周期数据并由 **重试** 直接重拉失败周期；首次加载无缓存失败时，则在用量区渲染内联 `.usage-error` 卡片（标题 **用量不可用**，附带 **重试** 与 **打开设置** 按钮）。

## 边界与安全

- **沙箱面板**：以 classic IIFE 运行于沙箱 iframe，禁用 `fetch`、XHR 及浏览器本地存储；全部接口读写经 `host.serviceRequest` 代理，样式完全使用宿主 `--oc-*` 主题变量。
- **单次挂载**：宿主状态徽章与刷新按钮在模块加载时挂载一次，重复 `onReady` 仅更新数值。
- **本地服务与密钥保护**：以当前用户权限运行并绑定 `127.0.0.1`，token 不落日志；Bearer 鉴权对请求头与预期值取 SHA-256 摘要后使用 `crypto.timingSafeEqual` 常量时间比较；除授权设置的 `/config/raw` 与 `/config/save` 外，其余接口与日志、产物、URL 均不承载密钥（`POST /config/test` 为授权设置草稿检测端点，仅用于当次探测且不记录或回传密钥）。

## 贡献

构建命令、产物约束、测试覆盖、验证记录、截图规范、翻译流程与版本发布请见 [CONTRIBUTING.zh-CN.md](CONTRIBUTING.zh-CN.md)（英文版：[CONTRIBUTING.md](CONTRIBUTING.md)）。

## 许可

MIT，详见 [LICENSE](LICENSE)。

厂商图标经 `tools/icons/sync.ts` 同步自 [yetone/magpie](https://github.com/yetone/magpie)（`main` 分支，MIT），含 `movedCards` 与 `MORE_ICONS` 映射；回退解析 tar 归档时严格校验无符号八进制大小与条目边界。来源提交与归属信息记录于 `src/shared/provider-icons.generated.ts` 与 `src/panel/logos.generated.ts` 文件头（以生成物头部为准，本文档不写死）。图标集跟随上游 `main`：`.github/workflows/upstream-icon-release.yml`（调用 `bun run icons:release`）每 6 小时（也可手动触发）检查一次，当渠道映射或图标资源出现语义变化时递增 patch 版本、重建、打 `vX.Y.Z` tag 并发布附带双语变更说明（标注上游提交）的 GitHub Release；该工作流尚未在 GitHub Actions 线上完整实跑验证，发版驱动本身由本地测试覆盖（`tests/icons-release.test.ts`）。PNG 与带 `-color` 后缀图标保留品牌原色，其余随宿主主题着色，`generic` 为项目自绘兜底图标。
