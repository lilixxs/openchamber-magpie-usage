/**
 * Tests for tools/icons/release.ts: text parsers for the two generated files,
 * the semantic diff, semver bumping, bilingual notes, and the release driver
 * under an in-memory runtime. `runIconSync` is injected, so nothing here
 * touches the network or the real generated files.
 */

import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  bumpSemver,
  diffGeneratedIcons,
  formatReleaseNotes,
  parseGeneratedLogos,
  parseProviderIconsGenerated,
  readGeneratedIcons,
  runIconRelease,
  runReleaseCli,
  type GeneratedIconsDiff,
  type ReleaseOptions,
} from '../tools/icons/release.ts';
import type {
  Runtime as IconRuntime,
  SpawnResult,
} from '../tools/icons/cache.ts';
import type {
  SyncOptions,
  SyncResult,
  SyncStatus,
} from '../tools/icons/sync.ts';

const fixtureDir = join(import.meta.dir, 'fixtures', 'icons');
const sharedFixture = readFileSync(join(fixtureDir, 'provider-icons.generated.ts'), 'utf8');
const panelFixture = readFileSync(join(fixtureDir, 'logos.generated.ts'), 'utf8');

const OLD_SHA = '1111111111111111111111111111111111111111';
const NEW_SHA = '2222222222222222222222222222222222222222';

const SHARED = 'src/shared/provider-icons.generated.ts';
const PANEL = 'src/panel/logos.generated.ts';
const BUNDLE = 'panel/main.js';
const SERVICE = 'service/main.js';
const MANIFEST = 'package.json';
const CACHE = 'state/commit.json';
const LOCK = 'state/sync.lock';
const NOTES = 'release-notes.md';
const OUTPUT = 'github-output.txt';

/* ------------------------------------------------------------------ runtime */

type MemoryRuntime = IconRuntime & {
  files: Map<string, Uint8Array>;
  spawnCalls: { command: string; args: string[] }[];
};

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const bytesOf = (value: string): Uint8Array => encoder.encode(value);
const textOf = (value: Uint8Array): string => decoder.decode(value);

type SpawnOverride = (
  command: string,
  args: readonly string[],
  runtime: MemoryRuntime,
) => Promise<SpawnResult>;

const makeRuntime = (
  init: Record<string, string | Uint8Array> = {},
  overrides: { spawn?: SpawnOverride } = {},
): MemoryRuntime => {
  const files = new Map<string, Uint8Array>();
  for (const [key, value] of Object.entries(init)) {
    files.set(key, typeof value === 'string' ? bytesOf(value) : value);
  }
  const spawnCalls: { command: string; args: string[] }[] = [];
  let clock = 1_700_000_000_000;
  const write = (path: string, value: Uint8Array): void => {
    clock += 1;
    files.set(path, value);
  };
  const runtime: MemoryRuntime = {
    files,
    spawnCalls,
    cwd: '/repo',
    env: {},
    now: () => clock,
    async readText(path) {
      const bytes = files.get(path);
      return bytes === undefined ? null : textOf(bytes);
    },
    async readBytes(path) {
      return files.get(path) ?? null;
    },
    async writeText(path, value) {
      write(path, bytesOf(value));
    },
    async writeBytes(path, value) {
      write(path, value);
    },
    async stageText(path, value) {
      const temp = `${path}.stage`;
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
      files.delete(path);
    },
    async mkdirp() {
      // A map needs no directories.
    },
    async stat(path) {
      const bytes = files.get(path);
      return bytes === undefined ? null : { mtimeMs: clock };
    },
    async createExclusive(path, value) {
      if (files.has(path)) return false;
      write(path, bytesOf(value));
      return true;
    },
    async spawn(command, args) {
      spawnCalls.push({ command, args: [...args] });
      if (overrides.spawn) return overrides.spawn(command, args, runtime);
      return { code: 0, stdout: '', stderr: '' };
    },
    pidAlive: () => true,
  };
  return runtime;
};

const manifest = JSON.stringify(
  { name: 'openchamber-magpie-usage', version: '1.0.0', private: true },
  null,
  2,
) + '\n';

