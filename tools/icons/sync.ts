/**
 * Generate the committed provider-icon tables from yetone/magpie main.
 *
 * The CLI is deliberately small: resolve main's sha (commits API + ETag,
 * falling back to `git ls-remote`), read only the Go/JSON sources the tables
 * need, download only the icons those sources name, validate the result, then
 * replace the two generated files atomically. A failed run restores the last
 * usable generated files (and panel bundle) instead of leaving a partial
 * update behind. `runIconSync` takes transport/runtime seams so it can be
 * exercised offline.
 */

import { createGunzip, gunzipSync } from 'node:zlib';

import {
  iconFileCandidates,
  mergeProviderIcons,
  parseAccountCardIcons,
  parseGoogleAppIcons,
  parseMarketIcons,
  parseMoreIcons,
  parseMovedCardIcons,
  parsePackageAgentIcons,
  parsePresetIcons,
  parseStringConstants,
  type IconPair,
} from './parse.ts';
import {
  CACHE_FILE,
  MAX_ARCHIVE_COMPRESSED_BYTES,
  SYNC_LOCK,
  createFetchTransport,
  createRuntime,
  fetchCommit,
  parseLsRemote,
  readCache,
  writeCache,
  type Runtime,
  type Transport,
} from './cache.ts';

export { MAX_ARCHIVE_COMPRESSED_BYTES, SYNC_LOCK } from './cache.ts';
export type {
  CacheState,
  HttpResponse,
  HttpStreamResponse,
  Runtime,
  Transport,
  TransportStreamOptions,
} from './cache.ts';

export const REPO = 'yetone/magpie';
export const BRANCH = 'main';
export const SHARED_GENERATED = 'src/shared/provider-icons.generated.ts';
export const PANEL_GENERATED = 'src/panel/logos.generated.ts';
export const PANEL_BUNDLE = 'panel/main.js';
/** The JS asset module listing the marks a self-hosted channel may pick. */
export const PROVIDER_ICONS_JS = 'internal/gui/assets/providericons.js';
/** Bundler runs are bounded; a timeout kills the whole child tree first. */
export const BUILD_TIMEOUT_MS = 120_000;
/** Upper bound for gunzipped codeload tarballs in memory (synchronous helper). */
export const MAX_ARCHIVE_UNCOMPRESSED_BYTES = 32 * 1024 * 1024;
/** Upper bound on total decompressed bytes processed across a streaming codeload archive. */
export const MAX_ARCHIVE_STREAM_BYTES = 512 * 1024 * 1024;
/** Upper bound on cumulative bytes retained for whitelisted source files from an archive. */
export const MAX_ARCHIVE_RETAINED_BYTES = 64 * 1024 * 1024;
/** Upper bound on tar headers processed per archive. */
export const MAX_TAR_ENTRIES = 50_000;
/** Upper bound on a single retained tar entry or metadata header payload size. */
export const MAX_TAR_ENTRY_BYTES = 8 * 1024 * 1024;

/**
 * Assets the panel needs even when no upstream source names them: the two card
 * faces, and `magpie` for the config template's `~keys` default. The `~keys`
 * provider id is deliberately not added to PROVIDER_ICONS; only the real asset
 * is downloaded from upstream.
 */
const REQUIRED_ICONS = ['claude-color', 'codex-color', 'magpie'] as const;

/**
 * Declarative fallback mappings for verified upstream indirect agents whose
 * IDs come from helper structs or cross-package constants. Merged at lowest
 * priority so direct upstream parses always win, and validated through the
 * normal `downloadIcons` pipeline so stale icon names are caught automatically.
 */
export const UPSTREAM_AGENT_OVERRIDES: readonly IconPair[] = [
  // internal/agent/alma.go:L1280 (`ID: s.id`, `almaHere.id = "alma"`)
  { id: 'alma', icon: 'alma' },
  // internal/agent/vscode.go:L114-L116, L419 (`ID: k.id`, `vscodeStable`)
  { id: 'vscode', icon: 'vscode' },
  // internal/agent/vscode.go:L114-L116, L419 (`ID: k.id`, `vscodeInsiders`)
  { id: 'vscode-insiders', icon: 'vscode' },
  // internal/agent/vscode.go:L114-L116, L419 (`ID: k.id`, `vscodiumKind`)
  { id: 'vscodium', icon: 'vscode' },
  // internal/agent/claudescience.go:L50, L628 (`ID: h.id`, `ScienceID = gateway.ScienceID`)
  { id: 'claude-science', icon: 'claude-color' },
] as const;

export type SyncStatus =
  | 'skipped'
  | 'updated'
  | 'unchanged'
  | 'fallback'
  | 'failed'
  | 'locked';

export type SyncCounts = {
  presets: number;
  agents: number;
  marketProviders: number;
  movedCards: number;
  moreIcons: number;
  downloadedIcons: number;
  providerIcons: number;
};

export type SyncResult = {
  status: SyncStatus;
  sha?: string;
  reason?: string;
  counts?: SyncCounts;
  bytes?: { shared: number; panel: number };
  built: boolean;
  warnings: string[];
};

export type SyncOptions = {
  transport?: Transport;
  runtime?: Runtime;
  repo?: string;
  branch?: string;
  force?: boolean;
  /** Bootstrap only: generate files without running `bun run build:panel`. */
  noBuild?: boolean;
  concurrency?: number;
  sharedPath?: string;
  panelPath?: string;
  panelBundlePath?: string;
  cachePath?: string;
  lockPath?: string;
  /** How long to wait for the preload/another sync to release the lock. */
  lockWaitMs?: number;
  buildCommand?: readonly string[];
  /** Per-request network timeout; the test preload uses a short one. */
  fetchTimeoutMs?: number;
  /** Per-request HTTP response byte limit. */
  fetchMaxBytes?: number;
  /** Bound for `git ls-remote`; the test preload uses a short one. */
  gitTimeoutMs?: number;
  /** Collect and emit warnings once, after the run. */
  onWarning?: (message: string) => void;
  /** Progress lines; the test preload silences them. */
  onLog?: (message: string) => void;
  /** Low-priority fallback agent overrides; defaults to UPSTREAM_AGENT_OVERRIDES. */
  agentOverrides?: readonly IconPair[];
};

type Logger = (message: string) => void;

type Asset = {
  name: string;
  kind: 'svg' | 'png';
  bytes: Uint8Array;
};

/** A source snapshot, pinned to one commit sha. */
type SourceBundle = {
  sha: string;
  agentFiles: string[];
  providerFiles: string[];
  gatewayFiles: string[];
  texts: Map<string, string>;
};

type GeneratedPair = {
  complete: boolean;
  sha?: string;
  shared: string | null;
  panel: string | null;
};

/** A generation floor/required-asset failure must not be hidden by fallback. */
class SelfCheckError extends Error {}

const decode = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

const compareText = (left: string | null, right: string): boolean => left === right;

const escapeForSingleLine = (value: string): string => JSON.stringify(value);

const formatPropertyKey = (key: string): string =>
  key === '__proto__' ? `[${escapeForSingleLine(key)}]` : escapeForSingleLine(key);

const setOwn = <T>(record: Record<string, T>, key: string, value: T): void => {
  Object.defineProperty(record, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
};

/** Code-point order, independent of the machine's locale. */
const compareStrings = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

const sortedRecord = (record: Record<string, string>): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(record).sort(([left], [right]) =>
    compareStrings(left, right),
  )) {
    setOwn(out, key, value);
  }
  return out;
};

const rawUrl = (repo: string, sha: string, path: string): string =>
  `https://raw.githubusercontent.com/${repo}/${sha}/${path
    .split('/')
    .map((part) => encodeURIComponent(part))
    .join('/')}`;

const contentsUrl = (repo: string, sha: string, path: string): string =>
  `https://api.github.com/repos/${repo}/contents/${path
    .split('/')
    .map((part) => encodeURIComponent(part))
    .join('/')}?ref=${encodeURIComponent(sha)}`;

const treeUrl = (repo: string, sha: string): string =>
  `https://api.github.com/repos/${repo}/git/trees/${encodeURIComponent(sha)}?recursive=1`;

const apiHeaders = (token?: string): Record<string, string> => {
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'openchamber-magpie-usage-icons',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  return headers;
};

/** Run `worker` over `items` with a bounded number in flight. */
export const mapLimit = async <T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> => {
  const results = new Array<R>(items.length);
  let next = 0;
  const runners = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await worker(items[index]!, index);
    }
  });
  await Promise.all(runners);
  return results;
};

const fetchText = async (
  transport: Transport,
  url: string,
  headers?: Record<string, string>,
): Promise<{ status: number; text: string; bytes: Uint8Array; headers: Record<string, string> }> => {
  const response = await transport.get(url, headers);
  return {
    status: response.status,
    text: decode(response.body),
    bytes: response.body,
    headers: response.headers,
  };
};

/** GitHub Contents API caps directory listings at 1,000 items. */
const CONTENTS_DIR_LIMIT = 1000;

