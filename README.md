# openchamber-magpie-usage

**English** | [简体中文](README.zh-CN.md)

An OpenChamber right-sidebar extension for [Magpie](https://usemagpie.ai): usage totals, trends, and every quota and balance card the gateway reports.

- The panel fetches no application data directly; it calls `host.serviceRequest()`.
- The bundled local service issues read-only `GET` requests to the configured Magpie endpoint and normalises payloads; the browser's only external request is the approved jsDelivr webfont load (see [Typography](#typography)).

## Contents

- [Install](#install)
- [What the panel shows](#what-the-panel-shows)
- [Configuration](#configuration)
- [Service API](#service-api)
- [Boundaries and security](#boundaries-and-security)
- [Contributing](#contributing)
- [License](#license)

## Install

1. In OpenChamber, open **Settings → Extensions**.
2. Put the repository URL in *Folder, ZIP, or URL* and choose **Add**:

   ```text
   https://github.com/lilixxs/openchamber-magpie-usage.git
   ```

3. Approve **Run a local service**.
4. Open the panel from the bar-chart icon in the right sidebar.

<img src="docs/images/install-openchamber-extensions.png" alt="OpenChamber Settings, Extensions (Chinese host UI): Add extension card and the installed Magpie Usage extension" width="860">

<p><sub><b>OpenChamber</b> Extensions settings (shown as <b>Magpie Usage</b>); magpie desktop has no extension installer.</sub></p>

- For a local install, select this checkout folder instead of the Git URL; OpenChamber does not compile TypeScript, so committed `panel/main.js` and `service/main.js` bundles must be present on disk (see [CONTRIBUTING.md](CONTRIBUTING.md)).
- Requirements: `engines.openchamber >= 2.5.0`, `@openchamber/sdk` pinned at `2.5.1`.

## What the panel shows

All figures come from the local service for requests sent through this local gateway (excluding direct requests from other clients).

### Usage

The `today` / `7d` / `30d` switch selects the upstream period:

- **TOKEN**: input + output, or with cache read and written counted on top. The label is a one-click pick between the two, persisted through host instance storage (`openchamber-magpie-usage:v1:tokens-with-cache`; defaults to counting cache), and synchronously updates the trend chart's input bar heights, legend (`in (incl. cache)` / `in`), and bar tooltips. Cache traffic is still shown on its own in **Cache hit**.
- **Cache hit**: `cache_read / (input + cache_read + cache_write)`; shows `—` when the denominator is `0`.
- **Calls**: includes failures, retries, and looped calls.
- **Cost (est.)** and unpriced call count.
- **Credits** and the number of calls reporting credits.
- Upstream `since` start timestamp.
- **Period switching and initial failure**: while a period switch is in flight, the target period button is marked pending (`data-pending="true"`) and the usage card enters a loading/busy state (`data-loading="true"`, `aria-busy="true"`). If switching fails while cached usage data is already loaded, the previous period stays visible and clicking **Retry** re-fetches the failed period directly. If the initial load fails with no cached usage data, the usage section renders an inline `.usage-error` card headed **Usage unavailable** with **Retry** and **Open settings** buttons.

<table>
<tr>
<td width="50%"><img src="docs/images/usage-today-en-openchamber.png" alt="OpenChamber Magpie Usage panel, Today (English UI): 12.81M tokens (with cache), 47.4% cache hit, 1,284 calls, about 4.18 USD, 92.4 credits" width="420"></td>
<td width="50%"><img src="docs/images/usage-today-magpie.png" alt="Magpie desktop usage page, Today: token, request, cost, cache hit, and output speed cards" width="420"></td>
</tr>
<tr>
<td><sub><b>OpenChamber</b>, Today.</sub></td>
<td><sub><b>magpie desktop</b>, Today (its Token metric includes cache reads; the panel defaults to counting cache read and written too, and clicking the Tokens label toggles between modes).</sub></td>
</tr>
</table>

<table>
<tr>
<td width="50%"><img src="docs/images/usage-7d-en-openchamber.png" alt="OpenChamber Magpie Usage panel, 7 days (English UI): 1.45B tokens (with cache), 94.6% cache hit, 7,579 calls, about 55.44 USD, 412.8 credits" width="420"></td>
<td width="50%"><img src="docs/images/usage-7d-magpie.png" alt="Magpie desktop usage page, 7 days: token, request, cost, cache hit, and output speed cards" width="420"></td>
</tr>
<tr>
<td><sub><b>OpenChamber</b>, 7 days.</sub></td>
<td><sub><b>magpie desktop</b>, 7 days (reads are not simultaneous and aggregation rules differ slightly).</sub></td>
</tr>
</table>

<table>
<tr>
<td width="50%"><img src="docs/images/usage-30d-en-openchamber.png" alt="OpenChamber Magpie Usage panel, 30 days (English UI): 1.8B tokens (with cache), 94% cache hit, 10,208 calls, about 87.94 USD, 685 credits" width="420"></td>
<td width="50%"><img src="docs/images/usage-30d-magpie.png" alt="Magpie desktop usage page, 30 days: token, request, cost, cache hit, and output speed cards" width="420"></td>
</tr>
<tr>
<td><sub><b>OpenChamber</b>, 30 days.</sub></td>
<td><sub><b>magpie desktop</b>, 30 days.</sub></td>
</tr>
</table>

### Trend

- Draws one bar per upstream `series` bucket, split into **input** and **output**. Input bar heights, the chart legend (`in (incl. cache)` vs `in`), and bar tooltips all stay in sync with the **TOKEN** cache toggle and the active UI language.
- Displays fixed horizontal labels independent of `fontScale`: 7 labels (`MM-DD`) for 30 days and 6 labels (`HH`) for 24 hours, with edge labels aligned to the outer bars and middle labels centred.
- **Keyboard accessibility**: non-empty charts expose a single Tab stop (`role="listbox"`, `aria-orientation="horizontal"`, `tabIndex = 0`) with each bar marked `role="option"` and linked via `aria-activedescendant` and `aria-describedby` to the accessible tooltip; use <kbd>ArrowLeft</kbd>, <kbd>ArrowRight</kbd>, <kbd>Home</kbd>, and <kbd>End</kbd> to move between buckets and <kbd>Escape</kbd> to dismiss the tooltip.

<table>
<tr>
<td width="50%"><img src="docs/images/trend-7d-en-openchamber.png" alt="OpenChamber panel 7-day trend (English UI): input and output bars per day from December 1 to December 7" width="420"></td>
<td width="50%"><img src="docs/images/trend-7d-magpie.png" alt="Magpie desktop 7-day usage chart with stacked model colours and a weekly heat map below" width="420"></td>
</tr>
<tr>
<td><sub><b>OpenChamber</b>, 7-day trend (shown in the default cache-inclusive mode).</sub></td>
<td><sub><b>magpie desktop</b>, 7-day usage chart (stacked by model with a heat map; the panel keeps a two-series view).</sub></td>
</tr>
</table>

### Quota cards

- **Section header**: shows the quota status stamp — appending `{count} low` whenever non-error cards hit their low-quota threshold — alongside a `.quota-toggle` button (**Expand all** / **Collapse all**) that expands or collapses all collapsible cards in one click and persists the result to `openchamber-magpie-usage:v1:open-cards`.
- **Card header**: shows the provider mark (drag handle), card name, plan badge, and tightest remaining percentage; click the header or chevron to expand or collapse (first two expanded by default, with expanded card keys persisted via host instance storage `openchamber-magpie-usage:v1:open-cards` and silently falling back to the default if storage cannot be read or written; **error cards never collapse**). When a card's tightest remaining percentage is at or below its `lowQuotaThresholds` threshold (default `10%`), the summary figure is marked `data-low="true"`, a visible `.quo-low` badge is appended, and `aria-description` announces the remaining percentage.
- **Mark resolution**: resolves in order via `providerIcons` in `config.jsonc` → the gateway card's own `icon` (only when the bundle ships that name; a trailing `.svg` is ignored, unshipped names such as `file:...` fall through) → generated magpie icon mapping → bundled file matching the provider id (`id`, `id-color`, `id.png`) → `generic`; custom channels can set `providerIcons`. During icon sync, missing SVG `viewBox` attributes are synthesized from positive numeric `width`/`height` so marks scale smoothly in `rem` with `fontScale`; flat near-black/near-white colour marks are checked on a 24×24 canvas and swapped in place for a `currentColor` mask so they stay legible on both light and dark themes.
- **Window layout**: grouped by upstream `pool` in a two-column grid per row (switching to one column below `260px` card width); within a pool, layered model names ending in `(High)`, `(Low)`, or `(Medium)` fold away (keeping the most-used layer if no duration window exists).
- **Window cell details**:
  - Window name and `N% left`
  - 4px remaining progress bar (`role="progressbar"` with `aria-valuemin`/`aria-valuemax`/`aria-label`/`aria-valuenow` and low-quota `aria-valuetext`; at or below the provider's `lowQuotaThresholds` percentage — defaulting to `10%` — the bar uses the warning colour and a visible text badge `.q-win-low` is also rendered)
  - `remaining / limit unit` (`limit − amount`, or upstream `display` as-is)
  - `resets …`, `runs out …`, and `pool …`

> The sample cards below (OpenCode Go and Command Code) have no `pool`; `pool` grouping and layered folding test coverage is recorded in [CONTRIBUTING.md](CONTRIBUTING.md#verification).

<table>
<tr>
<td width="50%"><img src="docs/images/quota-command-code-en-openchamber.png" alt="OpenChamber Command Code quota card (English UI): 5h, Weekly, and Credits windows in two columns showing remaining percentages and reset times" width="420"></td>
<td width="50%"><img src="docs/images/quota-command-code-magpie.png" alt="Magpie desktop Command Code quota card: 5-hour, weekly, and credits windows" width="420"></td>
</tr>
<tr>
<td><sub><b>OpenChamber</b>: three windows in two columns; Credits can render remaining / limit or upstream <code>display</code> unchanged.</sub></td>
<td><sub><b>magpie desktop</b>: same provider and windows (desktop credit-trend chart is omitted in the panel).</sub></td>
</tr>
</table>

<table>
<tr>
<td width="50%"><img src="docs/images/quota-opencode-go-en-openchamber.png" alt="OpenChamber OpenCode Go quota card (English UI): 5h, 7d, and Month windows in two columns" width="420"></td>
<td width="50%"><img src="docs/images/quota-opencode-go-magpie.png" alt="Magpie desktop OpenCode Go quota card: 5-hour, 7-day, and monthly windows" width="420"></td>
</tr>
<tr>
<td><sub><b>OpenChamber</b>: OpenCode Go's three windows in two columns.</sub></td>
<td><sub><b>magpie desktop</b>: same provider and windows (desktop credit-trend chart is omitted in the panel).</sub></td>
</tr>
</table>

<img src="docs/images/quota-collapsed-en-openchamber.png" alt="OpenChamber quota list with seven cards collapsed (English UI), showing handles, names (custom provider redacted), plan labels, remaining percentages, and balances" width="860">

<p><sub>Seven collapsed cards with drag-handle marks visible (error cards never collapse).</sub></p>

### Balance cards

- Splits ` · `-joined upstream balance strings into label/value rows (taking the text before the last space as the label); single-segment strings render whole.
- Missing numeric values render as `—` (never `NaN`).

<table>
<tr>
<td width="50%"><img src="docs/images/balance-deepseek-en-openchamber.png" alt="OpenChamber DeepSeek balance card (English UI) showing 21.08 CNY and the read timestamp" width="420"></td>
<td width="50%"><img src="docs/images/balance-deepseek-magpie.png" alt="Magpie desktop DeepSeek balance card with 21.08 CNY, read time, and remaining-credit trend" width="420"></td>
</tr>
<tr>
<td><sub><b>OpenChamber</b>: single-segment balance rendered as <code>¥21.08</code>.</sub></td>
<td><sub><b>magpie desktop</b>: same provider and balance, with remaining-credit trend.</sub></td>
</tr>
</table>

<table>
<tr>
<td width="50%"><img src="docs/images/balance-openai-compatible-en-openchamber.png" alt="OpenChamber balance card for a custom OpenAI-compatible endpoint (English UI), provider name redacted, showing balance, used amount, remaining percentage, daily spend, mode, and request counters" width="420"></td>
<td width="50%"><img src="docs/images/balance-openai-compatible-magpie.png" alt="Magpie desktop balance card for the same custom OpenAI-compatible endpoint, provider name redacted, showing balance, used amount, remaining percentage, daily spend, mode, and request counters" width="420"></td>
</tr>
<tr>
<td><sub><b>OpenChamber</b>: custom OpenAI-compatible endpoint (provider name redacted), split into rows.</sub></td>
<td><sub><b>magpie desktop</b>: same endpoint (taken at a different time; layout comparison).</sub></td>
</tr>
</table>

### Ordering

- Drag any provider mark, or focus a mark and press <kbd>↑</kbd>, <kbd>↓</kbd>, <kbd>Home</kbd>, or <kbd>End</kbd> to save order into `cardOrder` in `config.jsonc`.
- Keyboard moves announce via `aria-live`; failed writes preserve the visual order with an `order not saved` badge next to Quotas and retry on the next move.

<table>
<tr>
<td width="50%"><img src="docs/images/sort-before-en-openchamber.png" alt="OpenChamber quota list before sorting (English UI): Command Code first, OpenCode Go second, Command Code balance third" width="420"></td>
<td width="50%"><img src="docs/images/sort-after-en-openchamber.png" alt="OpenChamber quota list after sorting (English UI): OpenCode Go first, Command Code second, Command Code balance third" width="420"></td>
</tr>
<tr>
<td><sub><b>Before</b>: Command Code first, with provider marks acting as drag handles.</sub></td>
<td><sub><b>After</b>: OpenCode Go moved to first via keyboard (magpie desktop has no card-ordering control).</sub></td>
</tr>
</table>

### Error cards

Upstream quota failures render individual error cards showing category, status code, and endpoint (never passing through upstream response bodies). When the usage endpoint fails on initial load with no cached data, the usage section renders an inline `.usage-error` card (**Usage unavailable**) with **Retry** and **Open settings** buttons; if a period switch fails while cached usage data is already present, the previous period stays visible and **Retry** re-fetches the failed period directly.

<img src="docs/images/error-cards-en-openchamber.png" alt="OpenChamber error cards for Our Free Model and OpenRouter (English UI) with their messages and source endpoint" width="860">

<p><sub>Individual endpoint errors do not block other cards from rendering (magpie desktop has no equivalent error card).</sub></p>

### Typography

- **Font stack**: uses the host `--oc-font` and `--oc-mono` stacks; for families bundled by OpenChamber (such as Inter, Noto Sans, Fira Code), `src/panel/fonts.ts` loads the Latin WOFF2 from the declared `https://cdn.jsdelivr.net` origin, while custom/system families fall back locally. No font files or font licences are bundled.
- **Type scale**: all panel type sizes are in `rem`, with root font-size set to `87.5% × fontScale / 100` (default `100` equals `14px` at the `16px` browser default and scales proportionally with browser font-size settings); invalid `fontScale` values fall back to `100` with a notice without affecting endpoint or key. Chart label counts remain fixed.

### Configuration and language

Click the top-right gear button next to the `serviceStatus` badge to open the Settings modal; an attention dot appears when the config file is missing, invalid, unreadable, or fails to check.

The Settings modal includes:

- **Status header and path**: displays file status (**Checking…**, **Unable to check**, **Not created**, **Valid**, **Invalid**, or **Unreadable** — reflecting file state only), an unsaved dirty indicator, and the full wrappable `configPath` copy button.
- **Diagnostics, recovery, and creation**: shows validation issues and structural rebuild recovery details; when the file is missing, offers a **Create config file** button with confirm/cancel.
- **Panel**: organizes all nine settings (`baseUrl`, `apiKey`, `apiKeyEnv`, `refreshSeconds`, `fontScale`, `language`, `providerIcons`, `lowQuotaThresholds`, `cardOrder`) into two grouped cards (**Connection & Auth** and **Display & Refresh**) plus a default-collapsed **Advanced customization** disclosure that displays the custom-item count and auto-expands when validation fails inside it.
  - `apiKey` is masked by default with show/hide and clear controls (leave empty when unconfigured).
  - `apiKeyEnv` names an environment variable holding the gateway key; checked first, falling back to `apiKey` when unset or empty.
  - **Key source and connection test**: shows an active key-source status bar (whether the effective key comes from an environment variable, the config file, or is unconfigured), a **Test connection** button, and an accessible result feedback card (`role="status"`, `aria-live="polite"`); testing runs preflight validation on connection fields first (rendering the dedicated `settings.test.validation` notice on failure, cleared when editing fields or re-testing) and then submits the current saved or unsaved draft values via `POST /config/test` without returning or exposing the plaintext key. In-flight probes are managed by an `AbortController` (`settingsTestController`) and immediately cancelled—discarding stale responses—when editing or clearing connection fields, editing raw config, switching Settings tabs, closing the modal, or disposing the panel (`dispose`). Upstream HTTP `429` (`upstream-rate-limited`) renders dedicated rate-limit copy (`settings.test.rateLimited`), and upstream errors carrying `httpStatus` not already present in the base message append `(HTTP {status})`.
  - `lowQuotaThresholds` sets per-provider remaining-quota warning percentages (`0–100`, defaulting to `10%` when unconfigured).
  - `cardOrder` provides Up, Down, Remove, fill-from-current-cards, and clear icon buttons, along with a hint noting that you can also drag cards or use arrow keys directly in the main panel to reorder.
- **Config code**: edits full `config.jsonc` JSONC text with copy/paste guidance for import/export.
  - Includes a **Help** link (opens GitHub docs) and a **Validate** button above the editor.
  - Clicking **Validate** opens a bottom validation card showing pass status or the complete error message.
- **Save / Cancel**: saves with `expectedRevision` conflict protection (`409` preserves your draft) and applies all settings immediately; changing `baseUrl`, `apiKey`, or `apiKeyEnv` clears cached quota cards and re-fetches right away.

<table>
<tr>
<td width="50%"><img src="docs/images/config-en-openchamber.png" alt="OpenChamber panel header (English UI) showing the ready badge and top-right Settings gear button above Usage KPIs" width="420"></td>
<td width="50%"><img src="docs/images/config-magpie.png" alt="Magpie desktop Settings, General: language menu open with System, English, Simplified Chinese, and Traditional Chinese" width="420"></td>
</tr>
<tr>
<td><sub><b>OpenChamber</b>: top-right Settings gear button next to the <code>ready</code> badge.</sub></td>
<td><sub><b>magpie desktop</b>: General settings and language menu (stored independently).</sub></td>
</tr>
</table>

<table>
<tr>
<td width="50%"><img src="docs/images/settings-panel-en-openchamber.png" alt="OpenChamber Settings modal (English UI), Panel tab default state: Valid status pill, redacted config.jsonc path button, Connection &amp; Auth card (baseUrl, masked apiKey with Show and Clear buttons, apiKeyEnv input with Clear button, active key source status line and Test connection button), Display &amp; Refresh card (refreshSeconds, fontScale slider, language selector), and default-collapsed Advanced customization disclosure showing custom-item count" width="420"></td>
<td width="50%"><img src="docs/images/settings-order-en-openchamber.png" alt="OpenChamber Settings modal (English UI), Panel tab with Advanced customization expanded: providerIcons mapping with icon preview, lowQuotaThresholds Low-quota alerts section with default threshold note and Add threshold button, and cardOrder section with main-panel drag/arrow-key reorder hint, entries with Up, Down, and Remove icon buttons, Fill from current cards, Clear all, and Cancel/Save footer" width="420"></td>
</tr>
<tr>
<td><sub><b>Panel (core settings)</b>: status header, path copy button, <b>Connection &amp; Auth</b> and <b>Display &amp; Refresh</b> cards (masked key, <code>apiKeyEnv</code>, active key source, <b>Test connection</b>, refresh, scale, language), and default-collapsed <b>Advanced customization</b> with custom-item count.</sub></td>
<td><sub><b>Panel (Advanced customization expanded)</b>: <code>providerIcons</code> previews, <code>lowQuotaThresholds</code> alerts, and icon-driven <code>cardOrder</code> controls with main-panel drag/keyboard reorder hint.</sub></td>
</tr>
</table>

<table>
<tr>
<td width="50%"><img src="docs/images/settings-code-valid-en-openchamber.png" alt="OpenChamber Settings modal (English UI), Config code tab with valid 9-field JSONC: copy/paste guidance banner, Help link, Validate button, config.jsonc editor showing baseUrl, apiKey, apiKeyEnv, refreshSeconds, fontScale, language, providerIcons, lowQuotaThresholds, and cardOrder, and green bottom validation passed card" width="420"></td>
<td width="50%"><img src="docs/images/settings-code-error-en-openchamber.png" alt="OpenChamber Settings modal (English UI), Config code tab with invalid JSONC: red-bordered editor and bottom validation failed card showing Gateway URL must be an absolute URL." width="420"></td>
</tr>
<tr>
<td><sub><b>Config code (valid)</b>: edit raw 9-field JSONC (including <code>apiKeyEnv</code> and <code>lowQuotaThresholds</code>), copy/paste to import or export, click <b>Help</b> or <b>Validate</b> for the bottom pass card.</sub></td>
<td><sub><b>Config code (error)</b>: highlights the editor and prints the complete error reason in the bottom card.</sub></td>
</tr>
</table>

Language support and apply timing:

- **Runtime locales**: only English (`en`) and Simplified Chinese (`zh-CN`); `language` defaults to `auto` (resolves an exact `zh-CN` host locale to Chinese and all others, including the repository's `ar` test fixture, to English with `dir=ltr`).
- **Apply timing**: saving in Settings applies immediately; manual disk edits apply on the next `/config` refresh cycle.
- **Live re-translation**: switching the host locale or saving a new language in Settings immediately re-translates all visible error banners, the inline `.usage-error` card, config-read failure notices, quota and card-ordering error messages, as well as the trend chart legend and bar tooltips using structured `ErrorDescriptor` state and locale keys — without needing a reload or re-fetch.

<table>
<tr>
<td width="50%"><img src="docs/images/config-english-openchamber.png" alt="OpenChamber panel immediately after saving language as en, fontScale 110%, and refreshSeconds 30s, showing English headings and bottom confirmation toast" width="420"></td>
<td width="50%"><sub><b>Immediate apply</b>: saving <code>language: "en"</code>, <code>fontScale: 110</code>, and <code>refreshSeconds: 30</code> updates the UI right away with <code>Settings saved · font 110% · refresh every 30s</code>.</sub></td>
</tr>
</table>

## Configuration

> **Upgrading from `config.json`?** The extension now reads `config.jsonc` only and never migrates the legacy file automatically; see [docs/config-migration.md](docs/config-migration.md).

- **Config path**: `$XDG_CONFIG_HOME/openchamber-magpie-usage/config.jsonc` (or `~/.config/openchamber-magpie-usage/config.jsonc`; `%USERPROFILE%\.config\openchamber-magpie-usage\config.jsonc` on Windows). Legacy `config.json` is ignored.
- **Format rules**: JSONC (`//` line comments, `/* */` block comments, optional single leading UTF-8 BOM); trailing commas and duplicate top-level keys are rejected, while unknown top-level keys are ignored on read and preserved on partial edits.
- **File mode**: new files created by the extension get bilingual comments and mode `0600` where supported; strict JSON works unchanged.

```jsonc
{
  // Comments are allowed; trailing commas are not.
  "baseUrl": "http://127.0.0.1:3425",
  "apiKey": null,
  "apiKeyEnv": null,
  "refreshSeconds": 60,
  "fontScale": 100,
  "cardOrder": [],
  "language": "auto",
  // A file the extension creates carries only "~keys"; "openai-mm": "openai"
  // below is a custom-override example.
  "providerIcons": { "~keys": "magpie", "openai-mm": "openai" },
  // Per-provider low-quota warning thresholds (remaining %, 0–100; default 10).
  "lowQuotaThresholds": { "claude": 20 }
}
```

### Fields

| Field | Required | Rule |
| --- | --- | --- |
| `baseUrl` | No | Absolute http(s) URL without credentials, query strings, or fragments; non-loopback hosts require `https`; path prefixes allowed (default `http://127.0.0.1:3425`). |
| `apiKey` | No | Non-empty string without whitespace or control characters, or `null`; sent only as `Authorization: Bearer`, never in URLs. |
| `apiKeyEnv` | No | Valid environment variable name matching `/^[A-Za-z_][A-Za-z0-9_]*$/` (up to `128` characters), or `null` (default `null`); checked first (`env[apiKeyEnv]`), automatically falling back to `apiKey` when unset or empty. |
| `refreshSeconds` | No | Integer `5–3600` (default `60`). Automatically throttled to `Math.max(refreshSeconds * 5, 300)` seconds while the panel document is hidden (`document.hidden`). |
| `fontScale` | No | Integer `50–200`, default `100` (root font-size `87.5% × fontScale / 100`; `100` equals `14px` at the `16px` browser default and scales with browser font-size settings); invalid values fall back to `100` with a notice without degrading endpoint or key. |
| `cardOrder` | No | String array up to `500` items (`1–200` chars each); parsed leniently with invalid entries dropped silently. |
| `language` | No | `auto` (default), `en`, or `zh-CN` (case-sensitive); invalid or non-runtime values fall back to `auto` with a notice without degrading endpoint or key. |
| `providerIcons` | No | Maps the provider suffix after the last `/` to a bundled icon name, up to `200` entries (`≤ 80` chars per key/value); invalid entries and unknown icon names are ignored silently without making config `invalid`. New templates default to `{ "~keys": "magpie" }`. |
| `lowQuotaThresholds` | No | Maps the provider suffix after the last `/` to a remaining-quota warning percentage (`0–100`, decimals allowed), up to `200` entries (`≤ 80` chars per key); unconfigured providers default to `10%`. Invalid entries are ignored silently on lenient read and rejected in strict validation. New templates default to `{}`. |

### Behaviour and first open

- **Default fallback**: when missing, invalid, or unreadable, the service defaults to `http://127.0.0.1:3425` with no key so the panel stays usable; unreadable or non-regular paths report `unreadable` and are never overwritten.
- **Live reload**: before reading from disk, the service checks the config file's `lstat` metadata (`mtimeMs`, `ctimeMs`, `size`, and `ino`) against an in-memory LRU cache (up to `64` entries). When all four fields are unchanged, the cached parsed config is reused without re-reading or re-parsing; any file change still takes effect on the next request with no restart required.
- **Order key format**: `cardOrder` entries use `encodeURIComponent(provider)|encodeURIComponent(kind)|encodeURIComponent(user)` (duplicate triples append `#2`, `#3`); missing cards are ignored and new ones append at the end.
- **In-place edit vs. structural rebuild**: valid files update target fields in place while preserving comments and unknown keys; structurally broken files (syntax errors, duplicate top-level keys, non-object root) are rebuilt in place on `cardOrder` or form save with old content appended as `//` comments (no `.bak` files). Before appending, `redactApiKeysInText` redacts plaintext `apiKey` string values to `"[REDACTED]"` while preserving `null` and `apiKeyEnv`. Field-value errors do not trigger rebuilds.
- **First open and storage**: the panel never touches `localStorage`, `sessionStorage`, IndexedDB, or cookies; it stores only three instance-scoped host keys: the first-open marker (`openchamber-magpie-usage:v1:config-initialized`), the token pick (`openchamber-magpie-usage:v1:tokens-with-cache`), and the expanded quota card keys (`openchamber-magpie-usage:v1:open-cards`, storing only card keys — never config, path, API key, or card order — and silently falling back to the default of the first two cards expanded if read or write fails without blocking the panel). When the config file is genuinely missing and no marker exists, it calls `POST /config/create` once; existing files are never overwritten, and deleted files are not auto-recreated afterward.
- **Key boundary**: `apiKey` lives only in dialog memory while Settings is open and is cleared on close, cancel, save, or dispose; copying text in **Config code** includes a configured `apiKey`.
- **Background polling throttling and deferred rendering**: while `document.hidden` is `true`, the panel throttles automatic polling to `Math.max(refreshSeconds * 5, 300)` seconds (`5×`, at least `300s`), pauses the 1-second live countdown timer (`countdownTimer`) for `refresh=1` quota throttle cooldown (`quotaThrottleUntil`) and HTTP `429` backoff (`rateLimitUntil`), continues updating in-memory snapshots (`config`, `usage`, and `quotas`), and defers DOM redraws. When `visibilitychange` restores visibility, pending DOM redraws flush immediately from the in-memory cache, remaining countdown seconds are immediately recalculated from the current time and ticking resumes, polling returns to `refreshSeconds`, and an automatic catch-up refresh (`kept=1`) is triggered only if no initial refresh has completed yet or more than `refreshSeconds` have elapsed since the last refresh.

## Service API

The service binds only to `127.0.0.1:<port>` and requires `Authorization: Bearer $OPENCHAMBER_SERVICE_TOKEN` on every request; after Bearer authentication succeeds, malformed request URLs return `400 bad-request` and unmatched routes/methods return `404` / `405`.

| Route | Purpose |
| --- | --- |
| `GET /health` | Returns `{ ok, name, apiVersion }`. |
| `GET /config` | Returns effective settings, path, `validity`, `issues`, `recovery`, boolean `apiKeyConfigured`, `apiKeyEnv`, `apiKeySource` (`env` \| `config` \| `none`), and `apiKeyEnvPresent` (never returns the plaintext key or environment variable value). |
| `GET /config/raw` | Authorised Settings endpoint: returns `rawText`, `revision` (UTF-8 SHA-256 hex digest), `apiKeySource`, `apiKeyEnvPresent`, and the 9 current `values` including `apiKey` and `apiKeyEnv`. |
| `POST /config/create` | Body `{}` or `{ "order"?: string[] }` (`64 KiB` cap); idempotently creates the template (`created: false` if already present). |
| `POST /config/order` | Body `{ "order": string[] }` (`64 KiB` cap); updates `cardOrder` in place (or rebuilds structurally broken files). |
| `POST /config/test` | Body `{}` or JSON object with optional draft `baseUrl`, `apiKey`, `apiKeyEnv` (`64 KiB` cap); probes upstream `/v1/magpie/usage?period=today` and returns a redacted `ConnectionTestReport` (`status`: `ok` \| `env-missing` \| `auth-failed` \| `timeout` \| `unreachable` \| `upstream-error`), never returning plaintext secrets or upstream response bodies. |
| `POST /config/save` | Body `{ mode: 'form' \| 'raw', ..., expectedRevision?, expectedText? }` (`256 KiB` cap); rejects stale baselines with `409 config-conflict` and clears cached quota cards when `baseUrl`, `apiKey`, or `apiKeyEnv` changes. |
| `GET /v1/magpie/usage?period=today\|7d\|30d` | Normalised usage summary. |
| `GET /v1/magpie/quotas?kept=1` | Reads upstream cache first. |
| `GET /v1/magpie/quotas?refresh=1` | Fetches fresh quota readings (requests inside the `30s` throttle window return `throttled`, `stale`, and the remaining cooldown `retryAfterSeconds`, which drives the panel's 1-second live `countdownTimer` / `quotaThrottleUntil` countdown—pausing when `document.hidden` is `true`, recalculating immediately on `visibilitychange`, and clearing on `dispose` or saving config changes). |
| `GET /v1/magpie/snapshot?period=today\|7d\|30d&kept=1\|refresh=1` | Reads config once and fetches usage and quotas in parallel, returning a `SnapshotReport` (`{ config, usage, quotas }`); `period` defaults to `today` (invalid values return `400 bad-request`, non-`GET` returns `405`). |

- **Snapshot contract and panel fallback**: in `SnapshotReport`, `config` matches `GET /config` (exposes `apiKeyConfigured`, `apiKeyEnv`, `apiKeySource`, and `apiKeyEnvPresent`, and never returns `apiKey` or environment variable values), while `usage` and `quotas` are each wrapped as `SnapshotResult<T>` (`{ ok: true, value }` or `{ ok: false, error }`) so a failure in one section never blocks the rest of the response. For initial load, periodic refreshes, manual refreshes, and post-save refreshes that need fresh data, the panel calls `/v1/magpie/snapshot` by default (`kept=1` for automatic refreshes, `refresh=1` for manual and post-save refreshes), falling back to `/config`, `/v1/magpie/usage`, and `/v1/magpie/quotas` only when an older service returns `404`.

### Write and upstream policy

- **Serialised atomic writes**: writes in one service process run sequentially on a single promise chain, write to a temp file preserving original permissions, re-verify the baseline before publishing, and `rename` atomically; initial creation is exclusive.
- **Single-flight upstream coalescing**: concurrent `GET /v1/magpie/quotas` requests sharing the same mode (`refresh`, `kept`, or `plain`), upstream `baseUrl`, and `apiKey` SHA-256 digest (`none` when no key is configured) coalesce onto a single in-flight upstream fetch; when a config change clears the quota cache, the cache generation increments so stale in-flight responses cannot pollute the new cache or throttle state. Concurrent `GET /v1/magpie/usage` requests (including usage fetches triggered by `GET /v1/magpie/snapshot`) similarly coalesce per `period`, upstream `baseUrl`, and `apiKey` SHA-256 digest (`none` when no key is configured), release their in-flight entry upon settlement with no TTL or persistent caching (sequential requests hit upstream again), and clear the in-flight usage map when `baseUrl` or `apiKey` changes so subsequent requests for the new endpoint or key issue independently without cancelling already-issued upstream requests (older requests only delete their map entry on settlement if the reference still matches).
- **Empty cache fallback**: if upstream returns an empty array for `?kept=1`, the service falls back to the last good reading (`stale`) or runs one normal fetch if no prior reading exists.
- **Safe redirects, size cap, and error mapping**: upstream fetches use `redirect: "manual"`, allow up to 3 same-origin redirects, reject cross-origin redirects, enforce a default `4 MiB` response body cap (`Content-Length` pre-check and streaming truncation, cancelling bodies on `3xx`, non-`2xx`, or oversized responses), and return only error categories (never upstream response bodies) over HTTP `502`/`504`:

```text
upstream-unauthorized (401)
upstream-forbidden (403)
upstream-rate-limited (429, parses Retry-After into retryAfterSeconds)
upstream-status (other status)
upstream-timeout (504)
upstream-network (connection failed)
upstream-not-json
upstream-schema (shape mismatch)
upstream-redirect (cross-origin redirect rejected)
upstream-too-large (502, exceeds 4 MiB; localized in panel)
```

- **Rate-limit backoff and stale-while-error recovery**: on upstream HTTP `429`, the service parses the `Retry-After` header (integer seconds or HTTP-date) into `retryAfterSeconds` and forwards it with `upstream-rate-limited`; the panel pauses automatic refreshes for that backoff window while still allowing manual retries, and drives a 1-second live countdown (`countdownTimer` / `rateLimitUntil`) alongside `refresh=1` quota throttle cooldowns (`quotaThrottleUntil`). Both countdowns pause while `document.hidden` is `true`, recalculate remaining seconds immediately when `visibilitychange` restores visibility, silently refresh already-visible banner copy with `aria-live="off"` (avoiding per-second screen-reader repetition while keeping `aria-live="assertive"` on initial display or state changes), and clear the timer and deadlines on panel `dispose` or saving config changes. Whenever a request fails while previously cached usage or quota data is already loaded, the panel keeps the cached data visible with stale notices, displays a `warning`-tone banner, and switches the host `serviceStatus` badge to `degraded` (`badge.degraded`) until a subsequent fetch succeeds. For period switches that fail while cached usage data exists, the previous period remains displayed and **Retry** targets the failed period directly; when an initial usage load fails with no cached data, the panel renders the inline `.usage-error` card (**Usage unavailable**) with **Retry** and **Open settings** buttons.

## Boundaries and security

- **Sandboxed panel**: runs as a classic IIFE inside a sandboxed iframe with no `fetch`, XHR, or browser storage; all API actions route through `host.serviceRequest` and styling uses `--oc-*` host variables only.
- **Single mount**: host controls (status badge and refresh button) mount once at module load; repeated `onReady` snapshots only update state.
- **Service isolation and key hygiene**: runs under the current user on `127.0.0.1` without logging tokens; Bearer authentication compares SHA-256 digests via `crypto.timingSafeEqual`; outside `/config/raw` and `/config/save`, no endpoint, log, bundle, or URL carries `apiKey` (`POST /config/test` is an authorised Settings draft-check endpoint that uses submitted draft credentials only for that single probe and never logs or echoes secrets).

## Contributing

Local setup, build and bundle constraints, test coverage, verification records, screenshot rules, translation workflow, and release steps live in [CONTRIBUTING.md](CONTRIBUTING.md) (Chinese edition: [CONTRIBUTING.zh-CN.md](CONTRIBUTING.zh-CN.md)).

## License

MIT. See [LICENSE](LICENSE).

Provider marks are synced via `tools/icons/sync.ts` from [yetone/magpie](https://github.com/yetone/magpie) (`main`, MIT), including `movedCards` and `MORE_ICONS` mappings, with strict unsigned-octal size and entry-bounds checks when reading fallback tar archives. The source commit and attribution are recorded in `src/shared/provider-icons.generated.ts` and `src/panel/logos.generated.ts` (see the generated headers; this document does not hard-code it). The icon set tracks `main`: `.github/workflows/upstream-icon-release.yml` (via `bun run icons:release`) checks upstream every 6 hours (and on demand) and, when channel mappings or icon assets change semantically, bumps a patch version, rebuilds, tags `vX.Y.Z`, and publishes a GitHub Release with bilingual notes naming the upstream commit. That workflow has not been verified to run end-to-end on GitHub Actions yet; the release driver itself is covered by local tests (`tests/icons-release.test.ts`). PNG and `-color` icons keep their brand colours while others inherit the host theme; `generic` is drawn by this project.