const seed = (): Record<string, string | Uint8Array> => ({
  [SHARED]: sharedFixture,
  [PANEL]: panelFixture,
  [BUNDLE]: new Uint8Array([1, 2, 3]),
  [SERVICE]: new Uint8Array([4, 5]),
  [MANIFEST]: manifest,
});

const releaseOptions = (
  runtime: MemoryRuntime,
  runSync: ReleaseOptions['runSync'],
  overrides: Partial<ReleaseOptions> = {},
): ReleaseOptions => ({
  runtime,
  runSync,
  sharedPath: SHARED,
  panelPath: PANEL,
  bundlePath: BUNDLE,
  serviceBundlePath: SERVICE,
  manifestPath: MANIFEST,
  cachePath: CACHE,
  lockPath: LOCK,
  githubOutputPath: OUTPUT,
  notesPath: NOTES,
  buildCommand: ['bun', 'run', 'build'],
  log: () => undefined,
  ...overrides,
});

const syncReturning = (
  status: SyncStatus,
  mutate?: (options: SyncOptions) => Promise<void>,
): NonNullable<ReleaseOptions['runSync']> => async (options) => {
  if (mutate) await mutate(options);
  return {
    status,
    sha: NEW_SHA,
    built: false,
    warnings: [],
    ...(status === 'failed' ? { reason: 'sync failed: boom' } : {}),
  } satisfies SyncResult;
};

/* ------------------------------------------------------- semantic after-state */

/** Same channels and icons; only the upstream sha moved (daily churn case). */
const shaOnlyShared = sharedFixture.split(OLD_SHA).join(NEW_SHA);
const shaOnlyPanel = panelFixture.split(OLD_SHA).join(NEW_SHA);

/** Adds one channel + icon, changes one channel icon, changes one SVG. */
const semanticShared = shaOnlyShared
  .replace('  "claude-color",\n', '  "claude-color",\n  "gamma-color",\n')
  .replace('  "claude": "claude-color",\n', '  "claude": "claude-color",\n  "gamma": "gamma-color",\n')
  .replace('"beta-provider": "beta"', '"beta-provider": "alpha-color"');

const semanticPanel = shaOnlyPanel
  .replace('d=\\"M0 0h1\\"', 'd=\\"M0 0h2\\"')
  .replace(
    '\n\nexport const GENERATED_LOGOS',
    '\n\nconst LOGO_4: GeneratedLogo = { color: true, svg: "<svg><title>Gamma</title></svg>" };\n\nexport const GENERATED_LOGOS',
  )
  .replace('  "claude-color": LOGO_3,\n', '  "claude-color": LOGO_3,\n  "gamma-color": LOGO_4,\n');

/* ------------------------------------------------------------------ parsers */

describe('release: generated-file parsers', () => {
  test('provider-icons.generated.ts yields sha, array, and mapping', () => {
    const parsed = parseProviderIconsGenerated(sharedFixture);
    expect(parsed.sourceSha).toBe(OLD_SHA);
    expect(parsed.iconNames).toEqual(['alpha-color', 'alpha.png', 'beta', 'claude-color']);
    expect(parsed.providerIcons).toEqual({
      alpha: 'alpha-color',
      'beta-provider': 'beta',
      claude: 'claude-color',
    });
  });

  test('logos.generated.ts resolves declarations and key aliases', () => {
    expect(parseGeneratedLogos(panelFixture)).toEqual({
      'alpha-color': {
        color: true,
        svg: '<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0h1"/></svg>',
      },
      'alpha.png': { color: true, dataUrl: 'data:image/png;base64,AAAA' },
      beta: { color: false, svg: '<svg fill="currentColor"><path d="M1 1"/></svg>' },
      'claude-color': { color: true, svg: '<svg><title>Claude</title></svg>' },
    });
  });

  test('tolerates missing sections and malformed text', () => {
    expect(parseProviderIconsGenerated('')).toEqual({
      sourceSha: undefined,
      iconNames: [],
      providerIcons: {},
    });
    expect(parseGeneratedLogos('/* nothing */')).toEqual({});
  });

  test('the committed generated files parse with every mapping backed by an icon', () => {
    const repoRoot = join(import.meta.dir, '..');
    const snapshot = readGeneratedIcons({
      shared: readFileSync(join(repoRoot, SHARED), 'utf8'),
      panel: readFileSync(join(repoRoot, PANEL), 'utf8'),
    });
    expect(snapshot.sourceSha).toMatch(/^[0-9a-f]{40}$/);
    expect(Object.keys(snapshot.providerIcons).length).toBeGreaterThanOrEqual(40);
    expect(snapshot.iconNames.length).toBeGreaterThanOrEqual(40);
    const names = new Set(snapshot.iconNames);
    for (const icon of Object.values(snapshot.providerIcons)) {
      if (icon !== 'generic') expect(names.has(icon)).toBe(true);
    }
  });
});