const listDirectory = async (
  transport: Transport,
  repo: string,
  sha: string,
  path: string,
  token?: string,
): Promise<{ files: string[]; truncated: boolean }> => {
  const response = await fetchText(transport, contentsUrl(repo, sha, path), apiHeaders(token));
  if (response.status !== 200) {
    throw new Error(`contents ${path} returned ${response.status}`);
  }
  let data: unknown;
  try {
    data = JSON.parse(response.text);
  } catch {
    throw new Error(`contents ${path} is not JSON`);
  }
  if (!Array.isArray(data)) throw new Error(`contents ${path} is not a directory listing`);
  const files: string[] = [];
  for (const entry of data) {
    if (typeof entry !== 'object' || entry === null) continue;
    const record = entry as { type?: unknown; name?: unknown; path?: unknown };
    if (record.type !== 'file' || typeof record.name !== 'string') continue;
    if (!record.name.endsWith('.go') || record.name.endsWith('_test.go')) continue;
    if (typeof record.path === 'string') files.push(record.path);
  }
  return { files: files.sort(), truncated: data.length >= CONTENTS_DIR_LIMIT };
};

const goDirectoryKind = (relative: string): 'agent' | 'provider' | 'gateway' | null => {
  if (!relative.endsWith('.go') || relative.endsWith('_test.go')) return null;
  if (relative.startsWith('internal/agent/') && !relative.slice('internal/agent/'.length).includes('/')) {
    return 'agent';
  }
  if (
    relative.startsWith('internal/provider/') &&
    !relative.slice('internal/provider/'.length).includes('/')
  ) {
    return 'provider';
  }
  if (
    relative.startsWith('internal/gateway/') &&
    !relative.slice('internal/gateway/'.length).includes('/')
  ) {
    return 'gateway';
  }
  return null;
};

const listDirectoriesViaTree = async (
  transport: Transport,
  repo: string,
  sha: string,
  token?: string,
): Promise<{ agentFiles: string[]; providerFiles: string[] }> => {
  const response = await fetchText(transport, treeUrl(repo, sha), apiHeaders(token));
  if (response.status !== 200) {
    throw new Error(`git tree returned ${response.status}`);
  }
  let data: unknown;
  try {
    data = JSON.parse(response.text);
  } catch {
    throw new Error('git tree is not JSON');
  }
  if (typeof data !== 'object' || data === null) throw new Error('git tree is not an object');
  const treePayload = data as { truncated?: unknown; tree?: unknown };
  if (treePayload.truncated === true) throw new Error('git tree is truncated');
  if (!Array.isArray(treePayload.tree)) throw new Error('git tree has no tree array');
  const agentFiles: string[] = [];
  const providerFiles: string[] = [];
  for (const entry of treePayload.tree) {
    if (typeof entry !== 'object' || entry === null) continue;
    const record = entry as { type?: unknown; path?: unknown };
    if (record.type !== 'blob' || typeof record.path !== 'string') continue;
    const kind = goDirectoryKind(record.path);
    if (kind === 'agent') agentFiles.push(record.path);
    else if (kind === 'provider') providerFiles.push(record.path);
  }
  return { agentFiles: agentFiles.sort(), providerFiles: providerFiles.sort() };
};

const fetchRaw = async (
  transport: Transport,
  repo: string,
  sha: string,
  path: string,
  optional = false,
): Promise<string | null> => {
  const response = await fetchText(transport, rawUrl(repo, sha, path), {
    'User-Agent': 'openchamber-magpie-usage-icons',
  });
  if (response.status === 404 && optional) return null;
  if (response.status !== 200) throw new Error(`raw ${path} returned ${response.status}`);
  return response.text;
};

const cString = (bytes: Uint8Array, start: number, length: number): string => {
  let end = start;
  const limit = Math.min(bytes.length, start + length);
  while (end < limit && bytes[end] !== 0) end += 1;
  return decode(bytes.subarray(start, end));
};

const parseOctal = (bytes: Uint8Array, start: number, length: number): number => {
  const text = cString(bytes, start, length).trim();
  if (text === '') return 0;
  if (!/^[0-7]+$/.test(text)) {
    throw new Error(`tar header has invalid octal value: ${JSON.stringify(text)}`);
  }
  const size = Number.parseInt(text, 8);
  if (!Number.isSafeInteger(size)) {
    throw new Error(`tar header octal value is not a safe integer: ${JSON.stringify(text)}`);
  }
  return size;
};

const parsePax = (text: string): Record<string, string> => {
  const records: Record<string, string> = {};
  let offset = 0;
  while (offset < text.length) {
    const space = text.indexOf(' ', offset);
    if (space === -1) break;
    const length = Number.parseInt(text.slice(offset, space), 10);
    if (!Number.isFinite(length) || length <= 0) break;
    const record = text.slice(offset, offset + length);
    const equal = record.indexOf('=');
    if (equal !== -1) {
      const key = record.slice(space - offset + 1, equal);
      records[key] = record.slice(equal + 1).replace(/\n$/, '');
    }
    offset += length;
  }
  return records;
};

type TarEntry = {
  path: string;
  data: Uint8Array;
};

export type TarStreamParserOptions = {
  maxEntries?: number;
  maxEntryBytes?: number;
  maxRetainedBytes?: number;
  shouldRetain?: (path: string) => boolean;
  onFile?: (path: string, data: Uint8Array | null) => void;
};

export type TarStreamParser = {
  push(chunk: Uint8Array): void;
  finish(): { globalComment?: string; entryCount: number; retainedBytes: number };
};

export type ArchiveStreamOptions = {
  maxStreamBytes?: number;
  maxRetainedBytes?: number;
  maxEntries?: number;
  maxEntryBytes?: number;
};

const EMPTY_BYTES = new Uint8Array(0);

const isBundleSourcePath = (relative: string): boolean =>
  goDirectoryKind(relative) !== null ||
  relative === 'internal/plugin/market.json' ||
  relative === PROVIDER_ICONS_JS;

const resolvePositiveLimit = (value: number | undefined, fallback: number): number =>
  value !== undefined && Number.isFinite(value) ? Math.max(1, Math.floor(value)) : fallback;

/**
 * Incremental 512-byte tar parser supporting ustar, `prefix`, GNU longname
 * (`L`), and PAX extended headers (`x` / `g`) across arbitrary chunk
 * boundaries. Non-whitelisted entries are skipped without allocating
 * persistent buffers.
 */
export const createTarStreamParser = (options: TarStreamParserOptions = {}): TarStreamParser => {
  const maxEntries = resolvePositiveLimit(options.maxEntries, MAX_TAR_ENTRIES);
  const maxEntryBytes = resolvePositiveLimit(options.maxEntryBytes, MAX_TAR_ENTRY_BYTES);
  const maxRetainedBytes =
    options.maxRetainedBytes === Number.POSITIVE_INFINITY
      ? Number.POSITIVE_INFINITY
      : resolvePositiveLimit(options.maxRetainedBytes, MAX_ARCHIVE_RETAINED_BYTES);
  const shouldRetain = options.shouldRetain;
  const onFile = options.onFile;

  const headerBuf = new Uint8Array(512);
  let headerFilled = 0;
  let state: 'header' | 'payload' | 'padding' | 'eof' = 'header';
  let entryCount = 0;
  let retainedBytes = 0;
  let longPath: string | undefined;
  let paxPath: string | undefined;
  let globalComment: string | undefined;

  let currentType = '';
  let currentHeaderPath = '';
  let currentEntryPath = '';
  let currentSize = 0;
  let remainingData = 0;
  let remainingPad = 0;
  let retainMode: 'meta' | 'file' | 'skip' = 'skip';
  let entryBuf: Uint8Array | null = null;
  let entryOffset = 0;

  const finalizeEntry = (): void => {
    if (currentType === 'L') {
      longPath = decode(entryBuf ?? EMPTY_BYTES).replace(/\0+$/, '');
    } else if (currentType === 'x' || currentType === 'g') {
      const pax = parsePax(decode(entryBuf ?? EMPTY_BYTES));
      if (pax.path) paxPath = pax.path;
      if (pax.comment) globalComment = pax.comment;
    } else if (currentType === '0' || currentType === '\0') {
      onFile?.(currentEntryPath, retainMode === 'file' ? (entryBuf ?? EMPTY_BYTES) : null);
      longPath = undefined;
      paxPath = undefined;
    } else {
      longPath = undefined;
      paxPath = undefined;
    }
    entryBuf = null;
    entryOffset = 0;
  };

  return {
    push(chunk: Uint8Array): void {
      let cursor = 0;
      while (cursor < chunk.byteLength) {
        if (state === 'eof') return;
        if (state === 'header') {
          const need = 512 - headerFilled;
          const take = Math.min(need, chunk.byteLength - cursor);
          headerBuf.set(chunk.subarray(cursor, cursor + take), headerFilled);
          headerFilled += take;
          cursor += take;
          if (headerFilled < 512) continue;
          headerFilled = 0;

          let allZero = true;
          for (let i = 0; i < 512; i += 1) {
            if (headerBuf[i] !== 0) {
              allZero = false;
              break;
            }
          }
          if (allZero) {
            state = 'eof';
            return;
          }

          entryCount += 1;
          if (entryCount > maxEntries) {
            throw new Error(`tar archive exceeds entry limit of ${maxEntries}`);
          }

          const size = parseOctal(headerBuf, 124, 12);
          const type = String.fromCharCode(headerBuf[156] ?? 0);
          const name = cString(headerBuf, 0, 100);
          const prefix = cString(headerBuf, 345, 155);
          const headerPath = prefix ? `${prefix}/${name}` : name;
          const isMeta = type === 'L' || type === 'x' || type === 'g';
          const isFile = type === '0' || type === '\0';
          const entryPath = isFile ? (longPath ?? paxPath ?? headerPath) : headerPath;

          if (isMeta) {
            if (size > maxEntryBytes) {
              throw new Error(
                `tar entry ${headerPath || '(unnamed)'} size ${size} exceeds entry limit of ${maxEntryBytes} bytes`,
              );
            }
            retainMode = 'meta';
          } else if (isFile) {
            const retain = !shouldRetain || shouldRetain(entryPath);
            if (retain) {
              if (size > maxEntryBytes) {
                throw new Error(
                  `tar entry ${entryPath || '(unnamed)'} size ${size} exceeds entry limit of ${maxEntryBytes} bytes`,
                );
              }
              retainedBytes += size;
              if (retainedBytes > maxRetainedBytes) {
                throw new Error(
                  `tar archive exceeds retained content limit of ${maxRetainedBytes} bytes`,
                );
              }
              retainMode = 'file';
            } else {
              retainMode = 'skip';
            }
          } else {
            retainMode = 'skip';
          }

          currentType = type;
          currentHeaderPath = headerPath;
          currentEntryPath = entryPath;
          currentSize = size;
          remainingData = size;
          remainingPad = (512 - (size % 512)) % 512;
          entryOffset = 0;
          entryBuf =
            retainMode === 'skip'
              ? null
              : size === 0
                ? EMPTY_BYTES
                : new Uint8Array(size);

          if (size === 0) {
            finalizeEntry();
            state = 'header';
          } else {
            state = 'payload';
          }
        } else if (state === 'payload') {
          const take = Math.min(remainingData, chunk.byteLength - cursor);
          if (entryBuf !== null) {
            entryBuf.set(chunk.subarray(cursor, cursor + take), entryOffset);
            entryOffset += take;
          }
          cursor += take;
          remainingData -= take;
          if (remainingData === 0) {
            finalizeEntry();
            state = remainingPad > 0 ? 'padding' : 'header';
          }
        } else {
          const take = Math.min(remainingPad, chunk.byteLength - cursor);
          cursor += take;
          remainingPad -= take;
          if (remainingPad === 0) {
            state = 'header';
          }
        }
      }
    },
    finish(): { globalComment?: string; entryCount: number; retainedBytes: number } {
      if (state === 'payload' && remainingData > 0) {
        throw new Error(
          `tar entry ${currentHeaderPath || '(unnamed)'} size ${currentSize} exceeds archive bounds`,
        );
      }
      return { globalComment, entryCount, retainedBytes };
    },
  };
};

