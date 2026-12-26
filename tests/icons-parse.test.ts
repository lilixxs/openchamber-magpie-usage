/**
 * Tests for tools/icons: pure parsing plus the sync engine under an isolated
 * runtime. Everything is offline: the transport serves a simulated yetone/magpie
 * main (contents listings, raw files, icon assets, info/refs, the commits atom
 * feed, and a codeload tar.gz snapshot), the runtime is an in-memory filesystem
 * rooted at an approved temp directory, and no real cache or config directory
 * is touched. Only the preload-lock helpers write real files, inside temporary
 * areas from tests/harness.ts. Importing the preload runs its real top-level
 * conditional sync once per process (reused from the bunfig preload instance);
 * the runPreloadSync tests drive the real engine with injected seams instead.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

import { makeTempDir, type TempDir } from './harness.ts';
import {
  unquoteGoString,
  tokenizeGo,
  parseStringConstants,
  parsePresetIcons,
  parsePackageAgentIcons,
  parseGoogleAppIcons,
  parseAccountCardIcons,
  parseMarketIcons,
  parseMovedCardIcons,
  parseMoreIcons,
  mergeProviderIcons,
  iconFileCandidates,
  type IconPair,
} from '../tools/icons/parse.ts';
import {
  DEFAULT_FETCH_MAX_BYTES,
  MAX_ARCHIVE_COMPRESSED_BYTES,
  createFetchTransport,
  createRuntime,
  fetchCommit,
  isLockEntryStale,
  isProcessAlive,
  parseLockFile,
  parseLsRemote,
  parseCache,
  serializeCache,
  readCache,
  writeCache,
  type HttpResponse,
  type Runtime,
  type SpawnResult,
  type Transport,
} from '../tools/icons/cache.ts';
import {
  acquireLock,
  releaseLock,
  isLockStale,
  isProcessAlive as preloadIsProcessAlive,
  runPreloadSync,
} from '../tools/icons/preload.ts';
import {
  runIconSync,
  createTarStreamParser,
  bundleFromArchive,
  bundleFromArchiveStream,
  MAX_ARCHIVE_UNCOMPRESSED_BYTES,
  MAX_ARCHIVE_STREAM_BYTES,
  MAX_ARCHIVE_RETAINED_BYTES,
  MAX_TAR_ENTRIES,
  MAX_TAR_ENTRY_BYTES,
  PROVIDER_ICONS_JS,
  UPSTREAM_AGENT_OVERRIDES,
  normalizeSvgViewBox,
  hasNonNeutralSvgColor,
  optimizeSvg,
  stripPngMetadata,
  type SyncOptions,
} from '../tools/icons/sync.ts';

/* ------------------------------------------------------------------ helpers */

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const bytesOf = (text: string): Uint8Array => encoder.encode(text);
const textOf = (bytes: Uint8Array): string => decoder.decode(bytes);

const respond = (
  status: number,
  body: string | Uint8Array,
  headers: Record<string, string> = {},
): HttpResponse => ({
  status,
  headers,
  body: typeof body === 'string' ? bytesOf(body) : body,
});

/** 40 hex characters, deterministic per number. */
const testSha = (n: number): string =>
  (n.toString(16) + '1234567890abcdef'.repeat(6)).slice(0, 40);

/** Realistic SVG document: real root element plus a name marker. */
const svgBody = (name: string): string =>
  `<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0h1" data-name="${name}"/></svg>`;
const svgBytes = (name: string): Uint8Array => bytesOf(svgBody(name));
/** Real PNG signature; nothing that could pass as HTML. */
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const pngBytes = (): Uint8Array => new Uint8Array([...PNG_SIGNATURE, 1, 2, 3, 4]);

/* ---------------------------------------------------------------- tartooling */

const tarBlocks = (path: string, data: Uint8Array, type: '0' | 'g' = '0'): Uint8Array[] => {
  const header = new Uint8Array(512);
  const put = (offset: number, text: string): void => {
    header.set(encoder.encode(text).subarray(0, 512 - offset), offset);
  };
  put(0, path);
  put(100, '0000644\0');
  put(108, '0000000\0');
  put(116, '0000000\0');
  put(124, `${data.length.toString(8).padStart(11, '0')}\0`);
  put(136, '00000000000\0');
  header.fill(0x20, 148, 156); // checksum placeholder
  header[156] = type === 'g' ? 0x67 : 0x30; // 'g': pax global header; '0': regular file
  put(257, 'ustar');
  let sum = 0;
  for (const byte of header) sum += byte;
  put(148, `${sum.toString(8).padStart(6, '0')}\0 `);
  const content = new Uint8Array(Math.ceil(data.length / 512) * 512);
  content.set(data);
  return [header, content];
};

/** POSIX pax record whose lengths include the digits, the space and the newline. */
const paxRecord = (comment: string): Uint8Array => {
  let digits = 2;
  for (;;) {
    const length = digits + 1 + 'comment='.length + comment.length + 1;
    if (String(length).length === digits) {
      return bytesOf(`${`${length}`} comment=${comment}\n`);
    }
    digits += 1;
  }
};

const makeArchive = (upstream: Upstream, repoName = 'magpie'): Uint8Array => {
  const blocks: Uint8Array[] = [];
  for (const [path, text] of Object.entries(upstream.files)) {
    if (!path.startsWith('internal/')) continue;
    blocks.push(...tarBlocks(`${repoName}-${upstream.sha}/${path}`, bytesOf(text)));
  }
  blocks.push(new Uint8Array(512), new Uint8Array(512));
  const total = blocks.reduce((length, block) => length + block.length, 0);
  const tar = new Uint8Array(total);
  let offset = 0;
  for (const block of blocks) {
    tar.set(block, offset);
    offset += block.length;
  }
  return new Uint8Array(gzipSync(tar));
};

/**
 * A branch tarball: GNU names the root `<repo>-<branch>` with no sha suffix,
 * so `git archive` puts the commit into the pax global header's comment.
 */
const makeBranchArchive = (
  upstream: Upstream,
  rootName: string,
  paxComment: string | undefined,
): Uint8Array => {
  const blocks: Uint8Array[] = [];
  if (paxComment !== undefined) {
    blocks.push(...tarBlocks('pax_global_header', paxRecord(`comment=${paxComment}`), 'g'));
  }
  for (const [path, text] of Object.entries(upstream.files)) {
    if (!path.startsWith('internal/')) continue;
    blocks.push(...tarBlocks(`${rootName}/${path}`, bytesOf(text)));
  }
  blocks.push(new Uint8Array(512), new Uint8Array(512));
  const total = blocks.reduce((length, block) => length + block.length, 0);
  const tar = new Uint8Array(total);
  let offset = 0;
  for (const block of blocks) {
    tar.set(block, offset);
    offset += block.length;
  }
  return new Uint8Array(gzipSync(tar));
};

/* simulated upstream -------------------------------------------------------- */

type IconSpec = Uint8Array | 'missing' | number | 'html' | 'badpng';
type Upstream = {
  orders: Record<string, { type: string; name: string; path: string }[]>;
  files: Record<string, string>;
  icons: Record<string, IconSpec>;
  extraHttp?: { infoRefs?: string; atom?: string; archive?: Uint8Array };
  sha: string;
  etag: string;
};

type FixtureMeta = {
  pairs: {
    presets: IconPair[];
    agents: IconPair[];
    googleApps: IconPair[];
    accountCards: IconPair[];
    market: IconPair[];
  };
  requiredNames: string[];
  missing: string[];
};

type Fixture = { upstream: Upstream; meta: FixtureMeta };

type UpstreamOpts = {
  presets: number;
  agents: number;
  market: number;
  sha: number | string;
  iconMode?: 'distinct' | 'shared';
  missing?: readonly string[];
  omitRaw?: readonly string[];
  omitDirs?: readonly string[];
};

const presetIcon = (i: number, mode: 'distinct' | 'shared'): string =>
  mode === 'distinct' ? `icon-${i}` : 'shared-preset';

const buildUpstream = (opts: UpstreamOpts): Fixture => {
  const mode = opts.iconMode ?? 'distinct';
  const sha = typeof opts.sha === 'number' ? testSha(opts.sha) : opts.sha;
  const upstream: Upstream = {
    orders: { 'internal/agent': [], 'internal/provider': [] },
    files: {},
    icons: {},
    sha,
    etag: `w/${sha}`,
  };

  const presetIds: IconPair[] = [];
  const presetsItems: string[] = [];
  for (let i = 0; i < opts.presets; i += 1) {
    const id = `preset-${i}`;
    const icon = presetIcon(i, mode);
    presetIds.push({ id, icon });
    presetsItems.push(`\t{ID: preset${i}ID, Icon: "${icon}", Regions: []Region{{ID: "region-${i}"}}},`);
  }
  upstream.files['internal/provider/presets.go'] = [
    'package provider',
    '',
    'var presets = []PresetDef{',
    ...presetsItems,
    '}',
    '',
  ].join('\n');

  const constLines: string[] = [];
  for (let i = 0; i < opts.presets; i += 1) {
    constLines.push(`\tpreset${i}ID = "preset-${i}"`);
  }
  upstream.files['internal/provider/ids.go'] = [
    'package provider',
    '',
    'const (',
    ...constLines,
    ')',
    '',
  ].join('\n');

  const appIcons = mode === 'distinct' ? ['mail', 'drive'] : ['shared-app', 'shared-app'];
  upstream.files['internal/provider/google.go'] = [
    'package provider',
    '',
    'func googleAppsList() []googleApp {',
    '\treturn []googleApp{',
    `\t\tgoogleApp{agent: "gmail", icon: "${appIcons[0]}"},`,
    `\t\t&googleApp{agent: "drive", icon: "${appIcons[1]}"},`,
    '\t}',
    '}',
    '',
  ].join('\n');

  upstream.files['internal/provider/cards_kept.go'] = [
    'package provider',
    '',
    'func faceFor(agent string) cardFace {',
    '\tswitch agent {',
    '\tcase "claude":',
    '\t\treturn cardFace{"Claude Code", "claude-color"}',
    '\tcase "codex", "copilot":',
    '\t\treturn cardFace{"Codex and Copilot", "codex-color"}',
    '\t}',
    '\treturn cardFace{"Other", "other"}',
    '}',
    '',
  ].join('\n');

  upstream.files['internal/provider/other.go'] =
    'package provider\n\nvar unrelated = struct { Name string }{Name: "x"}\n';

  const agentPairs: IconPair[] = [];
  const agentBody: string[] = [];
  const agentConst: string[] = [];
  for (let i = 0; i < opts.agents; i += 1) {
    const id = `agent-${i}`;
    const icon = mode === 'distinct' ? `agent-${i}` : 'shared-agent';
    agentConst.push(`\tagent${i}ID = "${id}"`);
    agentPairs.push({ id, icon });
    agentBody.push(`\t{ID: agent${i}ID, Icon: "${icon}"},`);
  }
  upstream.files['internal/agent/agents.go'] = [
    'package agent',
    '',
    'const (',
    ...agentConst,
    ')',
    '',
    'var registry = []*Agent{',
    ...agentBody,
    '}',
    '',
  ].join('\n');

  const marketProviders: string[] = [];
  for (let i = 0; i < opts.market; i += 1) {
    marketProviders.push(`market-provider-${i}`);
  }
  const marketIcon = mode === 'distinct' ? 'market-mark' : 'shared-market';
  upstream.files['internal/plugin/market.json'] = JSON.stringify({
    plugins: [
      { id: 'm', icon: marketIcon, providers: marketProviders },
      { icon: 'no-providers' },
      { providers: ['no-icon'] },
    ],
  });

  if (!opts.omitDirs?.includes('internal/agent')) {
    upstream.orders['internal/agent'] = [
      { type: 'file', name: 'agents.go', path: 'internal/agent/agents.go' },
      { type: 'file', name: 'agents_test.go', path: 'internal/agent/agents_test.go' },
    ];
  }
  if (!opts.omitDirs?.includes('internal/provider')) {
    upstream.orders['internal/provider'] = [
      { type: 'file', name: 'cards_kept.go', path: 'internal/provider/cards_kept.go' },
      { type: 'file', name: 'google.go', path: 'internal/provider/google.go' },
      { type: 'file', name: 'ids.go', path: 'internal/provider/ids.go' },
      { type: 'file', name: 'nope_test.go', path: 'internal/provider/nope_test.go' },
      { type: 'file', name: 'other.go', path: 'internal/provider/other.go' },
      { type: 'file', name: 'presets.go', path: 'internal/provider/presets.go' },
    ];
  }

  const required = new Set<string>();
  for (const pair of presetIds) required.add(pair.icon);
  required.add('claude-color');
  required.add('codex-color');
  for (const icon of appIcons) required.add(icon);
  for (const pair of agentPairs) required.add(pair.icon);
  required.add(marketIcon);
  required.add('magpie');
  const missing: string[] = [...(opts.missing ?? [])];
  for (const name of required) {
    if (missing.includes(name)) {
      upstream.icons[`${name}.svg`] = 'missing';
      upstream.icons[`${name}.png`] = 'missing';
      continue;
    }
    if (name === 'magpie') {
      // magpie only exists as a bitmap: exercises svg-404 → png candidate order.
      upstream.icons['magpie.svg'] = 'missing';
      upstream.icons['magpie.png'] = pngBytes();
      continue;
    }
    if (name === 'claude-color') {
      upstream.icons['claude-color.svg'] = svgBytes('claude');
      continue;
    }
    if (name === 'codex-color') {
      upstream.icons['codex-color.svg'] = svgBytes('codex');
      continue;
    }
    upstream.icons[`${name}.svg`] = svgBytes(name);
    upstream.icons[`${name}.png`] = pngBytes();
  }
  for (const raw of opts.omitRaw ?? []) delete upstream.files[raw];

  const meta: FixtureMeta = {
    pairs: {
      presets: presetIds,
      agents: agentPairs,
      googleApps: [
        { id: 'gmail', icon: appIcons[0]! },
        { id: 'drive', icon: appIcons[1]! },
      ],
      accountCards: [
        { id: 'claude', icon: 'claude-color' },
        { id: 'codex', icon: 'codex-color' },
        { id: 'copilot', icon: 'codex-color' },
      ],
      market: marketProviders.map((id) => ({ id, icon: marketIcon })),
    },
    requiredNames: [...required].sort(),
    missing,
  };
  return { upstream, meta };
};

/**
 * Expected counts, derived independently from the fixture's structured data:
 * merge precedence mirrors the documented rule, availability comes from which
 * icon names actually exist, and `generic` never ships. This shares one literal
 * with the builder but never reuses the produced output.
 */
const computeExpected = (meta: FixtureMeta): { downloaded: number; mappings: number } => {
  const available = new Set(meta.requiredNames.filter((name) => !meta.missing.includes(name)));
  const mapping = new Map<string, string>();
  for (const source of [
    meta.pairs.accountCards,
    meta.pairs.googleApps,
    meta.pairs.presets,
    meta.pairs.agents,
    meta.pairs.market,
  ] as const) {
    for (const pair of source) {
      const kept = mapping.get(pair.id);
      if (kept === undefined || (kept === 'generic' && pair.icon !== 'generic')) {
        mapping.set(pair.id, pair.icon);
      }
    }
  }
  let mappings = 0;
  for (const icon of mapping.values()) {
    if (icon !== 'generic' && available.has(icon)) mappings += 1;
  }
  return { downloaded: available.size, mappings };
};

type CommitRoute =
  | { kind: 'ok' }
  | { kind: 'status'; status: number }
  | { kind: 'throw' }
  | { kind: 'conditional'; etag: string; status: number }
  | { kind: 'bad-sha' };

const makeTransport = (upstream: Upstream, commit: CommitRoute) => {
  const calls: { url: string; headers: Record<string, string> }[] = [];
  const transport: Transport = {
    async get(url, headers = {}) {
      calls.push({ url, headers });
      const commitMatch =
        /^https:\/\/api\.github\.com\/repos\/[^/]+\/[^/]+\/commits\/([^/?]+)/.exec(url);
      if (commitMatch) {
        if (commit.kind === 'throw') throw new Error('commits offline');
        if (commit.kind === 'status') return respond(commit.status, '{}');
        if (commit.kind === 'conditional') {
          return headers['If-None-Match'] === commit.etag
            ? respond(commit.status, '', { etag: commit.etag })
            : respond(200, JSON.stringify({ sha: upstream.sha }), { etag: upstream.etag });
        }
        if (commit.kind === 'bad-sha') return respond(200, JSON.stringify({ sha: 'zz' }));
        return respond(200, JSON.stringify({ sha: upstream.sha }), { etag: upstream.etag });
      }
      const contentsMatch =
        /^https:\/\/api\.github\.com\/repos\/[^/]+\/[^/]+\/contents\/([^?]+)\?ref=/.exec(url);
      if (contentsMatch) {
        const dir = decodeURIComponent(contentsMatch[1]!);
        const listing = upstream.orders[dir];
        if (!listing) return respond(404, 'no dir');
        return respond(200, JSON.stringify(listing));
      }
      if (/^https:\/\/github\.com\/[^/]+\/[^/]+\.git\/info\/refs\?service=git-upload-pack$/.test(url)) {
        return upstream.extraHttp?.infoRefs !== undefined
          ? respond(200, upstream.extraHttp.infoRefs)
          : respond(404, '');
      }
      if (/^https:\/\/github\.com\/[^/]+\/[^/]+\/commits\/[^/]+\.atom$/.test(url)) {
        return upstream.extraHttp?.atom !== undefined
          ? respond(200, upstream.extraHttp.atom)
          : respond(404, '');
      }
      if (/^https:\/\/codeload\.github\.com\/[^/]+\/[^/]+\/tar\.gz\//.test(url)) {
        return upstream.extraHttp?.archive !== undefined
          ? respond(200, upstream.extraHttp.archive)
          : respond(404, '');
      }
      const rawMatch =
        /^https:\/\/raw\.githubusercontent\.com\/([0-9A-Za-z_.-]+\/[0-9A-Za-z_.-]+)\/[0-9a-f]{40}\/(.+)$/.exec(url);
      if (rawMatch) {
        const path = rawMatch[2]!;
        const icons = 'internal/gui/assets/icons/';
        if (path.startsWith(icons)) {
          const spec = upstream.icons[path.slice(icons.length)];
          if (spec === 'missing') return respond(404, '');
          if (spec === 'html') return respond(200, '<html><head><title>404</title></head></html>');
          if (spec === 'badpng') return respond(200, 'iVBORwedonotsignPNG');
          if (typeof spec === 'number') return respond(spec, 'oops');
          if (spec) return respond(200, spec);
          return respond(404, '');
        }
        const file = upstream.files[path];
        if (file === undefined) return respond(404, '');
        return respond(200, bytesOf(file));
      }
      return respond(404, '');
    },
  };
  return { transport, calls };
};

/* in-memory runtime, rooted at an approved temp directory --------------------- */

type RuntimeOverrides = {
  pidAlive?: (pid: number) => boolean;
  spawn?: (command: string, args: readonly string[], cwd?: string) => Promise<SpawnResult>;
  statMtimeOffsetMs?: number;
};

/** The fake runtime keeps its own state bookkeeping alongside the Runtime seam. */
type MemoryRuntime = Runtime & {
  files: Map<string, Uint8Array>;
  spawnCalls: { command: string; args: string[]; cwd?: string }[];
  gitLsRemote: SpawnResult | null;
};

