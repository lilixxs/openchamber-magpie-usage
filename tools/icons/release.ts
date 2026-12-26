/**
 * Semantic release gate for the generated provider-icon tables.
 *
 * `icons:sync` refreshes `SOURCE_SHA` on every upstream commit, including the
 * daily non-icon churn. A release should only happen when the tables changed in
 * a way users can see: a channel mapping added, changed, or removed, or an icon
 * asset added, changed, or removed. This module reads the two generated files
 * as text (no dynamic import, so before/after snapshots can be compared in one
 * process), diffs their semantic content, and drives one sync + optional
 * version bump + rebuild.
 *
 * On a failed, locked, or semantically empty run every snapshotted file is
 * restored, so a scheduled run that finds nothing leaves the worktree clean.
 */

import {
  CACHE_FILE,
  SYNC_LOCK,
  createRuntime,
  type Runtime,
} from './cache.ts';
import {
  PANEL_BUNDLE,
  PANEL_GENERATED,
  SHARED_GENERATED,
  runIconSync,
  type SyncOptions,
  type SyncResult,
  type SyncStatus,
} from './sync.ts';

/* ------------------------------------------------------------- generated text */

export type GeneratedIconDefinition = {
  color: boolean;
  svg?: string;
  /** `data:image/png;base64,...` for bitmap marks. */
  dataUrl?: string;
};

export type GeneratedIconsSnapshot = {
  sourceSha?: string;
  iconNames: string[];
  providerIcons: Record<string, string>;
  logos: Record<string, GeneratedIconDefinition>;
};

export type GeneratedIconsDiff = {
  addedChannels: string[];
  removedChannels: string[];
  changedChannels: { id: string; before: string; after: string }[];
  /** Icon names of the added channels (id -> icon), for release notes. */
  channelIcons: Record<string, string>;
  addedIcons: string[];
  removedIcons: string[];
  changedIcons: string[];
  hasChanges: boolean;
};

/** Read one JSON string literal, which is how the generators escape contents. */
const readJsonString = (text: string, start: number): { value: string; end: number } | null => {
  if (text[start] !== '"') return null;
  let i = start + 1;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === '"') {
      const raw = text.slice(start, i + 1);
      try {
        const parsed: unknown = JSON.parse(raw);
        return typeof parsed === 'string' ? { value: parsed, end: i + 1 } : null;
      } catch {
        return null;
      }
    }
    i += 1;
  }
  return null;
};

/**
 * Index of the bracket closing the one at `open`. String bodies are skipped, so
 * braces and brackets inside SVGs or base64 data URLs cannot cut a section.
 */
const matchingBracket = (text: string, open: number): number => {
  const openChar = text[open];
  const closeChar = openChar === '{' ? '}' : openChar === '[' ? ']' : openChar === '(' ? ')' : '';
  if (!closeChar) return -1;
  let depth = 0;
  let i = open;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === '"') {
      const text2 = readJsonString(text, i);
      if (!text2) return -1;
      i = text2.end;
      continue;
    }
    if (ch === openChar) depth += 1;
    else if (ch === closeChar) {
      depth -= 1;
      if (depth === 0) return i;
    }
    i += 1;
  }
  return -1;
};

const section = (
  text: string,
  marker: string,
  open: '[' | '{',
): { open: number; close: number } | null => {
  const at = text.indexOf(marker);
  if (at === -1) return null;
  // The annotation itself can contain the character (`readonly string[]`,
  // `Record<string, string>`), so the literal starts after the `=`.
  const equals = text.indexOf('=', at + marker.length);
  if (equals === -1) return null;
  const openIndex = text.indexOf(open, equals + 1);
  if (openIndex === -1) return null;
  const close = matchingBracket(text, openIndex);
  return close === -1 ? null : { open: openIndex, close };
};

const readStrings = (text: string, from: number, to: number): string[] => {
  const values: string[] = [];
  let i = from;
  while (i < to) {
    const parsed = readJsonString(text, i);
    if (!parsed) {
      i += 1;
      continue;
    }
    values.push(parsed.value);
    i = parsed.end;
  }
  return values;
};