/** Minimal ustar/pax reader: GitHub codeload archives use these headers. */
export const parseTar = (bytes: Uint8Array): TarEntry[] => {
  const entries: TarEntry[] = [];
  const parser = createTarStreamParser({
    maxEntries: MAX_TAR_ENTRIES,
    maxEntryBytes: MAX_TAR_ENTRY_BYTES,
    maxRetainedBytes: Number.POSITIVE_INFINITY,
    onFile(path, data) {
      entries.push({ path, data: data ?? EMPTY_BYTES });
    },
  });
  parser.push(bytes);
  parser.finish();
  return entries;
};

export const archiveUrl = (repo: string, ref: string): string =>
  `https://codeload.github.com/${repo}/tar.gz/${
    /^[0-9a-f]{40}$/.test(ref) ? ref : `refs/heads/${ref}`
  }`;

const archiveHeaders = (): Record<string, string> => ({
  Accept: 'application/x-gzip',
  'User-Agent': 'openchamber-magpie-usage-icons',
});

const createBundleTarExtractor = (options: ArchiveStreamOptions = {}) => {
  let firstFilePath: string | undefined;
  let root = '';
  let prefix = '';
  const texts = new Map<string, string>();

  const recordFirst = (entryPath: string): void => {
    if (firstFilePath !== undefined) return;
    firstFilePath = entryPath;
    const normalized = entryPath.replace(/^\.\//, '');
    root = normalized.split('/')[0] ?? '';
    prefix = root ? `${root}/` : '';
  };

  const parser = createTarStreamParser({
    maxEntries: options.maxEntries,
    maxEntryBytes: options.maxEntryBytes,
    maxRetainedBytes: options.maxRetainedBytes,
    shouldRetain(entryPath) {
      recordFirst(entryPath);
      if (!prefix) return false;
      const normalized = entryPath.replace(/^\.\//, '');
      if (!normalized.startsWith(prefix)) return false;
      return isBundleSourcePath(normalized.slice(prefix.length));
    },
    onFile(entryPath, data) {
      recordFirst(entryPath);
      if (data === null || !prefix) return;
      const normalized = entryPath.replace(/^\.\//, '');
      if (!normalized.startsWith(prefix)) return;
      const relative = normalized.slice(prefix.length);
      if (isBundleSourcePath(relative)) {
        texts.set(relative, decode(data));
      }
    },
  });

  return {
    push(chunk: Uint8Array): void {
      parser.push(chunk);
    },
    finalize(): SourceBundle {
      const { globalComment } = parser.finish();
      if (firstFilePath === undefined) throw new Error('codeload archive is empty');
      // Branch archives are named `<repo>-<branch>`; commit archives end in the
      // sha, and git archive's pax global header carries the sha either way.
      const rootSha = /([0-9a-f]{40})$/.exec(root)?.[1];
      const headerSha = globalComment ? /([0-9a-f]{40})/.exec(globalComment)?.[1] : undefined;
      const sha = rootSha ?? headerSha;
      if (!sha) throw new Error('codeload archive has no commit sha');
      if (root === '') throw new Error('codeload archive has no root directory');
      if (texts.size === 0) throw new Error('codeload archive has no source files');
      return {
        sha,
        agentFiles: [...texts.keys()]
          .filter((path) => path.startsWith('internal/agent/'))
          .sort(),
        providerFiles: [...texts.keys()]
          .filter((path) => path.startsWith('internal/provider/'))
          .sort(),
        gatewayFiles: [...texts.keys()]
          .filter((path) => path.startsWith('internal/gateway/'))
          .sort(),
        texts,
      };
    },
  };
};

/**
 * Read one codeload snapshot from a buffered gzip payload. GitHub names the
 * root `<repo>-<sha>`; the sha is read from that root (or the PAX global
 * comment), so the archive cannot silently mix two commits.
 */
export const bundleFromArchive = (
  _repo: string,
  bytes: Uint8Array,
  maxUncompressedBytes = MAX_ARCHIVE_UNCOMPRESSED_BYTES,
): SourceBundle => {
  const outputLimit = resolvePositiveLimit(maxUncompressedBytes, MAX_ARCHIVE_UNCOMPRESSED_BYTES);
  let tar: Uint8Array;
  try {
    tar = new Uint8Array(gunzipSync(bytes, { maxOutputLength: outputLimit }));
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === 'ERR_BUFFER_TOO_LARGE') {
      throw new Error(`codeload archive exceeds uncompressed limit of ${outputLimit} bytes`);
    }
    throw new Error('codeload archive is not gzip');
  }
  const extractor = createBundleTarExtractor();
  extractor.push(tar);
  return extractor.finalize();
};

const waitForGunzipDrain = (gunzip: ReturnType<typeof createGunzip>): Promise<void> =>
  new Promise<void>((resolve) => {
    const done = (): void => {
      gunzip.off('drain', done);
      gunzip.off('error', done);
      gunzip.off('close', done);
      resolve();
    };
    gunzip.once('drain', done);
    gunzip.once('error', done);
    gunzip.once('close', done);
  });

/**
 * Stream-decompress a codeload `.tar.gz` archive and extract only the
 * whitelisted Go/JSON/JS sources needed for icon generation.
 */
export const bundleFromArchiveStream = async (
  _repo: string,
  stream: ReadableStream<Uint8Array>,
  options: ArchiveStreamOptions = {},
): Promise<SourceBundle> => {
  const streamLimit = resolvePositiveLimit(options.maxStreamBytes, MAX_ARCHIVE_STREAM_BYTES);
  const extractor = createBundleTarExtractor(options);
  const gunzip = createGunzip();
  const reader = stream.getReader();

  let totalUncompressedBytes = 0;
  let totalCompressedBytes = 0;
  let abortError: Error | null = null;
  let cancelPromise: Promise<unknown> | null = null;
  let settled = false;
  let resolveDone!: () => void;
  let rejectDone!: (error: Error) => void;
  const donePromise = new Promise<void>((resolve, reject) => {
    resolveDone = resolve;
    rejectDone = reject;
  });

  const abort = (error: Error): void => {
    if (!abortError) abortError = error;
    if (!gunzip.destroyed) gunzip.destroy();
    if (!cancelPromise) {
      cancelPromise = reader.cancel(error).catch(() => undefined);
    }
    if (!settled) {
      settled = true;
      rejectDone(abortError);
    }
  };

  gunzip.on('data', (chunk: Uint8Array) => {
    if (abortError) return;
    totalUncompressedBytes += chunk.byteLength;
    if (totalUncompressedBytes > streamLimit) {
      abort(new Error(`codeload archive exceeds uncompressed limit of ${streamLimit} bytes`));
      return;
    }
    try {
      extractor.push(chunk);
    } catch (error) {
      abort(error instanceof Error ? error : new Error(String(error)));
    }
  });

  gunzip.on('error', () => {
    if (abortError) {
      if (!settled) {
        settled = true;
        rejectDone(abortError);
      }
      return;
    }
    abort(new Error('codeload archive is not gzip'));
  });

  gunzip.on('end', () => {
    if (abortError || settled) return;
    settled = true;
    resolveDone();
  });

  try {
    while (!abortError) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      totalCompressedBytes += value.byteLength;
      if (abortError) break;
      if (!gunzip.write(value)) {
        await waitForGunzipDrain(gunzip);
      }
    }
    if (!abortError) {
      if (totalCompressedBytes === 0) {
        abort(new Error('codeload archive is not gzip'));
      } else {
        gunzip.end();
      }
    }
    await donePromise;
  } catch (error) {
    const err = abortError ?? (error instanceof Error ? error : new Error(String(error)));
    abort(err);
    throw err;
  } finally {
    if (cancelPromise) {
      await cancelPromise;
    }
    try {
      reader.releaseLock();
    } catch {
      // Already released.
    }
    if (!gunzip.destroyed) gunzip.destroy();
  }

  return extractor.finalize();
};

const bytesToStream = (bytes: Uint8Array): ReadableStream<Uint8Array> =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      if (bytes.byteLength > 0) controller.enqueue(bytes);
      controller.close();
    },
  });

