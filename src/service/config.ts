// Reads the user's config file on every request, so editing it takes effect
// without restarting the service. Parsed results are cached by file stat
// metadata so unchanged reads skip reading and re-parsing. The key never
// leaves this process.
import { lstat, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { parseConfigText } from '../shared/config-document.ts';
import {
  CONFIG_DIR_NAME,
  CONFIG_FILE_NAME,
  fallbackConfig,
  type ConfigErrorCode,
  type ConfigErrorParams,
  type ConfigFieldIssue,
  type ConfigIssue,
  type ServiceConfig,
} from '../shared/magpie.ts';

/**
 * `$XDG_CONFIG_HOME/openchamber-magpie-usage/config.jsonc`, otherwise
 * `~/.config/openchamber-magpie-usage/config.jsonc`. Windows uses the same
 * `~/.config` layout because the host does. The old `config.json` is never
 * read, even when it exists beside the JSONC file.
 */
export const defaultConfigPath = (): string => {
  const xdg = process.env.XDG_CONFIG_HOME?.trim();
  const base = xdg && xdg !== '' ? xdg : join(homedir(), '.config');
  return join(base, CONFIG_DIR_NAME, CONFIG_FILE_NAME);
};

export type ConfigRead = {
  config: ServiceConfig;
  path: string;
};

export type ConfigFileRead =
  | { kind: 'missing' }
  | { kind: 'ok'; text: string }
  /** A directory, symlink, device, or other non-regular entry. Never overwritten. */
  | { kind: 'not-regular' }
  | { kind: 'unreadable'; code: string | null };

/** Reads the file without parsing, distinguishing missing from unreadable. */
export const readConfigFile = async (path: string): Promise<ConfigFileRead> => {
  let info;
  try {
    info = await lstat(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return { kind: 'missing' };
    return { kind: 'unreadable', code: code ?? null };
  }

  if (!info.isFile()) return { kind: 'not-regular' };

  try {
    return { kind: 'ok', text: await readFile(path, 'utf8') };
  } catch (error) {
    return { kind: 'unreadable', code: (error as NodeJS.ErrnoException).code ?? null };
  }
};

/** The file's permission bits, or 0600 when they cannot be read. */
export const modeOf = async (path: string): Promise<number> => {
  try {
    const info = await stat(path);
    const mode = info.mode & 0o777;
    return mode === 0 ? 0o600 : mode;
  } catch {
    return 0o600;
  }
};

export type ConfigFileFailure = Extract<ConfigFileRead, { kind: 'not-regular' | 'unreadable' }>;

/**
 * Maps a non-regular or unreadable config-file result to the shared message,
 * `ConfigIssue`, and `ConfigFieldIssue[]` contract used by config read/write paths.
 */
export const describeConfigFileFailure = (
  failure: ConfigFileFailure,
): { message: string; issue: ConfigIssue; issues: ConfigFieldIssue[] } => {
  const isNotRegular = failure.kind === 'not-regular';
  const errorCode = isNotRegular ? null : failure.code;
  const code: ConfigErrorCode = isNotRegular
    ? 'config.fileNotRegular'
    : errorCode
      ? 'config.fileUnreadableCode'
      : 'config.fileUnreadable';
  const params: ConfigErrorParams | undefined = errorCode ? { errorCode } : undefined;
  const message = isNotRegular
    ? 'The config path is not a regular file.'
    : `The config file could not be read (${errorCode ?? 'unknown error'}).`;
  const issue: ConfigIssue = {
    kind: 'unreadable',
    code,
    ...(params ? { params } : {}),
    message,
  };
  return {
    message,
    issue,
    issues: [{ field: 'document', ...issue }],
  };
};

const unreadableConfig = (failure: ConfigFileFailure): ServiceConfig => {
  const { issue, issues } = describeConfigFileFailure(failure);
  return {
    ...fallbackConfig(),
    present: false,
    validity: 'unreadable',
    issue,
    issues,
  };
};

type ConfigCacheEntry = {
  mtimeMs: number;
  ctimeMs: number;
  size: number;
  ino: number;
  config: ServiceConfig;
};

/** Cap cached paths so temporary test paths cannot grow memory without bound. */
const MAX_CONFIG_CACHE_ENTRIES = 64;
const configCache = new Map<string, ConfigCacheEntry>();

const setCachedConfig = (path: string, entry: ConfigCacheEntry): void => {
  configCache.delete(path);
  if (configCache.size >= MAX_CONFIG_CACHE_ENTRIES) {
    const oldest = configCache.keys().next().value;
    if (oldest !== undefined) configCache.delete(oldest);
  }
  configCache.set(path, entry);
};

export const readConfig = async (path: string): Promise<ConfigRead> => {
  let info;
  try {
    info = await lstat(path);
  } catch (error) {
    configCache.delete(path);
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      // A missing file is normal: the panel then talks to the loopback gateway
      // with no key.
      return { config: fallbackConfig(), path };
    }
    return {
      config: unreadableConfig({ kind: 'unreadable', code: code ?? null }),
      path,
    };
  }

  if (!info.isFile()) {
    configCache.delete(path);
    return {
      config: unreadableConfig({ kind: 'not-regular' }),
      path,
    };
  }

  const cached = configCache.get(path);
  if (
    cached !== undefined &&
    cached.mtimeMs === info.mtimeMs &&
    cached.ctimeMs === info.ctimeMs &&
    cached.size === info.size &&
    cached.ino === info.ino
  ) {
    // Refresh insertion order so active paths stay warm under the cap.
    configCache.delete(path);
    configCache.set(path, cached);
    return { config: cached.config, path };
  }

  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    configCache.delete(path);
    const code = (error as NodeJS.ErrnoException).code ?? null;
    return {
      config: unreadableConfig({ kind: 'unreadable', code }),
      path,
    };
  }

  const config = parseConfigText(text).config;
  setCachedConfig(path, {
    mtimeMs: info.mtimeMs,
    ctimeMs: info.ctimeMs,
    size: info.size,
    ino: info.ino,
    config,
  });
  return { config, path };
};
