# Contributing

## Scope

This is an OpenChamber guest extension: a sandboxed panel plus a local Node service. Changes must keep the panel and the service contract in sync. The panel may only use `host.*`; it cannot `fetch`, use XHR, touch `localStorage`, `sessionStorage`, IndexedDB, or cookies, or dial the service directly. Its storage use is limited to three instance-scoped keys through `host.storage`: the first-open marker, the token pick, and the expanded quota card keys (see [Config file](#config-file)).

## Local environment

- Bun 1.4 or newer.
- OpenChamber 2.5.0 or newer (the manifest declares `engines.openchamber >= 2.5.0`).
- A checkout of this repository.
- Bun is needed only to build the committed bundles: OpenChamber does not compile TypeScript and installs only the checked-in `panel/main.js` and `service/main.js`.
- Node 22+ must be on `PATH` (a prerequisite for local tests): `tests/service-bundle.test.ts` starts the on-disk `service/main.js` with a real Node process and fails (never skips) when Node is missing. CI provides Node 22 via `actions/setup-node@v7`. A host install needs no system Node — the host runtime starts the service; Bun is only the build/test tool, and the source-level service tests still run under Bun.
- No dev server or watcher exists. The upstream-icon-release path (`tools/icons/release.ts` and `.github/workflows/upstream-icon-release.yml`) is the only automated release route; see [Install, version, CI](#install-version-ci).

```bash
bun install
```

`bun.lock` is committed. Do not hand-edit it; run `bun install` after changing dependencies.

## Build

```bash
bun run build          # panel/main.js and service/main.js
bun run build:panel    # panel only
bun run build:service  # service only
bun run typecheck      # tsc --noEmit
bun run icons:sync     # force-sync provider icons from yetone/magpie main
bun run icons:release  # semantic icon release: sync, bump, rebuild (see "Install, version, CI")
```

- `panel/main.js` is a classic IIFE. The sandboxed iframe cannot load ESM.
- `service/main.js` is built with `--node`; it keeps ESM and Node built-ins.
- `jsonc-parser` must be imported explicitly from `jsonc-parser/lib/esm/main.js` (see `src/shared/config-document.ts`). The package-root import resolves to the UMD entry under Bun's `--node` target and leaves internal relative `require('./impl/*')` calls in the single-file bundle, so the host's Node dies at startup with `MODULE_NOT_FOUND`. A successful build does not mean the bundle runs under Node; `tests/service-bundle.test.ts` is the regression test for exactly this trap.
- Both bundles are committed. A source change without a rebuilt bundle is incomplete.
- `bun run build` only produces those two JS files. `panel/index.html` and `panel/styles.css` are static package files: `index.html` links the stylesheet. They are not build outputs. There are no font assets in the package: the stylesheet has no `@font-face` rules; the panel declares `@font-face` at runtime for the bundled interface families and loads the files from the approved jsDelivr origin.
- The two generated icon sources are source inputs, not build outputs, and must be committed; a sync rebuilds `panel/main.js` automatically. `providerIcons` reaches `/config` and the config template, so `bun run build` also rebuilds `service/main.js`.
- The panel bundle `panel/main.js` must stay under 1.5 MiB (`1536 * 1024` bytes); a test asserts it (raised from 900KB on 2026-12-14 when the panel began carrying the gateway's full icon set).

### Icon sync

- `bun run icons:sync` force-runs `bun tools/icons/sync.ts --force` (`--force` skips the commits check: the sha comes from `git` or a codeload snapshot, then a full download follows); there is no environment-variable switch.
- `tools/icons/sync.ts` pulls what it needs from yetone/magpie `main`: a conditional `commits/main` request first (ETag or sha unchanged means skip); on failure it falls back to `git ls-remote` → GitHub `info/refs` smart-HTTP advertisement / commits atom feed → a full codeload snapshot read at the pinned sha → the committed generated pair. HTTP fetches enforce `DEFAULT_FETCH_MAX_BYTES` (16 MiB) on both `Content-Length` and streaming response bodies (`tools/icons/cache.ts`), and streaming codeload archive extraction enforces `MAX_ARCHIVE_COMPRESSED_BYTES` (256 MiB), `MAX_ARCHIVE_STREAM_BYTES` (512 MiB), `MAX_ARCHIVE_RETAINED_BYTES` (64 MiB), `MAX_TAR_ENTRIES` (50,000), and `MAX_TAR_ENTRY_BYTES` (8 MiB) (`tools/icons/cache.ts`, `tools/icons/sync.ts`).
- `tools/icons/sync.ts` reads optional `GITHUB_TOKEN` or `GH_TOKEN` from the environment and passes it through `fetchCommit` (`tools/icons/cache.ts`) as an `Authorization: Bearer` header. Only when no token is provided do conditional requests go out anonymously, in which case they remain subject to GitHub's egress IP quota; only a 304 issued with a correctly authorized `Authorization` header is guaranteed not to count against the primary rate limit ([official docs](https://docs.github.com/en/rest/using-the-rest-api/best-practices-for-using-the-rest-api#use-conditional-requests)).
- Download concurrency is 8–16; an SVG 404 falls back to the same-name PNG.
- Parsed sources: presets, market, agent, googleApps, and accountCards — plus `internal/provider/plugin_usage.go` `movedCards` (12 built-in channel mappings) and `internal/gui/assets/providericons.js` `MORE_ICONS` (92 optional marks for self-hosted channels; they enter `ICON_NAMES`/`GENERATED_LOGOS` only, never `PROVIDER_ICONS`). During parsing, `parseStringConstants` (`tools/icons/parse.ts`) resolves package-level and cross-package exported string constants, and `parsePackageAgentIcons` (`tools/icons/parse.ts`, invoked from `tools/icons/sync.ts`) resolves helper structs, factory functions, and field assignments across `internal/agent/*.go` files. Count floors are unchanged: presets ≥ 40, agent ≥ 30, market providers with icons ≥ 10, downloaded icons ≥ 40. Any failure falls back to the previous result wholesale with one warning. GitHub's Contents API caps a single directory listing at 1,000 items; on truncation the sync switches to `git/trees/<sha>?recursive=1`, and if that fails too it falls back to the codeload snapshot.
- The generated pair is `src/shared/provider-icons.generated.ts` and `src/panel/logos.generated.ts`: fixed order, embedding the source repo, `main` branch, and commit sha plus the attribution "icons belong to their owners; MIT from yetone/magpie"; no timestamps. Do not hand-edit — changes come only from `bun run icons:sync`. The upstream sha is recorded in the generated file headers; this document deliberately does not hard-code it, because `main` moves on every sync.
- Cache lives in `.cache/magpie-icons/`, is gitignored, and is never committed.
- Rendering: PNG and `-color` icons are colour (data URI `<img>`); others are `currentColor` masks; a colour icon without a `-color` variant renders as a silhouette (the chosen trade-off). An `<img>` mark goes through `toneCheck` in `src/panel/app.ts` (`markNode`): a 24×24 canvas scan detects flat, near-black/near-white images (such as `voyage-color`) and swaps the image in place for a `currentColor` mask so it stays legible on both themes; with no 2D canvas the colour image is kept. `generic` is this project's own glyph, never from the generated files.
- Resolution chain (`logoFor` in `src/shared/quotas-view.ts`), five steps: `providerIcons` from `config.jsonc` (keyed by the provider id) → the gateway card's own `icon` from `SubscriptionQuota.icon` (only a bundled name wins, a trailing `.svg` is ignored, unshipped names such as `file:...` fall through) → the generated `PROVIDER_ICONS` mapping → a bundled file named after the id (`id`, `id-color`, `id.png`; a PNG asset is also keyed by its extensionless base) → `generic`. Only a bundled icon name wins at each step, and a bad name falls through silently. Custom channels (e.g. a self-hosted OpenAI-compatible endpoint) are not guaranteed a hit; set `providerIcons` to cover them.

The panel entry is `src/panel/main.ts` (`connectHost()` and mount). The implementation is `src/panel/app.ts` (`mountPanel`). Runtime locale JSON files are imported by `app.ts` and inlined into `panel/main.js` at build time. Inside `app.ts`, panel errors (usage, quotas, config read, and card-order write failures) are stored as structured `ErrorDescriptor` values and formatted via `formatErrorDescriptor` so visible error banners, inline `.usage-error` cards, and status notices re-translate live on language switches without re-fetching.

## fontScale

The panel uses the host font stack: `--oc-font` and `--oc-mono` come from OpenChamber's theme. A guest frame cannot see the host document's `FontFace` set, so `src/panel/fonts.ts` declares the matching `@font-face` rules for the families OpenChamber bundles (Inter, Noto Sans, Fira Code, …) and loads the Latin WOFF2 from jsDelivr; `contributes.origins` declares that CDN and the install dialog asks the user to approve it. The extension ships no font files or font licences; a custom or system family falls back locally. `fontScale` controls only the size, never which font is used.

`config.jsonc` accepts `fontScale`: an integer from 50 to 200, default 100. The stylesheet defaults the root font-size to `87.5%` (`14px` at the `16px` browser default, scaling with browser font-size settings); the type was authored at 12px, so 100 is 14/12 of the old sizes. The root font-size becomes `87.5% × fontScale / 100`, and every panel type size is in rem.

```json
{
  "baseUrl": "http://127.0.0.1:3425",
  "refreshSeconds": 60,
  "fontScale": 100,
  "language": "auto"
}
```

It is the panel's manual equivalent of OpenChamber's interface font-size setting: SDK 2.5.1's `HostReadyContext` carries font, mono, and radius only, and `applyHostReady` writes `0.875rem` on the guest root, which the panel overrides with the scaled size after every `onReady`. The Settings dialog adjusts `fontScale` directly via a slider and numeric input.

Contract:

- An invalid value (not an integer, or outside 50–200) falls back to 100 and sets `fontScaleInvalid`. `GET /config` reports `fontScale` and `fontScaleInvalid`, the Settings dialog shows a visible issue, and the endpoint and API key are not degraded.
- `POST /config/order` merges only `cardOrder` and preserves `fontScale`; `POST /config/save` applies the new `fontScale` immediately on save.
- Chart labels are independent of `fontScale`: seven `MM-DD` labels for the 30-day period, six `HH` labels for the 24-hour period.
- Coverage: `tests/config.test.ts` (parse and fallback), `tests/service.test.ts` (`/config` report), `tests/panel-host.test.ts` (root font-size after repeated ready, invalid notice, chart labels: text, fixed counts, independence from `fontScale`).

## Config file

The only configuration file is `$XDG_CONFIG_HOME/openchamber-magpie-usage/config.jsonc`, or `~/.config/openchamber-magpie-usage/config.jsonc` when `XDG_CONFIG_HOME` is absent. Windows uses the same `~/.config` layout, for example `%USERPROFILE%\.config\openchamber-magpie-usage\config.jsonc`. The old `config.json` is never read, copied, renamed, or migrated; when both exist only `config.jsonc` is used. Moving from the old name is a manual job: see [docs/config-migration.md](docs/config-migration.md).

The file is JSONC:

- `//` line comments and `/* */` block comments are allowed; `//` and `/*` inside a string are not comments.
- Trailing commas are rejected. Duplicate top-level keys are rejected (duplicates nested deeper are allowed). Every syntax error is collected; the tolerant parser's partial value is never trusted without checking `errors`.
- A single leading UTF-8 BOM is accepted and preserved by a `cardOrder` edit. A second leading BOM, or a BOM anywhere after the first character, is still a syntax error.
- Unknown top-level keys are ignored by the parser and byte-preserved by a `cardOrder` edit.
- Strict JSON is valid where it stands and is not reformatted. `POST /config/order` replaces only the root `cardOrder` value; `POST /config/save` (`mode: 'form'`) updates all nine fields in place via `setConfigValuesText`, or (`mode: 'raw'`) writes `validateRawConfigText`-validated JSONC verbatim. Both use `jsonc-parser`, keeping unknown keys, comments outside replaced values, indentation, and CRLF/LF endings byte for byte; comments inside `cardOrder` may be dropped, which the generated template states.
- `apiKeyEnv` accepts `null` or a valid environment variable name matching `/^[A-Za-z_][A-Za-z0-9_]*$/` up to `128` characters (`parseApiKeyEnvValue`). At runtime, `resolveEffectiveApiKey` reads `env[apiKeyEnv]` first (trimmed and validated) and falls back to `apiKey` when unset or empty.

Creation and storage:

- First open: when the file is genuinely missing and the instance-scoped host-storage marker `openchamber-magpie-usage:v1:config-initialized` is absent, the panel posts `POST /config/create` once and gets the full bilingual template. If the marker already exists and the file is later deleted, the panel does not recreate it; the Settings dialog shows the create button instead.
- The panel stores only three instance-scoped keys via `host.storage`: the first-open marker (`openchamber-magpie-usage:v1:config-initialized`), the token pick (`openchamber-magpie-usage:v1:tokens-with-cache`, which drives both the TOKEN KPI and the trend chart's input bar heights, legend, and bar tooltips), and the expanded quota card keys (`openchamber-magpie-usage:v1:open-cards`). There is no `localStorage`, `sessionStorage`, IndexedDB, or cookie; `open-cards` stores only the set of expanded card keys, and none of the three keys ever holds the config, the path, the API key, or card order. If the first-open marker cannot be read or written, the panel neither auto-creates nor treats the state as a first install; the manual button in Settings stays available. If the token pick cannot be read or written, the panel silently keeps its default (cache counted) without blocking. If `open-cards` cannot be read or written, the panel silently falls back to its default behaviour (first two cards expanded) without blocking.
- Reordering cards or saving settings while the file is missing is the explicit exception: it creates the file with the current order or settings.
- When the panel's `/config` read fails (service error or malformed shape), the Settings dialog status shows `config.status.unchecked` (`Unable to check`, warning tone, and the top-right gear shows its attention dot) rather than the file being `invalid`; `config.loadFailed` states the reason and never echoes upstream text. A failure outranks the previous validity: an old `Valid` never outlives the answer that proved it, and the next successful read restores the real state. Usage/quotas failures never turn a valid config into `Unable to check`; during a failure nothing writes storage, nothing triggers a create, and a stale `missing` report never authorises one.

Writes and recovery:

- All writes in one service process run on one promise chain. The file keeps its original mode (0600 when it cannot be read); a file the service creates gets 0600 where the platform supports it.
- `POST /config/order` edits only the root `cardOrder` range; `POST /config/save` (`mode: 'form'`) edits all nine fields in place via `setConfigValuesText`, or (`mode: 'raw'`) writes text validated by `validateRawConfigDocument` / `validateRawConfigText` (256 KiB request body cap). Other fields, unknown keys, comments outside replaced values, indentation, and CRLF/LF endings survive byte for byte.
- Creation is exclusive (a hard link, falling back to an exclusive `wx` open), so a file that appears meanwhile is never overwritten. Before publishing, the service re-reads the file: order saves compare the previous text, and settings saves check `expectedRevision` (UTF-8 SHA-256 hex digest) or `expectedText` (`null` requires the file to stay missing), failing with 409 `config-conflict` on mismatch; a race with another process cannot be excluded absolutely.
- When `POST /config/save` changes `baseUrl`, `apiKey`, or `apiKeyEnv`, the service clears its cached quota cards (`lastGoodCards`, `lastGoodAt`, `lastFreshAt`) so the panel's immediate re-fetch does not serve stale data from the previous endpoint or key configuration.
- A structurally damaged document (syntax error, duplicate top-level key, non-object root) is rebuilt in place on `POST /config/order` or `POST /config/save` (`mode: 'form'`): the full nine-field template plus the submitted values/order (with `baseUrl`, `apiKey`, and `apiKeyEnv` recovered conservatively as one group), then the previous text passed through `redactApiKeysInText` (replacing plaintext `apiKey` string values with `"[REDACTED]"` while preserving `null` and `apiKeyEnv`) and appended line by line as `//` comments under a bilingual marker noting `apiKey redacted` / `apiKey 已脱敏`. No `.bak` file is created and old backups are not deleted. Field-value errors on valid JSONC do not rebuild — only the target fields change. Unreadable, permission-denied, and non-regular paths are never overwritten or reported as success.
- The service keeps `{ at, restored, defaulted, previousText: 'appended-comments' }` in memory until it restarts; the report never contains the old text or anything derived from the key.
- Security boundary: `GET /config` and `/v1/magpie/*` report only boolean `apiKeyConfigured` plus key-source metadata (`apiKeyEnv`, `apiKeySource`, `apiKeyEnvPresent`) and never return plaintext keys or environment variable values; `GET /config/raw` and `POST /config/save` are the authorized Settings endpoints returning `rawText` and `values.apiKey` for editing in the Settings modal, while `POST /config/test` is an authorized Settings draft-check endpoint that uses draft credentials only for that single probe without logging or returning secrets or upstream bodies. The panel keeps `apiKey` only in dialog memory while Settings is open and clears it on close, cancel, save, or dispose.

Provider icons (`providerIcons`):

- A lenient root-level map: the key is the part of a provider name after its last `/`, the value is a bundled icon name. At most 200 entries, 80 characters each for the key and the value; any own string key is allowed (`__proto__` and `constructor` are plain entries), a non-object value discards the whole field, a bad entry is dropped silently, and the panel silently ignores an unknown icon name. It never sets a new `invalid` and never changes the Settings dialog status header.
- The nine-field template for a new file defaults to `{ "~keys": "magpie" }`. An existing valid file is never given the field automatically; without it the effective value is an empty map, so add it in Settings or the file when needed. When a damaged file is rebuilt, a `providerIcons` map that can be proven complete is kept; only an unrecoverable one falls back to the template default.
- `GET /config` reports `providerIcons`; nothing in it derives from the key.

Low-quota thresholds (`lowQuotaThresholds`):

- A lenient root-level map: the key is the part of a provider name after its last `/`, the value is a remaining-quota warning threshold in percent (a finite number from `0` to `100`, decimals allowed); providers not listed fall back to `10%`. At most 200 entries, each key at most 80 characters; any own string key is allowed (`__proto__` and `constructor` are plain entries), a non-object value discards the whole field, and a bad entry is dropped silently on lenient read without setting a new `invalid` flag, while strict form/raw validation rejects invalid entries.
- The nine-field template for a new file defaults to `{}`. An existing valid file is never given the field automatically; without it the effective value is `{}` (all providers use `10%`). When a damaged file is rebuilt, a `lowQuotaThresholds` map that can be proven complete keeps its valid entries; only an unrecoverable one falls back to `{}`.
- `GET /config` reports `lowQuotaThresholds`; nothing in it derives from the key.

Coverage: `tests/config.test.ts` (lenient `providerIcons` object parsing), `tests/config-document.test.ts` (inspection, recovery, `setCardOrderText`, `setConfigValuesText`, `validateRawConfigDocument`), `tests/service.test.ts` (`GET /config` key-source reporting, `GET /config/raw`, `POST /config/create`, `POST /config/order`, `POST /config/test`, `POST /config/save` including `apiKeyEnv` cache invalidation), `tests/service-bundle.test.ts` (`/config`, `/config/raw`, creation, order saves, and `/config/save` after a real Node starts the bundle), `tests/panel-host.test.ts` (top-right Settings trigger and modal, Panel view with grouped `Connection & Auth` and `Display & Refresh` cards, default-collapsed `Advanced customization` disclosure with custom-item count and validation auto-expand, shared `#settings-active-providers` datalist, dynamic-row `aria-invalid`/`aria-describedby` bindings, active key-source status bar, connection test button/result card, and `cardOrder` `orderHint`/icon buttons, Config code view with Help link, Validate button, bottom validation card, and copy-paste guidance, Save/Cancel footer without Export/Import, immediate apply on save, conflicts, creation flow, and read-failure status).

## Test

```bash
bun test
bun test tests/quotas.test.ts
bun run check   # typecheck -> build -> tests
```

The order of `bun run check` is fixed by `package.json` as typecheck → build → test: build first, then test, so the tests (especially the bundle test) verify the artifacts generated from the current sources. The total test count is taken from the output of the current `bun run check` rather than hard-coded in this document.

Tests are hermetic except for the icon preload: fake gateway, temporary config directory, and real HTTP round-trips between the test client and the service module from `src/service/server.ts`. Panel tests use a fake host and happy-dom; they start no HTTP server, connect to no real host, and do not touch the user's config directory. Except for `tests/service-bundle.test.ts`, the source-level service tests load the service module from `src/` under Bun — together they cover only source/bridge behaviour plus some local HTTP and do not prove that the on-disk `service/main.js` starts under Node.

`bun test` (including a single file) runs the icon preload first. It may contact GitHub, rewrite the generated icon sources, and rebuild `panel/main.js`; a file lock keeps concurrent runs apart. With no network it falls back to the committed pair and the tests continue. `bun test` is a built-in command and does not run `pretest`, which is why the hook lives in `bunfig.toml`.

CI runs `bun install --frozen-lockfile`, `bun run check`, and:

```bash
git diff --exit-code -- panel/main.js service/main.js
```

### Test coverage

| File | Coverage |
| --- | --- |
| `tests/config.test.ts` | Config validation through `parseConfigText`: document-level failures (broken JSON, non-object root), http/https rules, loopback detection, credentials and query strings, key characters, refresh range, unknown keys; lenient `cardOrder`; order-key encoding; `#2` suffixes; known/unknown/expired keys; `language` defaults, explicit values, invalid fallback without endpoint degradation; `fontScale` default, 50–200 range, and invalid fallback without endpoint degradation; `providerIcons` lenient object parsing (a non-object discards the field, bad entries are dropped, the 200-entry and 80-character caps, arbitrary own keys, unknown icon names ignored, no new `invalid`). |
| `tests/config-document.test.ts` | Strict JSONC inspection: line and block comments, `//` and `/*` inside strings, trailing commas, truncated strings, empty content, duplicate top-level keys (nested duplicates allowed), non-object roots; a single leading UTF-8 BOM accepted and preserved by the local `cardOrder` edit while a second/mid-document BOM stays invalid; lenient field issues that keep the endpoint while a fatal one falls back wholesale; conservative recovery of the `baseUrl + apiKey + apiKeyEnv` group, duplicated fields, unproven values, and the `auto`/`en`/`zh-CN` language whitelist; `setCardOrderText` editing `cardOrder` and `setConfigValuesText` updating all nine fields in place (both preserving comments, unknown keys, indentation, and CRLF); `validateRawConfigDocument` / `validateRawConfigText` strict raw validation; `redactApiKeysInText` and `renderRebuiltConfig` redacting plaintext `apiKey` values in appended rebuild comments while preserving `null` and `apiKeyEnv`; the generated template is itself valid JSONC with nine active keys (`apiKeyEnv`, `providerIcons`, and `lowQuotaThresholds` included). |
| `tests/i18n.test.ts` | Registry validity, key parity, placeholder parity, CLDR plural categories (`one/other` in English, `other` in `zh-CN`), interpolation/fallback, exact `resolveLocale` matching and unsupported markers; the Arabic `test` fixture is RTL but never a runtime match. |
| `tests/format.test.ts` | Number, cost, credit, percentage, and time formatting; zero hit-rate denominator; window-percentage fallback chain; money-row priority. |
| `tests/quotas-view.test.ts` | Pool grouping and layered folding (Antigravity's three rows, nine hidden layers), duration sorting, pool-less windows sharing a row, remaining-amount rows, balance splitting, tightest remaining, the five-step `logoFor` resolution chain (config `providerIcons` → gateway card `icon` → generated mapping → id-named bundled file → `generic`) and fallback, and `icon` decoding from the quota payload. |
| `tests/icons-parse.test.ts` | The `tools/icons/` parser and sync: Go/JSON fixtures for the five sources (`tests/fixtures/icons/`) plus inline fixtures for `plugin_usage.go` (`movedCards`) and `providericons.js` (`MORE_ICONS`), package-level and cross-package string constant resolution (`parseStringConstants`) plus cross-file `internal/agent/*.go` helper-struct, factory-function, and field-assignment parsing (`parsePackageAgentIcons`), the Contents-API 1,000-item truncation switching to `git/trees/<sha>?recursive=1` (codeload snapshot as fallback), HTTP and streaming whitelist archive safety limits (`DEFAULT_FETCH_MAX_BYTES` 16 MiB, `MAX_ARCHIVE_COMPRESSED_BYTES` 256 MiB, `MAX_ARCHIVE_STREAM_BYTES` 512 MiB, `MAX_ARCHIVE_RETAINED_BYTES` 64 MiB, `MAX_TAR_ENTRIES` 50,000, `MAX_TAR_ENTRY_BYTES` 8 MiB), ETag/cache/unchanged-skip/failure fallback, the concurrent file lock, SVG 404 falling back to PNG, source-count floors, rebuild after a generated change with atomic rollback, and reproducibility. |
| `tests/icons-release.test.ts` | `tools/icons/release.ts` under an in-memory runtime with an injected fake `runIconSync`: the two generated-file parsers, the semantic diff (`SOURCE_SHA` ignored; channels and icons added/changed/removed reported exactly), `bumpSemver` (patch/minor, `X.Y.Z` only), bilingual release notes naming the sha and version, snapshot restore on failure/lock/no semantic change, `--dry-run`, the semantic-change path (bump, rebuild, outputs), build-failure rollback, and `--bump minor`. No network and no real files are touched. |
| `tests/service.test.ts` | Bearer check, `/health` contract, `/config` report (path, endpoint, `apiKeyConfigured` without the key, `apiKeyEnv`/`apiKeySource`/`apiKeyEnvPresent` key-source reporting with `apiKeyEnv` precedence and `apiKey` fallback, `fontScale`/`fontScaleInvalid`, `providerIcons`, `lowQuotaThresholds`, `validity`, `recovery`, the old `config.json` being ignored, and a BOM-prefixed file keeping its endpoint/key), `GET /config/raw` (`rawText`, `revision`, `apiKeySource`/`apiKeyEnvPresent`, `values` with `apiKey` and `apiKeyEnv` or recovered values), immediate config reload, 405/404 method/path combinations; `POST /config/create` (bilingual nine-field template, empty body, explicit order, an existing file left untouched, bad bodies, a non-regular path refused); `POST /config/order` (only `cardOrder` edited, unknown keys and mode preserved, BOM and outside comments preserved, creation when missing, in-place rebuild with no `.bak` and old plaintext `apiKey` redacted on disk and in `/config/raw`, a BOM-prefixed rebuild that keeps the BOM and comments the BOM-free old body, a field error that does not rebuild, bad and oversized bodies, concurrent writes, 401); `POST /config/test` (Bearer auth, saved and unsaved draft credentials with `apiKeyEnv` priority and `apiKey` fallback, `ConnectionTestReport` classification for `ok`, `env-missing`, `auth-failed`, `timeout`, `unreachable`, `upstream-error` including `httpStatus` and `errorKind` on upstream HTTP `502` (`upstream-status`) and HTTP `429` (`upstream-rate-limited`), and invalid draft payloads); `POST /config/save` (`mode: 'form'` in-place edits and rebuilds with old plaintext `apiKey` redacted, `mode: 'raw'` validation and verbatim writes, 256 KiB cap, `expectedRevision` / `expectedText` including `null` for a missing baseline and 409 `config-conflict`, quota cache cleared when `baseUrl`, `apiKey`, or `apiKeyEnv` changes); `GET /v1/magpie/snapshot` (single disk config read, concurrent usage/quotas fetches, `SnapshotReport` with `config`/`usage`/`quotas` and boolean `apiKeyConfigured` without leaking `apiKey`, `period` validation returning `400 bad-request` and non-`GET` returning `405`, partial failure isolation still answering HTTP 200 with `SnapshotResult<T>`, `refresh=1` throttling, and `kept=1` empty-cache fallback for cold and warm states). All of it loads the service module from `src/` under Bun. |
| `tests/service-bundle.test.ts` | Real-Node regression for the on-disk `service/main.js` bundle: the bundle is copied into an isolated temp directory without `node_modules` and started by a real Node child process from `PATH` (never Bun's `process.execPath`), covering bearer auth, the `/health` contract, the missing-file fallback, the bilingual template from `POST /config/create`, `config.jsonc` values reaching `/config`, `GET /config/raw`, usage/quotas forwarded to a fake gateway over real HTTP, and `POST /config/order` / `POST /config/save` keeping comments and unknown keys. A bundle that still resolves `./impl/*` fails here instead of only on the host. When Node is missing the test fails, never skips. |
| `tests/usage.test.ts` | Period and key forwarding, default/invalid periods, missing fields without NaN, 401/403/500/timeout/connection failure/non-JSON/schema mismatch, and concurrent request single-flight coalescing (concurrent `/usage` and `/snapshot` coalescing without sequential request caching, per-`period` isolation, 401 and timeout error coalescing with retry recovery, and in-flight isolation when a config save switches `baseUrl` or `apiKey`). |
| `tests/quotas.test.ts` | All card variants, `kept`/`refresh` forwarding, throttling, concurrent request single-flight coalescing (including stale in-flight isolation on config change), empty-cache fallback, cross-origin redirect rejection, same-origin redirect following. |
| `tests/secret.test.ts` | The key never appears in `/config`, `/config/test`, `/v1/magpie/*`, logs, or build artifacts, and env-sourced keys never leak into `/config`, `/config/raw`, `/config/test`, `/v1/magpie/*`, or logs; no key literal in source (`/config/raw` and `/config/save` are the authorized Settings endpoints that carry `apiKey` for editing in the Settings modal, and `/config/test` accepts draft credentials only for that probe without returning secrets, covered by the service tests). |
| `tests/panel-bundle.test.ts` | The panel is a classic IIFE, has no fetch/XHR, uses no `localStorage`/`sessionStorage`/IndexedDB/cookie and only three host instance-storage keys (`config-initialized`, `tokens-with-cache`, and `open-cards`, storing only expanded card keys and never config, path, API key, or card order), uses only `--oc-*`, mounts controls once outside `onReady`, inlines icons as data URIs, stays under the 1.5 MiB (`1536 * 1024` bytes) cap, and contains the two-column grid and container query. |
| `tests/panel-fonts.test.ts` | The panel declares the host's bundled interface families itself: the sans and mono stacks become `@font-face` rules at the host weights, Fixel Text uses the host CDN files, Atkinson Hyperlegible loads 400 and 700, a system or custom stack declares nothing, and repeated host snapshots add each family once. No request leaves the process. |
| `tests/panel-host.test.ts` | Mounts the panel with a fake host: first-screen `/config`, usage, and `kept=1` requests; KPI and quota cards; the token pick's cache-inclusive and cache-exclusive numbers and its saved choice; `HostRequestError` codes and the service error vocabulary; non-JSON and shape errors without echoing upstream text; period switching only re-fetches usage; manual refresh sends `refresh=1`; throttled/stale copy; keyboard order writes `/config/order`; `order not saved`; expand/collapse; repeated `onReady` does not remount; five `serviceStatus` badges (including `degraded` / `badge.degraded`), stale-while-error recovery (retaining cached data with stale notices and a `warning`-tone banner on partial or subsequent failures), and HTTP 429 `upstream-rate-limited` backoff (`retryAfterSeconds`); `language` and host-locale selection, fallback, and `languageInvalid`; Arabic fallback to English with `dir=ltr`; root font-size after repeated ready; the invalid `fontScale` notice; chart labels: the `MM-DD` and `HH` text, fixed counts, and independence from `fontScale`, plus single-Tab trend chart keyboard accessibility (`role="listbox"`, `aria-activedescendant`, `aria-describedby`, `ArrowLeft`/`ArrowRight`/`Home`/`End`/`Escape`, and accessible tooltip); the top-right Settings gear trigger (with attention dot) and modal dialog (replacing the old bottom Configuration card; status header from file validity only, path copy button with success and failure feedback, recovery details, Panel (semantic `Connection & Auth` and `Display & Refresh` section cards without `.field-key` pills, default-collapsed `Advanced customization` `<details>` with custom-item count and auto-expansion on validation failure, shared `#settings-active-providers` datalist, unified dynamic-row `aria-invalid` and `aria-describedby` validation bindings, `apiKeyEnv` validation/save, active key-source status bar for `env`/`config`/`none`/draft states, Test connection button and accessible result card posting draft values to `POST /config/test` and clearing on edit, `orderHint` and Up/Down/Remove icon buttons for `cardOrder` without raw `.order-key` codes on matched rows) and Config code (GitHub Help link via `host.openUrl`, Validate button with bottom pass/fail validation card, concise copy-paste guidance) tabs, masked `apiKey` show/hide/clear and clearing from memory on close/cancel/save/dispose, Save/Cancel footer without Export/Import buttons, `expectedRevision` and 409 conflict notice, immediate apply on save and re-fetch when endpoint/key/`apiKeyEnv` changes); configuration creation (first open creates once then remembers, an existing file is never overwritten, a storage failure neither auto-creates nor blocks the manual button, the confirm/cancel flow posts only intent and order, a failed create stays retryable, a marker write failure never rolls back the file); configuration read failures (when `/config` fails or is malformed the Settings status says `Unable to check`, not `Invalid`/`Checking`, `config.loadFailed` shows the reason without echoing upstream text, the next successful read restores the real validity, usage/quotas failures never turn a valid config into `Unable to check`, and nothing writes storage or triggers a create during the failure); single-round-trip `/v1/magpie/snapshot` refresh (`kept=1` on first screen and automatic refresh, `refresh=1` on manual refresh and post-save refreshes when endpoint/key changes or data is missing, while local-only saves with loaded data fetch `/config` only), partial error rendering when only `usage` or `quotas` fails, and clean `404` fallback to `/config`, `/v1/magpie/usage`, and `/v1/magpie/quotas`; visibility-based polling throttling and deferred rendering (`effectiveRefreshSeconds` calculation, foreground/hidden interval switching on `visibilitychange`, deferred DOM redraws while hidden, synchronous cache paint on return to visible with overdue catch-up refresh, visibility-aware rescheduling after config changes, and `dispose` removing the `visibilitychange` listener and active timer); 1-second live countdowns (`countdownTimer`) for `refresh=1` quota throttle cooldown (`quotaThrottleUntil`) and HTTP `429` backoff (`rateLimitUntil`) (pausing while `document.hidden` is `true`, immediately recalculating on `visibilitychange`, silently updating already-visible banners with `aria-live="off"` while preserving `aria-live="assertive"` on initial display or state changes, and clearing timers/deadlines on `dispose` and config saves); connection test lifecycle and error semantics (`AbortController` in-flight cancellation via `settingsTestController` on editing/clearing connection fields, editing raw config, switching tabs, closing the modal, and `dispose`, dedicated HTTP `429` rate-limit copy (`settings.test.rateLimited`), `(HTTP {status})` status suffix, and preflight validation notice (`settings.test.validation`) cleared on edit or re-test); trend chart cache-mode synchronization (input bar heights, legend `in (incl. cache)` / `in`, and bar tooltips updating with `tokensWithCache` and language switches, plus zero non-cached input guarding against `NaN`); period-switching state machine (`pendingPeriod` / `failedPeriod`, `data-pending="true"`, `data-loading="true"`, `aria-busy="true"`, preserving previous period data on failure and retrying the failed period), inline `.usage-error` card on uncached initial failure (`Usage unavailable` / `用量不可用`, with Retry and Open settings actions), and live re-translation of visible errors via structured `ErrorDescriptor` on language switches. |
| `tests/manifest.test.ts` | Manifest paths, required build artifacts, package metadata, and the declared font origin. |
| `tests/harness.ts`, `tests/fixtures.ts` | Fake gateway and captured payload fixtures; support files, not test suites. |

## Verification

The record behind the README's behaviour and screenshot claims. Verified on 2026-11-01; it predates `fontScale`, the language-fallback change, and the switch to `config.jsonc`. The suite's total test count is taken from the output of the current `bun run check` (the historical record is 280 tests in 13 files), and `bun run check` remains the gate. Since 2026-11-09 the suite also covers provider icons and host fonts, and since 2026-12-14 the five-step icon chain and the upstream-icon release driver, and the test preload may sync icons and rebuild the panel before the tests run. The hashes and sizes below belong to that 2026-11-01 build and no longer describe the current bundles, which were rebuilt later for the JSONC change:

- `bun run check` passed: typecheck, 211 tests in 12 files (0 fail, 1,783 expectations), and both builds.
- Two consecutive builds were byte-identical. SHA-256:
  - `panel/main.js`: `EC65B475AE7FAFBD90C639B64EBB2FBCD22C7EA1B9CD1C6DFAF2FD9EEFB4DA81` (110,454 bytes)
  - `service/main.js`: `A0535553EF5DE80055BC668721EB1AE9A8C47697E3B403CCFCABF6E8E50C6E95` (28,078 bytes)
- `git diff --exit-code -- panel/main.js service/main.js` exited 0 after the check.
- Screenshots: 24 images across all 8 groups, in `docs/images/`. OpenChamber and magpie desktop are side by side for usage (today/7d/30d), the 7-day trend, quota cards, balance cards, and configuration/language. Account e-mails, the API-key fragment, and the absolute config path were removed with solid fills or excluded from the crop.
- Real gateway: 12 cards rendered with no script errors. Antigravity folded into three pool rows (Claude & GPT, Gemini, Gemini 4 Argon) with all nine `(High)/(Low)/(Medium)` layers hidden; windows sorted 5 hours → 7 days.
- The custom OpenAI-compatible endpoint's balance string split into 14 label/value rows; the single-segment `¥21.08` stayed whole; `unlimited`, the four balance cards, and the two error cards rendered correctly; no money row showed `NaN`.
- Container query: at about 340px card width, `grid-template-columns` was `154px 154px`; at 240px it became a single `220px` column.
- Dragging the first card to third position wrote `cardOrder` while preserving `baseUrl`; reopening the panel kept the order. Keyboard `End` moved a card and `aria-live` announced "moved to position 12 of 12".
- Writing invalid JSON into `config.json` and then dragging a card copied the original byte-for-byte to `config.json.bak` and rewrote a valid file containing only `cardOrder` (two-space indent, trailing newline). Configuration reported `config.json was invalid; saved as … and reset`. This bullet records the pre-JSONC behaviour: the current code rebuilds `config.jsonc` in place with the old text appended as `//` comments and creates no `.bak`, and that path has only automated coverage.
- A forced write failure (config path occupied by a directory) kept the new order, showed `order not saved` next to Quotas, and included the service's reason.
- 2026-11-08 service-startup fix verified: `bun run check` (typecheck → build → test) green with 293 tests in 14 files and byte-identical consecutive builds; `tests/service-bundle.test.ts` copies `service/main.js` into an isolated directory without `node_modules` and starts it with a real Node from `PATH`, covering auth, `/health`, `/config`, `POST /config/create`, fake-gateway usage/quotas forwarding, and `POST /config/order` writes. Panel regressions also cover rechecking config freshness after asynchronous initialization and clearing a resolved automatic-create error after manual success.
- The same fix was also checked against the real loopback Magpie gateway (`127.0.0.1:3425`) using the built service under Node 22.23.4 in a disposable directory: `/config`, usage, and quotas returned 200; quotas returned 14 cards. This probe used neither the user's config nor a real key. It does not verify installation in OpenChamber or sidebar appearance.

- Earlier Settings modal and `/config/raw` / `/config/save` round (historical): `bun run check` (typecheck → build → test) passed with 490 pass / 0 fail across 16 files; `panel/main.js` was 903,024 bytes (within the `900 * 1024` = 921,600-byte cap asserted by `tests/panel-bundle.test.ts`), and `service/main.js` was 111,908 bytes.
- Settings modal and `1.0.0` docs/icon-sync check (`Config code` tab, `Help` GitHub link, `Validate` button with bottom validation card, pill key badges, `cardOrder` icon buttons, Save/Cancel footer only, and streamlined docs): `bun run check` (typecheck → build → test) passed with 497 pass / 0 fail across 16 files (`6,398` expectations); `SOURCE_SHA` in `src/shared/provider-icons.generated.ts` is `003ea565e1e3097cc60c3c581a3c295c1b640778` (the generated file header remains the source of truth), `panel/main.js` is 899,221 bytes (within the `900 * 1024` = 921,600-byte cap), and `service/main.js` is 111,908 bytes.
- Bilingual documentation screenshots (`docs/images/` contains 46 images across 8 groups): `README.md` uses 18 English OpenChamber panel captures (`*-en-openchamber.png` and `config-english-openchamber.png`), and `README.zh-CN.md` uses 18 Chinese panel captures (`*-openchamber.png` and `config-zh-cn-openchamber.png`). In the `v1.4.1` refresh, 30 panel screenshots — all 6 usage captures (`usage-{today,7d,30d}-{en-,}openchamber.png`), 4 config/toast captures (`config-{,en-,english-,zh-cn-}openchamber.png`), 4 Settings modal captures (`settings-order-{en-,}openchamber.png`, `settings-code-error-{en-,}openchamber.png`), 6 quota list/card captures (`quota-command-code-{en-,}openchamber.png`, `quota-opencode-go-{en-,}openchamber.png`, `quota-collapsed-{en-,}openchamber.png`), 4 balance captures (`balance-deepseek-{en-,}openchamber.png`, `balance-openai-compatible-{en-,}openchamber.png`), 4 ordering captures (`sort-{before,after}-{en-,}openchamber.png`), and 2 error-card captures (`error-cards-{en-,}openchamber.png`) — were recaptured against the committed `v1.4.1` `panel/main.js` and `service/main.js` in a local headless browser harness with a fake host bridge and fake gateway, with `configPath` and custom provider names irreversibly blacked out by solid fills. In the `v1.5.0` refresh, the 4 Settings modal Panel tab screenshots (`settings-panel-{en-,}openchamber.png`, `settings-order-{en-,}openchamber.png`) were recaptured against the committed `v1.5.0` `panel/main.js`, `panel/styles.css`, and `service/main.js` in the same local headless browser harness (with `configPath` irreversibly blacked out by solid fills) to reflect the grouped cards, default-collapsed `Advanced customization` disclosure with custom-item count, `orderHint`, and removal of `.field-key` / `.order-key`. The remaining 2 `v1.3.0` Config code captures (`settings-code-valid-{en-,}openchamber.png`), 2 trend captures (`trend-7d-{en-,}openchamber.png`), and 10 external/desktop captures (`install-openchamber-extensions.png` and 9 `*-magpie.png`) were kept as-is.
- 2026-12-14 channel-icon alignment and upstream auto-sync/release: `bun run check` (typecheck → build → test) passed with 526 pass / 0 fail across 17 files (7,143 expectations); `panel/main.js` is about 1.00 MiB, inside the `1536 * 1024` cap `tests/panel-bundle.test.ts` now asserts. Icon sync gained `movedCards` (`internal/provider/plugin_usage.go`, 12 built-in channel mappings) and `MORE_ICONS` (`internal/gui/assets/providericons.js`, 92 optional self-hosted-channel marks; `ICON_NAMES`/`GENERATED_LOGOS` only, never `PROVIDER_ICONS`), and survives the Contents API 1,000-entry directory truncation by switching to `git/trees/<sha>?recursive=1` (codeload snapshot as fallback). The panel now decodes the gateway card `icon` from `GET /v1/magpie/quotas`; `logoFor` resolves `providerIcons` → gateway card `icon` → generated mapping → id-named bundled file → `generic`; `markNode` applies the upstream-style `toneCheck` (24×24 canvas scan for flat near-black/near-white colour icons such as `voyage-color`, swapped in place for a `currentColor` mask; no 2D canvas keeps the image). `bun run icons:release` (`tools/icons/release.ts`) and `.github/workflows/upstream-icon-release.yml` were added for upstream receipt and small-version auto-publish; `tests/icons-release.test.ts` covers the driver offline. This is not real-OpenChamber host or sidebar verification.

Not verified:

- Of the 46 screenshots in `docs/images/`, the 4 `v1.5.0` recaptured Settings Panel captures (`settings-panel-{en-,}openchamber.png`, `settings-order-{en-,}openchamber.png`), the 28 remaining `v1.4.1` recaptured panel captures, the 2 retained `v1.3.0` Config code captures (`settings-code-valid-{en-,}openchamber.png`), and `trend-7d-en-openchamber.png` were rendered in a local headless browser harness with a fake host bridge and fake gateway; `trend-7d-openchamber.png` remains an earlier Electron capture, and `install-openchamber-extensions.png` plus all nine `*-magpie.png` desktop comparison captures in both READMEs remain the original Chinese captures.
- Live Electron right-sidebar chrome, the permission-approval dialog, the full `--oc-*` dark-theme matrix, and `1.0.0` interactive host behaviour in Electron remain unverified.
- The upstream-icon-release workflow (`.github/workflows/upstream-icon-release.yml`) has not been exercised end-to-end on GitHub Actions (schedule, `repository_dispatch`, `workflow_dispatch`, tag push, and `gh release create`); only `tools/icons/release.ts` under the offline `tests/icons-release.test.ts` harness and the local `bun run check` are verified. Real OpenChamber sidebar appearance for the new icon chain (including `toneCheck` in Electron) remains unverified.
- Other Magpie versions' window names and `kept=1` semantics, Windows build timeout behaviour, and cross-process write races (between pre-publish re-read and `rename`) remain unverified.

## Debugging

There is no development server. The loop is: build → install the checkout directory as a local extension → open the panel and Settings modal.

Common checks and endpoints:

- `bun test tests/service.test.ts`: service HTTP and config contract.
- `bun test tests/service-bundle.test.ts`: starts on-disk `service/main.js` under real Node (`PATH`).
- `bun test tests/panel-host.test.ts`: panel-to-host bridge and Settings modal behaviour.
- Service endpoints (binds `127.0.0.1`, requires `Authorization: Bearer $OPENCHAMBER_SERVICE_TOKEN`):
  - `GET /health`: returns `{ ok, name, apiVersion }`.
  - `GET /config`: returns effective config, `validity`, `issues`, `recovery`, boolean `apiKeyConfigured`, `apiKeyEnv`, `apiKeySource` (`env` | `config` | `none`), and `apiKeyEnvPresent` (never returns the plaintext key or environment variable value).
  - `GET /config/raw`: returns `rawText`, `revision`, `apiKeySource`, `apiKeyEnvPresent`, and `values` (including `apiKey` and `apiKeyEnv`).
  - `POST /config/create`, `POST /config/order`, `POST /config/test` (`64 KiB` cap; probes upstream `/v1/magpie/usage?period=today` with saved or draft `baseUrl`/`apiKey`/`apiKeyEnv` and returns a redacted `ConnectionTestReport`), and `POST /config/save` (`256 KiB` cap); after Bearer authentication succeeds, malformed request URLs return `400 bad-request` and other method/path pairs return `404` / `405`.
  - `GET /v1/magpie/snapshot?period=today|7d|30d&kept=1|refresh=1`: returns `SnapshotReport` (`{ config, usage, quotas }`) after reading config once and fetching usage/quotas in parallel; `period` defaults to `today` (invalid values return `400 bad-request`, non-`GET` returns `405`), `usage` and `quotas` use `SnapshotResult<T>` (`{ ok: true, value }` or `{ ok: false, error }`), and `config` exposes `apiKeyConfigured`, `apiKeyEnv`, `apiKeySource`, and `apiKeyEnvPresent` only (never returns `apiKey` or environment variable values).
- Loopback upstream probe: `GET http://127.0.0.1:3425/v1/magpie/usage?period=today` and `/v1/magpie/quotas`.

The service checks `config.jsonc` `stat` (`lstat`) metadata (`mtimeMs`, `ctimeMs`, `size`, `ino`) on every request, reusing its in-memory LRU cache (up to `64` entries) when unchanged and hot-reloading on change without restarting; never place tokens, API keys, or upstream bodies in logs, issues, or commits.

## Install, version, CI

Install from OpenChamber's **Settings → Extensions** using a folder, ZIP, or Git URL:

```text
https://github.com/lilixxs/openchamber-magpie-usage.git
```

The host replaces a Git-installed package directory on update. User settings therefore stay outside the package, under `$XDG_CONFIG_HOME` or `~/.config`. Deployment is the same install step: there is no separate deploy or publish step; the upstream-icon-release workflow above is the only automated release route, and it only fires for semantic upstream icon changes.

Version and artifacts:

1. Change `version` in `package.json`.
2. Run `bun run build`. The panel imports `package.json`, so the displayed version follows the new build.
3. Run `bun run check`.
4. Commit `package.json`, `panel/main.js`, and `service/main.js`, plus both generated icon sources if the preload regenerated them.

Upstream icon release:

- `tools/icons/release.ts` (`bun run icons:release`) drives the upstream-icon update path. It snapshots the worktree (both generated files, both bundles, `package.json`), runs one icon sync without rebuilding the panel, then diffs the two generated files semantically — `SOURCE_SHA`, header comments, ordering, and formatting are ignored; only channel mappings and icon definitions count. Only when something changed (a channel added, removed, or remapped, or an icon added, removed, or changed) does it bump `package.json` (default `patch`; `--bump minor` for a minor bump), rebuild `panel/main.js` and `service/main.js` via `bun run build`, write bilingual release notes (`--notes-file`, naming the upstream sha and an optional `yetone/magpie-releases` tag recorded with `--upstream-release`), and leave the tree ready to commit; rollback errors are surfaced rather than swallowed. When sync returns `failed`, `locked`, or `fallback` (falling back to stale generated files), every snapshotted file is restored and the CLI exits with non-zero code `1` so CI never passes silently; on `--dry-run` or no semantic change, every snapshotted file is likewise restored, so a scheduled run or dry run leaves the worktree clean. `--dry-run` prints the report and writes `$GITHUB_OUTPUT` (`publish=false`) without bumping, building, or writing `--notes-file`; `--force` downloads a full snapshot instead of the conditional check.
- `.github/workflows/upstream-icon-release.yml` wires this to GitHub. It runs every 6 hours (`17 */6 * * *`), on `repository_dispatch` events of type `upstream-magpie-update` / `upstream-update`, and on `workflow_dispatch` with optional `bump: patch|minor`, `dry_run`, and `force` inputs. Checkout uses `persist-credentials: false`, deferring Git push credential setup (`gh auth setup-git`) until the publish/recovery steps, while the `Sync icons and compute the release` step explicitly injects `GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}` so icon sync sends authenticated requests. When `steps.release.outputs.publish == 'true'`, the workflow installs Node 22 and Bun 1.4.2, runs `bun run check` and `bun run build`, verifies `SOURCE_SHA` and `package.json` version did not drift during `bun test` preload, commits `package.json`, the two generated files and both bundles, re-verifies a fresh build is byte-identical (`git diff --exit-code`), pushes `main` and `vX.Y.Z` together with `git push --atomic`, and publishes a GitHub Release with the bilingual notes; a separate non-dry-run recovery step idempotently creates the GitHub Release if an earlier automated release tag was pushed without one. `contents: write` permission; concurrency group `upstream-icon-release`, never cancels an in-flight run. The workflow has not been verified to run end-to-end on GitHub Actions yet; the driver itself is covered offline by `tests/icons-release.test.ts`.

CI is `.github/workflows/ci.yml`: Ubuntu, `actions/setup-node@v7` with Node 22 (the bundle test needs a real Node), Bun 1.4.2, frozen lockfile, `bun run check`, and the bundle diff. The test preload in `bun run check` syncs icons from `main` and rebuilds `panel/main.js` when the upstream set changed; because the branch follows `main`, that upstream change turns the bundle diff red. Recovery: run `bun run icons:sync`, review the two generated sources and the bundle diff, and commit them.

## Screenshots

Screenshots live in `docs/images/` and are referenced by relative path from both READMEs.

- Name files `<feature>-<app>.png`, where `app` is `openchamber` or `magpie`; add a state suffix such as `-collapsed`, `-before`, `-after`, `-en`, `-english`, or `-zh-cn` when needed.
- Pair a feature with the Magpie desktop UI when one exists: same feature, and the same period/provider when possible. If Magpie genuinely has no corresponding screen, use an OpenChamber-only image and say so in the caption.
- Crop to the relevant panel, card, or settings page. Do not include unrelated projects, sessions, or the desktop.
- Use real captures only. Do not substitute diagrams, mockups, old images, or unrelated screens.
- Remove e-mail addresses, account IDs, API-key fragments, local absolute paths, and other personal data with an irreversible solid fill or pixelation. Do not use a reversible blur.
- A static ordering image may show the drag handles and the resulting order; a drag in progress is not required.
- Scale for GitHub's content width: about 420 px per image in a two-column pair, 860 px for a full-width image. Keep text readable.
- Every image needs descriptive alt text naming the app, screen, period, and state.
- Check every image at 100% after redaction; a single visible character from a secret is a failure.

`docs/images/` holds 46 images across 8 groups (28 image slots per README): `README.md` embeds English OpenChamber panel screenshots (`-en-openchamber.png`, `config-english-openchamber.png`), and `README.zh-CN.md` embeds Chinese OpenChamber panel screenshots (`-openchamber.png`, `config-zh-cn-openchamber.png`), alongside the shared host extension page and upstream desktop comparison screenshots.

## Translations

The panel reads user-visible copy from `panel/locales/`. No UI string is hard-coded in the panel source.

### Layout

| Path | Purpose |
| --- | --- |
| `panel/locales/index.json` | Registry: `code`, endonym `name`, and text `dir`. |
| `panel/locales/en.json` | English bundle. Also the fallback for every missing key. |
| `panel/locales/zh-CN.json` | Simplified Chinese bundle. |
| `src/i18n/messages.ts` | Interpolation, plural selection, fallback chain. |
| `src/i18n/locale.ts` | Registry parsing (`readRegistry`) and locale resolution (`resolveLocale`). |
| `src/panel/app.ts` | Imports every bundle and owns the active translator. |
| `tests/i18n.test.ts` | Registry, key, placeholder, plural, and resolution tests. |

### Bundling

This panel is packaged for a sandboxed iframe whose bundle test forbids `fetch` and `XMLHttpRequest`. Every runtime locale file is therefore imported at build time:

```ts
import en from '../../panel/locales/en.json';
import localeIndex from '../../panel/locales/index.json';
import zhCN from '../../panel/locales/zh-CN.json';
```

Only `en` and `zh-CN` are imported. `panel/locales/ar.json` is marked `"test": true` in the registry and is deliberately not imported: `localeCodes()` in `src/panel/app.ts` filters `test` entries out of the runtime registry, so a test fixture never enters `MESSAGES` or the bundle. The fixture still participates in key, plural, and direction checks through `tests/i18n.test.ts`.

Adding a language is a data change **plus imports and one map entry** in `src/panel/app.ts`, then a rebuild of `panel/main.js`. It is not a runtime drop-in like a web application. The registry is still the single list of `code`/`name`/`dir`; a new code that is not in the map cannot resolve. A `test: true` entry is the exception: it never gets an import or a map entry.

### Keys

Keys are flat and dot-separated, for example `panel.subtitle` or `quota.remaining`. There is no nesting.

Placeholders are written `{name}` and filled from the `vars` argument. A placeholder with no value stays as written.

Every bundle must contain exactly the same non-plural keys as `en.json`. Extra keys, missing keys, and differing placeholder sets fail `bun test`.

### Plurals

A pluralized string uses `key.one`, `key.other`, and any other CLDR category the language needs. `Intl.PluralRules` is the only judge. Lookup order is `key`, `key.<category>`, `key.other`, then the same chain in English, then the key itself.

CLDR categories for locales this project is likely to add:

| Locale | Categories |
| --- | --- |
| `en` | `one`, `other` |
| `zh-CN`, `zh-TW`, `ja`, `ko` | `other` |
| `de`, `nl` | `one`, `other` |
| `fr`, `pt-BR`, `es` | `one`, `many`, `other` |
| `pl`, `uk` | `one`, `few`, `many`, `other` |
| `ar` | `zero`, `one`, `two`, `few`, `many`, `other` |

The test suite reads the categories from `Intl.PluralRules` at run time, so the table above is orientation only.

### Adding a language

1. Copy `panel/locales/en.json` to `panel/locales/<code>.json` and translate the values. Keep keys and placeholders unchanged.
2. Add one line to `panel/locales/index.json`.
3. Import the JSON in `src/panel/app.ts`, add it to the `MESSAGES` map, and add its `code` to the registry-driven resolution. The map is the only place that knows which bundle files are packaged.
4. Run `bun install && bun run check`.

Tests enforce key parity, plural coverage, placeholder parity, and a valid registry. `panel/main.js` must be rebuilt and committed; CI runs the bundle diff.

### Language configuration

Language can be switched directly in the Settings dialog's **Panel** view, or edited in the external config file (the host replaces a Git-installed package directory on update, so user settings stay outside the package):

- `$XDG_CONFIG_HOME/openchamber-magpie-usage/config.jsonc`, or
- `~/.config/openchamber-magpie-usage/config.jsonc` when `XDG_CONFIG_HOME` is absent. Windows uses the same `~/.config` layout, for example `%USERPROFILE%\.config\openchamber-magpie-usage\config.jsonc`.

The file already holds the Magpie endpoint settings; add `language`:

```json
{
  "baseUrl": "http://127.0.0.1:3425",
  "refreshSeconds": 60,
  "language": "auto"
}
```

`language` is `auto`, `en`, or `zh-CN`. It is case-sensitive and must equal a non-test `code` in `index.json`; entries marked `test` (such as `ar`) are not runtime languages. `auto` follows the host locale on an exact match (`zh-CN` shows Simplified Chinese); every other host locale shows English — including `ar`, which resolves to English with `dir=ltr`. Text renders with the host font stack, so whatever the host font supports is what appears in dynamic data.

The service checks the file's `stat` metadata (`mtimeMs`, `ctimeMs`, `size`, `ino`) on every request—reusing its in-memory LRU cache when unchanged and reloading when changed—and returns `language` and `languageInvalid` in `GET /config`. Saving in the Settings dialog applies the new language immediately; manual edits on disk apply on the next `/config` refresh cycle (default 60 seconds) without restarting the service or the app.

| Situation | Behaviour |
| --- | --- |
| `language` missing | `auto`; no notice. |
| `language` is not a non-empty string | `auto`; `languageInvalid` is true and the Settings dialog shows a notice with the path. The endpoint and key still apply. |
| A valid string that is not a runtime code (unknown, or a `test` fixture such as `ar`) | `auto`; the Settings dialog shows `config.language.unsupported` with the path. |
| Host locale is `ar` (a test fixture) | `auto` resolves to English, `dir=ltr`; no notice. |
| File missing | `auto`; the "No config file yet" note says the host language is used, and the Settings dialog offers **Create config file**. |
| Invalid JSONC document (syntax error, duplicate top-level key, non-object root) | `auto`; the existing configuration issue says the host language is used. |
| Service unavailable | The panel stays on English; the service card shows the existing error. |

Uninstalling the extension leaves the config directory behind.

### Right-to-left layout

The `ar` fixture still drives direction checks in `tests/i18n.test.ts`: key parity, the six Arabic CLDR plural categories, and the same placeholders as English. `panel/styles.css` drops the letter-spacing the Latin labels use under `[dir='rtl']`, because tracking breaks Arabic joins, but no runtime locale resolves to `dir="rtl"` today.

Not covered: the Arabic copy was written for layout testing and is not native-proofread, and the mirrored layout is not reachable through configuration while only `en` and `zh-CN` run. The old panel-level Arabic RTL test was replaced by fallback tests.

## Commit checklist

- `bun run check` passes.
- `git diff --exit-code -- panel/main.js service/main.js` exits 0.
- New UI copy is in `en.json` and `zh-CN.json` (and every other registered bundle).
- New tests cover the changed behaviour; no skipped tests.
- Screenshots follow the naming, pairing, cropping, redaction, and width rules.
- No key, token, e-mail, account ID, or absolute local path is in a tracked file.
- The two generated icon sources were produced by `bun run icons:sync`, not by hand, and `panel/main.js` was rebuilt from them.
- The two READMEs and the two CONTRIBUTING files agree on commands, routes, limits, and behaviour.

## License

By contributing, you agree that your contribution is licensed under the repository's MIT license.