const loadBundleViaArchive = async (
  transport: Transport,
  repo: string,
  ref: string,
): Promise<SourceBundle> => {
  const url = archiveUrl(repo, ref);
  if (transport.getStream) {
    const response = await transport.getStream(url, archiveHeaders(), {
      maxBytes: MAX_ARCHIVE_COMPRESSED_BYTES,
    });
    if (response.status !== 200) {
      await response.body.cancel().catch(() => undefined);
      throw new Error(`codeload ${ref} returned ${response.status}`);
    }
    return bundleFromArchiveStream(repo, response.body);
  }
  const response = await transport.get(url, archiveHeaders());
  if (response.status !== 200) throw new Error(`codeload ${ref} returned ${response.status}`);
  return bundleFromArchiveStream(repo, bytesToStream(response.body));
};

const GATEWAY_CONSTANT_FILES = ['internal/gateway/science.go'] as const;

const loadBundleViaContents = async (
  transport: Transport,
  repo: string,
  sha: string,
  concurrency: number,
  token?: string,
): Promise<SourceBundle> => {
  const [agentListing, providerListing, optionalGateway] = await Promise.all([
    listDirectory(transport, repo, sha, 'internal/agent', token),
    listDirectory(transport, repo, sha, 'internal/provider', token),
    Promise.all(
      GATEWAY_CONSTANT_FILES.map(async (path) => ({
        path,
        text: await fetchRaw(transport, repo, sha, path, true),
      })),
    ),
  ]);
  let agentFiles = agentListing.files;
  let providerFiles = providerListing.files;
  if (agentListing.truncated || providerListing.truncated) {
    const fullTree = await listDirectoriesViaTree(transport, repo, sha, token);
    agentFiles = fullTree.agentFiles;
    providerFiles = fullTree.providerFiles;
  }
  const paths = [
    ...agentFiles,
    ...providerFiles,
    'internal/provider/presets.go',
    'internal/plugin/market.json',
    PROVIDER_ICONS_JS,
  ];
  const unique = [...new Set(paths)].sort();
  const values = await mapLimit(unique, concurrency, async (path) => ({
    path,
    // market.json is required (its 404 must fall back to codeload); the JS
    // asset is optional so an upstream layout change does not break a sync.
    text: (await fetchRaw(transport, repo, sha, path, path === PROVIDER_ICONS_JS)) ?? '',
  }));
  const texts = new Map(values.map((value) => [value.path, value.text]));
  const gatewayFiles: string[] = [];
  for (const entry of optionalGateway) {
    if (entry.text !== null) {
      gatewayFiles.push(entry.path);
      texts.set(entry.path, entry.text);
    }
  }
  gatewayFiles.sort();
  return {
    sha,
    agentFiles,
    providerFiles,
    gatewayFiles,
    texts,
  };
};

/**
 * Sources for a full generation. A codeload snapshot pinned to the same sha is
 * the fallback when the contents API is unavailable; a failure in both is an
 * upstream error, and the caller then keeps the last complete pair.
 */
const loadBundle = async (args: {
  transport: Transport;
  repo: string;
  sha: string;
  concurrency: number;
  snapshot?: SourceBundle;
  token?: string;
  log: Logger;
}): Promise<SourceBundle> => {
  if (args.snapshot) {
    if (args.snapshot.sha !== args.sha) {
      throw new Error(`snapshot sha ${args.snapshot.sha} != ${args.sha}`);
    }
    return args.snapshot;
  }
  try {
    return await loadBundleViaContents(args.transport, args.repo, args.sha, args.concurrency, args.token);
  } catch (contentsError) {
    args.log(`contents unavailable (${(contentsError as Error).message}); trying codeload ${args.sha}`);
    const archive = await loadBundleViaArchive(args.transport, args.repo, args.sha);
    if (archive.sha !== args.sha) {
      throw new Error(`codeload sha ${archive.sha} != ${args.sha}`);
    }
    return archive;
  }
};

const headerComment = (sha: string): string =>
  [
    '/**',
    ' * Generated by tools/icons/sync.ts from yetone/magpie main.',
    ` * Upstream: yetone/magpie@${sha}`,
    ' * The icons belong to their respective owners; magpie\'s icon set is MIT.',
    ' * Do not edit by hand.',
    ' */',
  ].join('\n');

const buildSharedSource = (
  sha: string,
  providerIcons: Record<string, string>,
  iconNames: readonly string[],
): string => {
  const sortedIcons = sortedRecord(providerIcons);
  const lines = [
    headerComment(sha),
    '',
    `export const SOURCE_SHA = ${escapeForSingleLine(sha)};`,
    '',
    'export const ICON_NAMES: readonly string[] = [',
    ...iconNames.map((name) => `  ${escapeForSingleLine(name)},`),
    '];',
    '',
    'export const PROVIDER_ICONS: Readonly<Record<string, string>> = {',
    ...Object.entries(sortedIcons).map(
      ([id, icon]) => `  ${formatPropertyKey(id)}: ${escapeForSingleLine(icon)},`,
    ),
    '};',
    '',
  ];
  return lines.join('\n');
};

/**
 * Generated logo keys. Every bitmap gets its extensionless name plus a
 * `<name>.png` alias, because `logoFor` tries id, id-color, then id.png. SVGs
 * get only their extensionless name: a `.png` alias on an SVG would make the
 * colour rule ambiguous. ICON_NAMES and GENERATED_LOGOS both use this exact
 * list so a name can never be present in one and absent from the other.
 */
const generatedLogoKeys = (assets: readonly Asset[]): string[] => {
  const keys = new Set(assets.map((asset) => asset.name));
  for (const asset of assets) {
    if (asset.kind !== 'png' || asset.name.endsWith('.png')) continue;
    const alias = `${asset.name}.png`;
    if (!keys.has(alias)) keys.add(alias);
  }
  return [...keys].sort(compareStrings);
};

const NEUTRAL_COLOR_KEYWORDS = new Set([
  'none',
  'transparent',
  'currentcolor',
  'inherit',
  'initial',
  'unset',
  'context-fill',
  'context-stroke',
  'black',
  'white',
  'gray',
  'grey',
  'darkgray',
  'darkgrey',
  'dimgray',
  'dimgrey',
  'lightgray',
  'lightgrey',
  'silver',
  'gainsboro',
  'whitesmoke',
]);

/** Max channel spread (0–255) still treated as achromatic/near-achromatic neutral gray. */
const NEUTRAL_CHROMA_TOLERANCE = 10;

const parsePositiveSvgLength = (raw: string | undefined): string | null => {
  if (!raw) return null;
  const trimmed = raw.trim();
  const match = /^(\d+(?:\.\d+)?|\.\d+)(?:px)?$/i.exec(trimmed);
  if (!match) return null;
  const numeric = Number.parseFloat(match[1]!);
  if (!Number.isFinite(numeric) || numeric <= 0) return null;
  return match[1]!;
};

/**
 * Ensure the root `<svg>` element carries a `viewBox`. When `viewBox` is absent
 * and positive numeric `width` and `height` attributes exist, synthesizes
 * `viewBox="0 0 <width> <height>"`.
 */
export const normalizeSvgViewBox = (svg: string): string => {
  const openTagMatch = /<svg\b[^>]*>/i.exec(svg);
  if (!openTagMatch) return svg;
  const openTag = openTagMatch[0];
  if (/(?:^|\s)viewBox\s*=/i.test(openTag)) return svg;

  const widthMatch = /(?:^|\s)width\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(openTag);
  const heightMatch = /(?:^|\s)height\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(openTag);
  const width = parsePositiveSvgLength(widthMatch?.[1] ?? widthMatch?.[2]);
  const height = parsePositiveSvgLength(heightMatch?.[1] ?? heightMatch?.[2]);
  if (!width || !height) return svg;

  const normalizedTag = openTag.replace(/(\s*\/?>)$/, ` viewBox="0 0 ${width} ${height}"$1`);
  return (
    svg.slice(0, openTagMatch.index) +
    normalizedTag +
    svg.slice(openTagMatch.index + openTag.length)
  );
};

const parseAlpha = (raw: string | undefined): number => {
  if (!raw) return 1;
  const trimmed = raw.trim();
  if (trimmed.endsWith('%')) {
    const value = Number.parseFloat(trimmed.slice(0, -1));
    return Number.isFinite(value) ? value / 100 : 1;
  }
  const value = Number.parseFloat(trimmed);
  return Number.isFinite(value) ? value : 1;
};

const parseRgbChannel = (raw: string): number | null => {
  const trimmed = raw.trim();
  if (trimmed.endsWith('%')) {
    const value = Number.parseFloat(trimmed.slice(0, -1));
    return Number.isFinite(value) ? (value / 100) * 255 : null;
  }
  const value = Number.parseFloat(trimmed);
  return Number.isFinite(value) ? value : null;
};