/* --------------------------------------------------------------------- diff */

describe('release: semantic diff', () => {
  const before = readGeneratedIcons({ shared: sharedFixture, panel: panelFixture });

  test('a sha-only refresh has no semantic changes', () => {
    const after = readGeneratedIcons({ shared: shaOnlyShared, panel: shaOnlyPanel });
    const diff = diffGeneratedIcons(before, after);
    expect(diff).toEqual({
      addedChannels: [],
      removedChannels: [],
      changedChannels: [],
      channelIcons: {},
      addedIcons: [],
      removedIcons: [],
      changedIcons: [],
      hasChanges: false,
    });
  });

  test('added, changed, and removed entries are reported exactly', () => {
    const after = readGeneratedIcons({ shared: semanticShared, panel: semanticPanel });
    const diff = diffGeneratedIcons(before, after);
    expect(diff.addedChannels).toEqual(['gamma']);
    expect(diff.channelIcons).toEqual({ gamma: 'gamma-color' });
    expect(diff.changedChannels).toEqual([
      { id: 'beta-provider', before: 'beta', after: 'alpha-color' },
    ]);
    expect(diff.addedIcons).toEqual(['gamma-color']);
    expect(diff.changedIcons).toEqual(['alpha-color']);
    expect(diff.removedChannels).toEqual([]);
    expect(diff.removedIcons).toEqual([]);
    expect(diff.hasChanges).toBe(true);

    const removed = diffGeneratedIcons(after, before);
    expect(removed.removedChannels).toEqual(['gamma']);
    expect(removed.removedIcons).toEqual(['gamma-color']);
    expect(removed.addedChannels).toEqual([]);
  });

  test('an icon removal alone is a change', () => {
    const after = readGeneratedIcons({
      shared: sharedFixture.replace('  "beta",\n', ''),
      panel: panelFixture.replace('  "beta": LOGO_1,\n', ''),
    });
    const diff = diffGeneratedIcons(before, after);
    expect(diff.removedIcons).toEqual(['beta']);
    expect(diff.hasChanges).toBe(true);
  });
});

/* ------------------------------------------------------------------- semver */

describe('release: semver', () => {
  test('patch and minor bumps validate X.Y.Z', () => {
    expect(bumpSemver('1.0.0', 'patch')).toBe('1.0.1');
    expect(bumpSemver('1.2.9', 'patch')).toBe('1.2.10');
    expect(bumpSemver('1.2.9', 'minor')).toBe('1.3.0');
    expect(bumpSemver(' 2.0.3 ', 'patch')).toBe('2.0.4');
    expect(() => bumpSemver('v1.0.0')).toThrow('invalid semver version');
    expect(() => bumpSemver('1.0')).toThrow('invalid semver version');
    expect(() => bumpSemver('01.0.0')).toThrow('invalid semver version');
  });
});

/* -------------------------------------------------------------------- notes */