const makeRuntime = (
  base: string,
  init: Record<string, string> = {},
  overrides: RuntimeOverrides = {},
): MemoryRuntime => {
  const files = new Map<string, Uint8Array>();
  const spawnCalls: { command: string; args: string[]; cwd?: string }[] = [];
  let clock = 1_700_000_000_000;
  const tick = (): number => {
    clock += 1;
    return clock;
  };
  const write = (key: string, value: Uint8Array): void => {
    tick();
    files.set(key, value);
  };
  for (const [key, value] of Object.entries(init)) files.set(key, bytesOf(value));
  return {
    files,
    spawnCalls,
    gitLsRemote: null,
    cwd: base,
    env: {},
    now: () => clock,
    async readText(path) {
      const bytes = files.get(path);
      return bytes === undefined ? null : textOf(bytes);
    },
    async readBytes(path) {
      const bytes = files.get(path);
      return bytes === undefined ? null : bytes;
    },
    async writeText(path, value) {
      write(path, bytesOf(value));
    },
    async writeBytes(path, value) {
      write(path, value);
    },
    async stageText(path, value) {
      const temp = `${path}.stage-${clock}`;
      write(temp, bytesOf(value));
      return temp;
    },
    async rename(from, to) {
      const bytes = files.get(from);
      if (bytes === undefined) throw new Error(`rename source missing: ${from}`);
      files.delete(from);
      write(to, bytes);
    },
    async remove(path) {
      tick();
      files.delete(path);
    },
    async mkdirp() {
      // A map needs no directories.
    },
    async stat(path) {
      const bytes = files.get(path);
      return bytes === undefined
        ? null
        : { mtimeMs: clock - (overrides.statMtimeOffsetMs ?? 0) };
    },
    async createExclusive(path, value) {
      if (files.has(path)) return false;
      write(path, bytesOf(value));
      return true;
    },
    async spawn(command, args, cwd, _timeoutMs) {
      spawnCalls.push({ command, args: [...args], cwd });
      if (overrides.spawn) return overrides.spawn(command, args, cwd);
      if (command === 'git' && args[0] === 'ls-remote') {
        return this.gitLsRemote ?? { code: 1, stdout: '', stderr: '' };
      }
      return { code: 0, stdout: '', stderr: '' };
    },
    pidAlive: overrides.pidAlive ?? (() => true),
  };
};

/* approved temp isolation for the whole suite -------------------------------- */

let area: TempDir;
let base = '';
let SHARED = '';
let PANEL = '';
let BUNDLE = '';
let CACHE = '';
let LOCK = '';

beforeAll(() => {
  area = makeTempDir();
  base = area.path;
  // Absolute keys only: no hidden real-cache or relative path resolution.
  SHARED = join(base, 'gen', 'shared.generated.ts');
  PANEL = join(base, 'gen', 'panel.generated.ts');
  BUNDLE = join(base, 'panel', 'main.js');
  CACHE = join(base, 'state', 'commit.json');
  LOCK = join(base, 'state', 'sync.lock');
});

afterAll(() => {
  area?.dispose();
});

const BUILD = ['bun', 'run', 'build:panel'] as const;

const syncOptions = (
  running: MemoryRuntime,
  transport: Transport,
  overrides: Partial<SyncOptions> = {},
): SyncOptions => ({
  transport,
  runtime: running,
  buildCommand: BUILD,
  sharedPath: SHARED,
  panelPath: PANEL,
  panelBundlePath: BUNDLE,
  cachePath: CACHE,
  lockPath: LOCK,
  lockWaitMs: 0,
  agentOverrides: [],
  ...overrides,
});

const readGenerated = (running: MemoryRuntime, path: string): string =>
  running.files.has(path) ? textOf(running.files.get(path)!) : '';

const bunBuilds = (running: MemoryRuntime): number =>
  running.spawnCalls.filter((call) => call.command === 'bun').length;

const sharedEntries = (text: string): [string, string][] => {
  const match = /export const PROVIDER_ICONS[\s\S]*?\{\n([\s\S]*?)\n\};/.exec(text);
  expect(match).not.toBeNull();
  return [...match![1]!.matchAll(/^  "([^"]+)": "([^"]+)",$/gm)].map(
    (entry) => [entry[1]!, entry[2]!] as [string, string],
  );
};

const baseFixture = buildUpstream({ presets: 40, agents: 30, market: 10, sha: 1 });

/* ------------------------------------------------- real fixtures: pure parse */

const fixtureDir = join(import.meta.dir, 'fixtures', 'icons');
const presetsFixture = readFileSync(join(fixtureDir, 'presets.go'), 'utf8');
const agentsFixture = readFileSync(join(fixtureDir, 'agents.go'), 'utf8');
const googleCardsFixture = readFileSync(join(fixtureDir, 'google_cards.go'), 'utf8');
const marketFixture = readFileSync(join(fixtureDir, 'market.json'), 'utf8');
const pluginUsageFixture = readFileSync(join(fixtureDir, 'plugin_usage.go'), 'utf8');
const providerIconsJsFixture = readFileSync(join(fixtureDir, 'providericons.js'), 'utf8');

describe('parsers: real tests/fixtures/icons files', () => {
  test('presets.go: constants resolve; comments and strings never become presets', () => {
    const constants = parseStringConstants([presetsFixture]);
    expect(constants.get('VertexPreset')).toBe('google-vertex');
    expect(parsePresetIcons(presetsFixture, constants)).toEqual([
      { id: 'anthropic', icon: 'claude-color' },
      { id: 'google-vertex', icon: 'vertexai-color' },
      { id: 'typesafe', icon: 'typesafe' },
    ]);
  });

  test('agents.go: nested literals ignored; const ids resolve; unresolved dropped', () => {
    const constants = parseStringConstants([agentsFixture]);
    expect(constants.get('CursorLocalID')).toBe('cursor-local');
    expect(constants.get('ScienceID')).toBeUndefined();
    expect(parsePackageAgentIcons([agentsFixture], constants)).toEqual([
      { id: 'codex', icon: 'codex-color' },
      { id: 'cursor-local', icon: 'cursor' },
      { id: 'magpie', icon: 'magpie' },
      { id: 'raft', icon: 'generic' },
    ]);
  });

  test('google_cards.go: googleApps parsed via keyword; keyed cardFace rejected', () => {
    expect(parseGoogleAppIcons(googleCardsFixture)).toEqual([
      { id: 'gemini', icon: 'geminicli-color' },
      { id: 'antigravity', icon: 'antigravity-color' },
    ]);
    expect(parseAccountCardIcons(googleCardsFixture)).toEqual([
      { id: 'claude', icon: 'claude-color' },
      { id: 'codex', icon: 'codex-color' },
      { id: 'copilot', icon: 'githubcopilot' },
    ]);
  });

  test('market.json: provider lists inherit the plugin icon', () => {
    expect(parseMarketIcons(marketFixture)).toEqual([
      { id: 'opencode-zen-free', icon: 'opencode' },
      { id: 'opencode-zen', icon: 'opencode' },
      { id: 'workbuddy', icon: 'workbuddy-color' },
      { id: 'workbuddy-ai', icon: 'workbuddy-color' },
    ]);
  });

  test('plugin_usage.go: movedCards keys resolve constants; the second field is the icon', () => {
    const constants = parseStringConstants([pluginUsageFixture]);
    expect(constants.get('MiMoID')).toBe('mimo');
    expect(parseMovedCardIcons(pluginUsageFixture, constants)).toEqual([
      { id: 'mimo', icon: 'mimo-color' },
      { id: 'command-code-plan', icon: 'commandcode' },
      { id: 'literal-provider', icon: 'literal-mark' },
      { id: 'positional-provider', icon: 'positional-mark' },
    ]);
    // No `movedCards` declaration in an unrelated file: no pairs, no throw.
    expect(parseMovedCardIcons('package provider\n\nvar other = 1\n')).toEqual([]);
    // Without the constants the constant-keyed entries are dropped, not named
    // after the constant.
    expect(parseMovedCardIcons(pluginUsageFixture).map((pair) => pair.id)).toEqual([
      'literal-provider',
      'positional-provider',
    ]);
  });

  test('providericons.js: MORE_ICONS skips comments, empties, and duplicates', () => {
    expect(parseMoreIcons(providerIconsJsFixture)).toEqual([
      'ai302-color',
      'aigocode',
      'workbuddy-color',
    ]);
    expect(parseMoreIcons("const MORE_ICONS = ['a', \"b\", `c`];")).toEqual(['a', 'b', 'c']);
    expect(parseMoreIcons('export const OTHER = ["x"];')).toEqual([]);
    // A comment may name the identifier before the real declaration.
    expect(parseMoreIcons('// MORE_ICONS moved below\nexport const MORE_ICONS = ["a"];')).toEqual(['a']);
  });

  test('all four fixtures merge without conflicts; ghost ids never surface', () => {
    const merged = mergeProviderIcons({
      presets: parsePresetIcons(presetsFixture, parseStringConstants([presetsFixture])),
      agents: parsePackageAgentIcons([agentsFixture], parseStringConstants([agentsFixture])),
      googleApps: parseGoogleAppIcons(googleCardsFixture),
      accountCards: parseAccountCardIcons(googleCardsFixture),
      market: parseMarketIcons(marketFixture),
    });
    expect(merged.counts).toEqual({
      accountCards: 3,
      googleApps: 2,
      presets: 3,
      agents: 4,
      market: 4,
    });
    expect(merged.icons).toEqual({
      anthropic: 'claude-color',
      'google-vertex': 'vertexai-color',
      typesafe: 'typesafe',
      gemini: 'geminicli-color',
      antigravity: 'antigravity-color',
      claude: 'claude-color',
      codex: 'codex-color',
      copilot: 'githubcopilot',
      magpie: 'magpie',
      raft: 'generic',
      'cursor-local': 'cursor',
      'opencode-zen-free': 'opencode',
      'opencode-zen': 'opencode',
      workbuddy: 'workbuddy-color',
      'workbuddy-ai': 'workbuddy-color',
    });
    expect(merged.conflicts).toEqual([]);
    expect(merged.icons['ScienceID']).toBeUndefined();
  });
});

/* ----------------------------------------------------------- pure: lexical */

describe('parse: lexical layer', () => {
  test('unquoteGoString decodes escapes, keeps unknown escapes verbatim', () => {
    expect(unquoteGoString('a\\tb\\"\\u4e2d')).toBe('a\tb"中');
    expect(unquoteGoString('x\\q')).toBe('xq');
  });

  test('tokenizeGo drops comments and keeps string bodies as single tokens', () => {
    const tokens = tokenizeGo('s := "}{ " /* } */ // }\nnum := 42');
    expect(tokens.map((token) => token.kind)).toEqual([
      'ident', 'punct', 'string', 'ident', 'punct', 'number',
    ]);
    expect(tokens.filter((token) => token.kind === 'punct').map((t) => t.value)).toEqual([':=', ':=']);
    expect(tokens.find((token) => token.kind === 'string')!.value).toBe('}{ ');
    expect(tokens.some((token) => token.kind === 'punct' && token.value === '{')).toBe(false);
  });

  test('parseStringConstants reads single consts and const blocks', () => {
    const constants = parseStringConstants([
      'package p\nconst Alpha = "a"\nconst Beta string = "b"\n',
      'package p\nconst (\n\tGamma = "g"\n\tDelta string = "d"\n)\n',
    ]);
    expect(constants.get('Alpha')).toBe('a');
    expect(constants.get('Beta')).toBe('b');
    expect(constants.get('Gamma')).toBe('g');
    expect(constants.get('Delta')).toBe('d');
  });

  test('parseStringConstants resolves cross-package aliases without leaking unexported names', () => {
    const gatewaySource = [
      'package gateway',
      'const ScienceID = "claude-science"',
      'const internalSecret = "should-not-leak"',
    ].join('\n');
    const agentSource = [
      'package agent',
      'const ScienceID = gateway.ScienceID',
      'const LocalAlias = ScienceID',
    ].join('\n');

    const gatewayConstants = parseStringConstants([gatewaySource]);
    expect(gatewayConstants.get('ScienceID')).toBe('claude-science');
    expect(gatewayConstants.get('gateway.ScienceID')).toBe('claude-science');
    expect(gatewayConstants.get('gateway.internalSecret')).toBeUndefined();

    const agentConstants = parseStringConstants([agentSource], gatewayConstants);
    expect(agentConstants.get('ScienceID')).toBe('claude-science');
    expect(agentConstants.get('LocalAlias')).toBe('claude-science');
    expect(agentConstants.get('gateway.ScienceID')).toBe('claude-science');
    expect(agentConstants.get('internalSecret')).toBeUndefined();
  });

  test('parseStringConstants ignores function-local consts and concatenated RHS expressions', () => {
    const source = [
      'package agent',
      'const TopLevel = "top-level"',
      'const TopConcat = "$HOME/" + TopLevel',
      'const (',
      '\tBlockValid = "block-valid"',
      '\tBlockConcat = "prefix-" + TopLevel',
      '\tBlockCall = helper("x")',
      '\tBlockAfter = "after-call"',
      ')',
      'func tuanjieCoworkAt(dir string) *Agent {',
      '\tconst id = "tuanjie-cowork"',
      '\tconst (',
      '\t\tlocalIcon = "tuanjie-cowork-color"',
      '\t\tlocalConcat = "$HOME/" + id',
      '\t)',
      '\treturn &Agent{ID: id, Icon: localIcon}',
      '}',
    ].join('\n');

    const constants = parseStringConstants([source]);
    expect(constants.get('TopLevel')).toBe('top-level');
    expect(constants.get('BlockValid')).toBe('block-valid');
    expect(constants.get('BlockAfter')).toBe('after-call');
    expect(constants.get('TopConcat')).toBeUndefined();
    expect(constants.get('BlockConcat')).toBeUndefined();
    expect(constants.get('BlockCall')).toBeUndefined();
    expect(constants.get('id')).toBeUndefined();
    expect(constants.get('localIcon')).toBeUndefined();
    expect(constants.get('localConcat')).toBeUndefined();
  });
});

/* ---------------------------------------------------- synthetic upstream: pure */