const skipSpace = (text: string, from: number, to: number): number => {
  let i = from;
  while (i < to && /\s/.test(text[i]!)) i += 1;
  return i;
};

const setOwn = <T>(record: Record<string, T>, key: string, value: T): void => {
  Object.defineProperty(record, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
};

const readPairs = (text: string, from: number, to: number): [string, string][] => {
  const pairs: [string, string][] = [];
  let i = from;
  while (i < to) {
    const computed = text[i] === '[';
    const keyStart = computed ? skipSpace(text, i + 1, to) : i;
    const key = readJsonString(text, keyStart);
    if (!key) {
      i += 1;
      continue;
    }
    let j = skipSpace(text, key.end, to);
    if (computed) {
      if (text[j] !== ']') {
        i = key.end;
        continue;
      }
      j = skipSpace(text, j + 1, to);
    }
    if (text[j] !== ':') {
      i = key.end;
      continue;
    }
    j = skipSpace(text, j + 1, to);
    const value = readJsonString(text, j);
    if (!value) {
      i = key.end;
      continue;
    }
    pairs.push([key.value, value.value]);
    i = value.end;
  }
  return pairs;
};

/**
 * `provider-icons.generated.ts`: SOURCE_SHA, ICON_NAMES, PROVIDER_ICONS.
 * Header comments are ignored entirely.
 */
export const parseProviderIconsGenerated = (
  text: string,
): Pick<GeneratedIconsSnapshot, 'sourceSha' | 'iconNames' | 'providerIcons'> => {
  const sourceSha = /export const SOURCE_SHA = "([0-9a-f]{40})";/.exec(text)?.[1];
  const names = section(text, 'export const ICON_NAMES', '[');
  const iconNames = names ? readStrings(text, names.open + 1, names.close) : [];
  const icons = section(text, 'export const PROVIDER_ICONS', '{');
  const providerIcons: Record<string, string> = {};
  if (icons) {
    for (const [id, icon] of readPairs(text, icons.open + 1, icons.close)) {
      setOwn(providerIcons, id, icon);
    }
  }
  return { sourceSha, iconNames, providerIcons };
};

/** Read `const LOGO_n: GeneratedLogo = { ... };` declarations. */
const readLogoDeclarations = (text: string): Map<string, GeneratedIconDefinition> => {
  const logos = new Map<string, GeneratedIconDefinition>();
  const pattern = /const (LOGO_\d+): GeneratedLogo = \{ /g;
  let match: RegExpExecArray | null = pattern.exec(text);
  while (match) {
    const name = match[1]!;
    let i = pattern.lastIndex;
    let definition: GeneratedIconDefinition | null = null;
    if (text.startsWith('color: ', i)) {
      i += 'color: '.length;
      let color: boolean | undefined;
      if (text.startsWith('true', i)) {
        color = true;
        i += 4;
      } else if (text.startsWith('false', i)) {
        color = false;
        i += 5;
      }
      if (color !== undefined) {
        const candidate: GeneratedIconDefinition = { color };
        if (text.startsWith(', svg: ', i)) {
          const parsed = readJsonString(text, i + ', svg: '.length);
          if (parsed) {
            candidate.svg = parsed.value;
            i = parsed.end;
            definition = candidate;
          }
        } else if (text.startsWith(', dataUrl: ', i)) {
          const parsed = readJsonString(text, i + ', dataUrl: '.length);
          if (parsed) {
            candidate.dataUrl = parsed.value;
            i = parsed.end;
            definition = candidate;
          }
        }
      }
    }
    if (definition) logos.set(name, definition);
    match = pattern.exec(text);
  }
  return logos;
};

/**
 * `logos.generated.ts`: the GENERATED_LOGOS map rewrites every key to a LOGO_n
 * variable, so both the declarations and the key mapping are read.
 */
export const parseGeneratedLogos = (
  text: string,
): Record<string, GeneratedIconDefinition> => {
  const declarations = readLogoDeclarations(text);
  const logosSection = section(text, 'export const GENERATED_LOGOS', '{');
  const logos: Record<string, GeneratedIconDefinition> = {};
  if (!logosSection) return logos;
  const body = text.slice(logosSection.open + 1, logosSection.close);
  const pattern = /(?:\[\s*"((?:[^"\\]|\\.)*)"\s*\]|"((?:[^"\\]|\\.)*)")\s*:\s*(LOGO_\d+)/g;
  for (const match of body.matchAll(pattern)) {
    const rawKey = match[1] ?? match[2]!;
    let key: string;
    try {
      key = JSON.parse(`"${rawKey}"`) as string;
    } catch {
      continue;
    }
    const definition = declarations.get(match[3]!);
    if (definition) setOwn(logos, key, definition);
  }
  return logos;
};

/** Snapshot of both generated files; either may be absent. */
export const readGeneratedIcons = (input: {
  shared: string | null;
  panel: string | null;
}): GeneratedIconsSnapshot => {
  const provider = input.shared ? parseProviderIconsGenerated(input.shared) : undefined;
  const logos = input.panel ? parseGeneratedLogos(input.panel) : {};
  return {
    sourceSha: provider?.sourceSha,
    iconNames: provider?.iconNames ?? [],
    providerIcons: provider?.providerIcons ?? {},
    logos,
  };
};

/* ------------------------------------------------------------------- diffing */

const sameDefinition = (
  left: GeneratedIconDefinition | undefined,
  right: GeneratedIconDefinition | undefined,
): boolean => {
  if (left === undefined || right === undefined) return left === right;
  return (
    left.color === right.color &&
    left.svg === right.svg &&
    left.dataUrl === right.dataUrl
  );
};

const sortedUnique = (values: Iterable<string>): string[] =>
  [...new Set(values)].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));

/**
 * Semantic diff. `SOURCE_SHA`, headers, ordering, and formatting are ignored:
 * only channel mappings and icon definitions count.
 */
export const diffGeneratedIcons = (
  before: GeneratedIconsSnapshot,
  after: GeneratedIconsSnapshot,
): GeneratedIconsDiff => {
  const beforeIds = Object.keys(before.providerIcons);
  const afterIds = Object.keys(after.providerIcons);
  const beforeIdSet = new Set(beforeIds);
  const afterIdSet = new Set(afterIds);

  const addedChannels = sortedUnique(afterIds.filter((id) => !beforeIdSet.has(id)));
  const channelIcons: Record<string, string> = {};
  for (const id of addedChannels) setOwn(channelIcons, id, after.providerIcons[id]!);
  const removedChannels = sortedUnique(beforeIds.filter((id) => !afterIdSet.has(id)));
  const changedChannels: GeneratedIconsDiff['changedChannels'] = [];
  for (const id of beforeIds) {
    if (!afterIdSet.has(id)) continue;
    const previous = before.providerIcons[id]!;
    const next = after.providerIcons[id]!;
    if (previous !== next) changedChannels.push({ id, before: previous, after: next });
  }
  changedChannels.sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));

  const beforeIcons = new Set(before.iconNames);
  const afterIcons = new Set(after.iconNames);
  const addedIcons = sortedUnique(after.iconNames.filter((name) => !beforeIcons.has(name)));
  const removedIcons = sortedUnique(before.iconNames.filter((name) => !afterIcons.has(name)));
  const changedIcons = sortedUnique(
    [...beforeIcons].filter(
      (name) =>
        afterIcons.has(name) && !sameDefinition(before.logos[name], after.logos[name]),
    ),
  );

  return {
    addedChannels,
    removedChannels,
    changedChannels,
    channelIcons,
    addedIcons,
    removedIcons,
    changedIcons,
    hasChanges:
      addedChannels.length > 0 ||
      removedChannels.length > 0 ||
      changedChannels.length > 0 ||
      addedIcons.length > 0 ||
      removedIcons.length > 0 ||
      changedIcons.length > 0,
  };
};