describe('release: notes', () => {
  const before = readGeneratedIcons({ shared: sharedFixture, panel: panelFixture });
  const after = readGeneratedIcons({ shared: semanticShared, panel: semanticPanel });
  const diff = diffGeneratedIcons(before, after);

  test('bilingual notes name the sha, version, and every change', () => {
    const notes = formatReleaseNotes(diff, {
      version: '1.0.1',
      previousVersion: '1.0.0',
      sha: NEW_SHA,
      upstreamRelease: 'v9.9.9',
    });
    expect(notes).toContain('Magpie provider icons 1.0.1');
    expect(notes).toContain(`yetone/magpie@${NEW_SHA}`);
    expect(notes).toContain('yetone/magpie-releases v9.9.9');
    expect(notes).toContain('gamma -> gamma-color');
    expect(notes).toContain('beta-provider: beta -> alpha-color');
    expect(notes).toContain('alpha-color');
    expect(notes).toContain('### 中文');
    expect(notes).toContain('新增渠道（1）');
    expect(notes).toContain('渠道图标变更（1）');
  });

  test('notes without changes say none in both languages', () => {
    const empty = diffGeneratedIcons(before, before);
    const notes = formatReleaseNotes(empty, { version: '1.0.1' });
    expect(notes).toContain('- (none)');
    expect(notes).toContain('- 无');
  });

  test('renders exact byte-for-byte bilingual output when all six change categories are present', () => {
    const allChanges: GeneratedIconsDiff = {
      addedChannels: ['gamma', 'delta'],
      changedChannels: [{ id: 'beta-provider', before: 'beta', after: 'alpha-color' }],
      removedChannels: ['legacy-channel'],
      channelIcons: { gamma: 'gamma-color', delta: 'delta-icon' },
      addedIcons: ['gamma-color', 'delta-icon'],
      changedIcons: ['alpha-color'],
      removedIcons: ['old-icon'],
      hasChanges: true,
    };
    const notes = formatReleaseNotes(allChanges, {
      version: '1.2.0',
      previousVersion: '1.1.0',
      sha: NEW_SHA,
      upstreamRelease: 'v9.9.9',
    });
    expect(notes).toBe(
      [
        'Magpie provider icons 1.2.0',
        '',
        'Previous version: 1.1.0',
        `Upstream commit: yetone/magpie@${NEW_SHA}`,
        'Upstream release: yetone/magpie-releases v9.9.9',
        '',
        '### English',
        '',
        'Icon changes:',
        '',
        'New channels (2)',
        '- gamma -> gamma-color',
        '- delta -> delta-icon',
        '',
        'Changed channel icons (1)',
        '- beta-provider: beta -> alpha-color',
        '',
        'Removed channels (1)',
        '- legacy-channel',
        '',
        'New icons (2)',
        '- gamma-color',
        '- delta-icon',
        '',
        'Changed icons (1)',
        '- alpha-color',
        '',
        'Removed icons (1)',
        '- old-icon',
        '',
        '### 中文',
        '',
        '图标变更：',
        '',
        '新增渠道（2）',
        '- gamma -> gamma-color',
        '- delta -> delta-icon',
        '',
        '渠道图标变更（1）',
        '- beta-provider: beta -> alpha-color',
        '',
        '移除渠道（1）',
        '- legacy-channel',
        '',
        '新增图标（2）',
        '- gamma-color',
        '- delta-icon',
        '',
        '图标变更（1）',
        '- alpha-color',
        '',
        '移除图标（1）',
        '- old-icon',
        '',
      ].join('\n'),
    );
  });

  test('renders exact byte-for-byte bilingual output when only removals are present', () => {
    const removalsOnly: GeneratedIconsDiff = {
      addedChannels: [],
      changedChannels: [],
      removedChannels: ['deprecated-a', 'deprecated-b'],
      channelIcons: {},
      addedIcons: [],
      changedIcons: [],
      removedIcons: ['deprecated-icon'],
      hasChanges: true,
    };
    const notes = formatReleaseNotes(removalsOnly, {
      version: '1.0.2',
      sha: NEW_SHA,
    });
    expect(notes).toBe(
      [
        'Magpie provider icons 1.0.2',
        '',
        `Upstream commit: yetone/magpie@${NEW_SHA}`,
        '',
        '### English',
        '',
        'Icon changes:',
        '',
        'Removed channels (2)',
        '- deprecated-a',
        '- deprecated-b',
        '',
        'Removed icons (1)',
        '- deprecated-icon',
        '',
        '### 中文',
        '',
        '图标变更：',
        '',
        '移除渠道（2）',
        '- deprecated-a',
        '- deprecated-b',
        '',
        '移除图标（1）',
        '- deprecated-icon',
        '',
      ].join('\n'),
    );
  });

  test('falls back to bare channel id when channelIcons mapping is missing', () => {
    const missingIconMap: GeneratedIconsDiff = {
      addedChannels: ['mapped-ch', 'unmapped-ch'],
      changedChannels: [],
      removedChannels: [],
      channelIcons: { 'mapped-ch': 'mapped-icon' },
      addedIcons: [],
      changedIcons: [],
      removedIcons: [],
      hasChanges: true,
    };
    const notes = formatReleaseNotes(missingIconMap, { version: '1.0.3' });
    expect(notes).toBe(
      [
        'Magpie provider icons 1.0.3',
        '',
        '',
        '### English',
        '',
        'Icon changes:',
        '',
        'New channels (2)',
        '- mapped-ch -> mapped-icon',
        '- unmapped-ch',
        '',
        '### 中文',
        '',
        '图标变更：',
        '',
        '新增渠道（2）',
        '- mapped-ch -> mapped-icon',
        '- unmapped-ch',
        '',
      ].join('\n'),
    );
  });

  test('renders exact byte-for-byte bilingual output when hasChanges is false', () => {
    const empty: GeneratedIconsDiff = {
      addedChannels: [],
      changedChannels: [],
      removedChannels: [],
      channelIcons: {},
      addedIcons: [],
      changedIcons: [],
      removedIcons: [],
      hasChanges: false,
    };
    const notes = formatReleaseNotes(empty, {
      version: '1.0.1',
      previousVersion: '1.0.0',
    });
    expect(notes).toBe(
      [
        'Magpie provider icons 1.0.1',
        '',
        'Previous version: 1.0.0',
        '',
        '### English',
        '',
        'Icon changes:',
        '- (none)',
        '',
        '### 中文',
        '',
        '图标变更：',
        '- 无',
        '',
      ].join('\n'),
    );
  });
});