describe('synthetic upstream: shapes and merge rule', () => {
  test('parsePackageAgentIcons resolves same-function local consts without leaking across functions, files, or blocks', () => {
    const agentsSource = [
      'package agent',
      'const pkgIcon = "pkg-default"',
      'func genericFromParam(id string) *Agent {',
      '\treturn &Agent{ID: id, Icon: id}',
      '}',
    ].join('\n');

    const tuanjieSource = [
      'package agent',
      'func tuanjieCoworkAt(dir string) *Agent {',
      '\tconst id = "tuanjie-cowork"',
      '\treturn &Agent{',
      '\t\tID: id,',
      '\t\tIcon: "tuanjie-cowork-color",',
      '\t}',
      '}',
      'func shadowedAndBlocks(id string) []*Agent {',
      '\tbeforeDecl := &Agent{ID: id, Icon: "should-skip-before-decl"}',
      '\tif cond {',
      '\t\tconst id = "sibling-block"',
      '\t}',
      '\tafterSibling := &Agent{ID: id, Icon: "should-skip-after-sibling"}',
      '\tconst pkgIcon = "local-override"',
      '\tconst concatLocal = "$HOME/" + pkgIcon',
      '\tconcatAgent := &Agent{ID: concatLocal, Icon: "should-skip-concat"}',
      '\tconst scopedID = "scoped-agent"',
      '\tclosure := func(scopedID string) *Agent {',
      '\t\treturn &Agent{ID: scopedID, Icon: "should-skip-closure-param"}',
      '\t}',
      '\t_ = beforeDecl; _ = afterSibling; _ = concatAgent; _ = closure',
      '\treturn []*Agent{{ID: scopedID, Icon: pkgIcon}}',
      '}',
    ].join('\n');

    const agentConstants = parseStringConstants([agentsSource, tuanjieSource]);
    expect(agentConstants.get('id')).toBeUndefined();
    expect(agentConstants.get('pkgIcon')).toBe('pkg-default');

    expect(parsePackageAgentIcons([agentsSource], agentConstants)).toEqual([]);
    expect(parsePackageAgentIcons([tuanjieSource], agentConstants)).toEqual([
      { id: 'scoped-agent', icon: 'local-override' },
      { id: 'tuanjie-cowork', icon: 'tuanjie-cowork-color' },
    ]);
  });

  test('parsePackageAgentIcons rejects concatenated field expressions while keeping static literals', () => {
    const hermesSource = [
      'package agent',
      'func hermesProfile(name string) *Agent {',
      '\treturn &Agent{',
      '\t\tID: "hermes#" + name,',
      '\t\tIcon: "hermes",',
      '\t}',
      '}',
      'func hermesDefault() *Agent {',
      '\treturn &Agent{',
      '\t\tID: "hermes",',
      '\t\tIcon: "hermes",',
      '\t}',
      '}',
      'func dynamicIcon(suffix string) *Agent {',
      '\treturn &Agent{ID: "dyn", Icon: "hermes-" + suffix}',
      '}',
    ].join('\n');

    expect(parsePackageAgentIcons([hermesSource])).toEqual([
      { id: 'hermes', icon: 'hermes' },
    ]);
  });
  test('helper-struct agents resolve alma, claude-science, and vscode builds while ignoring dynamic wrappers', () => {
    const gatewayScience = [
      'package gateway',
      'const ScienceID = "claude-science"',
    ].join('\n');

    const almaSource = [
      'package agent',
      'type almaSide struct {',
      '\tid  string',
      '\tapi func(bool) string',
      '}',
      'var almaHere = &almaSide{id: "alma", api: almaHereAPI}',
      'func almaIn(d distro) *almaSide {',
      '\treturn &almaSide{id: d.id("alma"), api: almaHereAPI}',
      '}',
      'func almaAgent(s *almaSide, dir string, there func() bool) *Agent {',
      '\ta := &Agent{',
      '\t\tID: s.id, Name: "Alma", Icon: "alma",',
      '\t\tDir: dir,',
      '\t}',
      '\treturn a',
      '}',
    ].join('\n');

    const claudeScienceSource = [
      'package agent',
      'const ScienceID = gateway.ScienceID',
      'func scienceHere() *scienceHost {',
      '\treturn &scienceHost{',
      '\t\tid: ScienceID,',
      '\t\tbin: func() string { return "" },',
      '\t}',
      '}',
      'func scienceAgent(h *scienceHost) *Agent {',
      '\treturn &Agent{',
      '\t\tID: h.id, Name: "Claude Science", Icon: "claude-color",',
      '\t}',
      '}',
    ].join('\n');

    const vscodeSource = [
      'package agent',
      'type vscodeKind struct { id, name string }',
      'var (',
      '\tvscodeStable   = vscodeKind{id: "vscode", name: "VS Code"}',
      '\tvscodeInsiders = vscodeKind{id: "vscode-insiders", name: "VS Code Insiders"}',
      '\tvscodiumKind   = vscodeKind{id: "vscodium", name: "VSCodium"}',
      ')',
      'func vscodeOf(k vscodeKind, home, cfg string) *Agent {',
      '\treturn atomic(&Agent{',
      '\t\tID: k.id, Name: k.name, Icon: "vscode",',
      '\t})',
      '}',
    ].join('\n');

    const wslSource = [
      'package agent',
      'func asleep(live *Agent, k wslKind, d distro) *Agent {',
      '\ta := &Agent{ID: live.ID, Name: live.Name, Icon: live.Icon, WSL: d.Name}',
      '\treturn a',
      '}',
      'func wrapFixed(live *Agent) *Agent {',
      '\treturn &Agent{ID: live.ID, Icon: "should-not-emit"}',
      '}',
    ].join('\n');

    const gatewayConstants = parseStringConstants([gatewayScience]);
    const agentConstants = parseStringConstants(
      [almaSource, claudeScienceSource, vscodeSource, wslSource],
      gatewayConstants,
    );

    expect(parsePackageAgentIcons([almaSource], agentConstants)).toEqual([
      { id: 'alma', icon: 'alma' },
    ]);
    expect(parsePackageAgentIcons([claudeScienceSource], agentConstants)).toEqual([
      { id: 'claude-science', icon: 'claude-color' },
    ]);
    expect(parsePackageAgentIcons([vscodeSource], agentConstants)).toEqual([
      { id: 'vscode', icon: 'vscode' },
      { id: 'vscode-insiders', icon: 'vscode' },
      { id: 'vscodium', icon: 'vscode' },
    ]);
    expect(parsePackageAgentIcons([wslSource], agentConstants)).toEqual([]);
  });

  test('helper-struct agents support method receivers, slice tables, and per-struct icon fields', () => {
    const source = [
      'package agent',
      'var kinds = []editorKind{',
      '\t{id: "zed", icon: "zed-icon"},',
      '\t{id: "helix", icon: "helix-icon"},',
      '}',
      'func (k *editorKind) agent() *Agent {',
      '\treturn &Agent{ID: k.id, Icon: k.icon}',
      '}',
    ].join('\n');
    expect(parsePackageAgentIcons([source])).toEqual([
      { id: 'helix', icon: 'helix-icon' },
      { id: 'zed', icon: 'zed-icon' },
    ]);
  });

  test('presets parse top-level ID/Icon while Region inner IDs stay ignored', () => {
    const source = [
      'package provider',
      '',
      'const constID = "const-preset"',
      '',
      'var presets = []PresetDef{',
      '\t{ID: "plain", Icon: "plain-icon"},',
      '\t// } brace inside a comment',
      '\t{ID: "broken", Icon: "str-}{"},',
      '\t{ID: "with-region", Icon: "region-icon", Regions: []Region{{ID: "inner-id"}}},',
      '\t{ID: constID, Icon: "const-icon"},',
      '\t{ID: "no-icon"},',
      '\t{"raw", "positional"},',
      '}',
    ].join('\n');
    expect(parsePresetIcons(source, parseStringConstants([source]))).toEqual([
      { id: 'plain', icon: 'plain-icon' },
      { id: 'broken', icon: 'str-}{' },
      { id: 'with-region', icon: 'region-icon' },
      { id: 'const-preset', icon: 'const-icon' },
    ]);
  });

  test("a source without a `presets =` slice yields no pairs", () => {
    expect(parsePresetIcons('package p\n\nvar other = 1\n')).toEqual([]);
  });

  test('generic loses silently; other conflicts are reported with their source', () => {
    const merged = mergeProviderIcons({
      presets: [
        { id: 'g', icon: 'generic' },
        { id: 'h', icon: 'preset-h' },
        { id: 'same', icon: 'kept' },
      ],
      agents: [
        { id: 'g', icon: 'agent-real' },
        { id: 'h', icon: 'agent-h' },
        { id: 'same', icon: 'kept' },
      ],
      googleApps: [],
      accountCards: [{ id: 'h', icon: 'card-h' }],
      market: [],
    });
    expect(merged.icons).toEqual({ g: 'agent-real', h: 'card-h', same: 'kept' });
    expect(merged.conflicts).toEqual([
      { id: 'h', kept: 'card-h', discarded: 'preset-h', source: 'preset' },
      { id: 'h', kept: 'card-h', discarded: 'agent-h', source: 'agent' },
    ]);
    expect(merged.counts).toEqual({
      accountCards: 1,
      googleApps: 0,
      presets: 3,
      agents: 3,
      market: 0,
    });
  });

  test('parsePackageAgentIcons resolves indirect struct-field IDs while skipping unresolved ones', () => {
    const source = [
      'package agent',
      '',
      'const ScienceID = gateway.ScienceID',
      '',
      'var almaHere = &almaSide{id: "alma", api: almaHereAPI}',
      'var (',
      '\tvscodeStable = vscodeKind{id: "vscode", name: "VS Code"}',
      '\tvscodeInsiders = vscodeKind{id: "vscode-insiders", name: "VS Code Insiders"}',
      ')',
      'var science = &scienceHost{id: ScienceID}',
      '',
      'func almaAgent(s *almaSide, dir string, there func() bool) *Agent {',
      '\treturn &Agent{ID: s.id, Name: "Alma", Icon: "alma"}',
      '}',
      '',
      'func vscodeKindAt(k vscodeKind, dir string) *Agent {',
      '\treturn &Agent{ID: k.id, Name: k.name, Icon: "vscode"}',
      '}',
      '',
      'func scienceAgent(h *scienceHost) *Agent {',
      '\treturn &Agent{ID: h.id, Name: "Science", Icon: "claude-color"}',
      '}',
      '',
      'func wslClone(live *Agent) *Agent {',
      '\treturn &Agent{ID: live.ID, Name: live.Name, Icon: live.Icon}',
      '}',
    ].join('\n');
    expect(parsePackageAgentIcons([source], parseStringConstants([source]))).toEqual([
      { id: 'alma', icon: 'alma' },
      { id: 'vscode', icon: 'vscode' },
      { id: 'vscode-insiders', icon: 'vscode' },
    ]);
  });

  test('iconFileCandidates: bare name tries svg then png; extension pins the list', () => {
    expect(iconFileCandidates('mark')).toEqual(['mark.svg', 'mark.png']);
    expect(iconFileCandidates('mark.svg')).toEqual(['mark.svg']);
    expect(iconFileCandidates('mark.png')).toEqual(['mark.png']);
  });

  test('parsePackageAgentIcons resolves struct-parameter selector IDs (alma/vscode shape) without leaking', () => {
    const source = [
      'package agent',
      '',
      'type almaSide struct { id string }',
      'var almaHere = &almaSide{id: "alma"}',
      '',
      'func almaAgent(s *almaSide, dir string) *Agent {',
      '\ta := &Agent{',
      '\t\tID: s.id, Name: "Alma", Icon: "alma",',
      '\t}',
      '\treturn a',
      '}',
      '',
      'type vscodeKind struct { id string }',
      'var vscodeStable = vscodeKind{id: "vscode"}',
      'var vscodeInsiders = vscodeKind{id: "vscode-insiders"}',
      'func vscodeKindAt(k vscodeKind) *Agent {',
      '\treturn &Agent{ID: k.id, Icon: "vscode"}',
      '}',
      '',
      '// Unbound selector outside any matching func scope must not resolve.',
      'func unknown(other unknownType) *Agent {',
      '\treturn &Agent{ID: other.id, Icon: "ghost"}',
      '}',
    ].join('\n');
    expect(parsePackageAgentIcons([source])).toEqual([
      { id: 'alma', icon: 'alma' },
      { id: 'vscode', icon: 'vscode' },
      { id: 'vscode-insiders', icon: 'vscode' },
    ]);
  });

  test('optimizeSvg trims bloat and coordinate precision while preserving data URIs and compact paths', () => {
    const uri = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==';
    const raw = `<?xml version="1.0"?>\n<!-- comment -->\n<svg viewBox="0 0 100 100">\n  <metadata>author</metadata>\n  <path d="M12.345678 0.00012345 L100.500000 0.5 c-7.0003.05 1.0001.782"/>\n  <image href="${uri}"/>\n</svg>\n`;
    const compact = optimizeSvg(raw);
    expect(compact).not.toContain('<?xml');
    expect(compact).not.toContain('comment');
    expect(compact).not.toContain('<metadata');
    expect(compact).toContain('M12.35 0.0001 L100.5 0.5 c-7.0003.05 1.0001.782');
    expect(compact).toContain(`href="${uri}"`);
    expect(optimizeSvg(svgBody('unchanged'))).toBe(svgBody('unchanged'));
  });

  test('stripPngMetadata drops non-rendering ancillary chunks and keeps minimal fixtures intact', () => {
    const chunk = (type: string, data: Uint8Array): Uint8Array => {
      const buf = new Uint8Array(12 + data.length);
      const view = new DataView(buf.buffer);
      view.setUint32(0, data.length, false);
      for (let i = 0; i < 4; i += 1) buf[4 + i] = type.charCodeAt(i);
      buf.set(data, 8);
      return buf;
    };
    const ihdr = chunk('IHDR', new Uint8Array(13));
    const text = chunk('tEXt', bytesOf('Software\0Photoshop'));
    const idat = chunk('IDAT', new Uint8Array([1, 2, 3]));
    const iend = chunk('IEND', new Uint8Array(0));
    const full = new Uint8Array(
      PNG_SIGNATURE.length + ihdr.length + text.length + idat.length + iend.length,
    );
    let off = 0;
    for (const part of [new Uint8Array(PNG_SIGNATURE), ihdr, text, idat, iend]) {
      full.set(part, off);
      off += part.length;
    }
    const stripped = stripPngMetadata(full);
    expect(stripped.length).toBe(full.length - text.length);
    // Minimal synthetic fixture without chunk headers is returned untouched.
    const mini = pngBytes();
    expect(stripPngMetadata(mini)).toBe(mini);
  });

  test('movedCards merges second; its count key appears only when supplied', () => {
    const merged = mergeProviderIcons({
      accountCards: [{ id: 'a', icon: 'card-a' }],
      movedCards: [
        { id: 'a', icon: 'moved-a' },
        { id: 'b', icon: 'moved-b' },
      ],
      googleApps: [],
      presets: [{ id: 'b', icon: 'preset-b' }],
      agents: [],
      market: [],
    });
    expect(merged.icons).toEqual({ a: 'card-a', b: 'moved-b' });
    expect(merged.counts).toEqual({
      accountCards: 1,
      movedCards: 2,
      googleApps: 0,
      presets: 1,
      agents: 0,
      market: 0,
    });
    expect(merged.conflicts).toEqual([
      { id: 'a', kept: 'card-a', discarded: 'moved-a', source: 'movedCard' },
      { id: 'b', kept: 'moved-b', discarded: 'preset-b', source: 'preset' },
    ]);
    const legacy = mergeProviderIcons({
      presets: [], agents: [], googleApps: [], accountCards: [], market: [],
    });
    expect('movedCards' in legacy.counts).toBe(false);
  });

  test('parsePresetIcons and parseMovedCardIcons support := declarations, keyed icon ordering, and comment-guarded MORE_ICONS', () => {
    const presetGo = `package provider\nfunc f() { presets := []PresetDef{{ID: "wal", Icon: "wal-mark"}} }`;
    expect(parsePresetIcons(presetGo)).toEqual([{ id: 'wal', icon: 'wal-mark' }]);

    const movedGo = `
      package provider
      func g() {
        movedCards := map[string]struct{ icon, name string }{
          "reordered": {icon: "reordered-mark", name: "Reordered"},
          "pos": {"Positional", "pos-mark"},
        }
      }
    `;
    expect(parseMovedCardIcons(movedGo)).toEqual([
      { id: 'reordered', icon: 'reordered-mark' },
      { id: 'pos', icon: 'pos-mark' },
    ]);

    const jsWithDecoys = [
      '// MORE_ICONS = ["comment-decoy"]',
      '/* MORE_ICONS = ["block-decoy"] */',
      'const doc = "MORE_ICONS = [\'string-decoy\']";',
      'export const MORE_ICONS = ["real-icon"];',
    ].join('\n');
    expect(parseMoreIcons(jsWithDecoys)).toEqual(['real-icon']);
  });

  test('parsePackageAgentIcons resolves package-level constant Icon (ocr.go shape) and skips unresolved Icon identifiers', () => {
    const ocrSource = [
      'package agent',
      '',
      'const ocrID = "open-code-review"',
      '',
      'func ocrIn(at place) *Agent {',
      '\treturn atomic(&Agent{',
      '\t\tID: ocrID, Name: "Open Code Review", Icon: ocrID, Spelled: prefixed, NoNames: true,',
      '\t\tUA: []string{ocrID},',
      '\t})',
      '}',
      '',
      'func unresolvedIcon(icon string) *Agent {',
      '\treturn &Agent{ID: "ghost", Icon: icon}',
      '}',
    ].join('\n');

    const constants = parseStringConstants([ocrSource]);
    expect(constants.get('ocrID')).toBe('open-code-review');
    expect(parsePackageAgentIcons([ocrSource], constants)).toEqual([
      { id: 'open-code-review', icon: 'open-code-review' },
    ]);
    // Without constants, the constant-referenced Icon/ID cannot resolve.
    expect(parsePackageAgentIcons([ocrSource])).toEqual([]);
  });

  test('mergeProviderIcons merges overrides at lowest priority so parsed upstream icons win', () => {
    const merged = mergeProviderIcons({
      accountCards: [],
      googleApps: [],
      presets: [{ id: 'alma', icon: 'alma-upstream' }],
      agents: [
        { id: 'vscode', icon: 'vscode' },
        { id: 'vscodium', icon: 'generic' },
      ],
      market: [],
      overrides: UPSTREAM_AGENT_OVERRIDES,
    });

    expect(merged.icons).toEqual({
      alma: 'alma-upstream',
      vscode: 'vscode',
      'vscode-insiders': 'vscode',
      vscodium: 'vscode',
      'claude-science': 'claude-color',
    });
    expect(merged.counts).toEqual({
      accountCards: 0,
      googleApps: 0,
      presets: 1,
      agents: 2,
      market: 0,
      overrides: UPSTREAM_AGENT_OVERRIDES.length,
    });
    // Only `alma` differed from its override; identical `vscode` and upgraded `generic` produce no conflicts.
    expect(merged.conflicts).toEqual([
      { id: 'alma', kept: 'alma-upstream', discarded: 'alma', source: 'override' },
    ]);

    const withoutOverrides = mergeProviderIcons({
      accountCards: [],
      googleApps: [],
      presets: [],
      agents: [],
      market: [],
    });
    expect('overrides' in withoutOverrides.counts).toBe(false);
  });

  test('parsePackageAgentIcons resolves cross-file helper structs (grokKind/kigiKind) deterministically regardless of file order', () => {
    const grokGo = [
      'package agent',
      'type grokKind struct { id, name, icon string }',
      'var grokBuild = grokKind{id: "grok", name: "Grok Build", icon: "grok"}',
      'func grokLikeIn(k grokKind, at place) *Agent {',
      '\treturn atomic(&Agent{',
      '\t\tID: k.id, Name: k.name, Icon: k.icon,',
      '\t})',
      '}',
    ].join('\n');

    const kigiGo = [
      'package agent',
      'func kigiIn(at place) *Agent { return grokLikeIn(kigiKind, at) }',
      'var kigiKind = grokKind{',
      '\tid: "kigi", name: "Kigi", icon: "kigi",',
      '\tenv: "KIGI_SHARE_DIR",',
      '}',
    ].join('\n');

    const forward = parsePackageAgentIcons([grokGo, kigiGo]);
    const reverse = parsePackageAgentIcons([kigiGo, grokGo]);
    expect(forward).toEqual([
      { id: 'grok', icon: 'grok' },
      { id: 'kigi', icon: 'kigi' },
    ]);
    expect(reverse).toEqual(forward);
  });

  test('parsePackageAgentIcons resolves positional factories and multi-hop forwarding chains across files', () => {
    const agentsGo = [
      'package agent',
      'const devecoIcon = "deveco-color"',
      'func openCodeLike(at place, id, name, icon, bin, dir, auth string, ua []string, aliases ...string) *Agent {',
      '\treturn &Agent{ID: id, Name: name, Icon: icon, Aliases: aliases}',
      '}',
      'func opencode(home, cfg string) *Agent {',
      '\treturn openCodeLike(here(home), "opencode", "OpenCode", "opencode", "opencode", cfg, home, []string{"opencode"}, "oc")',
      '}',
      'func opencodeIn(at place) *Agent {',
      '\treturn openCodeLike(at, "opencode", "OpenCode", "opencode", "opencode", at.join(".config"), at.join("auth"), []string{"opencode"}, "oc")',
      '}',
      'func mimocode(home, cfg string) *Agent {',
      '\treturn openCodeLike(here(home), "mimocode", "MiMo Code", "mimocode", "mimo", cfg, home, []string{"mimocode"}, "mimo")',
      '}',
      'func deveco(home, cfg string) *Agent {',
      '\treturn openCodeLike(here(home), "deveco", "DevEco Code", devecoIcon, "deveco", cfg, home, []string{"deveco"})',
      '}',
      'func piLike(at place, id, name, dir string) *Agent {',
      '\treturn piLikeKeyed(at, id, name, dir, at.gwKey)',
      '}',
      'func piLikeKeyed(at place, id, name, dir string, key func() string) *Agent {',
      '\ta := piLikeOn(at, id, name, dir, dir+"/settings.json", dir+"/models.json", key)',
      '\treturn a',
      '}',
      'func piLikeOn(at place, id, name, dir, path, modelsPath string, key func() string) *Agent {',
      '\ta := &Agent{ID: id, Name: name, Icon: id, Dir: dir}',
      '\treturn a',
      '}',
      'func piIn(at place) *Agent {',
      '\treturn piLike(at, "pi", "Pi", piDir(at))',
      '}',
    ].join('\n');

    const omoGo = [
      'package agent',
      'func omoIn(at place) *Agent {',
      '\ta := piLike(at, "omo", "OmO", omoDir(at))',
      '\treturn a',
      '}',
    ].join('\n');

    const primeGo = [
      'package agent',
      'func primeAgentIn(at place) *Agent {',
      '\treturn piLikeKeyed(at, "prime-agent", "Prime Agent", primeAgentDir(at), func() string { return agentKeyAt("prime-agent", at.gw()) })',
      '}',
    ].join('\n');

    const workbuddyGo = [
      'package agent',
      'func workbuddy(home string) *Agent {',
      '\treturn workbuddyBuild("workbuddy", "WorkBuddy", home, []string{"work-buddy"}, workbuddyApp)',
      '}',
      'func workbuddyAI(home string) *Agent {',
      '\treturn workbuddyBuild("workbuddy-ai", "WorkBuddy AI", home, []string{"workbuddy-intl"}, workbuddyAIApp)',
      '}',
      'func workbuddyBuild(id, name, dir string, aliases []string, app desktopApp) *Agent {',
      '\treturn &Agent{ID: id, Name: name, Icon: "workbuddy-color", Aliases: aliases}',
      '}',
    ].join('\n');

    const sources = [agentsGo, omoGo, primeGo, workbuddyGo];
    const constants = parseStringConstants(sources);
    const forward = parsePackageAgentIcons(sources, constants);
    const reverse = parsePackageAgentIcons([...sources].reverse(), constants);

    expect(forward).toEqual([
      { id: 'deveco', icon: 'deveco-color' },
      { id: 'mimocode', icon: 'mimocode' },
      { id: 'omo', icon: 'omo' },
      { id: 'opencode', icon: 'opencode' },
      { id: 'pi', icon: 'pi' },
      { id: 'prime-agent', icon: 'prime-agent' },
      { id: 'workbuddy', icon: 'workbuddy-color' },
      { id: 'workbuddy-ai', icon: 'workbuddy-color' },
    ]);
    expect(reverse).toEqual(forward);
  });

  test('parsePackageAgentIcons resolves post-construction tuple and single-field assignments', () => {
    const dshGo = [
      'package agent',
      'const singleID = "single-agent"',
      'func dshAt(at place) *Agent {',
      '\ta := dshOn(at, dir, at.list("dsh"), fresh, lead)',
      '\ta.ID, a.Name, a.Icon, a.Aliases = "dsh", "DeepSeek Harness", "deepseek-color", []string{"deepseek-harness"}',
      '\ta.Bin = "dsh"',
      '\treturn a',
      '}',
      'func singleAssigned() *Agent {',
      '\ta := baseAgent()',
      '\ta.ID = singleID',
      '\ta.Icon = "single-icon"',
      '\treturn a',
      '}',
      'func tailTuple() *Agent {',
      '\ta := baseAgent()',
      '\ta.ID, a.Icon = "tail-id", "tail-icon"',
      '\treturn a',
      '}',
    ].join('\n');

    const constants = parseStringConstants([dshGo]);
    expect(parsePackageAgentIcons([dshGo], constants)).toEqual([
      { id: 'dsh', icon: 'deepseek-color' },
      { id: 'single-agent', icon: 'single-icon' },
      { id: 'tail-id', icon: 'tail-icon' },
    ]);
  });

  test('parsePackageAgentIcons ignores non-Agent factories, dynamic IDs, WSL passthroughs, and shadowed constants', () => {
    const source = [
      'package agent',
      'const id = "shadowed-const-id"',
      'const icon = "shadowed-const-icon"',
      'type fakeRow struct { ID, Icon string }',
      'func makeFake(id, icon string) *fakeRow {',
      '\treturn &fakeRow{ID: id, Icon: icon}',
      '}',
      'func buildFakes() {',
      '\t_ = makeFake("not-an-agent", "not-an-icon")',
      '\tx := &fakeRow{}',
      '\tx.ID, x.Icon = "fake-tuple", "fake-tuple-icon"',
      '}',
      'func dynamicFactory(at place, id, icon string) *Agent {',
      '\treturn &Agent{ID: id, Icon: icon}',
      '}',
      'func callDynamic(d distro, suffix string) *Agent {',
      '\t_ = dynamicFactory(here(""), d.id("wsl-opencode"), "opencode")',
      '\t_ = dynamicFactory(here(""), "prefix-"+suffix, "opencode")',
      '\ta := baseAgent()',
      '\ta.ID = d.id("dsh")',
      '\ta.Icon = "deepseek-color"',
      '\treturn a',
      '}',
      'func wslPassthrough(live *Agent, d distro) *Agent {',
      '\treturn &Agent{ID: live.ID, Name: live.Name, Icon: live.Icon, WSL: d.Name}',
      '}',
    ].join('\n');

    const constants = parseStringConstants([source]);
    expect(parsePackageAgentIcons([source], constants)).toEqual([]);
  });
});