const parseUnitChannel = (raw: string): number | null => {
  const trimmed = raw.trim();
  if (trimmed.endsWith('%')) {
    const value = Number.parseFloat(trimmed.slice(0, -1));
    return Number.isFinite(value) ? value / 100 : null;
  }
  const value = Number.parseFloat(trimmed);
  return Number.isFinite(value) ? value : null;
};

const isNonNeutralColorValue = (rawValue: string): boolean => {
  const cleaned = rawValue
    .replace(/\s*!important\s*$/i, '')
    .replace(/^url\([^)]*\)\s*/i, '')
    .trim();
  if (cleaned === '') return false;

  const lower = cleaned.toLowerCase();
  if (NEUTRAL_COLOR_KEYWORDS.has(lower)) return false;

  const hexMatch = /^#([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(lower);
  if (hexMatch) {
    const hex = hexMatch[1]!;
    let r: number;
    let g: number;
    let b: number;
    let a = 255;
    if (hex.length === 3 || hex.length === 4) {
      r = Number.parseInt(hex[0]! + hex[0]!, 16);
      g = Number.parseInt(hex[1]! + hex[1]!, 16);
      b = Number.parseInt(hex[2]! + hex[2]!, 16);
      if (hex.length === 4) a = Number.parseInt(hex[3]! + hex[3]!, 16);
    } else {
      r = Number.parseInt(hex.slice(0, 2), 16);
      g = Number.parseInt(hex.slice(2, 4), 16);
      b = Number.parseInt(hex.slice(4, 6), 16);
      if (hex.length === 8) a = Number.parseInt(hex.slice(6, 8), 16);
    }
    if (a === 0) return false;
    return Math.max(r, g, b) - Math.min(r, g, b) > NEUTRAL_CHROMA_TOLERANCE;
  }

  const rgbMatch = /^rgba?\(\s*([^)]+)\s*\)$/i.exec(lower);
  if (rgbMatch) {
    const parts = rgbMatch[1]!.split(/[\s,/]+/).filter(Boolean);
    if (parts.length >= 3) {
      const r = parseRgbChannel(parts[0]!);
      const g = parseRgbChannel(parts[1]!);
      const b = parseRgbChannel(parts[2]!);
      const a = parseAlpha(parts[3]);
      if (r !== null && g !== null && b !== null) {
        if (a <= 0) return false;
        return Math.max(r, g, b) - Math.min(r, g, b) > NEUTRAL_CHROMA_TOLERANCE;
      }
    }
    return false;
  }

  const hslMatch = /^hsla?\(\s*([^)]+)\s*\)$/i.exec(lower);
  if (hslMatch) {
    const parts = hslMatch[1]!.split(/[\s,/]+/).filter(Boolean);
    if (parts.length >= 3) {
      const s = Number.parseFloat(parts[1]!.replace(/%$/, ''));
      const l = Number.parseFloat(parts[2]!.replace(/%$/, ''));
      const a = parseAlpha(parts[3]);
      if (Number.isFinite(s) && Number.isFinite(l)) {
        if (a <= 0) return false;
        if (l <= 0 || l >= 100 || s <= 4) return false;
        return true;
      }
    }
    return false;
  }

  const colorFnMatch = /^color\(\s*[a-z0-9-]+\s+([^)]+)\s*\)$/i.exec(lower);
  if (colorFnMatch) {
    const parts = colorFnMatch[1]!.split(/[\s/]+/).filter(Boolean);
    if (parts.length >= 3) {
      const r = parseUnitChannel(parts[0]!);
      const g = parseUnitChannel(parts[1]!);
      const b = parseUnitChannel(parts[2]!);
      const a = parseAlpha(parts[3]);
      if (r !== null && g !== null && b !== null) {
        if (a <= 0) return false;
        return Math.max(r, g, b) - Math.min(r, g, b) > NEUTRAL_CHROMA_TOLERANCE / 255;
      }
    }
    return false;
  }

  // Named CSS colors other than the neutral keywords above are chromatic.
  return /^[a-z]+$/i.test(lower);
};

const styleBlockHasNonNeutralColor = (declarations: string): boolean => {
  for (const decl of declarations.split(';')) {
    const colon = decl.indexOf(':');
    if (colon === -1) continue;
    const prop = decl.slice(0, colon).trim().toLowerCase();
    if (prop !== 'fill' && prop !== 'stroke' && prop !== 'stop-color') continue;
    if (isNonNeutralColorValue(decl.slice(colon + 1))) return true;
  }
  return false;
};

/**
 * Returns true when an SVG contains any non-neutral brand color in `fill`,
 * `stroke`, or `stop-color` attributes, inline `style` attributes, or `<style>`
 * blocks. Neutral values (`none`, `transparent`, `currentColor`, black, white,
 * and achromatic/near-achromatic grays) return false so monochrome icons keep
 * rendering through `.quo-mask` and adapting to theme colors.
 */
export const hasNonNeutralSvgColor = (svg: string): boolean => {
  const withoutComments = svg.replace(/<!--[\s\S]*?-->/g, '');

  for (const match of withoutComments.matchAll(
    /(?:^|\s)(?:fill|stroke|stop-color)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi,
  )) {
    const value = match[1] ?? match[2] ?? '';
    if (isNonNeutralColorValue(value)) return true;
  }

  for (const match of withoutComments.matchAll(
    /(?:^|\s)style\s*=\s*(?:"([^"]*)"|'([^']*)')/gi,
  )) {
    const style = match[1] ?? match[2] ?? '';
    if (styleBlockHasNonNeutralColor(style)) return true;
  }

  for (const match of withoutComments.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)) {
    const cssText = (match[1] ?? '').replace(/\/\*[\s\S]*?\*\//g, '');
    for (const block of cssText.matchAll(/\{([^}]*)\}/g)) {
      if (styleBlockHasNonNeutralColor(block[1] ?? '')) return true;
    }
  }

  return false;
};

const PNG_STRIP_CHUNKS = new Set([
  'tEXt',
  'iTXt',
  'zTXt',
  'eXIf',
  'tIME',
  'pHYs',
  'bKGD',
  'orNT',
]);

/**
 * Losslessly strip strictly non-rendering ancillary metadata chunks from a PNG
 * while preserving all image data and color-profile chunks. Returns the input
 * unchanged if the bytes do not form a complete chunked PNG (e.g. minimal
 * synthetic test fixtures).
 */