/* -------------------------------------------------------------------- semver */

const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

/** `X.Y.Z` only; patch `1.0.0 -> 1.0.1`, minor `1.2.9 -> 1.3.0`. */
export const bumpSemver = (version: string, bump: 'patch' | 'minor' = 'patch'): string => {
  const match = SEMVER.exec(version.trim());
  if (!match) throw new Error(`invalid semver version: ${version}`);
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (
    !Number.isSafeInteger(major) ||
    !Number.isSafeInteger(minor) ||
    !Number.isSafeInteger(patch)
  ) {
    throw new Error(`invalid semver version: ${version}`);
  }
  if (bump === 'minor') return `${major}.${minor + 1}.0`;
  if (bump !== 'patch') throw new Error(`invalid semver bump: ${String(bump)}`);
  return `${major}.${minor}.${patch + 1}`;
};

/* --------------------------------------------------------------- release notes */

export type ReleaseNotesOptions = {
  version: string;
  previousVersion?: string;
  sha?: string;
  upstream?: string;
  /** Tag of the separate yetone/magpie-releases repo, when known. */
  upstreamRelease?: string;
};

const bulletList = (lines: readonly string[]): string[] =>
  lines.length === 0 ? ['- (none)'] : lines.map((line) => `- ${line}`);

/**
 * English first, Chinese second. The upstream sha (and optional release tag) is
 * always present so a release can be traced back to one magpie commit.
 */