/* ------------------------------------------------------------ cache layer */

describe('cache plumbing', () => {
  test('parseCache is tolerant; serialize is stable and ordered', () => {
    expect(parseCache(null)).toEqual({});
    expect(parseCache('junk')).toEqual({});
    expect(parseCache('[1]')).toEqual({});
    expect(parseCache('{"etag":"e","sha":"s","nonsense":1}')).toEqual({ etag: 'e', sha: 's' });
    parseCache(
      serializeCache({ etag: 'e', sha: 's', generatedSha: 'g' }),
    );
    const runtime = makeRuntime(base);
    writeCache(runtime, { etag: 'e', sha: 's' }, CACHE);
    expect(readCache(runtime, CACHE)).resolves.toEqual({ etag: 'e', sha: 's' });
    expect(serializeCache({})).toBe('{}\n');
  });

  test('fetchCommit sends If-None-Match and handles 304/200', async () => {
    const seen: Record<string, string | undefined>[] = [];
    let call = 0;
    const transport: Transport = {
      async get(_url, headers = {}) {
        seen.push({ ...headers });
        call += 1;
        if (call === 1) return respond(304, '', { etag: 'w/old' });
        return respond(200, JSON.stringify({ sha: testSha(7) }), { etag: 'w/new' });
      },
    };
    const first = await fetchCommit(transport, 'yetone/magpie', 'main', 'w/old');
    expect(first).toEqual({ status: 304, etag: 'w/old' });
    const second = await fetchCommit(transport, 'yetone/magpie', 'main');
    expect(second).toEqual({ status: 200, sha: testSha(7), etag: 'w/new' });
    expect(seen[0]!['If-None-Match']).toBe('w/old');
  });

  test('fetchCommit ignores malformed sha bodies', async () => {
    const badSha: Transport = { async get() { return respond(200, '{"sha":"zz"}'); } };
    expect(await fetchCommit(badSha, 'yetone/magpie', 'main')).toEqual({ status: 200 });
    const noJson: Transport = { async get() { return respond(200, 'no json'); } };
    expect((await fetchCommit(noJson, 'yetone/magpie', 'main')).sha).toBeUndefined();
  });

  test('parseLsRemote only takes refs/heads lines', () => {
    const stdout = [
      `${'a'.repeat(40)}\trefs/tags/v1`,
      `${'b'.repeat(40)}\trefs/heads/main`,
      'garbage',
    ].join('\n');
    expect(parseLsRemote(stdout)).toBe('b'.repeat(40));
    expect(parseLsRemote('')).toBeUndefined();
  });
});

/* ------------------------------------------- sync engine: resolution branches */