export const stripPngMetadata = (bytes: Uint8Array): Uint8Array => {
  if (bytes.length < 33) return bytes;
  for (let i = 0; i < PNG_SIGNATURE.length; i += 1) {
    if (bytes[i] !== PNG_SIGNATURE[i]) return bytes;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const kept: Uint8Array[] = [bytes.subarray(0, 8)];
  let offset = 8;
  let sawEnd = false;
  let stripped = false;
  while (offset + 12 <= bytes.length) {
    const length = view.getUint32(offset, false);
    const chunkEnd = offset + 12 + length;
    if (chunkEnd > bytes.length) return bytes;
    const type = String.fromCharCode(
      bytes[offset + 4]!,
      bytes[offset + 5]!,
      bytes[offset + 6]!,
      bytes[offset + 7]!,
    );
    if (PNG_STRIP_CHUNKS.has(type)) {
      stripped = true;
    } else {
      kept.push(bytes.subarray(offset, chunkEnd));
    }
    offset = chunkEnd;
    if (type === 'IEND') {
      sawEnd = true;
      break;
    }
  }
  if (!sawEnd || !stripped) return bytes;
  const total = kept.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let pos = 0;
  for (const part of kept) {
    out.set(part, pos);
    pos += part.length;
  }
  return out;
};

/**
 * Compact an SVG document without altering its visual geometry or embedded
 * raster data URIs: remove XML declarations, comments, `<metadata>` blocks,
 * redundant inter-tag whitespace, and excess decimal precision on coordinates.
 */
export const optimizeSvg = (svg: string): string => {
  const placeholders: string[] = [];
  const masked = svg.replace(/data:image\/[^"'()]+/g, (match) => {
    const idx = placeholders.push(match) - 1;
    return `__DATA_URI_${idx}__`;
  });
  const cleaned = masked
    .replace(/<\?xml[^>]*\?>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<metadata[\s\S]*?<\/metadata>/gi, '')
    .replace(/(?<![0-9.])([1-9]\d*\.\d{4,})(?![0-9.])/g, (match) => String(Number(Number(match).toFixed(2))))
    .replace(/(?<![0-9.])(0\.\d{5,})(?![0-9.])/g, (match) => String(Number(Number(match).toFixed(4))))
    .replace(/>\s+</g, '><')
    .replace(/\s{2,}/g, ' ')
    .trim();
  return cleaned.replace(/__DATA_URI_(\d+)__/g, (_, index) => placeholders[Number(index)]!);
};

const buildPanelSource = (sha: string, assets: readonly Asset[]): string => {
  const sorted = [...assets].sort((left, right) => compareStrings(left.name, right.name));
  const declarations: string[] = [];
  const variables = new Map<string, string>();

  sorted.forEach((asset, index) => {
    const variable = `LOGO_${index}`;
    variables.set(asset.name, variable);
    if (asset.kind === 'png') {
      const base64 = Buffer.from(stripPngMetadata(asset.bytes)).toString('base64');
      declarations.push(
        `const ${variable}: GeneratedLogo = { color: true, dataUrl: ${escapeForSingleLine(
          `data:image/png;base64,${base64}`,
        )} };`,
      );
    } else {
      const svg = normalizeSvgViewBox(optimizeSvg(decode(asset.bytes)));
      const color = asset.name.endsWith('-color') || hasNonNeutralSvgColor(svg);
      declarations.push(
        `const ${variable}: GeneratedLogo = { color: ${color}, svg: ${escapeForSingleLine(
          svg,
        )} };`,
      );
    }
  });

  const entries = generatedLogoKeys(sorted).map((key) => {
    const base = key.endsWith('.png') ? key.slice(0, -4) : key;
    const variable = variables.get(base);
    if (!variable) throw new Error(`generated logo ${key} has no asset`);
    return `  ${formatPropertyKey(key)}: ${variable},`;
  });

  return [
    headerComment(sha),
    '',
    'export type GeneratedLogo = { svg?: string; dataUrl?: string; color: boolean };',
    '',
    ...declarations,
    '',
    'export const GENERATED_LOGOS: Readonly<Record<string, GeneratedLogo>> = {',
    ...entries,
    '};',
    '',
  ].join('\n');
};

const generatedSha = (text: string | null): string | undefined => {
  if (!text) return undefined;
  const match = /export const SOURCE_SHA = "([0-9a-f]{40})"/.exec(text);
  return match?.[1];
};

const generatedPanelSha = (text: string | null): string | undefined => {
  if (!text) return undefined;
  const match = /Upstream:\s*yetone\/magpie@([0-9a-f]{40})/.exec(text);
  return match?.[1];
};

/** Cache manifest paths are project-relative; absolute machine paths are omitted. */
const cacheManifestPaths = (cwd: string, paths: readonly string[]): string[] => {
  const normalize = (value: string): string => value.replace(/\\/g, '/');
  const base = normalize(cwd).replace(/\/$/, '');
  const baseFold = base.toLowerCase();
  const out: string[] = [];
  for (const path of paths) {
    const normalized = normalize(path);
    const fold = normalized.toLowerCase();
    if (fold === baseFold) continue;
    if (fold.startsWith(`${baseFold}/`)) {
      out.push(normalized.slice(base.length + 1));
      continue;
    }
    if (normalized.startsWith('/') || /^[A-Za-z]:\//.test(normalized)) continue;
    out.push(normalized);
  }
  return [...new Set(out)];
};

/** Public read-only view, used by the test preload to reject a half-written pair. */
export const inspectGeneratedPair = async (
  options: { runtime?: Runtime; sharedPath?: string; panelPath?: string } = {},
): Promise<GeneratedPair> =>
  readGeneratedPair(
    options.runtime ?? createRuntime(),
    options.sharedPath ?? SHARED_GENERATED,
    options.panelPath ?? PANEL_GENERATED,
  );

/**
 * The two generated files are one deliverable. A shared file alone is not a
 * reason to skip or fall back: the panel file must exist and carry the same
 * source sha, or a half-written pair would be treated as usable.
 */
const readGeneratedPair = async (
  runtime: Runtime,
  sharedPath: string,
  panelPath: string,
): Promise<GeneratedPair> => {
  const [shared, panel] = await Promise.all([
    runtime.readText(sharedPath),
    runtime.readText(panelPath),
  ]);
  const sharedSha = generatedSha(shared);
  const panelSha = generatedPanelSha(panel);
  return {
    complete: Boolean(sharedSha && panelSha && sharedSha === panelSha),
    sha: sharedSha ?? panelSha,
    shared,
    panel,
  };
};

const parseLockFile = (text: string | null): { pid?: number; token?: string } => {
  if (!text) return {};
  try {
    const data = JSON.parse(text) as { pid?: unknown; token?: unknown };
    return {
      pid: typeof data.pid === 'number' ? data.pid : undefined,
      token: typeof data.token === 'string' ? data.token : undefined,
    };
  } catch {
    return {};
  }
};

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Runtime-backed lock for the sync; it is the same file the test preload takes,
 * so a manual `icons:sync` waits for a running test run (and vice versa) rather
 * than racing the two generated files. `waitMs` bounds the wait.
 */
const acquireSyncLock = async (
  runtime: Runtime,
  path: string,
  staleMs: number,
  waitMs: number,
  onWait?: () => void,
): Promise<{ token: string } | null> => {
  const token = `${runtime.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  const body = JSON.stringify({ pid: process.pid, token, startedAt: runtime.now() });
  const deadline = runtime.now() + Math.max(0, waitMs);
  let announced = false;
  let staleRetries = 0;
  for (;;) {
    const created = await runtime.createExclusive(path, body);
    if (created) return { token };
    const [info, text] = await Promise.all([runtime.stat(path), runtime.readText(path)]);
    const lock = parseLockFile(text);
    // A trusted, live pid owns the lock even when a slow full sync outlives the
    // stale window. mtime only decides for locks with no usable pid.
    const dead = lock.pid !== undefined && !runtime.pidAlive(lock.pid);
    const expired = !info || (lock.pid === undefined && runtime.now() - info.mtimeMs > staleMs);
    if (dead || expired) {
      if (staleRetries >= 2) return null;
      staleRetries += 1;
      await runtime.remove(path);
      continue;
    }
    if (runtime.now() >= deadline) return null;
    if (!announced) {
      announced = true;
      onWait?.();
    }
    await sleep(Math.min(500, Math.max(1, deadline - runtime.now())));
  }
};

const releaseSyncLock = async (
  runtime: Runtime,
  path: string,
  handle: { token: string } | null,
): Promise<void> => {
  if (!handle) return;
  const current = parseLockFile(await runtime.readText(path));
  // Strict token match: never delete a lock whose token is missing or differs.
  if (current.token !== handle.token) return;
  await runtime.remove(path).catch(() => undefined);
};

const restoreFile = async (
  runtime: Runtime,
  path: string,
  previous: string | null,
): Promise<void> => {
  if (previous === null) {
    await runtime.remove(path).catch(() => undefined);
    return;
  }
  await runtime.writeText(path, previous);
};

const restoreBytes = async (
  runtime: Runtime,
  path: string,
  previous: Uint8Array | null,
): Promise<void> => {
  if (previous === null) {
    await runtime.remove(path).catch(() => undefined);
    return;
  }
  await runtime.writeBytes(path, previous);
};

const commitGenerated = async (args: {
  runtime: Runtime;
  sharedPath: string;
  panelPath: string;
  panelBundlePath: string;
  shared: string;
  panel: string;
  build: boolean;
  buildCommand: readonly string[];
  log: Logger;
}): Promise<{ built: boolean }> => {
  const { runtime, sharedPath, panelPath, panelBundlePath, shared, panel } = args;
  const previousShared = await runtime.readText(sharedPath);
  const previousPanel = await runtime.readText(panelPath);
  const previousBundle = args.build ? await runtime.readBytes(panelBundlePath) : null;

  let sharedTemp: string | null = null;
  let panelTemp: string | null = null;
  let sharedMoved = false;
  let panelMoved = false;
  let built = false;
  try {
    sharedTemp = await runtime.stageText(sharedPath, shared);
    panelTemp = await runtime.stageText(panelPath, panel);
    await runtime.rename(sharedTemp, sharedPath);
    sharedMoved = true;
    sharedTemp = null;
    await runtime.rename(panelTemp, panelPath);
    panelMoved = true;
    panelTemp = null;
    if (args.build) {
      const result = await runtime.spawn(
        args.buildCommand[0] ?? 'bun',
        args.buildCommand.slice(1),
        runtime.cwd,
        BUILD_TIMEOUT_MS,
      );
      if (result.code !== 0) {
        throw new Error(
          `build failed (${result.code}): ${(result.stderr || result.stdout).trim().slice(0, 2000)}`,
        );
      }
      built = true;
    }
    return { built };
  } catch (error) {
    if (sharedTemp) await runtime.remove(sharedTemp).catch(() => undefined);
    if (panelTemp) await runtime.remove(panelTemp).catch(() => undefined);
    if (panelMoved) await restoreFile(runtime, panelPath, previousPanel).catch(() => undefined);
    if (sharedMoved) await restoreFile(runtime, sharedPath, previousShared).catch(() => undefined);
    if (args.build) await restoreBytes(runtime, panelBundlePath, previousBundle).catch(() => undefined);
    throw error;
  }
};

const newCounts = (
  presets: number,
  agents: number,
  marketProviders: number,
  movedCards: number,
  moreIcons: number,
  downloadedIcons: number,
  providerIcons: number,
): SyncCounts => ({
  presets,
  agents,
  marketProviders,
  movedCards,
  moreIcons,
  downloadedIcons,
  providerIcons,
});

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** Reject a 200 response that is HTML, a 404 page, or an empty body. */
const validateAssetBody = (file: string, bytes: Uint8Array): void => {
  if (file.endsWith('.png')) {
    if (
      bytes.length < PNG_SIGNATURE.length ||
      !PNG_SIGNATURE.every((byte, index) => bytes[index] === byte)
    ) {
      throw new Error(`icon ${file} returned an invalid PNG body`);
    }
    return;
  }
  if (bytes.length === 0) throw new Error(`icon ${file} returned an empty body`);
  const text = decode(bytes).replace(/^\uFEFF/, '').trim();
  if (text === '' || /<html[\s>]/i.test(text) || /<!doctype\s+html/i.test(text)) {
    throw new Error(`icon ${file} returned an invalid SVG body`);
  }
  if (!/<svg[\s>]/i.test(text)) {
    throw new Error(`icon ${file} returned an invalid SVG body`);
  }
};

const downloadIcons = async (
  transport: Transport,
  repo: string,
  sha: string,
  names: readonly string[],
  concurrency: number,
): Promise<{ assets: Asset[]; missing: string[] }> => {
  const results = await mapLimit(names, concurrency, async (name): Promise<Asset | null> => {
    for (const file of iconFileCandidates(name)) {
      const response = await fetchText(
        transport,
        rawUrl(repo, sha, `internal/gui/assets/icons/${file}`),
        { 'User-Agent': 'openchamber-magpie-usage-icons' },
      );
      if (response.status === 200) {
        const kind = file.endsWith('.png') ? 'png' : 'svg';
        validateAssetBody(file, response.bytes);
        return { name, kind, bytes: response.bytes };
      }
      if (response.status !== 404) {
        throw new Error(`icon ${file} returned ${response.status}`);
      }
    }
    return null;
  });
  const assets: Asset[] = [];
  const missing: string[] = [];
  results.forEach((asset, index) => {
    if (asset) assets.push(asset);
    else missing.push(names[index]!);
  });
  return { assets, missing };
};

const fullSync = async (args: {
  transport: Transport;
  repo: string;
  sha: string;
  concurrency: number;
  snapshot?: SourceBundle;
  token?: string;
  agentOverrides: readonly IconPair[];
  log: Logger;
  warn: (message: string) => void;
}): Promise<{
  shared: string;
  panel: string;
  counts: SyncCounts;
  missing: string[];
}> => {
  const { transport, repo, sha, concurrency } = args;
  const bundle = await loadBundle({
    transport,
    repo,
    sha,
    concurrency,
    snapshot: args.snapshot,
    token: args.token,
    log: args.log,
  });
  const agentSources = bundle.agentFiles
    .map((path) => bundle.texts.get(path))
    .filter((text): text is string => typeof text === 'string');
  const providerSources = bundle.providerFiles
    .map((path) => bundle.texts.get(path))
    .filter((text): text is string => typeof text === 'string');
  const gatewaySources = bundle.gatewayFiles
    .map((path) => bundle.texts.get(path))
    .filter((text): text is string => typeof text === 'string');
  const presetSource = bundle.texts.get('internal/provider/presets.go') ?? '';
  const marketSource = bundle.texts.get('internal/plugin/market.json') ?? '';
  const providerIconsSource = bundle.texts.get(PROVIDER_ICONS_JS) ?? '';

  const gatewayConstants = parseStringConstants(gatewaySources);
  const providerConstants = parseStringConstants(providerSources, gatewayConstants);
  const agentConstants = parseStringConstants(agentSources, gatewayConstants);
  const presets = parsePresetIcons(presetSource, providerConstants);
  const agents = parsePackageAgentIcons(agentSources, agentConstants);
  const googleApps = providerSources.flatMap((source) => parseGoogleAppIcons(source));
  const accountCards = providerSources.flatMap((source) => parseAccountCardIcons(source));
  const movedCards = providerSources.flatMap((source) =>
    parseMovedCardIcons(source, providerConstants),
  );
  const market = parseMarketIcons(marketSource);
  const moreIcons = parseMoreIcons(providerIconsSource);
  const merged = mergeProviderIcons({
    presets,
    agents,
    googleApps,
    accountCards,
    movedCards,
    market,
    overrides: args.agentOverrides,
  });

  if (presets.length < 40) throw new SelfCheckError(`self-check: presets ${presets.length} < 40`);
  if (agents.length < 30) throw new SelfCheckError(`self-check: agents ${agents.length} < 30`);
  const marketProviders = new Set(market.filter((pair) => pair.icon).map((pair) => pair.id)).size;
  if (marketProviders < 10) {
    throw new SelfCheckError(`self-check: market providers with icons ${marketProviders} < 10`);
  }

  const required = new Set<string>();
  for (const icon of Object.values(merged.icons)) {
    if (icon && icon !== 'generic') required.add(icon);
  }
  for (const icon of moreIcons) {
    if (icon) required.add(icon);
  }
  for (const icon of REQUIRED_ICONS) required.add(icon);
  const names = [...required].sort();

  const { assets, missing } = await downloadIcons(transport, repo, sha, names, concurrency);
  const requiredMissing = REQUIRED_ICONS.filter((name) => missing.includes(name));
  if (requiredMissing.length > 0) {
    throw new SelfCheckError(`self-check: required icon missing: ${requiredMissing.join(', ')}`);
  }
  if (assets.length < 40) {
    throw new SelfCheckError(`self-check: downloaded icons ${assets.length} < 40`);
  }
  if (missing.length > 0) {
    args.warn(`missing upstream icons (their provider mappings were dropped): ${missing.join(', ')}`);
  }

  const available = new Set(assets.map((asset) => asset.name));
  const providerIcons: Record<string, string> = {};
  for (const [id, icon] of Object.entries(merged.icons)) {
    if (icon === 'generic' || available.has(icon)) setOwn(providerIcons, id, icon);
  }
  const iconNames = generatedLogoKeys(assets);
  const shared = buildSharedSource(sha, providerIcons, iconNames);
  const panel = buildPanelSource(sha, assets);
  return {
    shared,
    panel,
    counts: newCounts(
      presets.length,
      agents.length,
      marketProviders,
      movedCards.length,
      moreIcons.length,
      assets.length,
      Object.keys(providerIcons).length,
    ),
    missing,
  };
};

const resolveGitSha = async (
  runtime: Runtime,
  repo: string,
  branch: string,
  log: Logger,
  timeoutMs: number,
): Promise<string | undefined> => {
  try {
    const result = await runtime.spawn(
      'git',
      ['ls-remote', `https://github.com/${repo}.git`, `refs/heads/${branch}`],
      runtime.cwd,
      timeoutMs,
    );
    if (result.code === 0) {
      const sha = parseLsRemote(result.stdout);
      if (sha) {
        log(`git ls-remote gives ${sha}`);
        return sha;
      }
      log(`git ls-remote returned no ${branch} sha`);
    } else {
      log(`git ls-remote exited ${result.code}: ${result.stderr.trim().slice(0, 300)}`);
    }
  } catch (error) {
    log(`git ls-remote failed: ${(error as Error).message}`);
  }
  return undefined;
};