export const formatReleaseNotes = (
  diff: GeneratedIconsDiff,
  options: ReleaseNotesOptions,
): string => {
  const upstream = options.upstream ?? 'yetone/magpie';
  const lines: string[] = [];
  lines.push(`Magpie provider icons ${options.version}`);
  lines.push('');
  if (options.previousVersion) lines.push(`Previous version: ${options.previousVersion}`);
  if (options.sha) lines.push(`Upstream commit: ${upstream}@${options.sha}`);
  if (options.upstreamRelease) {
    lines.push(`Upstream release: yetone/magpie-releases ${options.upstreamRelease}`);
  }
  lines.push('');
  lines.push('### English');
  lines.push('');
  lines.push('Icon changes:');
  if (!diff.hasChanges) {
    lines.push('- (none)');
  } else {
    if (diff.addedChannels.length > 0) {
      lines.push('');
      lines.push(`New channels (${diff.addedChannels.length})`);
      lines.push(...bulletList(diff.addedChannels.map((id) => {
        const icon = diff.channelIcons?.[id];
        return icon ? `${id} -> ${icon}` : id;
      })));
    }
    if (diff.changedChannels.length > 0) {
      lines.push('');
      lines.push(`Changed channel icons (${diff.changedChannels.length})`);
      lines.push(...bulletList(
        diff.changedChannels.map((entry) => `${entry.id}: ${entry.before} -> ${entry.after}`),
      ));
    }
    if (diff.removedChannels.length > 0) {
      lines.push('');
      lines.push(`Removed channels (${diff.removedChannels.length})`);
      lines.push(...bulletList(diff.removedChannels));
    }
    if (diff.addedIcons.length > 0) {
      lines.push('');
      lines.push(`New icons (${diff.addedIcons.length})`);
      lines.push(...bulletList(diff.addedIcons));
    }
    if (diff.changedIcons.length > 0) {
      lines.push('');
      lines.push(`Changed icons (${diff.changedIcons.length})`);
      lines.push(...bulletList(diff.changedIcons));
    }
    if (diff.removedIcons.length > 0) {
      lines.push('');
      lines.push(`Removed icons (${diff.removedIcons.length})`);
      lines.push(...bulletList(diff.removedIcons));
    }
  }
  lines.push('');
  lines.push('### 中文');
  lines.push('');
  lines.push('图标变更：');
  if (!diff.hasChanges) {
    lines.push('- 无');
  } else {
    if (diff.addedChannels.length > 0) {
      lines.push('');
      lines.push(`新增渠道（${diff.addedChannels.length}）`);
      lines.push(...bulletList(diff.addedChannels.map((id) => {
        const icon = diff.channelIcons?.[id];
        return icon ? `${id} -> ${icon}` : id;
      })));
    }
    if (diff.changedChannels.length > 0) {
      lines.push('');
      lines.push(`渠道图标变更（${diff.changedChannels.length}）`);
      lines.push(...bulletList(
        diff.changedChannels.map((entry) => `${entry.id}: ${entry.before} -> ${entry.after}`),
      ));
    }
    if (diff.removedChannels.length > 0) {
      lines.push('');
      lines.push(`移除渠道（${diff.removedChannels.length}）`);
      lines.push(...bulletList(diff.removedChannels));
    }
    if (diff.addedIcons.length > 0) {
      lines.push('');
      lines.push(`新增图标（${diff.addedIcons.length}）`);
      lines.push(...bulletList(diff.addedIcons));
    }
    if (diff.changedIcons.length > 0) {
      lines.push('');
      lines.push(`图标变更（${diff.changedIcons.length}）`);
      lines.push(...bulletList(diff.changedIcons));
    }
    if (diff.removedIcons.length > 0) {
      lines.push('');
      lines.push(`移除图标（${diff.removedIcons.length}）`);
      lines.push(...bulletList(diff.removedIcons));
    }
  }
  lines.push('');
  return lines.join('\n');
};