describe('sync engine: resolution, fallback, lock', () => {
  test('conditional 304 after a complete generation skips without any source fetch', async () => {
    const { upstream } = baseFixture;
    const { transport } = makeTransport(upstream, { kind: 'ok' });
    const runtime = makeRuntime(base);
    await runIconSync(syncOptions(runtime, transport));
    expect(runtime.files.has(SHARED)).toBe(true);
    expect(runtime.files.has(PANEL)).toBe(true);

    const { transport: transport304, calls } = makeTransport(upstream, {
      kind: 'conditional', etag: upstream.etag, status: 304,
    });
    const result = await runIconSync(syncOptions(runtime, transport304));
    expect(result.status).toBe('skipped');
    expect(result.sha).toBe(upstream.sha);
    expect(calls.filter((entry) => entry.url.startsWith('https://raw.githubusercontent.com/')))
      .toHaveLength(0);
    expect(bunBuilds(runtime)).toBe(1);
  });

  test('unconditional 200 whose sha equals the committed generation also skips', async () => {
    const { upstream } = baseFixture;
    const { transport } = makeTransport(upstream, { kind: 'ok' });
    const runtime = makeRuntime(base);
    await runIconSync(syncOptions(runtime, transport));
    const { transport: transportAgain } = makeTransport(upstream, { kind: 'ok' });
    const result = await runIconSync(syncOptions(runtime, transportAgain));
    expect(result.status).toBe('skipped');
    expect(result.sha).toBe(upstream.sha);
  });

  test('a shared-only generated file is not a complete skip state', async () => {
    const { upstream } = baseFixture;
    const { transport } = makeTransport(upstream, { kind: 'ok' });
    const runtime = makeRuntime(base, {
      [SHARED]: `export const SOURCE_SHA = "${upstream.sha}";`,
    });
    const result = await runIconSync(syncOptions(runtime, transport));
    expect(result.status).not.toBe('skipped');
    expect(runtime.files.has(PANEL)).toBe(true);
  });

  test('a shared/panel sha mismatch is not a complete pair either', async () => {
    const { upstream } = baseFixture;
    const other = buildUpstream({ presets: 40, agents: 30, market: 10, sha: 33 });
    const { transport } = makeTransport(upstream, { kind: 'ok' });
    const runtime = makeRuntime(base, {
      [SHARED]: `export const SOURCE_SHA = "${upstream.sha}";`,
      [PANEL]: `/**\n * Upstream: yetone/magpie@${other.upstream.sha}\n */\nexport type GeneratedLogo = {};`,
    });
    const result = await runIconSync(syncOptions(runtime, transport));
    expect(result.status).not.toBe('skipped');
    expect(runtime.files.has(PANEL)).toBe(true);
  });

  test('commits 403 falls back to git ls-remote and completes', async () => {
    const { upstream } = baseFixture;
    const { transport } = makeTransport(upstream, { kind: 'status', status: 403 });
    const runtime = makeRuntime(base);
    runtime.gitLsRemote = { code: 0, stdout: `${upstream.sha}\trefs/heads/main\n`, stderr: '' };
    const result = await runIconSync(syncOptions(runtime, transport));
    expect(result.status).toBe('updated');
    expect(result.sha).toBe(upstream.sha);
    expect(runtime.spawnCalls.some((call) => call.command === 'git' && call.args[0] === 'ls-remote'))
      .toBe(true);
    expect(bunBuilds(runtime)).toBe(1);
  });

  test('a 200 commits body without a parseable sha falls back to git too', async () => {
    const { upstream } = baseFixture;
    const { transport } = makeTransport(upstream, { kind: 'bad-sha' });
    const runtime = makeRuntime(base);
    runtime.gitLsRemote = { code: 0, stdout: `${upstream.sha}\trefs/heads/main\n`, stderr: '' };
    expect((await runIconSync(syncOptions(runtime, transport))).status).toBe('updated');
  });

  test('commits 403 plus a dead git resolves through the info/refs advertisement', async () => {
    const fixture = buildUpstream({ presets: 40, agents: 30, market: 10, sha: 50 });
    fixture.upstream.extraHttp = {
      infoRefs: `${'0'.repeat(4)}${fixture.upstream.sha} refs/heads/main\0`,
    };
    const { transport } = makeTransport(fixture.upstream, { kind: 'status', status: 403 });
    const runtime = makeRuntime(base);
    runtime.gitLsRemote = { code: 1, stdout: '', stderr: 'no network' };
    const result = await runIconSync(syncOptions(runtime, transport));
    expect(result.status).toBe('updated');
    expect(result.sha).toBe(fixture.upstream.sha);
    expect(bunBuilds(runtime)).toBe(1);
  });

  test('with git and info/refs down the atom feed resolves the sha', async () => {
    const fixture = buildUpstream({ presets: 40, agents: 30, market: 10, sha: 51 });
    fixture.upstream.extraHttp = {
      atom: `<entry><id>tag:github.com,2008:Grit::Commit/${fixture.upstream.sha}</id></entry>`,
    };
    const { transport } = makeTransport(fixture.upstream, { kind: 'status', status: 403 });
    const runtime = makeRuntime(base);
    runtime.gitLsRemote = { code: 1, stdout: '', stderr: 'no network' };
    const result = await runIconSync(syncOptions(runtime, transport));
    expect(result.status).toBe('updated');
    expect(result.sha).toBe(fixture.upstream.sha);
    expect(bunBuilds(runtime)).toBe(1);
  });

  test('all four resolvers down keeps a complete committed pair (fallback)', async () => {
    const { upstream } = baseFixture;
    const { transport, calls } = makeTransport(upstream, { kind: 'throw' });
    const runtime = makeRuntime(base);
    const { transport: okTransport } = makeTransport(upstream, { kind: 'ok' });
    await runIconSync(syncOptions(runtime, okTransport));
    const sharedBefore = readGenerated(runtime, SHARED);
    runtime.gitLsRemote = { code: 1, stdout: '', stderr: 'no network' };

    const result = await runIconSync(syncOptions(runtime, transport));
    expect(result.status).toBe('fallback');
    expect(result.sha).toBe(upstream.sha);
    expect(result.built).toBe(false);
    expect(result.warnings).toEqual([`keeping committed generated pair ${upstream.sha}: upstream unavailable: Error: commits offline`]);
    expect(calls.filter((entry) => entry.url.includes('/contents/') ||
      entry.url.includes('raw.githubusercontent.com'))).toHaveLength(0);
    expect(readGenerated(runtime, SHARED)).toBe(sharedBefore);
  });

  test('all resolvers down without committed files fails loudly', async () => {
    const { upstream } = baseFixture;
    const { transport } = makeTransport(upstream, { kind: 'throw' });
    const runtime = makeRuntime(base);
    runtime.gitLsRemote = { code: 1, stdout: '', stderr: 'no network' };
    const result = await runIconSync(syncOptions(runtime, transport));
    expect(result.status).toBe('failed');
    expect(result.reason).toContain('no committed generated files');
    expect(runtime.files.has(SHARED)).toBe(false);
    expect(runtime.files.has(PANEL)).toBe(false);
  });

  test('a live lock holds: the run returns locked and writes nothing', async () => {
    const { upstream } = baseFixture;
    const { transport } = makeTransport(upstream, { kind: 'ok' });
    const runtime = makeRuntime(base, {
      [LOCK]: JSON.stringify({ pid: process.pid, token: 'other', startedAt: 1 }),
    });
    runtime.files.set(SHARED, bytesOf('old'));
    const result = await runIconSync(syncOptions(runtime, transport));
    expect(result.status).toBe('locked');
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain(`another sync/preload still holds ${LOCK}`);
    expect(readGenerated(runtime, SHARED)).toBe('old');
    expect(runtime.files.has(CACHE)).toBe(false);
  });

  test('a dead-pid lock is reclaimed; the run completes and releases its own lock', async () => {
    const { upstream } = baseFixture;
    const { transport } = makeTransport(upstream, { kind: 'ok' });
    const runtime = makeRuntime(base, {
      [LOCK]: JSON.stringify({ pid: 999_999, token: 'ghost', startedAt: 1 }),
    }, { pidAlive: () => false });
    const result = await runIconSync(syncOptions(runtime, transport));
    expect(result.status).toBe('updated');
    expect(bunBuilds(runtime)).toBe(1);
    expect(runtime.files.has(LOCK)).toBe(false);
  });

  test('an expired pid-less lock is reclaimed by mtime alone', async () => {
    const { upstream } = baseFixture;
    const { transport } = makeTransport(upstream, { kind: 'ok' });
    const runtime = makeRuntime(base, {
      [LOCK]: 'not json', // no usable pid: only age can prove abandonment
    }, { statMtimeOffsetMs: 16 * 60 * 1000 });
    const result = await runIconSync(syncOptions(runtime, transport));
    expect(result.status).toBe('updated');
    expect(runtime.files.has(LOCK)).toBe(false);
  });

  test('a slow-but-live pid is never reclaimed by its mtime', async () => {
    const { upstream } = baseFixture;
    const { transport } = makeTransport(upstream, { kind: 'ok' });
    const runtime = makeRuntime(base, {
      [LOCK]: JSON.stringify({ pid: process.pid, token: 'slow-run', startedAt: 1 }),
    }, { statMtimeOffsetMs: 3 * 60 * 60 * 1000 }); // hours old, but the pid lives
    runtime.files.set(SHARED, bytesOf('old'));
    const result = await runIconSync(syncOptions(runtime, transport));
    expect(result.status).toBe('locked');
    expect(readGenerated(runtime, SHARED)).toBe('old');
  });

  test('concurrent runs contend for one lock: the loser goes locked and the retry skips', async () => {
    const { upstream } = baseFixture;
    const { transport } = makeTransport(upstream, { kind: 'ok' });
    // Gate the winner's very first request so its lock window is definite;
    // the loser starts while that gate is closed, waits on state, not timing.
    let releaseGate: () => void = () => undefined;
    const opened = new Promise<void>((resolve) => { releaseGate = resolve; });
    let probeCalls = 0;
    const gatedTransport: Transport = {
      async get(url, headers = {}) {
        probeCalls += 1;
        if (probeCalls === 1) await opened;
        return transport.get(url, headers);
      },
    };
    const runtime = makeRuntime(base);
    const winner = runIconSync(syncOptions(runtime, gatedTransport));
    while (!runtime.files.has(LOCK)) {
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    releaseGate();

    const loser = await runIconSync(syncOptions(runtime, transport, { lockWaitMs: 0 }));
    expect(loser.status).toBe('locked');
    expect(loser.warnings).toHaveLength(1);
    expect(loser.warnings[0]).toContain(`another sync/preload still holds ${LOCK}`);
    // The loser wrote nothing: the winner's generation is still in flight.
    expect(runtime.files.has(SHARED)).toBe(false);

    const result = await winner;
    expect(result.status).toBe('updated');
    expect(result.built).toBe(true);

    // The retry now finds the complete pair at the same upstream sha and skips.
    const retry = await runIconSync(syncOptions(runtime, transport));
    expect(retry.status).toBe('skipped');
    // Exactly one generation and one build across the entire sequence.
    expect(bunBuilds(runtime)).toBe(1);
  });
});

/* ------------------------------------------------------- generation end-to-end */

describe('sync engine: generation', () => {
  test('full upstream builds once; output stable, sorted, timestamp-free; byte-identical reruns', async () => {
    const { upstream, meta } = baseFixture;
    const expected = computeExpected(meta);
    const { transport, calls } = makeTransport(upstream, { kind: 'ok' });

    const runtime = makeRuntime(base);
    const firstRun = await runIconSync(syncOptions(runtime, transport));
    expect(firstRun.status).toBe('updated');
    expect(firstRun.built).toBe(true);
    expect(firstRun.sha).toBe(upstream.sha);
    expect(firstRun.counts?.presets).toBe(meta.pairs.presets.length);
    expect(firstRun.counts?.agents).toBe(meta.pairs.agents.length);
    expect(firstRun.counts?.marketProviders).toBe(
      new Set(meta.pairs.market.map((pair) => pair.id)).size,
    );
    expect(firstRun.counts?.downloadedIcons).toBe(expected.downloaded);
    expect(firstRun.counts?.providerIcons).toBe(expected.mappings);
    expect(firstRun.warnings).toEqual([]);
    expect(bunBuilds(runtime)).toBe(1);

    const sharedText = readGenerated(runtime, SHARED);
    const panelText = readGenerated(runtime, PANEL);

    expect(sharedText.startsWith('/**\n * Generated by tools/icons/sync.ts from yetone/magpie main.'))
      .toBe(true);
    expect(sharedText).toContain(`Upstream: yetone/magpie@${upstream.sha}`);
    expect(sharedText).toContain(`export const SOURCE_SHA = "${upstream.sha}"`);
    for (const text of [sharedText, panelText]) {
      expect(text).not.toMatch(/\d{4}-\d{2}-\d{2}/);
      expect(text).not.toContain('Date');
    }

    const entries = sharedEntries(sharedText);
    const keys = entries.map(([id]) => id);
    expect(keys).toEqual([...keys].sort((left, right) => left.localeCompare(right)));
    const byKey = new Map(entries);
    expect(byKey.get('preset-0')).toBe('icon-0');
    expect(byKey.get('preset-39')).toBe('icon-39');
    expect(byKey.get('agent-5')).toBe('agent-5');
    expect(byKey.get('claude')).toBe('claude-color');
    expect(byKey.get('codex')).toBe('codex-color');
    expect(byKey.get('gmail')).toBe('mail');
    expect(byKey.get('market-provider-3')).toBe('market-mark');
    expect(byKey.size).toBe(expected.mappings);

    // png asset becomes a data URL; svg stays inline text; color flags follow rules.
    expect(panelText).toContain('export type GeneratedLogo =');
    expect(panelText).toContain('data:image/png;base64,');
    expect(panelText).toContain(Buffer.from(pngBytes()).toString('base64'));
    expect(panelText).toContain(`color: false, svg: ${JSON.stringify(svgBody('icon-0'))}`);
    expect(panelText).toContain(`color: true, svg: ${JSON.stringify(svgBody('claude'))}`);
    expect(panelText).toContain('color: true, dataUrl:');
    expect(panelText).toContain('"magpie.png"');

    // magpie has no svg: candidates tried svg then png, in that order.
    const magpieCalls = calls.filter((entry) => entry.url.includes('icons/magpie.'));
    expect(magpieCalls.map((entry) => (entry.url.endsWith('magpie.svg') ? 'svg' : 'png')))
      .toEqual(['svg', 'png']);

    // Same upstream on a fresh runtime yields byte-identical files.
    const second = makeRuntime(base);
    const secondOptions = syncOptions(second, transport);
    secondOptions.sharedPath = SHARED;
    secondOptions.panelPath = PANEL;
    await runIconSync(secondOptions);
    expect(readGenerated(second, SHARED)).toBe(sharedText);
    expect(readGenerated(second, PANEL)).toBe(panelText);

    // Same runtime again: the skip-check precedes the content comparison, so
    // only a forced run can reach the "unchanged" branch.
    runtime.gitLsRemote = { code: 0, stdout: `${upstream.sha}\trefs/heads/main\n`, stderr: '' };
    const secondRun = await runIconSync(syncOptions(runtime, transport, { force: true }));
    expect(secondRun.status).toBe('unchanged');
    expect(secondRun.built).toBe(false);
    expect(bunBuilds(runtime)).toBe(1);
  });

  test('changed upstream triggers exactly one more build with the new sha', async () => {
    const { transport: transport1 } = makeTransport(baseFixture.upstream, { kind: 'ok' });
    const runtime = makeRuntime(base);
    await runIconSync(syncOptions(runtime, transport1));
    expect(bunBuilds(runtime)).toBe(1);

    const second = buildUpstream({ presets: 40, agents: 30, market: 10, sha: 2 });
    second.upstream.files['internal/provider/presets.go'] =
      second.upstream.files['internal/provider/presets.go']!.replace(
        'Icon: "icon-0"', 'Icon: "icon-0-renamed"');
    delete second.upstream.icons['icon-0.svg'];
    second.upstream.icons['icon-0-renamed.svg'] = svgBytes('renamed');
    const { transport: transport2 } = makeTransport(second.upstream, { kind: 'ok' });

    const rebuilt = await runIconSync(syncOptions(runtime, transport2));
    expect(rebuilt.status).toBe('updated');
    expect(rebuilt.sha).toBe(testSha(2));
    expect(bunBuilds(runtime)).toBe(2);
    expect(readGenerated(runtime, SHARED)).toContain(`SOURCE_SHA = "${testSha(2)}"`);
    expect(readGenerated(runtime, SHARED)).toContain('"preset-0": "icon-0-renamed"');
  });

  test('sync resolves helper-struct agents and cross-package gateway constants via contents and archive', async () => {
    const fixture = buildUpstream({ presets: 40, agents: 30, market: 10, sha: 77 });
    fixture.upstream.files['internal/gateway/science.go'] =
      'package gateway\n\nconst ScienceID = "claude-science"\n';
    fixture.upstream.files['internal/agent/alma.go'] = [
      'package agent',
      'var almaHere = &almaSide{id: "alma"}',
      'func almaAgent(s *almaSide) *Agent { return &Agent{ID: s.id, Icon: "alma"} }',
    ].join('\n');
    fixture.upstream.files['internal/agent/claudescience.go'] = [
      'package agent',
      'const ScienceID = gateway.ScienceID',
      'func scienceHere() *scienceHost { return &scienceHost{id: ScienceID} }',
      'func scienceAgent(h *scienceHost) *Agent { return &Agent{ID: h.id, Icon: "claude-color"} }',
    ].join('\n');
    fixture.upstream.files['internal/agent/vscode.go'] = [
      'package agent',
      'var (',
      '\tvscodeStable = vscodeKind{id: "vscode"}',
      '\tvscodeInsiders = vscodeKind{id: "vscode-insiders"}',
      '\tvscodiumKind = vscodeKind{id: "vscodium"}',
      ')',
      'func vscodeOf(k vscodeKind) *Agent { return &Agent{ID: k.id, Icon: "vscode"} }',
    ].join('\n');
    fixture.upstream.files['internal/gateway/science_test.go'] =
      'package gateway\n\nconst TestOnlyID = "test-only"\n';
    fixture.upstream.orders['internal/agent']!.push(
      { type: 'file', name: 'alma.go', path: 'internal/agent/alma.go' },
      { type: 'file', name: 'claudescience.go', path: 'internal/agent/claudescience.go' },
      { type: 'file', name: 'vscode.go', path: 'internal/agent/vscode.go' },
    );
    fixture.upstream.icons['alma.svg'] = svgBytes('alma');
    fixture.upstream.icons['vscode.svg'] = svgBytes('vscode');

    // Verify bundleFromArchive picks up internal/gateway/*.go (excluding *_test.go).
    const bundle = bundleFromArchive(makeArchive(fixture.upstream));
    expect(bundle.gatewayFiles).toEqual(['internal/gateway/science.go']);

    // Verify full sync resolves all five helper-struct/cross-package agents.
    const { transport } = makeTransport(fixture.upstream, { kind: 'ok' });
    const runtime = makeRuntime(base);
    const result = await runIconSync(syncOptions(runtime, transport));
    expect(result.status).toBe('updated');
    const byKey = new Map(sharedEntries(readGenerated(runtime, SHARED)));
    expect(byKey.get('alma')).toBe('alma');
    expect(byKey.get('claude-science')).toBe('claude-color');
    expect(byKey.get('vscode')).toBe('vscode');
    expect(byKey.get('vscode-insiders')).toBe('vscode');
    expect(byKey.get('vscodium')).toBe('vscode');
    expect(readGenerated(runtime, PANEL)).toContain(JSON.stringify(svgBody('vscode')));
  });
});

/* ------------------------------------------------------------ force behavior */

describe('sync engine: force does not touch the commits API', () => {
  test('force with identical upstream lands on unchanged without another build', async () => {
    const { upstream } = baseFixture;
    const { transport, calls } = makeTransport(upstream, { kind: 'ok' });
    const runtime = makeRuntime(base);
    await runIconSync(syncOptions(runtime, transport));
    expect(bunBuilds(runtime)).toBe(1);

    runtime.gitLsRemote = { code: 0, stdout: `${upstream.sha}\trefs/heads/main\n`, stderr: '' };
    const forced = await runIconSync(syncOptions(runtime, transport, { force: true }));
    expect(forced.status).toBe('unchanged');
    expect(forced.built).toBe(false);
    expect(forced.sha).toBe(upstream.sha);
    expect(bunBuilds(runtime)).toBe(1);
    expect(calls.filter((entry) => entry.url.includes('/commits/'))).toHaveLength(1); // only the first, non-forced run
  });

  test('force resolves via git and regenerates even when the sha was already generated', async () => {
    const { transport: transport1 } = makeTransport(baseFixture.upstream, { kind: 'ok' });
    const runtime = makeRuntime(base);
    await runIconSync(syncOptions(runtime, transport1));
    expect(runtime.files.has(SHARED)).toBe(true);

    const second = buildUpstream({ presets: 40, agents: 30, market: 10, sha: 3 });
    const { transport: transport2, calls } = makeTransport(second.upstream, { kind: 'ok' });
    runtime.gitLsRemote = { code: 0, stdout: `${second.upstream.sha}\trefs/heads/main\n`, stderr: '' };
    const result = await runIconSync(syncOptions(runtime, transport2, { force: true }));
    expect(result.status).toBe('updated');
    expect(result.sha).toBe(second.upstream.sha);
    expect(bunBuilds(runtime)).toBe(2);
    expect(calls.filter((entry) => entry.url.includes('/commits/'))).toHaveLength(0);
  });

  test('force with every resolver down keeps the complete committed pair', async () => {
    const { upstream } = baseFixture;
    const runtime = makeRuntime(base);
    const { transport: okTransport } = makeTransport(upstream, { kind: 'ok' });
    await runIconSync(syncOptions(runtime, okTransport));

    const { transport, calls } = makeTransport(upstream, { kind: 'throw' });
    runtime.gitLsRemote = { code: 1, stdout: '', stderr: 'no network' };
    const result = await runIconSync(syncOptions(runtime, transport, { force: true }));
    expect(result.status).toBe('fallback');
    expect(result.sha).toBe(upstream.sha);
    // Force never calls the commits API; the atom URL merely contains a
    // '/commits/' substring, so filter on the api.github.com host too.
    expect(calls.filter((entry) =>
      entry.url.includes('api.github.com') && entry.url.includes('/commits/'))).toHaveLength(0);
  });
});

/* -------------------------------------------- strict self-checks and floors */

describe('sync engine: strict self-check floors', () => {
  const failingFixture = (
    overrides: Partial<UpstreamOpts>,
  ): { upstream: Upstream; meta: FixtureMeta; transport: Transport; runtime: MemoryRuntime } => {
    const fixture = buildUpstream({
      presets: 40, agents: 30, market: 10, sha: 9, iconMode: 'shared', ...overrides,
    });
    const { transport } = makeTransport(fixture.upstream, { kind: 'ok' });
    return { ...fixture, transport, runtime: makeRuntime(base) };
  };

  test('presets 39 fails at its floor and writes nothing', async () => {
    const { transport, runtime } = failingFixture({ presets: 39 });
    const result = await runIconSync(syncOptions(runtime, transport));
    expect(result.status).toBe('failed');
    expect(result.reason).toBe('sync failed: self-check: presets 39 < 40');
    expect(runtime.files.has(SHARED)).toBe(false);
    expect(runtime.files.has(PANEL)).toBe(false);
  });

  test('agents 29 fails at its floor', async () => {
    const { transport, runtime } = failingFixture({ agents: 29 });
    const result = await runIconSync(syncOptions(runtime, transport));
    expect(result.reason).toBe('sync failed: self-check: agents 29 < 30');
  });

  test('market providers with icons 9 fails at its floor', async () => {
    const { transport, runtime } = failingFixture({ market: 9 });
    const result = await runIconSync(syncOptions(runtime, transport));
    expect(result.reason).toBe('sync failed: self-check: market providers with icons 9 < 10');
  });

  test('downloaded icons below 40 fails with the compact shared-icon fixture', async () => {
    const { meta, transport, runtime } = failingFixture({});
    const result = await runIconSync(syncOptions(runtime, transport));
    expect(result.reason).toBe(
      `sync failed: self-check: downloaded icons ${computeExpected(meta).downloaded} < 40`,
    );
    expect(bunBuilds(runtime)).toBe(0);
  });

  test('the magpie asset is required: its double 404 fails the whole run', async () => {
    const fixture = buildUpstream({ presets: 40, agents: 30, market: 10, sha: 14, missing: ['magpie'] });
    const { transport } = makeTransport(fixture.upstream, { kind: 'ok' });
    const runtime = makeRuntime(base);
    const result = await runIconSync(syncOptions(runtime, transport));
    expect(result.status).toBe('failed');
    expect(result.reason).toBe('sync failed: self-check: required icon missing: magpie');
    expect(runtime.files.has(SHARED)).toBe(false);
    expect(runtime.files.has(PANEL)).toBe(false);
  });

  test('a double-404 regular icon drops its mapping with one aggregated warning', async () => {
    const fixture = buildUpstream({ presets: 40, agents: 30, market: 10, sha: 4, missing: ['icon-5'] });
    const { transport } = makeTransport(fixture.upstream, { kind: 'ok' });
    const runtime = makeRuntime(base);
    const collected: string[] = [];
    const ok = await runIconSync(syncOptions(runtime, transport, {
      // The publish path emits every collected warning at most once.
      noBuild: false,
      ...{ onWarning: (message) => { collected.push(message); } } as Partial<SyncOptions>,
    }));
    expect(ok.status).toBe('updated');
    expect(ok.warnings).toEqual([
      'missing upstream icons (their provider mappings were dropped): icon-5',
    ]);
    expect(collected).toHaveLength(1);
    expect(collected[0]).toContain('missing upstream icons');
    const availableAfterDrop = fixture.meta.requiredNames.filter((name) => name !== 'icon-5').length;
    expect(ok.counts?.downloadedIcons).toBe(availableAfterDrop);
    expect(ok.counts?.providerIcons).toBe(computeExpected(fixture.meta).mappings);
    const byKey = new Map(sharedEntries(readGenerated(runtime, SHARED)));
    expect(byKey.has('preset-5')).toBe(false);
    expect(byKey.has('preset-6')).toBe(true);
  });

  test('a failed run persists the seen sha but never a generatedSha or manifest paths', async () => {
    const { upstream, transport, runtime } = failingFixture({ sha: 11 });
    await runIconSync(syncOptions(runtime, transport));
    const cacheText = readGenerated(runtime, CACHE);
    expect(JSON.parse(cacheText).sha).toBe(upstream.sha);
    expect(cacheText.includes('generatedSha')).toBe(false);
    // The manifest of generated paths is only written by a successful run.
    expect(cacheText.includes('generatedFiles')).toBe(false);
    expect(JSON.parse(cacheText).generatedFiles).toBeUndefined();
  });

  test('after a failed generation the same sha is retried, not skipped', async () => {
    const { transport, runtime } = failingFixture({ sha: 12 });
    await runIconSync(syncOptions(runtime, transport));
    const again = await runIconSync(syncOptions(runtime, transport));
    expect(again.status).toBe('failed');
    expect(again.reason).toContain('self-check: downloaded icons');
    expect(bunBuilds(runtime)).toBe(0);
    expect(runtime.files.has(SHARED)).toBe(false);
  });

  test('a failing new sha over committed files leaves the previous generation', async () => {
    const committed = buildUpstream({ presets: 40, agents: 30, market: 10, sha: 20 });
    const { transport: okTransport } = makeTransport(committed.upstream, { kind: 'ok' });
    const runtime = makeRuntime(base);
    await runIconSync(syncOptions(runtime, okTransport));
    expect(runtime.files.has(SHARED)).toBe(true);
    const before = readGenerated(runtime, SHARED);

    const failing = buildUpstream({ presets: 39, agents: 30, market: 10, sha: 21, iconMode: 'shared' });
    const { transport: badTransport } = makeTransport(failing.upstream, { kind: 'ok' });
    const result = await runIconSync(syncOptions(runtime, badTransport));
    expect(result.status).toBe('failed');
    expect(readGenerated(runtime, SHARED)).toBe(before);
  });
});

/* ------------------------------------------- upstream read/download failures */

describe('sync engine: upstream read failures keep files intact', () => {
  test('a dead directory listing leaves no agent sources and fails the floor', async () => {
    const fixture = buildUpstream({
      presets: 40, agents: 30, market: 10, sha: 5, omitDirs: ['internal/agent'],
    });
    const { transport } = makeTransport(fixture.upstream, { kind: 'ok' });
    const runtime = makeRuntime(base);
    const result = await runIconSync(syncOptions(runtime, transport));
    expect(result.status).toBe('failed');
    // The listing contract makes every agent source vanish, so the agent floor
    // fires first; nothing is published.
    expect(result.reason).toBe('sync failed: self-check: agents 0 < 30');
    expect(runtime.files.has(SHARED)).toBe(false);
    expect(runtime.files.has(PANEL)).toBe(false);
  });

  test('a required raw file 404 fails the run after the codeload probe', async () => {
    const fixture = buildUpstream({
      presets: 40, agents: 30, market: 10, sha: 6,
      omitRaw: ['internal/plugin/market.json'],
    });
    const { transport } = makeTransport(fixture.upstream, { kind: 'ok' });
    const runtime = makeRuntime(base, { [SHARED]: 'old-shared', [PANEL]: 'old-panel' });
    const result = await runIconSync(syncOptions(runtime, transport));
    expect(result.status).toBe('failed');
    expect(result.reason).toContain('codeload');
    expect(result.reason).toContain('no committed generated files with a matching source sha');
    expect(readGenerated(runtime, SHARED)).toBe('old-shared');
    expect(readGenerated(runtime, PANEL)).toBe('old-panel');
  });

  test('a non-404 error while downloading an icon fails before any publish', async () => {
    const fixture = buildUpstream({ presets: 40, agents: 30, market: 10, sha: 7 });
    fixture.upstream.icons['icon-0.svg'] = 503;
    const { transport } = makeTransport(fixture.upstream, { kind: 'ok' });
    const runtime = makeRuntime(base, { [SHARED]: 'old-shared', [PANEL]: 'old-panel' });
    const result = await runIconSync(syncOptions(runtime, transport));
    expect(result.status).toBe('failed');
    expect(result.reason).toBe('sync failed: icon icon-0.svg returned 503; no committed generated files with a matching source sha');
    expect(readGenerated(runtime, SHARED)).toBe('old-shared');
    expect(readGenerated(runtime, PANEL)).toBe('old-panel');
  });

  test('a status-0 icon response is treated as a non-404 failure', async () => {
    const fixture = buildUpstream({ presets: 40, agents: 30, market: 10, sha: 8 });
    fixture.upstream.icons['icon-3.svg'] = 0;
    const { transport } = makeTransport(fixture.upstream, { kind: 'ok' });
    const runtime = makeRuntime(base);
    const result = await runIconSync(syncOptions(runtime, transport));
    expect(result.status).toBe('failed');
    expect(result.reason).toBe('sync failed: icon icon-3.svg returned 0; no committed generated files with a matching source sha');
    expect(runtime.files.has(SHARED)).toBe(false);
    expect(runtime.files.has(CACHE)).toBe(true);
  });

  test('an HTML body served for an icon is rejected', async () => {
    const fixture = buildUpstream({ presets: 40, agents: 30, market: 10, sha: 17 });
    fixture.upstream.icons['icon-1.svg'] = 'html';
    const { transport } = makeTransport(fixture.upstream, { kind: 'ok' });
    const runtime = makeRuntime(base);
    const result = await runIconSync(syncOptions(runtime, transport));
    expect(result.status).toBe('failed');
    expect(result.reason).toContain('invalid SVG body');
    expect(runtime.files.has(SHARED)).toBe(false);
  });

  test('a body without the PNG signature is rejected', async () => {
    const fixture = buildUpstream({ presets: 40, agents: 30, market: 10, sha: 18 });
    fixture.upstream.icons['icon-1.svg'] = 'missing';
    fixture.upstream.icons['icon-1.png'] = 'badpng';
    const { transport } = makeTransport(fixture.upstream, { kind: 'ok' });
    const runtime = makeRuntime(base);
    const result = await runIconSync(syncOptions(runtime, transport));
    expect(result.status).toBe('failed');
    expect(result.reason).toContain('invalid PNG body');
    expect(runtime.files.has(SHARED)).toBe(false);
  });
});

/* ------------------------------------------------- codeload snapshot fallback */

describe('sync engine: codeload snapshot fallback', () => {
  test('with commits, git, info/refs and atom all down, the tar.gz snapshot generates', async () => {
    const { upstream, meta } = baseFixture;
    const expected = computeExpected(meta);
    const fixture = buildUpstream({ presets: 40, agents: 30, market: 10, sha: upstream.sha });
    fixture.upstream.extraHttp = { archive: makeArchive(fixture.upstream) };
    const { transport, calls } = makeTransport(fixture.upstream, { kind: 'status', status: 403 });
    const runtime = makeRuntime(base);
    runtime.gitLsRemote = { code: 1, stdout: '', stderr: 'no network' };
    const result = await runIconSync(syncOptions(runtime, transport));
    expect(result.status).toBe('updated');
    expect(result.sha).toBe(upstream.sha);
    expect(result.counts?.presets).toBe(meta.pairs.presets.length);
    expect(result.counts?.downloadedIcons).toBe(expected.downloaded);
    expect(calls.filter((entry) => entry.url.includes('/contents/'))).toHaveLength(0);
    expect(calls.some((entry) => entry.url.includes('codeload.github.com'))).toBe(true);
    expect(bunBuilds(runtime)).toBe(1);
  });

  test('a 1000-entry contents listing is treated as truncated and falls back to codeload', async () => {
    const fixture = buildUpstream({ presets: 40, agents: 30, market: 10, sha: 29 });
    fixture.upstream.orders['internal/provider'] = Array.from({ length: 1000 }, (_, index) => ({
      type: 'file',
      name: `filler_${index}.go`,
      path: `internal/provider/filler_${index}.go`,
    }));
    fixture.upstream.extraHttp = { archive: makeArchive(fixture.upstream) };
    const { transport, calls } = makeTransport(fixture.upstream, { kind: 'ok' });
    const runtime = makeRuntime(base);
    const result = await runIconSync(syncOptions(runtime, transport));
    expect(result.status).toBe('updated');
    expect(result.counts?.presets).toBe(fixture.meta.pairs.presets.length);
    expect(calls.some((entry) => entry.url.includes('/contents/'))).toBe(true);
    expect(calls.some((entry) => entry.url.includes('codeload.github.com'))).toBe(true);
  });

  test('the archive root name supplies the snapshot sha and relative paths', () => {
    const fixture = buildUpstream({ presets: 40, agents: 30, market: 10, sha: 19 });
    // The snapshot sha comes from the archive root, not from the transport's
    // commit route: the resolver takes whatever the snapshot reports.
    const bundle = bundleFromArchive(makeArchive(fixture.upstream));
    expect(bundle.sha).toBe(fixture.upstream.sha);
    expect(bundle.texts.get('internal/provider/presets.go')).toBe(
      fixture.upstream.files['internal/provider/presets.go'],
    );
    expect(bundle.texts.get('internal/plugin/market.json')).toBe(
      fixture.upstream.files['internal/plugin/market.json'],
    );
    expect(bundle.agentFiles).toEqual(['internal/agent/agents.go']);
    expect(bundle.providerFiles).toEqual([
      'internal/provider/cards_kept.go',
      'internal/provider/google.go',
      'internal/provider/ids.go',
      'internal/provider/other.go',
      'internal/provider/presets.go',
    ]);
    // Test sources are excluded from the snapshot bundle.
    expect(bundle.agentFiles.some((path) => path.endsWith('_test.go'))).toBe(false);
  });

  test('a non-gzip codeload body and an empty archive are rejected', () => {
    expect(() => bundleFromArchive(bytesOf('<html>not gzip</html>')))
      .toThrow('codeload archive is not gzip');
    const archive = new Uint8Array(gzipSync(new Uint8Array(1024).fill(0)));
    expect(() => bundleFromArchive(archive))
      .toThrow('codeload archive is empty');
  });

  test('malformed tar octal sizes and truncated entry bounds are rejected immediately', () => {
    const makeHeader = (name: string, sizeField: string, type = '0'): Uint8Array => {
      const header = new Uint8Array(512);
      header.set(bytesOf(name), 0);
      header.set(bytesOf(sizeField), 124);
      header[156] = type.charCodeAt(0);
      return header;
    };

    // Negative octal size (-1000 = -512 bytes) would previously loop forever and OOM.
    const negativeSizeTar = makeHeader(
      'magpie-0000000000000000000000000000000000000000/test.txt',
      '-1000\0',
    );
    expect(() => bundleFromArchive(new Uint8Array(gzipSync(negativeSizeTar))))
      .toThrow('invalid octal');

    // Non-octal digits and signed values must be rejected.
    for (const badSize of ['1289\0', '+10\0', 'abc\0']) {
      const badOctalTar = makeHeader(
        'magpie-0000000000000000000000000000000000000000/test.txt',
        badSize,
      );
      expect(() => bundleFromArchive(new Uint8Array(gzipSync(badOctalTar))))
        .toThrow('invalid octal');
    }

    // Entry size exceeding the remaining archive buffer must throw instead of silently slicing.
    const truncatedTar = makeHeader(
      'magpie-0000000000000000000000000000000000000000/test.txt',
      '100\0',
    );
    expect(() => bundleFromArchive(new Uint8Array(gzipSync(truncatedTar))))
      .toThrow('exceeds archive bounds');

    // Empty/blank size fields (e.g. directory headers) continue to parse as 0 and advance by 512.
    const dirHeader = makeHeader(
      'magpie-0000000000000000000000000000000000000000/',
      '   \0',
      '5',
    );
    const fileHeader = makeHeader(
      'magpie-0000000000000000000000000000000000000000/internal/agent/empty.go',
      '\0',
      '0',
    );
    const validZeroSizeTar = new Uint8Array(1024);
    validZeroSizeTar.set(dirHeader, 0);
    validZeroSizeTar.set(fileHeader, 512);
    const bundle = bundleFromArchive(new Uint8Array(gzipSync(validZeroSizeTar)));
    expect(bundle.agentFiles).toEqual(['internal/agent/empty.go']);
    expect(bundle.texts.get('internal/agent/empty.go')).toBe('');
  });

  test('bundleFromArchive rejects gzip bombs exceeding uncompressed limit and enforces tar entry limits', () => {
    // 64 MiB zero-filled payload compresses to ~65 KiB but exceeds the 32 MiB gunzip limit.
    const raw = new Uint8Array(64 * 1024 * 1024);
    const compressed = new Uint8Array(gzipSync(raw));
    expect(() => bundleFromArchive(compressed))
      .toThrow(`codeload archive exceeds uncompressed limit of ${MAX_ARCHIVE_UNCOMPRESSED_BYTES} bytes`);

    // Custom uncompressed limit is respected and distinct from corrupt gzip.
    const fixture = buildUpstream({ presets: 40, agents: 30, market: 10, sha: 19 });
    const validArchive = makeArchive(fixture.upstream);
    expect(() => bundleFromArchive(validArchive, 512))
      .toThrow('codeload archive exceeds uncompressed limit of 512 bytes');

    const makeHeader = (name: string, size: number, type = '0'): Uint8Array => {
      const header = new Uint8Array(512);
      header.set(bytesOf(name), 0);
      header.set(bytesOf(`${size.toString(8)}\0`), 124);
      header[156] = type.charCodeAt(0);
      return header;
    };

    // Exceeding MAX_TAR_ENTRIES is rejected.
    const tooManyEntries = new Uint8Array((MAX_TAR_ENTRIES + 1) * 512);
    const baseHeader = makeHeader('magpie-0000000000000000000000000000000000000000/f', 0);
    for (let i = 0; i <= MAX_TAR_ENTRIES; i += 1) {
      tooManyEntries.set(baseHeader, i * 512);
    }
    expect(() => bundleFromArchive(new Uint8Array(gzipSync(tooManyEntries))))
      .toThrow(`tar archive exceeds entry limit of ${MAX_TAR_ENTRIES}`);

    // A single tar entry exceeding MAX_TAR_ENTRY_BYTES is rejected.
    const oversizedEntrySize = MAX_TAR_ENTRY_BYTES + 1;
    const oversizedTar = new Uint8Array(512 + Math.ceil(oversizedEntrySize / 512) * 512);
    oversizedTar.set(
      makeHeader('magpie-0000000000000000000000000000000000000000/internal/agent/huge.go', oversizedEntrySize),
      0,
    );
    expect(() => bundleFromArchive(new Uint8Array(gzipSync(oversizedTar))))
      .toThrow(`exceeds entry limit of ${MAX_TAR_ENTRY_BYTES} bytes`);
  });

  test('createFetchTransport enforces response byte limits for Content-Length, chunked streams, and null bodies', async () => {
    const url = 'https://codeload.github.com/yetone/magpie/tar.gz/refs/heads/main';
    const asFetch = (
      fn: (input: string | URL | Request, init?: RequestInit) => Promise<Response>,
    ): typeof fetch => fn as unknown as typeof fetch;

    // Oversized response (32 MiB > default 16 MiB limit) is rejected with a size-limit error, not timeout.
    let abortedOversized = false;
    const oversizedFetch = asFetch(async (_input, init) => {
      init?.signal?.addEventListener('abort', () => {
        abortedOversized = true;
      });
      return new Response(new Uint8Array(32 * 1024 * 1024), { status: 200 });
    });
    await expect(createFetchTransport(oversizedFetch, 5_000).get(url)).rejects.toThrow(
      `response exceeds limit of ${DEFAULT_FETCH_MAX_BYTES} bytes`,
    );
    expect(abortedOversized).toBe(true);

    // Content-Length header exceeding maxBytes fails early without reading the body.
    let bodyRead = false;
    let bodyCancelled = false;
    let abortedHeader = false;
    const headerRejectFetch = asFetch(async (_input, init) => {
      init?.signal?.addEventListener('abort', () => {
        abortedHeader = true;
      });
      const stream = new ReadableStream<Uint8Array>(
        {
          pull() {
            bodyRead = true;
          },
          cancel() {
            bodyCancelled = true;
          },
        },
        { highWaterMark: 0 },
      );
      return new Response(stream, {
        status: 200,
        headers: { 'Content-Length': '2048' },
      });
    });
    await expect(createFetchTransport(headerRejectFetch, 5_000, 1024).get(url)).rejects.toThrow(
      'response exceeds limit of 1024 bytes (Content-Length: 2048)',
    );
    expect(bodyRead).toBe(false);
    expect(bodyCancelled).toBe(true);
    expect(abortedHeader).toBe(true);

    // Chunked stream (no Content-Length) exceeding maxBytes across chunks aborts and rejects.
    let abortedChunked = false;
    const chunkedOversizedFetch = asFetch(async (_input, init) => {
      init?.signal?.addEventListener('abort', () => {
        abortedChunked = true;
      });
      let sent = 0;
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent >= 5) {
            controller.close();
            return;
          }
          sent += 1;
          controller.enqueue(new Uint8Array(400));
        },
      });
      return new Response(stream, { status: 200 });
    });
    await expect(createFetchTransport(chunkedOversizedFetch, 5_000, 1024).get(url)).rejects.toThrow(
      'response exceeds limit of 1024 bytes',
    );
    expect(abortedChunked).toBe(true);

    // Chunked stream within maxBytes concatenates all chunks cleanly.
    const chunkedOkFetch = asFetch(async () => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytesOf('hello '));
          controller.enqueue(bytesOf('world'));
          controller.close();
        },
      });
      return new Response(stream, { status: 200, headers: { 'X-Test': 'ok' } });
    });
    const okRes = await createFetchTransport(chunkedOkFetch, 5_000, 11).get(url);
    expect(okRes.status).toBe(200);
    expect(okRes.headers['x-test']).toBe('ok');
    expect(textOf(okRes.body)).toBe('hello world');

    // Null response body (e.g. 304 Not Modified) returns an empty Uint8Array.
    const notModifiedFetch = asFetch(async () =>
      new Response(null, { status: 304, headers: { ETag: '"abc"' } }));
    const emptyRes = await createFetchTransport(notModifiedFetch, 5_000, 1024).get(url);
    expect(emptyRes.status).toBe(304);
    expect(emptyRes.headers.etag).toBe('"abc"');
    expect(emptyRes.body).toEqual(new Uint8Array(0));
  });

  test('createFetchTransport.getStream enforces per-request compressed limits and allows archives above 16 MiB', async () => {
    const url = 'https://codeload.github.com/yetone/magpie/tar.gz/refs/heads/main';
    const asFetch = (
      fn: (input: string | URL | Request, init?: RequestInit) => Promise<Response>,
    ): typeof fetch => fn as unknown as typeof fetch;

    // Default get() still rejects > 16 MiB, while getStream({ maxBytes: MAX_ARCHIVE_COMPRESSED_BYTES }) streams > 16 MiB.
    const eighteenMiB = 18 * 1024 * 1024;
    const chunkSize = 1024 * 1024;
    const largeFetch = asFetch(async () => {
      let remaining = eighteenMiB;
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (remaining <= 0) {
            controller.close();
            return;
          }
          const size = Math.min(chunkSize, remaining);
          remaining -= size;
          controller.enqueue(new Uint8Array(size));
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'Content-Length': String(eighteenMiB) },
      });
    });
    const transport = createFetchTransport(largeFetch, 5_000);
    await expect(transport.get(url)).rejects.toThrow(
      `response exceeds limit of ${DEFAULT_FETCH_MAX_BYTES} bytes (Content-Length: ${eighteenMiB})`,
    );
    const streamRes = await transport.getStream!(url, undefined, {
      maxBytes: MAX_ARCHIVE_COMPRESSED_BYTES,
    });
    expect(streamRes.status).toBe(200);
    let streamedBytes = 0;
    const reader = streamRes.body.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      streamedBytes += value.byteLength;
    }
    expect(streamedBytes).toBe(eighteenMiB);

    // Per-request compressed stream limit aborts mid-stream when chunked bytes exceed options.maxBytes.
    let aborted = false;
    const oversizedChunkedFetch = asFetch(async (_input, init) => {
      init?.signal?.addEventListener('abort', () => {
        aborted = true;
      });
      let sent = 0;
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent >= 5) {
            controller.close();
            return;
          }
          sent += 1;
          controller.enqueue(new Uint8Array(500));
        },
      });
      return new Response(stream, { status: 200 });
    });
    const limitedRes = await createFetchTransport(oversizedChunkedFetch, 5_000).getStream!(
      url,
      undefined,
      { maxBytes: 1200 },
    );
    const limitedReader = limitedRes.body.getReader();
    const readAll = async (): Promise<void> => {
      while (true) {
        const { done } = await limitedReader.read();
        if (done) break;
      }
    };
    await expect(readAll()).rejects.toThrow('response exceeds limit of 1200 bytes');
    expect(aborted).toBe(true);
  });

  test('createTarStreamParser and bundleFromArchiveStream handle split chunks, ustar prefix, GNU longname, PAX headers, and skipped entries', async () => {
    const sha = testSha(65);
    const root = `magpie-${sha}`;

    const makeRawTarBlock = (
      name: string,
      data: Uint8Array,
      type: string,
      prefix = '',
    ): Uint8Array[] => {
      const header = new Uint8Array(512);
      const put = (offset: number, text: string, maxLen: number): void => {
        header.set(encoder.encode(text).subarray(0, maxLen), offset);
      };
      put(0, name, 100);
      put(100, '0000644\0', 8);
      put(108, '0000000\0', 8);
      put(116, '0000000\0', 8);
      put(124, `${data.length.toString(8).padStart(11, '0')}\0`, 12);
      put(136, '00000000000\0', 12);
      header.fill(0x20, 148, 156);
      header[156] = type.charCodeAt(0);
      put(257, 'ustar', 6);
      if (prefix) put(345, prefix, 155);
      let sum = 0;
      for (const byte of header) sum += byte;
      put(148, `${sum.toString(8).padStart(6, '0')}\0 `, 8);
      const content =
        data.length === 0 ? new Uint8Array(0) : new Uint8Array(Math.ceil(data.length / 512) * 512);
      if (data.length > 0) content.set(data);
      return content.length > 0 ? [header, content] : [header];
    };

    const makePaxKV = (key: string, value: string): Uint8Array => {
      let digits = 2;
      for (;;) {
        const length = digits + 1 + key.length + 1 + value.length + 1;
        if (String(length).length === digits) {
          return bytesOf(`${length} ${key}=${value}\n`);
        }
        digits += 1;
      }
    };

    const blocks: Uint8Array[] = [];
    // PAX global header with commit sha (for branch-style archive test too).
    blocks.push(...makeRawTarBlock('pax_global_header', makePaxKV('comment', sha), 'g'));
    // Long directory name followed by a short regular file: longPath must not leak onto the file.
    const longDirName = `${root}/docs/${'nested-dir-'.repeat(12)}/`;
    blocks.push(...makeRawTarBlock('././@LongLink', bytesOf(`${longDirName}\0`), 'L'));
    blocks.push(...makeRawTarBlock('truncated-dir', new Uint8Array(0), '5'));
    // Regular skipped file (non-whitelisted).
    blocks.push(...makeRawTarBlock(`${root}/README.md`, bytesOf('ignored readme'), '0'));
    // Ustar prefix + name for a whitelisted provider file.
    blocks.push(
      ...makeRawTarBlock(
        'presets.go',
        bytesOf('package provider\nvar presets = []PresetDef{}\n'),
        '0',
        `${root}/internal/provider`,
      ),
    );
    // GNU longname ('L') for a whitelisted agent file.
    const gnuAgentPath = `${root}/internal/agent/gnu_longname_agent.go`;
    blocks.push(...makeRawTarBlock('././@LongLink', bytesOf(`${gnuAgentPath}\0`), 'L'));
    blocks.push(
      ...makeRawTarBlock(
        'truncated-gnu-name',
        bytesOf('package agent\n// gnu longname\n'),
        '0',
      ),
    );
    // PAX extended header ('x') for a whitelisted market.json file.
    const paxMarketPath = `${root}/internal/plugin/market.json`;
    blocks.push(...makeRawTarBlock('PaxHeader/market.json', makePaxKV('path', paxMarketPath), 'x'));
    blocks.push(...makeRawTarBlock('truncated-pax-name', bytesOf('{"providers":[]}'), '0'));
    // Whitelisted providericons.js file.
    blocks.push(
      ...makeRawTarBlock(
        `${root}/${PROVIDER_ICONS_JS}`,
        bytesOf('export const MORE_ICONS = [];\n'),
        '0',
      ),
    );
    // Many skipped non-whitelisted entries (e.g. 200 docs/assets) that must not be retained.
    for (let i = 0; i < 200; i += 1) {
      blocks.push(...makeRawTarBlock(`${root}/assets/skip-${i}.bin`, bytesOf(`skip-${i}`), '0'));
    }
    blocks.push(new Uint8Array(512), new Uint8Array(512));

    const totalLen = blocks.reduce((acc, b) => acc + b.byteLength, 0);
    const tar = new Uint8Array(totalLen);
    let pos = 0;
    for (const block of blocks) {
      tar.set(block, pos);
      pos += block.byteLength;
    }

    // Feed raw tar in awkward 137-byte chunks directly into createTarStreamParser.
    const retained: string[] = [];
    const skipped: string[] = [];
    const directParser = createTarStreamParser({
      shouldRetain: (path) => path.endsWith('.go') || path.endsWith('.json') || path.endsWith('.js'),
      onFile(path, data) {
        if (data === null) skipped.push(path);
        else retained.push(path);
      },
    });
    for (let i = 0; i < tar.byteLength; i += 137) {
      directParser.push(tar.subarray(i, Math.min(i + 137, tar.byteLength)));
    }
    const summary = directParser.finish();
    expect(summary.globalComment).toBe(sha);
    expect(retained).toEqual([
      `${root}/internal/provider/presets.go`,
      gnuAgentPath,
      paxMarketPath,
      `${root}/${PROVIDER_ICONS_JS}`,
    ]);
    expect(skipped.length).toBe(201); // README.md + 200 skip-*.bin
    expect(skipped[0]).toBe(`${root}/README.md`); // long directory name did NOT leak

    // Feed gzipped tar in tiny 23-byte chunks through bundleFromArchiveStream.
    const gzipped = new Uint8Array(gzipSync(tar));
    const chunkedStream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < gzipped.byteLength; i += 23) {
          controller.enqueue(gzipped.subarray(i, Math.min(i + 23, gzipped.byteLength)));
        }
        controller.close();
      },
    });
    const bundle = await bundleFromArchiveStream('yetone/magpie', chunkedStream);
    expect(bundle.sha).toBe(sha);
    expect(bundle.providerFiles).toEqual(['internal/provider/presets.go']);
    expect(bundle.agentFiles).toEqual(['internal/agent/gnu_longname_agent.go']);
    expect(bundle.texts.get('internal/plugin/market.json')).toBe('{"providers":[]}');
    expect(bundle.texts.get(PROVIDER_ICONS_JS)).toBe('export const MORE_ICONS = [];\n');
    expect(bundle.texts.size).toBe(4);
  });

  test('bundleFromArchiveStream rejects streaming gzip bombs, stream byte limits, and retained content limits', async () => {
    const streamOf = (bytes: Uint8Array, step = 4096): ReadableStream<Uint8Array> =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          for (let i = 0; i < bytes.byteLength; i += step) {
            controller.enqueue(bytes.subarray(i, Math.min(i + step, bytes.byteLength)));
          }
          controller.close();
        },
      });

    // High-compression gzip bomb (64 MiB of zeros -> ~65 KiB gzipped) hits maxStreamBytes and cancels reader.
    const bomb = new Uint8Array(gzipSync(new Uint8Array(64 * 1024 * 1024)));
    let cancelled = false;
    let bombOffset = 0;
    const bombStream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (bombOffset > 0) {
          await new Promise((resolve) => setTimeout(resolve, 1));
        }
        if (bombOffset >= bomb.byteLength) {
          controller.close();
          return;
        }
        const next = Math.min(bombOffset + 4096, bomb.byteLength);
        controller.enqueue(bomb.subarray(bombOffset, next));
        bombOffset = next;
      },
      cancel() {
        cancelled = true;
      },
    });
    await expect(
      bundleFromArchiveStream('yetone/magpie', bombStream, { maxStreamBytes: 2 * 1024 * 1024 }),
    ).rejects.toThrow(`codeload archive exceeds uncompressed limit of ${2 * 1024 * 1024} bytes`);
    expect(cancelled).toBe(true);

    // Cumulative retained bytes exceeding maxRetainedBytes is rejected even when each file is under maxEntryBytes.
    const sha = testSha(66);
    const root = `magpie-${sha}`;
    const blocks: Uint8Array[] = [
      ...tarBlocks(`${root}/internal/agent/a.go`, new Uint8Array(3000).fill(0x61)),
      ...tarBlocks(`${root}/internal/agent/b.go`, new Uint8Array(3000).fill(0x62)),
      new Uint8Array(512),
      new Uint8Array(512),
    ];
    const tar = new Uint8Array(blocks.reduce((sum, b) => sum + b.byteLength, 0));
    let off = 0;
    for (const block of blocks) {
      tar.set(block, off);
      off += block.byteLength;
    }
    const gz = new Uint8Array(gzipSync(tar));
    await expect(
      bundleFromArchiveStream('yetone/magpie', streamOf(gz), { maxRetainedBytes: 4096 }),
    ).rejects.toThrow('tar archive exceeds retained content limit of 4096 bytes');

    // Empty stream is rejected as non-gzip.
    await expect(
      bundleFromArchiveStream('yetone/magpie', streamOf(new Uint8Array(0))),
    ).rejects.toThrow('codeload archive is not gzip');

    // Sanity check exported tiered limit constants cover real repo scale with headroom.
    expect(MAX_ARCHIVE_COMPRESSED_BYTES).toBeGreaterThanOrEqual(256 * 1024 * 1024);
    expect(MAX_ARCHIVE_STREAM_BYTES).toBeGreaterThanOrEqual(512 * 1024 * 1024);
    expect(MAX_ARCHIVE_RETAINED_BYTES).toBeGreaterThanOrEqual(64 * 1024 * 1024);
    expect(MAX_TAR_ENTRIES).toBeGreaterThanOrEqual(50_000);
  });

  test('runIconSync falls back to streaming codeload on 403 even when archive exceeds old 32 MiB and 10,000-entry limits', async () => {
    const sha = testSha(67);
    const fixture = buildUpstream({ presets: 40, agents: 30, market: 10, sha });
    const root = `magpie-${sha}`;

    // Build a realistic large tar:
    // - 11,500 skipped non-whitelist entries (> old MAX_TAR_ENTRIES = 10,000)
    // - One 36 MiB skipped binary asset (> old MAX_ARCHIVE_UNCOMPRESSED_BYTES = 32 MiB and > MAX_TAR_ENTRY_BYTES = 8 MiB)
    // - All whitelisted Go + market.json source files from fixture
    const skippedCount = 11_500;
    const bigAssetSize = 36 * 1024 * 1024;
    const skipHeader = tarBlocks(`${root}/docs/skip.txt`, new Uint8Array(0))[0]!;
    const bigHeader = (() => {
      const h = new Uint8Array(512);
      h.set(bytesOf(`${root}/assets/large-preview.bin`), 0);
      h.set(bytesOf('0000644\0'), 100);
      h.set(bytesOf(`${bigAssetSize.toString(8).padStart(11, '0')}\0`), 124);
      h[156] = 0x30;
      h.set(bytesOf('ustar'), 257);
      return h;
    })();
    const sourceBlocks: Uint8Array[] = [];
    for (const [path, text] of Object.entries(fixture.upstream.files)) {
      if (!path.startsWith('internal/')) continue;
      sourceBlocks.push(...tarBlocks(`${root}/${path}`, bytesOf(text)));
    }
    const sourceTotal = sourceBlocks.reduce((acc, b) => acc + b.byteLength, 0);
    const tarTotal = skippedCount * 512 + 512 + bigAssetSize + sourceTotal + 1024;
    const tar = new Uint8Array(tarTotal);
    let cursor = 0;
    for (let i = 0; i < skippedCount; i += 1) {
      tar.set(skipHeader, cursor);
      cursor += 512;
    }
    tar.set(bigHeader, cursor);
    cursor += 512 + bigAssetSize; // zero-filled skipped binary payload
    for (const block of sourceBlocks) {
      tar.set(block, cursor);
      cursor += block.byteLength;
    }
    // Compress (highly compressible zero payload so the test runs in milliseconds).
    const largeArchiveGz = new Uint8Array(gzipSync(tar));

    let codeloadHits = 0;
    const asFetch = (
      fn: (input: string | URL | Request, init?: RequestInit) => Promise<Response>,
    ): typeof fetch => fn as unknown as typeof fetch;

    const mockFetch = asFetch(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      // Simulate unauthenticated GitHub API 403 rate limiting.
      if (url.startsWith('https://api.github.com/')) {
        return new Response('{"message":"API rate limit exceeded"}', { status: 403 });
      }
      if (url.includes('/info/refs') || url.includes('/commits/main.atom')) {
        return new Response('unavailable', { status: 503 });
      }
      if (url.startsWith('https://codeload.github.com/')) {
        codeloadHits += 1;
        return new Response(largeArchiveGz, {
          status: 200,
          headers: { 'Content-Type': 'application/x-gzip' },
        });
      }
      const rawPrefix = `https://raw.githubusercontent.com/yetone/magpie/${sha}/`;
      if (url.startsWith(rawPrefix)) {
        const rel = decodeURIComponent(url.slice(rawPrefix.length));
        const iconPrefix = 'internal/gui/assets/icons/';
        if (rel.startsWith(iconPrefix)) {
          const iconFile = rel.slice(iconPrefix.length);
          const spec = fixture.upstream.icons[iconFile];
          if (spec instanceof Uint8Array) {
            return new Response(new Uint8Array(spec), { status: 200 });
          }
          return new Response('not found', { status: 404 });
        }
      }
      return new Response('not found', { status: 404 });
    });

    const transport = createFetchTransport(mockFetch, 30_000);
    const runtime = makeRuntime(base);
    runtime.gitLsRemote = { code: 127, stdout: '', stderr: 'git not found' };
    const result = await runIconSync(syncOptions(runtime, transport, { noBuild: true }));
    expect(result.status).toBe('updated');
    expect(result.sha).toBe(sha);
    expect(codeloadHits).toBe(1);
    expect(result.counts?.presets).toBe(40);
    expect(result.counts?.agents).toBe(30);
    expect(result.counts?.marketProviders).toBe(10);
  });

  test('a branch archive carries the commit only in the pax global comment', () => {
    const snapshotSha = testSha(60);
    const fixture = buildUpstream({ presets: 40, agents: 30, market: 10, sha: 60 });
    const bundle = bundleFromArchive(
      makeBranchArchive(fixture.upstream, 'magpie-main', snapshotSha),
    );
    expect(bundle.sha).toBe(snapshotSha);
    expect(bundle.texts.get('internal/provider/presets.go')).toBe(
      fixture.upstream.files['internal/provider/presets.go'],
    );
    expect(bundle.texts.get('internal/plugin/market.json')).toBe(
      fixture.upstream.files['internal/plugin/market.json'],
    );
    expect(bundle.providerFiles).toContain('internal/provider/ids.go');
    // Without a pax comment, a sha-less branch root must be refused outright.
    const shaless = makeBranchArchive(fixture.upstream, 'magpie-main', undefined);
    expect(() => bundleFromArchive(shaless))
      .toThrow('codeload archive has no commit sha');
  });

  test('a branch codeload snapshot wins when commits, git, refs and atom are down', async () => {
    const snapshotSha = testSha(61);
    const fixture = buildUpstream({ presets: 40, agents: 30, market: 10, sha: 61 });
    const meta = fixture.meta;
    fixture.upstream.extraHttp = {
      archive: makeBranchArchive(fixture.upstream, 'magpie-main', snapshotSha),
    };
    const { transport, calls } = makeTransport(fixture.upstream, { kind: 'status', status: 403 });
    const runtime = makeRuntime(base);
    runtime.gitLsRemote = { code: 1, stdout: '', stderr: 'no network' };
    const result = await runIconSync(syncOptions(runtime, transport));
    expect(result.status).toBe('updated');
    expect(result.sha).toBe(snapshotSha);
    expect(result.counts?.presets).toBe(meta.pairs.presets.length);
    expect(calls.filter((entry) => entry.url.includes('codeload.github.com'))).toHaveLength(1);
    expect(calls.some((entry) => entry.url.includes('.atom'))).toBe(true);
    expect(bunBuilds(runtime)).toBe(1);
    // The published pair is pinned to the snapshot's sha, not the branch name.
    expect(readGenerated(runtime, SHARED)).toContain(`SOURCE_SHA = "${snapshotSha}"`);
  });
});