/**
 * GitHub's smart-HTTP advertisement carries the branch sha without the commits
 * API and without a `git` executable. It is the fallback when both of those
 * are unavailable but the host is reachable.
 */
const resolveHttpRefSha = async (
  transport: Transport,
  repo: string,
  branch: string,
  log: Logger,
): Promise<string | undefined> => {
  try {
    const response = await transport.get(
      `https://github.com/${repo}.git/info/refs?service=git-upload-pack`,
      {
        Accept: 'application/x-git-upload-pack-advertisement',
        'User-Agent': 'openchamber-magpie-usage-icons',
      },
    );
    if (response.status !== 200) {
      log(`info/refs returned ${response.status}`);
      return undefined;
    }
    const text = decode(response.body);
    for (const match of text.matchAll(/([0-9a-f]{40})\s+refs\/heads\/([^\0\s]+)/g)) {
      if (match[2] === branch) {
        log(`info/refs gives ${match[1]}`);
        return match[1];
      }
    }
    log(`info/refs has no refs/heads/${branch}`);
  } catch (error) {
    log(`info/refs failed: ${(error as Error).message}`);
  }
  return undefined;
};

/** GitHub's commit feed also names the branch head, without the REST API. */
const resolveAtomSha = async (
  transport: Transport,
  repo: string,
  branch: string,
  log: Logger,
): Promise<string | undefined> => {
  try {
    const response = await transport.get(
      `https://github.com/${repo}/commits/${branch}.atom`,
      { 'User-Agent': 'openchamber-magpie-usage-icons' },
    );
    if (response.status !== 200) {
      log(`commits feed returned ${response.status}`);
      return undefined;
    }
    const match = /Grit::Commit\/([0-9a-f]{40})/.exec(decode(response.body));
    if (match) {
      log(`commits feed gives ${match[1]}`);
      return match[1];
    }
    log('commits feed has no commit id');
  } catch (error) {
    log(`commits feed failed: ${(error as Error).message}`);
  }
  return undefined;
};

const resolveArchiveMain = async (
  transport: Transport,
  repo: string,
  branch: string,
  log: Logger,
): Promise<SourceBundle | undefined> => {
  try {
    const bundle = await loadBundleViaArchive(transport, repo, branch);
    log(`codeload ${branch} snapshot gives ${bundle.sha}`);
    return bundle;
  } catch (error) {
    log(`codeload ${branch} failed: ${(error as Error).message}`);
    return undefined;
  }
};

const keepCommitted = (
  pair: GeneratedPair,
  reason: string,
  warn: (message: string) => void,
): SyncResult => {
  if (pair.complete && pair.sha) {
    warn(`keeping committed generated pair ${pair.sha}: ${reason}`);
    return { status: 'fallback', sha: pair.sha, reason, built: false, warnings: [] };
  }
  const missingReason = `${reason}; no committed generated files with a matching source sha`;
  warn(missingReason);
  return { status: 'failed', reason: missingReason, built: false, warnings: [] };
};

/**
 * Run one sync. The default transport/runtime are the real network and disk;
 * every branch can be driven with fakes for offline tests.
 *
 * `--force` (options.force) skips the commits API entirely: the sha comes from
 * git or a codeload snapshot, then a real full download follows.
 */