/* ----------------------------------------------------------------------- CLI */

export const RELEASE_PATHS = {
  shared: SHARED_GENERATED,
  panel: PANEL_GENERATED,
  bundle: PANEL_BUNDLE,
  manifest: 'package.json',
  serviceBundle: 'service/main.js',
} as const;

const BUILD_TIMEOUT_MS = 300_000;

type Snapshot = {
  shared: string | null;
  panel: string | null;
  bundle: Uint8Array | null;
  serviceBundle: Uint8Array | null;
  manifest: string | null;
};

export type ReleaseOptions = {
  runtime?: Runtime;
  runSync?: (options: SyncOptions) => Promise<SyncResult>;
  bump?: 'patch' | 'minor';
  dryRun?: boolean;
  force?: boolean;
  upstreamRelease?: string;
  githubOutputPath?: string;
  notesPath?: string;
  sharedPath?: string;
  panelPath?: string;
  bundlePath?: string;
  serviceBundlePath?: string;
  manifestPath?: string;
  cachePath?: string;
  lockPath?: string;
  buildCommand?: readonly string[];
  lockWaitMs?: number;
  log?: (message: string) => void;
  onLog?: (message: string) => void;
};

export type ReleaseResult = {
  changed: boolean;
  status: SyncStatus;
  version?: string;
  previousVersion?: string;
  tag?: string;
  sha?: string;
  diff?: GeneratedIconsDiff;
  notes?: string;
  dryRun: boolean;
  reason?: string;
  warnings: string[];
};

const restoreText = async (
  runtime: Runtime,
  path: string,
  previous: string | null,
  errors: string[],
): Promise<void> => {
  try {
    if (previous === null) await runtime.remove(path);
    else await runtime.writeText(path, previous);
  } catch (error) {
    errors.push(`${path}: ${(error as Error).message}`);
  }
};

const restoreBytes = async (
  runtime: Runtime,
  path: string,
  previous: Uint8Array | null,
  errors: string[],
): Promise<void> => {
  try {
    if (previous === null) await runtime.remove(path);
    else await runtime.writeBytes(path, previous);
  } catch (error) {
    errors.push(`${path}: ${(error as Error).message}`);
  }
};

const takeSnapshot = async (
  runtime: Runtime,
  paths: { shared: string; panel: string; bundle: string; serviceBundle: string; manifest: string },
): Promise<Snapshot> => ({
  shared: await runtime.readText(paths.shared),
  panel: await runtime.readText(paths.panel),
  bundle: await runtime.readBytes(paths.bundle),
  serviceBundle: await runtime.readBytes(paths.serviceBundle),
  manifest: await runtime.readText(paths.manifest),
});

const restoreSnapshot = async (
  runtime: Runtime,
  paths: { shared: string; panel: string; bundle: string; serviceBundle: string; manifest: string },
  snapshot: Snapshot,
): Promise<string[]> => {
  const errors: string[] = [];
  await restoreText(runtime, paths.shared, snapshot.shared, errors);
  await restoreText(runtime, paths.panel, snapshot.panel, errors);
  await restoreText(runtime, paths.manifest, snapshot.manifest, errors);
  await restoreBytes(runtime, paths.bundle, snapshot.bundle, errors);
  await restoreBytes(runtime, paths.serviceBundle, snapshot.serviceBundle, errors);
  return errors;
};