/* ------------------------------------------------------------ build rollback */

describe('sync engine: build failure rollback', () => {
  const failingBuild = (): RuntimeOverrides['spawn'] => async (command) =>
    command === 'bun'
      ? { code: 1, stdout: '', stderr: 'boom' }
      : { code: 0, stdout: '', stderr: '' };

  test('a failing bundler restores generated files and the panel bundle', async () => {
    const fixture = buildUpstream({ presets: 40, agents: 30, market: 10, sha: 22 });
    const { transport } = makeTransport(fixture.upstream, { kind: 'ok' });
    const previousBundle = new Uint8Array([9, 8, 7]);
    const runtime = makeRuntime(
      base,
      { [SHARED]: 'old-shared', [PANEL]: 'old-panel' },
      { spawn: (command) =>
          command === 'bun'
            ? Promise.resolve<{ code: number; stdout: string; stderr: string }>({ code: 1, stdout: '', stderr: 'boom' })
            : Promise.resolve({ code: 0, stdout: '', stderr: '' }) },
    );
    runtime.files.set(BUNDLE, previousBundle);

    const result = await runIconSync(syncOptions(runtime, transport));
    expect(result.status).toBe('failed');
    expect(result.reason).toBe('sync failed: write/build failed: build failed (1): boom');
    expect(result.built).toBe(false);
    expect(readGenerated(runtime, SHARED)).toBe('old-shared');
    expect(readGenerated(runtime, PANEL)).toBe('old-panel');
    expect(runtime.files.get(BUNDLE)).toEqual(previousBundle);
  });

  test('a failing first build removes both generated files entirely', async () => {
    const { transport } = makeTransport(baseFixture.upstream, { kind: 'ok' });
    const runtime = makeRuntime(base, {}, { spawn: failingBuild() });
    const result = await runIconSync(syncOptions(runtime, transport));
    expect(result.status).toBe('failed');
    expect(result.reason).toContain('build failed');
    expect(runtime.files.has(SHARED)).toBe(false);
    expect(runtime.files.has(PANEL)).toBe(false);
    expect(runtime.files.has(BUNDLE)).toBe(false);
  });

  test('a failed panel rename rolls the pair and bundle back byte-for-byte, then recovers', async () => {
    // A complete committed pair plus a staged bundle; the next upstream sha
    // changes both generated files, so the publish involves two renames.
    const committed = buildUpstream({ presets: 40, agents: 30, market: 10, sha: 30 });
    const runtime = makeRuntime(base);
    const { transport: okTransport } = makeTransport(committed.upstream, { kind: 'ok' });
    await runIconSync(syncOptions(runtime, okTransport));
    const previousShared = readGenerated(runtime, SHARED);
    const previousPanel = readGenerated(runtime, PANEL);
    const previousBundle = new Uint8Array([1, 2, 3, 4]);
    runtime.files.set(BUNDLE, previousBundle);

    const changed = buildUpstream({ presets: 40, agents: 30, market: 10, sha: 31 });
    const { transport: changedTransport } = makeTransport(changed.upstream, { kind: 'ok' });
    const realRename = runtime.rename.bind(runtime);
    let renames = 0;
    runtime.rename = async (from: string, to: string): Promise<void> => {
      renames += 1;
      if (renames === 2) throw new Error('injected panel rename failure'); // panel publish is rename #2
      return realRename(from, to);
    };
    const result = await runIconSync(syncOptions(runtime, changedTransport));
    expect(result.status).toBe('failed');
    expect(result.reason).toBe('sync failed: write/build failed: injected panel rename failure');
    // Both generated files return to the previous bytes; the bundle is never touched.
    expect(readGenerated(runtime, SHARED)).toBe(previousShared);
    expect(readGenerated(runtime, PANEL)).toBe(previousPanel);
    expect(runtime.files.get(BUNDLE)).toEqual(previousBundle);

    // Once the fault clears, the same upstream publishes without leftovers.
    runtime.rename = realRename;
    const retry = await runIconSync(syncOptions(runtime, changedTransport));
    expect(retry.status).toBe('updated');
    expect(retry.built).toBe(true);
    expect(readGenerated(runtime, SHARED)).toContain(`SOURCE_SHA = "${changed.upstream.sha}"`);
    expect(readGenerated(runtime, PANEL)).toContain(`Upstream: yetone/magpie@${changed.upstream.sha}`);
  });
});

