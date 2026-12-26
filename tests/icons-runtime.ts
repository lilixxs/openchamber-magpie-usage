// Test-only helper: in-memory Runtime double and UTF-8 codecs shared by the
// icon sync and release tests. Not a test file, so `bun test` does not collect it.

import type { Runtime, SpawnResult } from '../tools/icons/cache.ts';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export const bytesOf = (text: string): Uint8Array => encoder.encode(text);
export const textOf = (bytes: Uint8Array): string => decoder.decode(bytes);

export type MemorySpawnCall = {
  command: string;
  args: string[];
  cwd?: string;
};

export type MemorySpawnOverride = (
  command: string,
  args: readonly string[],
  cwd: string | undefined,
  runtime: MemoryRuntime,
) => Promise<SpawnResult>;

export type MemoryRuntimeOptions = {
  cwd?: string;
  init?: Record<string, string | Uint8Array>;
  stageName?: (path: string, clock: number) => string;
  tickOnRemove?: boolean;
  recordSpawnCwd?: boolean;
  spawn?: MemorySpawnOverride;
  statMtimeOffsetMs?: number;
  pidAlive?: (pid: number) => boolean;
};

/** The fake runtime keeps its own state bookkeeping alongside the Runtime seam. */
export type MemoryRuntime = Runtime & {
  files: Map<string, Uint8Array>;
  spawnCalls: MemorySpawnCall[];
  gitLsRemote: SpawnResult | null;
};

export const createMemoryRuntime = (
  options: MemoryRuntimeOptions = {},
): MemoryRuntime => {
  const {
    cwd: initialCwd = '/repo',
    init = {},
    stageName = (path, clock) => `${path}.stage-${clock}`,
    tickOnRemove = true,
    recordSpawnCwd = true,
    spawn: spawnOverride,
    statMtimeOffsetMs = 0,
    pidAlive = () => true,
  } = options;

  const files = new Map<string, Uint8Array>();
  for (const [key, value] of Object.entries(init)) {
    files.set(key, typeof value === 'string' ? bytesOf(value) : value);
  }

  const spawnCalls: MemorySpawnCall[] = [];
  let clock = 1_700_000_000_000;
  const tick = (): number => {
    clock += 1;
    return clock;
  };
  const write = (path: string, value: Uint8Array): void => {
    tick();
    files.set(path, value);
  };

  const runtime: MemoryRuntime = {
    files,
    spawnCalls,
    gitLsRemote: null,
    cwd: initialCwd,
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
      const temp = stageName(path, clock);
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
      if (tickOnRemove) tick();
      files.delete(path);
    },
    async mkdirp() {
      // A map needs no directories.
    },
    async stat(path) {
      const bytes = files.get(path);
      return bytes === undefined ? null : { mtimeMs: clock - statMtimeOffsetMs };
    },
    async createExclusive(path, value) {
      if (files.has(path)) return false;
      write(path, bytesOf(value));
      return true;
    },
    async spawn(command, args, cwd, _timeoutMs) {
      spawnCalls.push(
        recordSpawnCwd
          ? { command, args: [...args], cwd }
          : { command, args: [...args] },
      );
      if (spawnOverride) return spawnOverride(command, args, cwd, runtime);
      if (command === 'git' && args[0] === 'ls-remote') {
        return runtime.gitLsRemote ?? { code: 1, stdout: '', stderr: '' };
      }
      return { code: 0, stdout: '', stderr: '' };
    },
    pidAlive,
  };

  return runtime;
};