const readManifestVersion = (text: string): string | undefined =>
  /"version"\s*:\s*"([^"]+)"/.exec(text)?.[1];

const replaceManifestVersion = (text: string, version: string): string =>
  text.replace(/("version"\s*:\s*")[^"]*(")/, `$1${version}$2`);

const writeGithubOutput = async (
  runtime: Runtime,
  path: string,
  result: { changed: boolean; dryRun: boolean; version?: string; tag?: string; sha?: string },
): Promise<void> => {
  const lines = [
    `changed=${result.changed}`,
    `publish=${result.changed && !result.dryRun}`,
    `dry_run=${result.dryRun}`,
    `version=${result.version ?? ''}`,
    `tag=${result.tag ?? ''}`,
    `sha=${result.sha ?? ''}`,
  ];
  await runtime.writeText(path, `${lines.join('\n')}\n`);
};

/**
 * Sync once, then decide whether the semantic tables changed. Every path out
 * except a successful (non-dry-run) change restores the snapshot, so dry runs,
 * no-op runs, and failures leave the worktree byte-identical.
 */
export const runIconRelease = async (options: ReleaseOptions = {}): Promise<ReleaseResult> => {
  const runtime = options.runtime ?? createRuntime();
  const log = options.log ?? ((message: string) => console.log(`[icons] ${message}`));
  const paths = {
    shared: options.sharedPath ?? RELEASE_PATHS.shared,
    panel: options.panelPath ?? RELEASE_PATHS.panel,
    bundle: options.bundlePath ?? RELEASE_PATHS.bundle,
    serviceBundle: options.serviceBundlePath ?? RELEASE_PATHS.serviceBundle,
    manifest: options.manifestPath ?? RELEASE_PATHS.manifest,
  };
  const bump = options.bump ?? 'patch';
  const dryRun = options.dryRun === true;
  const warnings: string[] = [];
  const snapshot = await takeSnapshot(runtime, paths);
  if (snapshot.manifest === null) {
    return {
      changed: false,
      status: 'failed',
      dryRun,
      reason: `release failed: missing ${paths.manifest}`,
      warnings: [],
    };
  }
  const previousVersion = readManifestVersion(snapshot.manifest);
  if (!previousVersion) {
    return {
      changed: false,
      status: 'failed',
      dryRun,
      reason: `release failed: no version in ${paths.manifest}`,
      warnings: [],
    };
  }
  // Validate the bump before doing any network work.
  let nextVersion: string;
  try {
    nextVersion = bumpSemver(previousVersion, bump);
  } catch (error) {
    return {
      changed: false,
      status: 'failed',
      dryRun,
      previousVersion,
      reason: `release failed: ${(error as Error).message}`,
      warnings: [],
    };
  }

  const restoreWithReport = async (): Promise<string[]> => {
    const errors = await restoreSnapshot(runtime, paths, snapshot);
    for (const err of errors) warnings.push(`rollback failed (${err})`);
    return errors;
  };

  const failRestoring = async (
    reason: string,
    extra: Partial<Pick<ReleaseResult, 'status' | 'sha' | 'diff'>> = {},
  ): Promise<ReleaseResult> => {
    const errors = await restoreWithReport();
    const fullReason = errors.length > 0 ? `${reason}; rollback failed: ${errors.join('; ')}` : reason;
    return {
      changed: false,
      status: errors.length > 0 ? 'failed' : (extra.status ?? 'failed'),
      dryRun,
      previousVersion,
      sha: extra.sha,
      diff: extra.diff,
      reason: fullReason,
      warnings,
    };
  };

  const before = readGeneratedIcons({ shared: snapshot.shared, panel: snapshot.panel });
  let syncResult: SyncResult;
  try {
    syncResult = await (options.runSync ?? runIconSync)({
      force: options.force === true,
      noBuild: true,
      sharedPath: paths.shared,
      panelPath: paths.panel,
      panelBundlePath: paths.bundle,
      cachePath: options.cachePath ?? CACHE_FILE,
      lockPath: options.lockPath ?? SYNC_LOCK,
      lockWaitMs: options.lockWaitMs ?? 10 * 60 * 1000,
      onLog: options.onLog,
      onWarning: (message) => warnings.push(message),
    });
  } catch (error) {
    return failRestoring(`release failed: ${(error as Error).message}`);
  }

  for (const warning of syncResult.warnings ?? []) {
    if (!warnings.includes(warning)) warnings.push(warning);
  }

  if (
    syncResult.status === 'failed' ||
    syncResult.status === 'locked' ||
    syncResult.status === 'fallback'
  ) {
    const res = await failRestoring(syncResult.reason ?? `sync ${syncResult.status}`, {
      status: syncResult.status,
      sha: syncResult.sha,
    });
    log(`sync ${syncResult.status}; worktree restored`);
    return res;
  }

  let sha: string | undefined;
  let diff: GeneratedIconsDiff | undefined;
  try {
    const after = readGeneratedIcons({
      shared: await runtime.readText(paths.shared),
      panel: await runtime.readText(paths.panel),
    });
    diff = diffGeneratedIcons(before, after);
    sha = after.sourceSha ?? before.sourceSha;

    if (!diff.hasChanges) {
      const errors = await restoreWithReport();
      if (errors.length > 0) {
        return {
          changed: false,
          status: 'failed',
          dryRun,
          previousVersion,
          version: previousVersion,
          sha,
          diff,
          reason: `rollback failed: ${errors.join('; ')}`,
          warnings,
        };
      }
      if (options.githubOutputPath) {
        await writeGithubOutput(runtime, options.githubOutputPath, {
          changed: false,
          dryRun,
          version: previousVersion,
          sha,
        });
      }
      log(`sync ${syncResult.status} (${sha ?? 'no sha'}) without semantic changes; worktree restored`);
      return {
        changed: false,
        status: syncResult.status,
        dryRun,
        previousVersion,
        version: previousVersion,
        sha,
        diff,
        warnings,
      };
    }

    const notes = formatReleaseNotes(diff, {
      version: nextVersion,
      previousVersion,
      sha,
      upstreamRelease: options.upstreamRelease,
    });
    const tag = `v${nextVersion}`;

    if (dryRun) {
      const errors = await restoreWithReport();
      if (errors.length > 0) {
        return {
          changed: false,
          status: 'failed',
          dryRun,
          previousVersion,
          sha,
          diff,
          reason: `dry run rollback failed: ${errors.join('; ')}`,
          warnings,
        };
      }
      if (options.githubOutputPath) {
        await writeGithubOutput(runtime, options.githubOutputPath, {
          changed: true,
          dryRun: true,
          version: nextVersion,
          tag,
          sha,
        });
      }
      log(`dry run: semantic changes found; would release ${tag} (worktree restored; build and notes skipped)`);
      return {
        changed: true,
        status: syncResult.status,
        dryRun,
        previousVersion,
        version: nextVersion,
        tag,
        sha,
        diff,
        notes,
        warnings,
      };
    }

    const manifest = replaceManifestVersion(snapshot.manifest, nextVersion);
    await runtime.writeText(paths.manifest, manifest);
    const buildCommand = options.buildCommand ?? ['bun', 'run', 'build'];
    const build = await runtime.spawn(
      buildCommand[0] ?? 'bun',
      buildCommand.slice(1),
      runtime.cwd,
      BUILD_TIMEOUT_MS,
    );
    if (build.code !== 0) {
      const detail = (build.stderr || build.stdout).trim().slice(0, 2000);
      return failRestoring(
        `release failed: build failed (${build.code})${detail ? `: ${detail}` : ''}`,
        { sha, diff },
      );
    }

    if (options.notesPath) await runtime.writeText(options.notesPath, notes);
    if (options.githubOutputPath) {
      await writeGithubOutput(runtime, options.githubOutputPath, {
        changed: true,
        dryRun: false,
        version: nextVersion,
        tag,
        sha,
      });
    }
    log(`released ${tag} from ${sha ?? 'unknown upstream'}; build rebuilt panel and service`);

    return {
      changed: true,
      status: 'updated',
      dryRun,
      previousVersion,
      version: nextVersion,
      tag,
      sha,
      diff,
      notes,
      warnings,
    };
  } catch (error) {
    return failRestoring(`release failed: ${(error as Error).message}`, { sha, diff });
  }
};

/* ---------------------------------------------------------------------- main */

const usage = (): string =>
  [
    'Usage: bun tools/icons/release.ts [options]',
    '',
    '  --bump patch|minor       version bump for a semantic change (default: patch)',
    '  --dry-run                diff and report without bumping, building, or writing notes',
    '  --force                  full upstream download instead of the conditional check',
    '  --upstream-release TAG   yetone/magpie-releases tag for the notes',
    '  --github-output PATH     write changed/version/tag/sha as key=value lines',
    '  --notes-file PATH        write the bilingual release notes',
  ].join('\n');

type ParsedArgs = {
  bump: 'patch' | 'minor';
  dryRun: boolean;
  force: boolean;
  upstreamRelease?: string;
  githubOutputPath?: string;
  notesPath?: string;
  help: boolean;
};

const parseArgs = (argv: readonly string[]): { args: ParsedArgs } | { error: string } => {
  const args: ParsedArgs = { bump: 'patch', dryRun: false, force: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    const takeValue = (): string | undefined => {
      const value = argv[i + 1];
      if (value === undefined) return undefined;
      i += 1;
      return value;
    };
    switch (arg) {
      case '--help':
      case '-h':
        args.help = true;
        break;
      case '--dry-run':
        args.dryRun = true;
        break;
      case '--force':
        args.force = true;
        break;
      case '--bump': {
        const value = takeValue();
        if (value !== 'patch' && value !== 'minor') return { error: `invalid --bump: ${value ?? ''}` };
        args.bump = value;
        break;
      }
      case '--upstream-release': {
        const value = takeValue();
        if (!value) return { error: 'missing value for --upstream-release' };
        args.upstreamRelease = value;
        break;
      }
      case '--github-output': {
        const value = takeValue();
        if (!value) return { error: 'missing value for --github-output' };
        args.githubOutputPath = value;
        break;
      }
      case '--notes-file': {
        const value = takeValue();
        if (!value) return { error: 'missing value for --notes-file' };
        args.notesPath = value;
        break;
      }
      default:
        return { error: `unknown argument: ${arg}` };
    }
  }
  return { args };
};

export const runReleaseCli = async (
  argv: readonly string[],
  overrides: Partial<ReleaseOptions> = {},
): Promise<number> => {
  const parsed = parseArgs(argv);
  if ('error' in parsed) {
    console.error(parsed.error);
    console.error(usage());
    return 2;
  }
  if (parsed.args.help) {
    console.log(usage());
    return 0;
  }
  const result = await runIconRelease({
    bump: parsed.args.bump,
    dryRun: parsed.args.dryRun,
    force: parsed.args.force,
    upstreamRelease: parsed.args.upstreamRelease,
    githubOutputPath: parsed.args.githubOutputPath,
    notesPath: parsed.args.notesPath,
    onLog: (message) => console.log(`[icons] ${message}`),
    ...overrides,
  });
  if (result.warnings.length > 0) console.warn(`[icons] ${result.warnings.join('; ')}`);
  console.log(
    `[icons] changed=${result.changed} status=${result.status} version=${result.version ?? '-'}${result.sha ? ` sha=${result.sha}` : ''}`,
  );
  if (result.dryRun && result.notes) console.log(result.notes);
  if (result.reason) console.error(`[icons] ${result.reason}`);
  if (result.status === 'failed' || result.status === 'locked' || result.status === 'fallback') {
    return 1;
  }
  return 0;
};

const main = async (): Promise<void> => {
  const exitCode = await runReleaseCli(process.argv.slice(2));
  if (exitCode !== 0) process.exitCode = exitCode;
};

if (import.meta.main) {
  await main();
}