/* --------------------------------------------------------- shared lock helpers */

describe('shared lock helpers (cache.ts)', () => {
  test('isProcessAlive validates positive integer pids and is re-exported by preload', () => {
    expect(preloadIsProcessAlive).toBe(isProcessAlive);
    expect(createRuntime().pidAlive).toBe(isProcessAlive);
    expect(isProcessAlive(process.pid)).toBe(true);
    expect(isProcessAlive(0)).toBe(false);
    expect(isProcessAlive(-1)).toBe(false);
    expect(isProcessAlive(1.5)).toBe(false);
    expect(isProcessAlive(Number.NaN)).toBe(false);
    expect(isProcessAlive(Number.POSITIVE_INFINITY)).toBe(false);
  });

  test('parseLockFile returns empty object for empty, corrupt, or non-object JSON', () => {
    expect(parseLockFile(null)).toEqual({});
    expect(parseLockFile('')).toEqual({});
    expect(parseLockFile('{corrupt')).toEqual({});
    expect(parseLockFile('null')).toEqual({});
    expect(parseLockFile('[]')).toEqual({});
    expect(parseLockFile('[1, "tok"]')).toEqual({});
    expect(parseLockFile('42')).toEqual({});
    expect(parseLockFile('"hello"')).toEqual({});
    expect(parseLockFile('true')).toEqual({});
  });

  test('parseLockFile extracts only numeric pid and string token', () => {
    expect(parseLockFile(JSON.stringify({ pid: 1234, token: 'abc', extra: true }))).toEqual({
      pid: 1234,
      token: 'abc',
    });
    expect(parseLockFile(JSON.stringify({ pid: '1234', token: 5678 }))).toEqual({});
    expect(parseLockFile(JSON.stringify({ pid: 42 }))).toEqual({ pid: 42 });
    expect(parseLockFile(JSON.stringify({ token: 'only-token' }))).toEqual({
      token: 'only-token',
    });
  });

  test('isLockEntryStale treats missing mtimeMs as stale immediately', () => {
    const calls: number[] = [];
    const pidAlive = (pid: number): boolean => {
      calls.push(pid);
      return true;
    };
    expect(isLockEntryStale({ pid: process.pid }, undefined, { staleMs: 1000, now: 500, pidAlive })).toBe(true);
    expect(isLockEntryStale({ pid: process.pid }, null, { staleMs: 1000, now: 500, pidAlive })).toBe(true);
    expect(calls).toEqual([]);
  });

  test('isLockEntryStale honors live pid over expired mtime and dead pid over fresh mtime', () => {
    expect(
      isLockEntryStale({ pid: process.pid }, 0, {
        staleMs: 1_000,
        now: 10 * 60 * 60 * 1_000,
      }),
    ).toBe(false);
    expect(
      isLockEntryStale({ pid: -1 }, 9_999, {
        staleMs: 60_000,
        now: 10_000,
      }),
    ).toBe(true);
  });

  test('isLockEntryStale falls back to staleMs window when pid is absent', () => {
    expect(isLockEntryStale({}, 1_000, { staleMs: 500, now: 1_499 })).toBe(false);
    expect(isLockEntryStale({}, 1_000, { staleMs: 500, now: 1_500 })).toBe(false);
    expect(isLockEntryStale({}, 1_000, { staleMs: 500, now: 1_501 })).toBe(true);
  });

  test('isLockEntryStale supports custom pidAlive injection', () => {
    const seen: number[] = [];
    expect(
      isLockEntryStale({ pid: 777 }, 1_000, {
        staleMs: 10,
        now: 99_999,
        pidAlive: (pid) => {
          seen.push(pid);
          return true;
        },
      }),
    ).toBe(false);
    expect(
      isLockEntryStale({ pid: 888 }, 99_999, {
        staleMs: 60_000,
        now: 99_999,
        pidAlive: (pid) => {
          seen.push(pid);
          return false;
        },
      }),
    ).toBe(true);
    expect(seen).toEqual([777, 888]);
  });
});

/* ------------------------------------------------------------- preload lock */

describe('preload lock helpers (real temp dirs)', () => {
  const areas: TempDir[] = [];

  afterAll(() => {
    for (const dir of areas.splice(0)) dir.dispose();
  });

  test('isLockStale: a live pid owns the lock no matter how old the mtime is', () => {
    const dir = areas[areas.push(makeTempDir()) - 1]!.path;
    const path = join(dir, 'live.lock');
    writeFileSync(path, JSON.stringify({ pid: process.pid, token: 'slow', startedAt: 0 }));
    const farFuture = () => Date.now() + 10 * 60 * 60 * 1000;
    expect(isLockStale(path, { now: farFuture })).toBe(false);
  });

  test('isLockStale: a dead pid is stale even when the mtime is fresh', () => {
    const dir = areas[areas.push(makeTempDir()) - 1]!.path;
    const path = join(dir, 'dead.lock');
    writeFileSync(path, JSON.stringify({ pid: -1, token: 'ghost', startedAt: 0 }));
    expect(isLockStale(path)).toBe(true);
  });

  test('acquire creates the lock; a live foreign lock blocks; no lock file leaks', () => {
    const dir = areas[areas.push(makeTempDir()) - 1]!.path;
    const path = join(dir, 'first.lock');
    expect(existsSync(path)).toBe(false);
    const first = acquireLock(path);
    expect(first).not.toBeNull();
    expect(existsSync(path)).toBe(true);
    const blocked = acquireLock(path, { onWarning: () => undefined });
    expect(blocked).toBeNull();
    releaseLock(first);
    expect(existsSync(path)).toBe(false);
  });

  test('a dead-pid lock is reclaimed by acquire', () => {
    const dir = areas[areas.push(makeTempDir()) - 1]!.path;
    const path = join(dir, 'second.lock');
    writeFileSync(path, JSON.stringify({ pid: -1, token: 'ghost', startedAt: 1 }));
    const reclaimed = acquireLock(path);
    expect(reclaimed).not.toBeNull();
    releaseLock(reclaimed);
  });

  test('release is a no-op when the on-disk token belongs to someone else', () => {
    const dir = areas[areas.push(makeTempDir()) - 1]!.path;
    const path = join(dir, 'third.lock');
    const handle = acquireLock(path);
    expect(handle).not.toBeNull();
    writeFileSync(path, JSON.stringify({ pid: process.pid, token: 'someone-else' }));
    releaseLock(handle);
    expect(existsSync(path)).toBe(true);
  });
});

/* -------------------------------------------------------- runPreloadSync contract */