const runIconSyncImpl = async (
  options: SyncOptions,
  warn: (message: string) => void,
): Promise<SyncResult> => {
  const runtime = options.runtime ?? createRuntime();
  const transport =
    options.transport ??
    createFetchTransport(fetch, options.fetchTimeoutMs, options.fetchMaxBytes);
  const repo = options.repo ?? REPO;
  const branch = options.branch ?? BRANCH;
  const concurrency = Math.max(8, Math.min(16, options.concurrency ?? 8));
  const gitTimeoutMs = options.gitTimeoutMs ?? 30_000;
  const sharedPath = options.sharedPath ?? SHARED_GENERATED;
  const panelPath = options.panelPath ?? PANEL_GENERATED;
  const panelBundlePath = options.panelBundlePath ?? PANEL_BUNDLE;
  const cachePath = options.cachePath ?? CACHE_FILE;
  const lockPath = options.lockPath ?? SYNC_LOCK;
  const buildCommand = options.buildCommand ?? ['bun', 'run', 'build:panel'];
  const githubToken = runtime.env.GITHUB_TOKEN?.trim() || runtime.env.GH_TOKEN?.trim() || undefined;
  const agentOverrides = options.agentOverrides ?? UPSTREAM_AGENT_OVERRIDES;
  const log: Logger = options.onLog ?? ((message) => console.log(`[icons] ${message}`));

  let lock: { token: string } | null = null;
  try {
    lock = await acquireSyncLock(
      runtime,
      lockPath,
      15 * 60 * 1000,
      options.lockWaitMs ?? 5_000,
      () => log(`waiting for ${lockPath} (test preload or another sync holds it)`),
    );
  } catch (error) {
    const reason = `lock failed: ${(error as Error).message}`;
    warn(reason);
    return { status: 'failed', reason, built: false, warnings: [] };
  }
  if (!lock) {
    warn(`another sync/preload still holds ${lockPath}; nothing written`);
    return { status: 'locked', built: false, warnings: [] };
  }

  try {
    const cache = await readCache(runtime, cachePath);
    const pairBefore = await readGeneratedPair(runtime, sharedPath, panelPath);
    let sha: string | undefined;
    let lookupStatus: number | undefined;
    let lookupError: unknown;
    let snapshot: SourceBundle | undefined;

    if (options.force) {
      // No conditional commits request: force is a full download.
      sha = await resolveGitSha(runtime, repo, branch, log, gitTimeoutMs);
      if (!sha) sha = await resolveHttpRefSha(transport, repo, branch, log);
      if (!sha) sha = await resolveAtomSha(transport, repo, branch, log);
      if (!sha) {
        snapshot = await resolveArchiveMain(transport, repo, branch, log);
        sha = snapshot?.sha;
      }
      if (sha) cache.sha = sha;
    } else {
      try {
        const lookup = await fetchCommit(transport, repo, branch, cache.etag, githubToken);
        lookupStatus = lookup.status;
        if (lookup.status === 304) {
          sha = cache.sha;
          if (!sha) lookupError = new Error('304 without a cached sha');
        } else if (lookup.status === 200) {
          sha = lookup.sha;
          if (!sha) lookupError = new Error('commits response has no sha');
        } else {
          lookupError = new Error(`commits ${repo}/${branch} returned ${lookup.status}`);
        }
        if (lookup.etag) cache.etag = lookup.etag;
        if (sha) cache.sha = sha;
      } catch (error) {
        lookupError = error;
      }

      if (!sha) {
        sha = await resolveGitSha(runtime, repo, branch, log, gitTimeoutMs);
        if (sha) cache.sha = sha;
      }
      if (!sha) {
        sha = await resolveHttpRefSha(transport, repo, branch, log);
        if (sha) cache.sha = sha;
      }
      if (!sha) {
        sha = await resolveAtomSha(transport, repo, branch, log);
        if (sha) cache.sha = sha;
      }
      if (!sha) {
        snapshot = await resolveArchiveMain(transport, repo, branch, log);
        sha = snapshot?.sha;
        if (sha) cache.sha = sha;
      }
    }

    if (!sha) {
      return keepCommitted(
        pairBefore,
        `upstream unavailable: ${String(lookupError ?? 'no sha from commits, git, or codeload')}`,
        warn,
      );
    }

    // Persist what upstream reported (never generatedSha yet).
    await writeCache(runtime, cache, cachePath).catch((error) => {
      warn(`cache write failed: ${(error as Error).message}`);
    });

    if (!options.force && pairBefore.complete && pairBefore.sha === sha) {
      cache.generatedSha = sha;
      await writeCache(runtime, cache, cachePath).catch(() => undefined);
      log(`upstream ${sha} already generated; nothing to do`);
      return { status: 'skipped', sha, built: false, warnings: [] };
    }

    log(
      `upstream ${sha} (${
        options.force ? 'force' : lookupStatus === 304 ? 'etag hit' : 'resolved'
      }); syncing sources and icons`,
    );
    let generated: Awaited<ReturnType<typeof fullSync>>;
    try {
      generated = await fullSync({
        transport,
        repo,
        sha,
        concurrency,
        snapshot,
        token: githubToken,
        agentOverrides,
        log,
        warn,
      });
    } catch (error) {
      if (error instanceof SelfCheckError) {
        const reason = `sync failed: ${error.message}`;
        warn(reason);
        return { status: 'failed', sha, reason, built: false, warnings: [] };
      }
      return keepCommitted(pairBefore, `sync failed: ${(error as Error).message}`, warn);
    }

    const existingShared = pairBefore.shared;
    const existingPanel = pairBefore.panel;
    const sharedUnchanged = compareText(existingShared, generated.shared);
    const panelUnchanged = compareText(existingPanel, generated.panel);
    if (sharedUnchanged && panelUnchanged) {
      cache.generatedSha = sha;
      cache.generatedFiles = cacheManifestPaths(runtime.cwd, [sharedPath, panelPath]);
      await writeCache(runtime, cache, cachePath).catch(() => undefined);
      log(`generated files already match ${sha}; nothing to do`);
      return {
        status: 'unchanged',
        sha,
        counts: generated.counts,
        bytes: { shared: generated.shared.length, panel: generated.panel.length },
        built: false,
        warnings: [],
      };
    }

    let built = false;
    try {
      ({ built } = await commitGenerated({
        runtime,
        sharedPath,
        panelPath,
        panelBundlePath,
        shared: generated.shared,
        panel: generated.panel,
        build: options.noBuild !== true,
        buildCommand,
        log,
      }));
    } catch (error) {
      const reason = `sync failed: write/build failed: ${(error as Error).message}`;
      warn(reason);
      return { status: 'failed', sha, reason, counts: generated.counts, built: false, warnings: [] };
    }

    cache.generatedSha = sha;
    cache.generatedFiles = cacheManifestPaths(runtime.cwd, [sharedPath, panelPath]);
    await writeCache(runtime, cache, cachePath).catch((error) => {
      warn(`cache write failed after generation: ${(error as Error).message}`);
    });
    log(
      `generated ${generated.counts.providerIcons} provider mappings and ${generated.counts.downloadedIcons} icons for ${sha}`,
    );
    return {
      status: 'updated',
      sha,
      counts: generated.counts,
      bytes: { shared: generated.shared.length, panel: generated.panel.length },
      built,
      warnings: [],
    };
  } finally {
    try {
      await releaseSyncLock(runtime, lockPath, lock);
    } catch (error) {
      warn(`lock release failed: ${(error as Error).message}`);
    }
  }
};

/** Run once and emit every collected warning as one line. */
export const runIconSync = async (options: SyncOptions = {}): Promise<SyncResult> => {
  const collected: string[] = [];
  const warn = (message: string): void => {
    collected.push(message);
  };
  let result: SyncResult;
  try {
    result = await runIconSyncImpl(options, warn);
  } catch (error) {
    result = {
      status: 'failed',
      reason: `sync failed: ${(error as Error).message}`,
      built: false,
      warnings: [],
    };
  }
  if (result.status === 'failed' && result.reason && !collected.includes(result.reason)) {
    collected.push(result.reason);
  }
  const warnings = [...new Set([...collected, ...(result.warnings ?? [])])];
  const final = { ...result, warnings };
  if (warnings.length > 0) {
    const emit = options.onWarning ?? ((message: string) => console.warn(`[icons] ${message}`));
    emit(warnings.join('; '));
  }
  return final;
};

const usage = (): string =>
  [
    'Usage: bun tools/icons/sync.ts [--force]',
    '',
    '  --force  skip the conditional commits check and download a full snapshot',
  ].join('\n');

const main = async (): Promise<void> => {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    console.log(usage());
    return;
  }
  const unknown = args.filter((arg) => arg !== '--force');
  if (unknown.length > 0) {
    console.error(`unknown argument: ${unknown.join(' ')}`);
    console.error(usage());
    process.exitCode = 2;
    return;
  }
  const result = await runIconSync({
    force: args.includes('--force'),
    lockWaitMs: 10 * 60 * 1000,
  });
  console.log(`[icons] status=${result.status}${result.sha ? ` sha=${result.sha}` : ''}`);
  if (result.counts) {
    console.log(
      `[icons] presets=${result.counts.presets} agents=${result.counts.agents} market=${result.counts.marketProviders} moved=${result.counts.movedCards} more=${result.counts.moreIcons} downloads=${result.counts.downloadedIcons} mappings=${result.counts.providerIcons}`,
    );
  }
  if (result.bytes) console.log(`[icons] bytes shared=${result.bytes.shared} panel=${result.bytes.panel}`);
  if (result.status === 'failed') process.exitCode = 1;
};

if (import.meta.main) {
  await main();
}