/* ------------------------------------------------------------------ driver */

describe('release: driver', () => {
  test('a sha-only sync restores the worktree and reports changed=false', async () => {
    const runtime = makeRuntime(seed());
    const result = await runIconRelease(releaseOptions(
      runtime,
      syncReturning('updated', async (options) => {
        await runtime.writeText(options.sharedPath!, shaOnlyShared);
        await runtime.writeText(options.panelPath!, shaOnlyPanel);
      }),
    ));
    expect(result.changed).toBe(false);
    expect(result.status).toBe('updated');
    expect(result.version).toBe('1.0.0');
    expect(result.sha).toBe(NEW_SHA);
    expect(textOf(runtime.files.get(SHARED)!)).toBe(sharedFixture);
    expect(textOf(runtime.files.get(PANEL)!)).toBe(panelFixture);
    expect(textOf(runtime.files.get(MANIFEST)!)).toBe(manifest);
    expect(runtime.spawnCalls).toHaveLength(0);
    expect(runtime.files.has(NOTES)).toBe(false);
    expect(textOf(runtime.files.get(OUTPUT)!)).toBe(
      `changed=false\npublish=false\ndry_run=false\nversion=1.0.0\ntag=\nsha=${NEW_SHA}\n`,
    );
  });

  test('a skipped sync with no writes stays clean', async () => {
    const runtime = makeRuntime(seed());
    const result = await runIconRelease(releaseOptions(runtime, syncReturning('skipped')));
    expect(result.changed).toBe(false);
    expect(result.status).toBe('skipped');
    expect(textOf(runtime.files.get(SHARED)!)).toBe(sharedFixture);
    expect(runtime.spawnCalls).toHaveLength(0);
  });

  test('failed, locked, and fallback syncs restore every snapshotted file and omit clean github output', async () => {
    for (const status of ['failed', 'locked', 'fallback'] as const) {
      const runtime = makeRuntime(seed());
      const result = await runIconRelease(releaseOptions(
        runtime,
        async (options) => {
          await runtime.writeText(options.sharedPath!, 'half-written');
          await runtime.writeText(options.panelPath!, 'half-written-panel');
          return {
            status,
            sha: OLD_SHA,
            built: false,
            reason: `sync ${status}: upstream unavailable`,
            warnings: [`keeping committed generated pair ${OLD_SHA}: upstream unavailable`],
          };
        },
      ));
      expect(result.changed).toBe(false);
      expect(result.status).toBe(status);
      expect(result.reason).toContain(`sync ${status}: upstream unavailable`);
      expect(result.warnings.some((w) => w.includes('upstream unavailable'))).toBe(true);
      expect(runtime.files.has(OUTPUT)).toBe(false);
      expect(runtime.files.has(NOTES)).toBe(false);
      expect(textOf(runtime.files.get(SHARED)!)).toBe(sharedFixture);
      expect(textOf(runtime.files.get(PANEL)!)).toBe(panelFixture);
      expect(textOf(runtime.files.get(MANIFEST)!)).toBe(manifest);
      expect(runtime.files.get(BUNDLE)).toEqual(new Uint8Array([1, 2, 3]));
      expect(runtime.files.get(SERVICE)).toEqual(new Uint8Array([4, 5]));
    }
  });

  test('CLI exits with code 1 when runIconSync returns fallback, failed, or locked', async () => {
    for (const status of ['fallback', 'failed', 'locked'] as const) {
      const runtime = makeRuntime(seed());
      const exitCode = await runReleaseCli(
        ['--github-output', OUTPUT, '--notes-file', NOTES],
        releaseOptions(runtime, async (options) => {
          await runtime.writeText(options.sharedPath!, 'mutated');
          return {
            status,
            sha: OLD_SHA,
            built: false,
            reason: `sync ${status}: rate limited`,
            warnings: [`warning: ${status}`],
          };
        }),
      );
      expect(exitCode).toBe(1);
      expect(runtime.files.has(OUTPUT)).toBe(false);
      expect(textOf(runtime.files.get(SHARED)!)).toBe(sharedFixture);
    }
  });

  test('a missing or version-less package.json fails before syncing', async () => {
    const missing = seed();
    delete missing[MANIFEST];
    const cases: Record<string, string | Uint8Array>[] = [
      missing,
      { ...seed(), [MANIFEST]: '{"name":"x"}' },
    ];
    for (const init of cases) {
      const runtime = makeRuntime(init);
      let synced = 0;
      const result = await runIconRelease(releaseOptions(runtime, async () => {
        synced += 1;
        return { status: 'updated', built: false, warnings: [] };
      }));
      expect(result.status).toBe('failed');
      expect(result.changed).toBe(false);
      expect(synced).toBe(0);
    }
  });

  test("a dry run reports the semantic change without bumping, building, writing notes, or leaving modified files", async () => {
    const runtime = makeRuntime(seed());
    const result = await runIconRelease(releaseOptions(
      runtime,
      syncReturning('updated', async (options) => {
        await runtime.writeText(options.sharedPath!, semanticShared);
        await runtime.writeText(options.panelPath!, semanticPanel);
      }),
      { dryRun: true, force: true },
    ));
    expect(result.changed).toBe(true);
    expect(result.dryRun).toBe(true);
    expect(result.version).toBe('1.0.1');
    expect(result.tag).toBe('v1.0.1');
    expect(result.sha).toBe(NEW_SHA);
    expect(result.notes).toContain('gamma -> gamma-color');
    expect(textOf(runtime.files.get(MANIFEST)!)).toBe(manifest);
    expect(runtime.spawnCalls).toHaveLength(0);
    expect(runtime.files.has(NOTES)).toBe(false);
    expect(textOf(runtime.files.get(OUTPUT)!)).toBe(
      `changed=true\npublish=false\ndry_run=true\nversion=1.0.1\ntag=v1.0.1\nsha=${NEW_SHA}\n`,
    );
    // Dry run restores all snapshotted files so the worktree stays byte-clean.
    expect(textOf(runtime.files.get(SHARED)!)).toBe(sharedFixture);
    expect(textOf(runtime.files.get(PANEL)!)).toBe(panelFixture);
  });

  test('forwards --force and rejects invalid semver in package.json before syncing', async () => {
    const seenForce: boolean[] = [];
    const okRuntime = makeRuntime(seed());
    await runIconRelease(releaseOptions(
      okRuntime,
      async (options) => {
        seenForce.push(Boolean(options.force));
        return { status: 'skipped', built: false, warnings: [] };
      },
      { force: true },
    ));
    expect(seenForce).toEqual([true]);

    const badRuntime = makeRuntime({ ...seed(), [MANIFEST]: '{"name":"x","version":"1.0"}' });
    let synced = 0;
    const badResult = await runIconRelease(releaseOptions(badRuntime, async () => {
      synced += 1;
      return { status: 'updated', built: false, warnings: [] };
    }));
    expect(badResult.status).toBe('failed');
    expect(badResult.changed).toBe(false);
    expect(badResult.reason).toContain('invalid semver');
    expect(synced).toBe(0);
  });

  test('a write error on notesPath after build triggers full rollback and fails cleanly', async () => {
    const baseRuntime = makeRuntime(seed());
    const runtime: MemoryRuntime = {
      ...baseRuntime,
      writeText: async (path, text) => {
        if (path === NOTES) throw new Error('disk full on notes');
        await baseRuntime.writeText(path, text);
      },
    };
    const result = await runIconRelease(releaseOptions(
      runtime,
      syncReturning('updated', async (options) => {
        await runtime.writeText(options.sharedPath!, semanticShared);
        await runtime.writeText(options.panelPath!, semanticPanel);
      }),
    ));
    expect(result.changed).toBe(false);
    expect(result.status).toBe('failed');
    expect(result.reason).toContain('disk full on notes');
    expect(textOf(runtime.files.get(MANIFEST)!)).toBe(manifest);
    expect(textOf(runtime.files.get(SHARED)!)).toBe(sharedFixture);
    expect(textOf(runtime.files.get(PANEL)!)).toBe(panelFixture);
    expect(runtime.files.get(BUNDLE)).toEqual(new Uint8Array([1, 2, 3]));
    expect(runtime.files.get(SERVICE)).toEqual(new Uint8Array([4, 5]));
  });

  test('rollback errors are reported in reason and warnings instead of silently dropped', async () => {
    const baseRuntime = makeRuntime(seed(), {
      spawn: async () => ({ code: 1, stdout: '', stderr: 'build failed' }),
    });
    let failRestore = false;
    const runtime: MemoryRuntime = {
      ...baseRuntime,
      writeText: async (path, text) => {
        if (failRestore && path === MANIFEST) throw new Error('readonly manifest');
        await baseRuntime.writeText(path, text);
      },
    };
    const result = await runIconRelease(releaseOptions(
      runtime,
      async (options) => {
        await baseRuntime.writeText(options.sharedPath!, semanticShared);
        await baseRuntime.writeText(options.panelPath!, semanticPanel);
        failRestore = true;
        return { status: 'updated', built: false, warnings: [] };
      },
    ));
    expect(result.changed).toBe(false);
    expect(result.status).toBe('failed');
    expect(result.reason).toContain('rollback failed');
    expect(result.reason).toContain('readonly manifest');
    expect(result.warnings.some((w) => w.includes('readonly manifest'))).toBe(true);
  });

  test('CLI validates unknown flags, missing option values, and exits with code 2', async () => {
    const runCli = async (args: string[]) => {
      const proc = Bun.spawn(['bun', 'tools/icons/release.ts', ...args], {
        cwd: process.cwd(),
        stdout: 'pipe',
        stderr: 'pipe',
      });
      const [stdout, stderr, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      return { stdout, stderr, code };
    };
    const badFlag = await runCli(['--bogus-flag']);
    expect(badFlag.code).toBe(2);
    expect(badFlag.stderr).toContain('unknown argument: --bogus-flag');

    const badBump = await runCli(['--bump', 'major']);
    expect(badBump.code).toBe(2);
    expect(badBump.stderr).toContain('invalid --bump: major');

    const missingNotes = await runCli(['--notes-file']);
    expect(missingNotes.code).toBe(2);
    expect(missingNotes.stderr).toContain('missing value for --notes-file');
  });

  test('a semantic change bumps package.json, rebuilds, and writes outputs', async () => {
    const runtime = makeRuntime(seed(), {
      spawn: async (_command, _args, inner) => {
        await inner.writeBytes(BUNDLE, new Uint8Array([9, 9]));
        await inner.writeBytes(SERVICE, new Uint8Array([8, 8]));
        return { code: 0, stdout: 'built', stderr: '' };
      },
    });
    const result = await runIconRelease(releaseOptions(
      runtime,
      syncReturning('updated', async (options) => {
        await runtime.writeText(options.sharedPath!, semanticShared);
        await runtime.writeText(options.panelPath!, semanticPanel);
      }),
    ));
    expect(result.changed).toBe(true);
    expect(result.version).toBe('1.0.1');
    expect(result.tag).toBe('v1.0.1');
    expect(result.status).toBe('updated');
    expect(runtime.spawnCalls).toEqual([{ command: 'bun', args: ['run', 'build'] }]);
    expect(textOf(runtime.files.get(MANIFEST)!)).toContain('"version": "1.0.1"');
    expect(textOf(runtime.files.get(SHARED)!)).toBe(semanticShared);
    expect(textOf(runtime.files.get(PANEL)!)).toBe(semanticPanel);
    expect(runtime.files.get(BUNDLE)).toEqual(new Uint8Array([9, 9]));
    expect(runtime.files.get(SERVICE)).toEqual(new Uint8Array([8, 8]));
    const notes = textOf(runtime.files.get(NOTES)!);
    expect(notes).toContain(`yetone/magpie@${NEW_SHA}`);
    expect(textOf(runtime.files.get(OUTPUT)!)).toBe(
      `changed=true\npublish=true\ndry_run=false\nversion=1.0.1\ntag=v1.0.1\nsha=${NEW_SHA}\n`,
    );
  });

  test('a failed build restores generated files, both bundles, and the version', async () => {
    const runtime = makeRuntime(seed(), {
      spawn: async () => ({ code: 1, stdout: '', stderr: 'bundle exploded' }),
    });
    const result = await runIconRelease(releaseOptions(
      runtime,
      syncReturning('updated', async (options) => {
        await runtime.writeText(options.sharedPath!, semanticShared);
        await runtime.writeText(options.panelPath!, semanticPanel);
      }),
    ));
    expect(result.changed).toBe(false);
    expect(result.status).toBe('failed');
    expect(result.reason).toContain('build failed (1): bundle exploded');
    expect(textOf(runtime.files.get(MANIFEST)!)).toBe(manifest);
    expect(textOf(runtime.files.get(SHARED)!)).toBe(sharedFixture);
    expect(textOf(runtime.files.get(PANEL)!)).toBe(panelFixture);
    expect(runtime.files.get(BUNDLE)).toEqual(new Uint8Array([1, 2, 3]));
    expect(runtime.files.get(SERVICE)).toEqual(new Uint8Array([4, 5]));
  });

  test('--bump minor is honoured and the tag follows the new version', async () => {
    const runtime = makeRuntime(seed());
    const result = await runIconRelease(releaseOptions(
      runtime,
      syncReturning('updated', async (options) => {
        await runtime.writeText(options.sharedPath!, semanticShared);
        await runtime.writeText(options.panelPath!, semanticPanel);
      }),
      { bump: 'minor' },
    ));
    expect(result.version).toBe('1.1.0');
    expect(result.tag).toBe('v1.1.0');
    expect(textOf(runtime.files.get(MANIFEST)!)).toContain('"version": "1.1.0"');
  });

  test('createRuntime handles root-relative filenames like package.json on disk', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-icons-rt-'));
    try {
      const cacheModule = join(process.cwd(), 'tools', 'icons', 'cache.ts');
      const script = `
        import { createRuntime } from ${JSON.stringify(cacheModule)};
        const rt = createRuntime();
        await rt.mkdirp('.');
        await rt.writeText('package.json', '{"version":"1.0.1"}\\n');
        console.log(await rt.readText('package.json'));
      `;
      const proc = Bun.spawn(['bun', '-e', script], { cwd: dir, stdout: 'pipe', stderr: 'pipe' });
      const [stdout, stderr, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      expect({ code, stderr }).toEqual({ code: 0, stderr: '' });
      expect(stdout.trim()).toBe('{"version":"1.0.1"}');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
