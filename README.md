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

<img src="docs/images/install-openchamber-extensions.png" alt="OpenChamber Settings, Extensions: Add extension card and the installed Magpie Usage extension" width="860">

<p><sub><b>OpenChamber</b> Extensions settings (shown as <b>Magpie Usage</b>); magpie desktop has no extension installer.</sub></p>

- For a local install, select this checkout folder instead of the Git URL; OpenChamber does not compile TypeScript, so committed `panel/main.js` and `service/main.js` bundles must be present on disk (see [CONTRIBUTING.md](CONTRIBUTING.md)).
- Requirements: `engines.openchamber >= 2.5.0`, `@openchamber/sdk` pinned at `2.5.1`.

## What the panel shows

All figures come from the local service for requests sent through this local gateway (excluding direct requests from other clients).

### Usage

The `today` / `7d` / `30d` switch selects the upstream period:

- **TOKEN**: input + output (cache reads are shown separately).
- **Cache hit**: `cache_read / (input + cache_read + cache_write)`; shows `—` when the denominator is `0`.
- **Calls**: includes failures, retries, and looped calls.
- **Cost (est.)** and unpriced call count.
- **Credits** and the number of calls reporting credits.
- Upstream `since` start timestamp.

<table>
<tr>
<td width="50%"><img src="docs/images/usage-today-openchamber.png" alt="OpenChamber Magpie Usage panel, Today: 8.47M tokens, 97.1% cache hit, 1,494 calls, about 3.24 USD, 110.69 credits" width="420"></td>
<td width="50%"><img src="docs/images/usage-today-magpie.png" alt="Magpie desktop usage page, Today: token, request, cost, cache hit, and output speed cards" width="420"></td>
</tr>
<tr>
<td><sub><b>OpenChamber</b>, Today.</sub></td>
<td><sub><b>magpie desktop</b>, Today (its Token metric includes cache reads, which the panel separates).</sub></td>
</tr>
</table>

<table>
<tr>
<td width="50%"><img src="docs/images/usage-7d-openchamber.png" alt="OpenChamber Magpie Usage panel, 7 days: 43.49M tokens, 97.2% cache hit, 7,579 calls, about 55.44 USD" width="420"></td>
<td width="50%"><img src="docs/images/usage-7d-magpie.png" alt="Magpie desktop usage page, 7 days: token, request, cost, cache hit, and output speed cards" width="420"></td>
</tr>
<tr>
<td><sub><b>OpenChamber</b>, 7 days.</sub></td>
<td><sub><b>magpie desktop</b>, 7 days (reads are not simultaneous and aggregation rules differ slightly).</sub></td>
</tr>
</table>

<table>
<tr>
<td width="50%"><img src="docs/images/usage-30d-openchamber.png" alt="OpenChamber Magpie Usage panel, 30 days: 57.1M tokens, 96.7% cache hit, 10,208 calls, about 87.94 USD" width="420"></td>
<td width="50%"><img src="docs/images/usage-30d-magpie.png" alt="Magpie desktop usage page, 30 days: token, request, cost, cache hit, and output speed cards" width="420"></td>
</tr>
<tr>
<td><sub><b>OpenChamber</b>, 30 days.</sub></td>
<td><sub><b>magpie desktop</b>, 30 days.</sub></td>
</tr>
</table>

### Trend

- Draws one bar per upstream `series` bucket, split into **input (including cache)** and **output**.
- Displays fixed horizontal labels independent of `fontScale`: 7 labels (`MM-DD`) for 30 days and 6 labels (`HH`) for 24 hours, with edge labels aligned to the outer bars and middle labels centred.

<table>
<tr>
<td width="50%"><img src="docs/images/trend-7d-openchamber.png" alt="OpenChamber panel 7-day trend: input and output bars per day from October 26 to November 1" width="420"></td>
<td width="50%"><img src="docs/images/trend-7d-magpie.png" alt="Magpie desktop 7-day usage chart with stacked model colours and a weekly heat map below" width="420"></td>
</tr>
<tr>
<td><sub><b>OpenChamber</b>, 7-day trend (input includes cache).</sub></td>
<td><sub><b>magpie desktop</b>, 7-day usage chart (stacked by model with a heat map; the panel keeps a two-series view).</sub></td>
</tr>
</table>