describe('runPreloadSync (injectable, offline)', () => {
  test('disabled short-circuits without touching the sync', async () => {
    let runs = 0;
    const run = async (): Promise<never> => {
      runs += 1;
      throw new Error('must not run');
    };
    expect(await runPreloadSync({ run, disabled: true, warn: () => undefined })).toBeNull();
    expect(runs).toBe(0);
  });

  test('the helper calls run exactly once and aggregates warnings into one line', async () => {
    let runs = 0;
    const seenOptions: SyncOptions[] = [];
    const warnCalls: string[] = [];
    const result = await runPreloadSync({
      run: async (options) => {
        runs += 1;
        seenOptions.push(options);
        return {
          status: 'failed',
          reason: 'self-check failure reason',
          built: false,
          warnings: ['missing upstream icons', 'missing upstream icons', 'cache write failed'],
        };
      },
      warn: (message) => { warnCalls.push(message); },
    });
    expect(runs).toBe(1);
    expect(seenOptions).toHaveLength(1);
    expect(result?.status).toBe('failed');
    expect(warnCalls).toHaveLength(1);
    expect(warnCalls[0]).toBe(
      'missing upstream icons; cache write failed; self-check failure reason',
    );
  });

  test('a thrown run is reported once and never blocks the tests', async () => {
    const warnCalls: string[] = [];
    const result = await runPreloadSync({
      run: async () => {
        throw new Error('kaboom');
      },
      warn: (message) => { warnCalls.push(message); },
    });
    expect(result).toBeNull();
    expect(warnCalls).toHaveLength(1);
    expect(warnCalls[0]).toBe('preload icon sync failed: kaboom');
  });

  test('a locked run with an incomplete pair names the missing deliverable', async () => {
    const runtime = makeRuntime(base, {
      [SHARED]: `export const SOURCE_SHA = "${testSha(31)}";`, // panel missing
    });
    const warnCalls: string[] = [];
    const result = await runPreloadSync({
      run: async () => ({ status: 'locked', built: false, warnings: [] }),
      sync: { runtime, sharedPath: SHARED, panelPath: PANEL },
      warn: (message) => { warnCalls.push(message); },
    });
    expect(result?.status).toBe('locked');
    expect(warnCalls).toHaveLength(1);
    expect(warnCalls[0]).toBe(
      'generated icon pair is incomplete while another sync holds the lock',
    );
  });

  test('a locked run over a complete pair stays silent', async () => {
    const runtime = makeRuntime(base, {
      [SHARED]: `export const SOURCE_SHA = "${testSha(32)}";`,
      [PANEL]: `/**\n * Upstream: yetone/magpie@${testSha(32)}\n */`,
    });
    const warnCalls: string[] = [];
    const result = await runPreloadSync({
      run: async () => ({ status: 'locked', built: false, warnings: [] }),
      sync: { runtime, sharedPath: SHARED, panelPath: PANEL },
      warn: (message) => { warnCalls.push(message); },
    });
    expect(result?.status).toBe('locked');
    expect(warnCalls).toHaveLength(0);
  });

  test('changed upstream through the preload builds panel once and never spawns bun test', async () => {
    // Seed a complete committed pair for the old upstream first.
    const old = buildUpstream({ presets: 40, agents: 30, market: 10, sha: 41 });
    const runtime = makeRuntime(base);
    const { transport: oldTransport } = makeTransport(old.upstream, { kind: 'ok' });
    await runIconSync(syncOptions(runtime, oldTransport));
    const bunSpawnsBefore = runtime.spawnCalls.filter((call) => call.command === 'bun').length;

    // The changed upstream: preload drives the REAL engine (no injected run).
    const changed = buildUpstream({ presets: 40, agents: 30, market: 10, sha: 42 });
    changed.upstream.files['internal/provider/presets.go'] =
      changed.upstream.files['internal/provider/presets.go']!.replace(
        'Icon: "icon-1"', 'Icon: "icon-1-renamed"');
    delete changed.upstream.icons['icon-1.svg'];
    changed.upstream.icons['icon-1-renamed.svg'] = svgBytes('renamed');
    const { transport, calls } = makeTransport(changed.upstream, { kind: 'ok' });

    const warnCalls: string[] = [];
    const result = await runPreloadSync({
      sync: syncOptions(runtime, transport),
      warn: (message) => { warnCalls.push(message); },
    });
    expect(result?.status).toBe('updated');
    expect(result?.built).toBe(true);
    expect(result?.sha).toBe(changed.upstream.sha);
    expect(warnCalls).toHaveLength(0);
    // One check is one commits request: the helper ran the sync exactly once.
    expect(calls.filter((entry) =>
      entry.url.includes('api.github.com') && entry.url.includes('/commits/'))).toHaveLength(1);

    // Exactly one new bundler spawn, and its arguments are `run build:panel`.
    const newBunSpawns = runtime.spawnCalls
      .filter((call) => call.command === 'bun')
      .slice(bunSpawnsBefore);
    expect(newBunSpawns).toHaveLength(1);
    expect(newBunSpawns[0]!.args).toEqual(['run', 'build:panel']);
    // And no spawn ever starts a nested `bun test`.
    expect(runtime.spawnCalls.some((call) =>
      call.command === 'bun' && call.args[0] === 'test')).toBe(false);

    // The published pair is complete and pinned to the changed sha.
    expect(readGenerated(runtime, SHARED)).toContain(`SOURCE_SHA = "${changed.upstream.sha}"`);
    expect(readGenerated(runtime, PANEL)).toContain(`Upstream: yetone/magpie@${changed.upstream.sha}`);
  });
});

describe('SVG viewBox normalization and brand color detection', () => {
  test('normalizeSvgViewBox synthesizes viewBox from numeric width and height when absent', () => {
    const workbuddy =
      '<?xml version="1.0" encoding="utf-8" ?><svg xmlns="http://www.w3.org/2000/svg" width="64.0003" height="64"><rect width="64.0003" height="64"/></svg>';
    expect(normalizeSvgViewBox(workbuddy)).toBe(
      '<?xml version="1.0" encoding="utf-8" ?><svg xmlns="http://www.w3.org/2000/svg" width="64.0003" height="64" viewBox="0 0 64.0003 64"><rect width="64.0003" height="64"/></svg>',
    );

    const withPx = '<svg xmlns="http://www.w3.org/2000/svg" width="24px" height="32px"><path d="M0 0"/></svg>';
    expect(normalizeSvgViewBox(withPx)).toBe(
      '<svg xmlns="http://www.w3.org/2000/svg" width="24px" height="32px" viewBox="0 0 24 32"><path d="M0 0"/></svg>',
    );
  });

  test('normalizeSvgViewBox preserves existing viewBox and ignores non-numeric or missing dimensions', () => {
    const existing = '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 24 24"><path d="M0 0"/></svg>';
    expect(normalizeSvgViewBox(existing)).toBe(existing);

    const relative = '<svg xmlns="http://www.w3.org/2000/svg" width="1em" height="1em"><path d="M0 0"/></svg>';
    expect(normalizeSvgViewBox(relative)).toBe(relative);

    const percent = '<svg xmlns="http://www.w3.org/2000/svg" width="100%" height="100%"><path d="M0 0"/></svg>';
    expect(normalizeSvgViewBox(percent)).toBe(percent);

    const strokeWidthOnly = '<svg xmlns="http://www.w3.org/2000/svg" stroke-width="2" height="24"><path d="M0 0"/></svg>';
    expect(normalizeSvgViewBox(strokeWidthOnly)).toBe(strokeWidthOnly);

    const zeroDim = '<svg xmlns="http://www.w3.org/2000/svg" width="0" height="24"><path d="M0 0"/></svg>';
    expect(normalizeSvgViewBox(zeroDim)).toBe(zeroDim);
  });

  test('hasNonNeutralSvgColor detects non-neutral brand colors in attributes and styles', () => {
    expect(hasNonNeutralSvgColor('<svg><path fill="#FF9D4D" d="M0 0"/></svg>')).toBe(true);
    expect(hasNonNeutralSvgColor('<svg><g fill="#2f86bd"><path d="M0 0"/></g></svg>')).toBe(true);
    expect(hasNonNeutralSvgColor('<svg><path stroke="#0ea5e9" d="M0 0"/></svg>')).toBe(true);
    expect(hasNonNeutralSvgColor('<svg><defs><linearGradient><stop stop-color="#00c885"/></linearGradient></defs></svg>')).toBe(true);
    expect(hasNonNeutralSvgColor('<svg><path style="fill: rgb(255, 100, 0); opacity: 1" d="M0 0"/></svg>')).toBe(true);
    expect(hasNonNeutralSvgColor('<svg><path style="stroke: hsl(210, 80%, 50%)" d="M0 0"/></svg>')).toBe(true);
    expect(hasNonNeutralSvgColor('<svg><style>.a { fill: coral; }</style><path class="a" d="M0 0"/></svg>')).toBe(true);
    expect(hasNonNeutralSvgColor('<svg><path fill="url(#g) #ff6600" d="M0 0"/></svg>')).toBe(true);
  });

  test('hasNonNeutralSvgColor excludes neutral keywords, black, white, and achromatic grays', () => {
    expect(hasNonNeutralSvgColor('<svg fill="none"><path fill="currentColor" d="M0 0"/></svg>')).toBe(false);
    expect(hasNonNeutralSvgColor('<svg><path fill="transparent" stroke="black" d="M0 0"/></svg>')).toBe(false);
    expect(hasNonNeutralSvgColor('<svg><path fill="white" stroke="gray" d="M0 0"/></svg>')).toBe(false);
    expect(hasNonNeutralSvgColor('<svg><path fill="#000" stroke="#fff" d="M0 0"/></svg>')).toBe(false);
    expect(hasNonNeutralSvgColor('<svg><path fill="#000000" stroke="#808080" d="M0 0"/></svg>')).toBe(false);
    expect(hasNonNeutralSvgColor('<svg><path fill="rgb(128, 128, 128)" stroke="hsl(0, 0%, 40%)" d="M0 0"/></svg>')).toBe(false);
    expect(hasNonNeutralSvgColor('<svg><path fill="rgba(255, 0, 0, 0)" stroke="#ff000000" d="M0 0"/></svg>')).toBe(false);
    // Near-achromatic charcoal (e.g., JetBrains Air) stays neutral for theme masking.
    expect(
      hasNonNeutralSvgColor(
        '<svg><path style="fill:#19191C;fill:color(display-p3 0.0980 0.0980 0.1098);fill-opacity:1;" d="M0 0"/></svg>',
      ),
    ).toBe(false);
    // XML comments containing color strings must not trigger color classification.
    expect(hasNonNeutralSvgColor('<svg><!-- fill="#ff9d4d" --><path fill="#000" d="M0 0"/></svg>')).toBe(false);
  });

  test('runIconSync normalizes missing viewBox and sets color flag from SVG markup', async () => {
    const fixture = buildUpstream({ presets: 40, agents: 30, market: 10, sha: 91 });
    fixture.upstream.icons['icon-0.svg'] = bytesOf(
      '<?xml version="1.0" encoding="utf-8" ?><svg xmlns="http://www.w3.org/2000/svg" width="64.0003" height="64"><path fill="#000" d="M0 0"/></svg>',
    );
    fixture.upstream.icons['icon-1.svg'] = bytesOf(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path fill="#FF9D4D" d="M0 0"/></svg>',
    );
    fixture.upstream.icons['icon-2.svg'] = bytesOf(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path fill="#000000" d="M0 0"/></svg>',
    );

    const runtime = makeRuntime(base);
    const { transport } = makeTransport(fixture.upstream, { kind: 'ok' });
    const result = await runIconSync(syncOptions(runtime, transport));
    expect(result.status).toBe('updated');

    const panelText = readGenerated(runtime, PANEL);
    // icon-0 gets synthesized viewBox (with optimized width 64.0003 -> 64) and remains color: false
    expect(panelText).toContain('viewBox=\\"0 0 64 64\\"');
    const lookupVar = (iconName: string): string => {
      const match = new RegExp(`"${iconName}": (LOGO_\\d+),`).exec(panelText);
      expect(match).not.toBeNull();
      return match![1]!;
    };
    const lookupDecl = (iconName: string): string => {
      const v = lookupVar(iconName);
      const match = new RegExp(`const ${v}: GeneratedLogo = \\{ ([^;]+) \\};`).exec(panelText);
      expect(match).not.toBeNull();
      return match![1]!;
    };
    expect(lookupDecl('icon-0')).toContain('color: false');
    expect(lookupDecl('icon-0')).toContain('viewBox=\\"0 0 64 64\\"');
    expect(lookupDecl('icon-1')).toContain('color: true');
    expect(lookupDecl('icon-2')).toContain('color: false');
  });
});

/* ----------------------------------- movedCards and providericons.js end-to-end */

describe('sync engine: movedCards and MORE_ICONS', () => {
  test('moved card faces merge as channels; MORE_ICONS ships as assets, not provider ids', async () => {
    const fixture = buildUpstream({ presets: 40, agents: 30, market: 10, sha: 71 });
    const { upstream } = fixture;
    upstream.files['internal/provider/plugin_usage.go'] = [
      'package provider',
      '',
      'const MiMoID = "mimo"',
      '',
      'var movedCards = map[string]struct{ name, icon, site string }{',
      '\tMiMoID: {name: "MiMo", icon: "mimo-color", site: "https://example.com/mimo"},',
      '\t"relay": {name: "Relay", icon: "relay-mark", site: "https://example.com/relay"},',
      '}',
      '',
    ].join('\n');
    upstream.orders['internal/provider']!.push({
      type: 'file',
      name: 'plugin_usage.go',
      path: 'internal/provider/plugin_usage.go',
    });
    upstream.files[PROVIDER_ICONS_JS] =
      'export const MORE_ICONS = ["extra-mark", "another-mark"];';
    upstream.icons['mimo-color.svg'] = svgBytes('mimo');
    upstream.icons['relay-mark.svg'] = svgBytes('relay');
    upstream.icons['extra-mark.svg'] = svgBytes('extra');
    upstream.icons['another-mark.svg'] = svgBytes('another');

    const { transport } = makeTransport(upstream, { kind: 'ok' });
    const runtime = makeRuntime(base);
    const result = await runIconSync(syncOptions(runtime, transport));
    expect(result.status).toBe('updated');
    expect(result.counts?.movedCards).toBe(2);
    expect(result.counts?.moreIcons).toBe(2);

    const shared = readGenerated(runtime, SHARED);
    const byKey = new Map(sharedEntries(shared));
    expect(byKey.get('mimo')).toBe('mimo-color');
    expect(byKey.get('relay')).toBe('relay-mark');
    // A MORE_ICONS name is an asset, never a provider id.
    expect(byKey.has('extra-mark')).toBe(false);

    const iconNames = /export const ICON_NAMES[^[]*\[([\s\S]*?)\];/.exec(shared)![1]!;
    expect(iconNames).toContain('"extra-mark"');
    expect(iconNames).toContain('"another-mark"');
    const panel = readGenerated(runtime, PANEL);
    expect(panel).toContain('"extra-mark"');
    expect(panel).toContain('"another-mark"');
  });

  test('contents 1000-entry truncation switches to git trees and recovers plugin_usage.go', async () => {
    const fixture = buildUpstream({ presets: 40, agents: 30, market: 10, sha: 72 });
    const { upstream } = fixture;
    upstream.files['internal/provider/plugin_usage.go'] = [
      'package provider',
      'var movedCards = map[string]struct{ name, icon, site string }{',
      '\t"zed": {"Zed", "zed-mark", "https://zed.dev"},',
      '}',
    ].join('\n');
    upstream.icons['zed-mark.svg'] = svgBytes('zed');

    // Simulate GitHub Contents API returning 1,000 test entries (truncating plugin_usage.go).
    const originalProviderEntries = [...(upstream.orders['internal/provider'] ?? [])];
    upstream.orders['internal/provider'] = [
      ...originalProviderEntries,
      ...Array.from({ length: 1000 - originalProviderEntries.length }, (_, index) => ({
        type: 'file',
        name: `aaa_pad_${index}_test.go`,
        path: `internal/provider/aaa_pad_${index}_test.go`,
      })),
    ];

    const { transport: baseTransport } = makeTransport(upstream, { kind: 'ok' });
    let treeRequested = false;
    const transport: Transport = {
      async get(url, headers) {
        if (url.includes(`/git/trees/${upstream.sha}?recursive=1`)) {
          treeRequested = true;
          return respond(200, JSON.stringify({
            truncated: false,
            tree: [
              ...(upstream.orders['internal/agent'] ?? []).map((entry) => ({
                type: 'blob',
                path: entry.path,
              })),
              ...originalProviderEntries.map((entry) => ({
                type: 'blob',
                path: entry.path,
              })),
              { type: 'blob', path: 'internal/provider/plugin_usage.go' },
            ],
          }));
        }
        return baseTransport.get(url, headers);
      },
    };

    const runtime = makeRuntime(base);
    const result = await runIconSync(syncOptions(runtime, transport));
    expect(treeRequested).toBe(true);
    expect(result.status).toBe('updated');
    expect(result.counts?.movedCards).toBe(1);
    const byKey = new Map(sharedEntries(readGenerated(runtime, SHARED)));
    expect(byKey.get('zed')).toBe('zed-mark');
  });

  test('archive snapshot excludes nested subdirectories identically to contents/tree and triggers on tree failure', async () => {
    const fixture = buildUpstream({ presets: 40, agents: 30, market: 10, sha: 73 });
    const { upstream } = fixture;
    upstream.files['internal/provider/plugin_usage.go'] = [
      'package provider',
      'var movedCards = map[string]struct{ name, icon, site string }{',
      '\t"arc": {name: "Arc", icon: "arc-mark", site: "https://arc.example"},',
      '}',
    ].join('\n');
    // Nested file must be ignored by archive just like contents and git/trees.
    upstream.files['internal/provider/nested/ignored.go'] = [
      'package nested',
      'var movedCards = map[string]struct{ name, icon, site string }{',
      '\t"nested-only": {name: "Nested", icon: "arc-mark", site: "https://nested.example"},',
      '}',
    ].join('\n');
    upstream.icons['arc-mark.svg'] = svgBytes('arc');
    upstream.extraHttp = { archive: makeArchive(upstream) };

    const bundle = bundleFromArchive(upstream.extraHttp.archive!);
    expect(bundle.providerFiles).not.toContain('internal/provider/nested/ignored.go');
    expect(bundle.providerFiles).toContain('internal/provider/plugin_usage.go');

    // Simulate 1000-item truncation + git/trees returning 500 -> falls back cleanly to codeload.
    const originalProviderEntries = [...(upstream.orders['internal/provider'] ?? [])];
    upstream.orders['internal/provider'] = [
      ...originalProviderEntries,
      ...Array.from({ length: 1000 - originalProviderEntries.length }, (_, index) => ({
        type: 'file',
        name: `pad_${index}_test.go`,
        path: `internal/provider/pad_${index}_test.go`,
      })),
    ];
    const { transport: baseTransport } = makeTransport(upstream, { kind: 'ok' });
    const transport: Transport = {
      async get(url, headers) {
        if (url.includes(`/git/trees/${upstream.sha}`)) return respond(500, 'tree unavailable');
        return baseTransport.get(url, headers);
      },
    };
    const runtime = makeRuntime(base);
    const result = await runIconSync(syncOptions(runtime, transport));
    expect(result.status).toBe('updated');
    const byKey = new Map(sharedEntries(readGenerated(runtime, SHARED)));
    expect(byKey.get('arc')).toBe('arc-mark');
    expect(byKey.has('nested-only')).toBe(false);
  });

  test('runIconSync with default overrides resolves ocr.go constant Icon and merges UPSTREAM_AGENT_OVERRIDES', async () => {
    const fixture = buildUpstream({ presets: 40, agents: 30, market: 10, sha: 74 });
    const { upstream } = fixture;
    upstream.files['internal/agent/ocr.go'] = [
      'package agent',
      '',
      'const ocrID = "open-code-review"',
      '',
      'func ocrIn(at place) *Agent {',
      '\treturn atomic(&Agent{',
      '\t\tID: ocrID, Name: "Open Code Review", Icon: ocrID,',
      '\t})',
      '}',
      '',
    ].join('\n');
    upstream.orders['internal/agent']!.push({
      type: 'file',
      name: 'ocr.go',
      path: 'internal/agent/ocr.go',
    });
    upstream.icons['open-code-review.svg'] = svgBytes('open-code-review');
    upstream.icons['alma.svg'] = svgBytes('alma');
    upstream.icons['vscode.svg'] = svgBytes('vscode');

    const { transport } = makeTransport(upstream, { kind: 'ok' });
    const runtime = makeRuntime(base);
    // Pass `agentOverrides: undefined` to exercise runIconSync's default UPSTREAM_AGENT_OVERRIDES.
    const result = await runIconSync(
      syncOptions(runtime, transport, { agentOverrides: undefined }),
    );
    expect(result.status).toBe('updated');
    expect(result.warnings).toEqual([]);

    const byKey = new Map(sharedEntries(readGenerated(runtime, SHARED)));
    expect(byKey.get('open-code-review')).toBe('open-code-review');
    expect(byKey.get('alma')).toBe('alma');
    expect(byKey.get('vscode')).toBe('vscode');
    expect(byKey.get('vscode-insiders')).toBe('vscode');
    expect(byKey.get('vscodium')).toBe('vscode');
    expect(byKey.get('claude-science')).toBe('claude-color');
  });

  test('override icons still go through downloadIcons asset validation and drop stale names on 404', async () => {
    const fixture = buildUpstream({ presets: 40, agents: 30, market: 10, sha: 75 });
    const { upstream } = fixture;
    upstream.icons['alma.svg'] = svgBytes('alma');
    // `vscode` is intentionally missing (404) so downloadIcons must catch and drop it.
    upstream.icons['vscode.svg'] = 'missing';
    upstream.icons['vscode.png'] = 'missing';

    const { transport } = makeTransport(upstream, { kind: 'ok' });
    const runtime = makeRuntime(base);
    const result = await runIconSync(
      syncOptions(runtime, transport, { agentOverrides: undefined }),
    );
    expect(result.status).toBe('updated');
    expect(result.warnings).toEqual([
      'missing upstream icons (their provider mappings were dropped): vscode',
    ]);

    const byKey = new Map(sharedEntries(readGenerated(runtime, SHARED)));
    expect(byKey.get('alma')).toBe('alma');
    expect(byKey.get('claude-science')).toBe('claude-color');
    expect(byKey.has('vscode')).toBe(false);
    expect(byKey.has('vscode-insiders')).toBe(false);
    expect(byKey.has('vscodium')).toBe(false);
  });
});