### Quota cards

- **Card header**: shows the provider mark (drag handle), card name, plan badge, and tightest remaining percentage; click the header or chevron to expand or collapse (first two expanded by default, remembered per session; **error cards never collapse**).
- **Mark resolution**: resolves in order via `providerIcons` in `config.jsonc` → generated magpie icon mapping → bundled file matching the provider id (`id`, `id-color`, `id.png`) → `generic`; custom channels can set `providerIcons`.
- **Window layout**: grouped by upstream `pool` in a two-column grid per row (switching to one column below `260px` card width); within a pool, layered model names ending in `(High)`, `(Low)`, or `(Medium)` fold away (keeping the most-used layer if no duration window exists).
- **Window cell details**:
  - Window name and `N% left`
  - 4px remaining progress bar (warning colour at `≤ 0.5%`)
  - `remaining / limit unit` (`limit − amount`, or upstream `display` as-is)
  - `resets …`, `runs out …`, and `pool …`

> The sample cards below (OpenCode Go and Command Code) have no `pool`; `pool` grouping and layered folding test coverage is recorded in [CONTRIBUTING.md](CONTRIBUTING.md#verification).

<table>
<tr>
<td width="50%"><img src="docs/images/quota-command-code-openchamber.png" alt="OpenChamber Command Code quota card: 5 hours, Weekly, and Credits windows in two columns; the Credits row shows the upstream 43.21 / 70.00 credits string" width="420"></td>
<td width="50%"><img src="docs/images/quota-command-code-magpie.png" alt="Magpie desktop Command Code quota card: 5-hour, weekly, and credits windows" width="420"></td>
</tr>
<tr>
<td><sub><b>OpenChamber</b>: three windows in two columns; Credits renders upstream <code>display</code> unchanged.</sub></td>
<td><sub><b>magpie desktop</b>: same provider and windows (desktop credit-trend chart is omitted in the panel).</sub></td>
</tr>
</table>

<table>
<tr>
<td width="50%"><img src="docs/images/quota-opencode-go-openchamber.png" alt="OpenChamber OpenCode Go quota card: 5 hours, 7 days, and Month windows in two columns" width="420"></td>
<td width="50%"><img src="docs/images/quota-opencode-go-magpie.png" alt="Magpie desktop OpenCode Go quota card: 5-hour, 7-day, and monthly windows" width="420"></td>
</tr>
<tr>
<td><sub><b>OpenChamber</b>: OpenCode Go's three windows in two columns.</sub></td>
<td><sub><b>magpie desktop</b>: same provider and windows (desktop credit-trend chart is omitted in the panel).</sub></td>
</tr>
</table>

<img src="docs/images/quota-collapsed-openchamber.png" alt="OpenChamber quota list with seven cards collapsed, showing handles, names, plan labels, remaining percentages, and balances" width="860">

<p><sub>Seven collapsed cards with drag-handle marks visible (error cards never collapse).</sub></p>

### Balance cards

- Splits ` · `-joined upstream balance strings into label/value rows (taking the text before the last space as the label); single-segment strings render whole.
- Missing numeric values render as `—` (never `NaN`).

<table>
<tr>
<td width="50%"><img src="docs/images/balance-deepseek-openchamber.png" alt="OpenChamber DeepSeek balance card showing 21.08 CNY and the read timestamp" width="420"></td>
<td width="50%"><img src="docs/images/balance-deepseek-magpie.png" alt="Magpie desktop DeepSeek balance card with 21.08 CNY, read time, and remaining-credit trend" width="420"></td>
</tr>
<tr>
<td><sub><b>OpenChamber</b>: single-segment balance rendered as <code>¥21.08</code>.</sub></td>
<td><sub><b>magpie desktop</b>: same provider and balance, with remaining-credit trend.</sub></td>
</tr>
</table>

<table>
<tr>
<td width="50%"><img src="docs/images/balance-openai-compatible-openchamber.png" alt="OpenChamber balance card for a custom OpenAI-compatible endpoint, provider name redacted, showing balance, used amount, remaining percentage, daily spend, mode, and request counters" width="420"></td>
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
<td width="50%"><img src="docs/images/sort-before-openchamber.png" alt="OpenChamber quota list before sorting: Command Code first, OpenCode Go second, Command Code balance third" width="420"></td>
<td width="50%"><img src="docs/images/sort-after-openchamber.png" alt="OpenChamber quota list after sorting: OpenCode Go first, Command Code second, Command Code balance third" width="420"></td>
</tr>
<tr>
<td><sub><b>Before</b>: Command Code first, with provider marks acting as drag handles.</sub></td>
<td><sub><b>After</b>: OpenCode Go moved to first via keyboard (magpie desktop has no card-ordering control).</sub></td>
</tr>
</table>

### Error cards

Upstream failures render individual error cards showing category, status code, and endpoint (never passing through upstream response bodies).

<img src="docs/images/error-cards-openchamber.png" alt="OpenChamber error cards for Our Free Model and OpenRouter with their messages and source endpoint" width="860">

<p><sub>Individual endpoint errors do not block other cards from rendering (magpie desktop has no equivalent error card).</sub></p>

### Typography

- **Font stack**: uses the host `--oc-font` and `--oc-mono` stacks; for families bundled by OpenChamber (such as Inter, Noto Sans, Fira Code), `src/panel/fonts.ts` loads the Latin WOFF2 from the declared `https://cdn.jsdelivr.net` origin, while custom/system families fall back locally. No font files or font licences are bundled.
- **Type scale**: all panel type sizes are in `rem`, with root font-size set to `14px × fontScale / 100` (default `100` renders `14px`); invalid `fontScale` values fall back to `100` with a notice without affecting endpoint or key. Chart label counts remain fixed.

### Configuration and language

Click the top-right gear button next to the `serviceStatus` badge to open the Settings modal; an attention dot appears when the config file is missing, invalid, unreadable, or fails to check.

The Settings modal includes:

- **Status header and path**: displays file status (**Checking…**, **Unable to check**, **Not created**, **Valid**, **Invalid**, or **Unreadable** — reflecting file state only), an unsaved dirty indicator, and the full wrappable `configPath` copy button.
- **Diagnostics, recovery, and creation**: shows validation issues and structural rebuild recovery details; when the file is missing, offers a **Create config file** button with confirm/cancel.
- **Panel**: edits all seven settings (`baseUrl`, `apiKey`, `refreshSeconds`, `fontScale`, `language`, `providerIcons`, `cardOrder`) with pill key badges.
  - `apiKey` is masked by default with show/hide and clear controls (leave empty when unconfigured).
  - `cardOrder` provides Up, Down, Remove, fill-from-current-cards, and clear icon buttons.
- **Config code**: edits full `config.jsonc` JSONC text with copy/paste guidance for import/export.
  - Includes a **Help** link (opens GitHub docs) and a **Validate** button above the editor.
  - Clicking **Validate** opens a bottom validation card showing pass status or the complete error message.
- **Save / Cancel**: saves with `expectedRevision` conflict protection (`409` preserves your draft) and applies all settings immediately; changing `baseUrl` or `apiKey` clears cached quota cards and re-fetches right away.

<table>
<tr>
<td width="50%"><img src="docs/images/config-openchamber.png" alt="OpenChamber panel header showing the ready badge and top-right Settings gear button above Usage KPIs" width="420"></td>
<td width="50%"><img src="docs/images/config-magpie.png" alt="Magpie desktop Settings, General: language menu open with System, English, Simplified Chinese, and Traditional Chinese" width="420"></td>
</tr>
<tr>
<td><sub><b>OpenChamber</b>: top-right Settings gear button next to the <code>ready</code> badge.</sub></td>
<td><sub><b>magpie desktop</b>: General settings and language menu (stored independently).</sub></td>
</tr>
</table>

<table>
<tr>
<td width="50%"><img src="docs/images/settings-panel-openchamber.png" alt="OpenChamber Settings modal, Panel tab: Valid status pill, redacted config.jsonc path button, pill key badges for baseUrl, masked apiKey with Show and Clear buttons, refreshSeconds, fontScale slider, and language selector" width="420"></td>
<td width="50%"><img src="docs/images/settings-order-openchamber.png" alt="OpenChamber Settings modal, Panel tab scrolled down: providerIcons mappings with icon previews and cardOrder entries with Up, Down, and Remove icon buttons, Fill from current cards, Clear order, and Cancel/Save footer" width="420"></td>
</tr>
<tr>
<td><sub><b>Panel (core settings)</b>: status header, path copy button, key badges, masked key, scale, and language controls.</sub></td>
<td><sub><b>Panel (icons &amp; order)</b>: <code>providerIcons</code> previews and icon-driven <code>cardOrder</code> controls.</sub></td>
</tr>
</table>

<table>
<tr>
<td width="50%"><img src="docs/images/settings-code-valid-openchamber.png" alt="OpenChamber Settings modal, Config code tab with valid JSONC: copy/paste guidance banner, Help link, Validate button, config.jsonc editor, and green bottom validation passed card" width="420"></td>
<td width="50%"><img src="docs/images/settings-code-error-openchamber.png" alt="OpenChamber Settings modal, Config code tab with invalid JSONC: red-bordered editor and bottom validation failed card showing baseUrl is not an absolute URL" width="420"></td>
</tr>
<tr>
<td><sub><b>Config code (valid)</b>: edit raw JSONC, copy/paste to import or export, click <b>Help</b> or <b>Validate</b> for the bottom pass card.</sub></td>
<td><sub><b>Config code (error)</b>: highlights the editor and prints the complete error reason in the bottom card.</sub></td>
</tr>
</table>

Language support and apply timing:

- **Runtime locales**: only English (`en`) and Simplified Chinese (`zh-CN`); `language` defaults to `auto` (resolves an exact `zh-CN` host locale to Chinese and all others, including the repository's `ar` test fixture, to English with `dir=ltr`).
- **Apply timing**: saving in Settings applies immediately; manual disk edits apply on the next `/config` refresh cycle.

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
  "refreshSeconds": 60,
  "fontScale": 100,
  "cardOrder": [],
  "language": "auto",
  // A file the extension creates carries only "~keys"; "openai-mm": "openai"
  // below is a custom-override example.
  "providerIcons": { "~keys": "magpie", "openai-mm": "openai" }
}
```

### Fields

| Field | Required | Rule |
| --- | --- | --- |
| `baseUrl` | No | Absolute http(s) URL without credentials, query strings, or fragments; non-loopback hosts require `https`; path prefixes allowed (default `http://127.0.0.1:3425`). |
| `apiKey` | No | Non-empty string without whitespace or control characters, or `null`; sent only as `Authorization: Bearer`, never in URLs. |
| `refreshSeconds` | No | Integer `5–3600` (default `60`). |
| `fontScale` | No | Integer `50–200`, default `100` (root font-size `14px × fontScale / 100`); invalid values fall back to `100` with a notice without degrading endpoint or key. |
| `cardOrder` | No | String array up to `500` items (`1–200` chars each); parsed leniently with invalid entries dropped silently. |
| `language` | No | `auto` (default), `en`, or `zh-CN` (case-sensitive); invalid or non-runtime values fall back to `auto` with a notice without degrading endpoint or key. |
| `providerIcons` | No | Maps the provider suffix after the last `/` to a bundled icon name, up to `200` entries (`≤ 80` chars per key/value); invalid entries and unknown icon names are ignored silently without making config `invalid`. New templates default to `{ "~keys": "magpie" }`. |

### Behaviour and first open

- **Default fallback**: when missing, invalid, or unreadable, the service defaults to `http://127.0.0.1:3425` with no key so the panel stays usable; unreadable or non-regular paths report `unreadable` and are never overwritten.
- **Live reload**: the service re-reads the config file on every request with no restart required.
- **Order key format**: `cardOrder` entries use `encodeURIComponent(provider)|encodeURIComponent(kind)|encodeURIComponent(user)` (duplicate triples append `#2`, `#3`); missing cards are ignored and new ones append at the end.
- **In-place edit vs. structural rebuild**: valid files update target fields in place while preserving comments and unknown keys; structurally broken files (syntax errors, duplicate top-level keys, non-object root) are rebuilt in place on `cardOrder` or form save with old content appended as `//` comments (no `.bak` files). Field-value errors do not trigger rebuilds.
- **First open and storage**: the panel never touches `localStorage`, `sessionStorage`, IndexedDB, or cookies; it stores only an instance-scoped host marker (`openchamber-magpie-usage:v1:config-initialized`). When the config file is genuinely missing and no marker exists, it calls `POST /config/create` once; existing files are never overwritten, and deleted files are not auto-recreated afterward.
- **Key boundary**: `apiKey` lives only in dialog memory while Settings is open and is cleared on close, cancel, save, or dispose; copying text in **Config code** includes a configured `apiKey`.

## Service API

The service binds only to `127.0.0.1:<port>` and requires `Authorization: Bearer $OPENCHAMBER_SERVICE_TOKEN` on every request; unmatched routes/methods return `404` / `405`.

| Route | Purpose |
| --- | --- |
| `GET /health` | Returns `{ ok, name, apiVersion }`. |
| `GET /config` | Returns effective settings, path, `validity`, `issues`, `recovery`, and boolean `apiKeyConfigured` (never returns the key). |
| `GET /config/raw` | Authorised Settings endpoint: returns `rawText`, `revision` (UTF-8 SHA-256 hex digest), and current `values` including `apiKey`. |
| `POST /config/create` | Body `{}` or `{ "order"?: string[] }` (`64 KiB` cap); idempotently creates the template (`created: false` if already present). |
| `POST /config/order` | Body `{ "order": string[] }` (`64 KiB` cap); updates `cardOrder` in place (or rebuilds structurally broken files). |
| `POST /config/save` | Body `{ mode: 'form' \| 'raw', ..., expectedRevision?, expectedText? }` (`256 KiB` cap); rejects stale baselines with `409 config-conflict` and clears cached quota cards when `baseUrl` or `apiKey` changes. |
| `GET /v1/magpie/usage?period=today\|7d\|30d` | Normalised usage summary. |
| `GET /v1/magpie/quotas?kept=1` | Reads upstream cache first. |
| `GET /v1/magpie/quotas?refresh=1` | Fetches fresh quota readings (requests inside `30s` return `throttled`). |

### Write and upstream policy

- **Serialised atomic writes**: writes in one service process run sequentially on a single promise chain, write to a temp file preserving original permissions, re-verify the baseline before publishing, and `rename` atomically; initial creation is exclusive.
- **Empty cache fallback**: if upstream returns an empty array for `?kept=1`, the service falls back to the last good reading (`stale`) or runs one normal fetch if no prior reading exists.
- **Safe redirects and error mapping**: upstream fetches use `redirect: "manual"`, allow up to 3 same-origin redirects, reject cross-origin redirects, and return only error categories (never upstream response bodies) over HTTP `502`/`504`:

```text
upstream-unauthorized (401)
upstream-forbidden (403)
upstream-status (other status)
upstream-timeout (504)
upstream-network (connection failed)
upstream-not-json
upstream-schema (shape mismatch)
upstream-redirect (cross-origin redirect rejected)
```

## Boundaries and security

- **Sandboxed panel**: runs as a classic IIFE inside a sandboxed iframe with no `fetch`, XHR, or browser storage; all API actions route through `host.serviceRequest` and styling uses `--oc-*` host variables only.
- **Single mount**: host controls (status badge and refresh button) mount once at module load; repeated `onReady` snapshots only update state.
- **Service isolation and key hygiene**: runs under the current user on `127.0.0.1` without logging tokens; outside `/config/raw` and `/config/save`, no endpoint, log, bundle, or URL carries `apiKey`.

## Contributing

Local setup, build and bundle constraints, test coverage, verification records, screenshot rules, translation workflow, and release steps live in [CONTRIBUTING.md](CONTRIBUTING.md) (Chinese edition: [CONTRIBUTING.zh-CN.md](CONTRIBUTING.zh-CN.md)).

## License

MIT. See [LICENSE](LICENSE).

Provider marks are synced via `tools/icons/sync.ts` from [yetone/magpie](https://github.com/yetone/magpie) (`main`, MIT), with source commit and attribution recorded in `src/shared/provider-icons.generated.ts` and `src/panel/logos.generated.ts`. PNG and `-color` icons keep their brand colours while others inherit the host theme; `generic` is drawn by this project.
