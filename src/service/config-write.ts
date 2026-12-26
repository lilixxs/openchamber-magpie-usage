// The service's only write path: create the JSONC file, merge `cardOrder`, or
// rebuild a structurally damaged file. Reads stay in config.ts; this file owns
// the write sequence (fresh read, edit, temp file, mode, publish) and the one
// in-process serialisation point shared by every write route.
import { createHash, randomBytes } from 'node:crypto';
import { chmod, link, mkdir, open, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

import {
  inspectConfigDocument,
  recoverConfigValues,
  setCardOrderText,
  setConfigValuesText,
  splitLeadingBom,
} from '../shared/config-document.ts';
import type { ConfigRecovery, ConfigSettingsValues } from '../shared/magpie.ts';
import { modeOf, readConfigFile } from './config.ts';
import {
  recoveryReport,
  renderConfigTemplate,
  renderRebuiltConfig,
} from './config-template.ts';

export type ConfigWriteErrorCode = 'conflict' | 'unreadable' | 'not-regular' | 'write-failed';

export class ConfigWriteError extends Error {
  readonly code: ConfigWriteErrorCode;

  constructor(code: ConfigWriteErrorCode, message: string) {
    super(message);
    this.name = 'ConfigWriteError';
    this.code = code;
  }
}

const isCode = (error: unknown, code: string): boolean =>
  (error as NodeJS.ErrnoException).code === code;

const tempName = (path: string): string =>
  `${path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;

/**
 * The file's revision as `/config/raw` reports it. A digest can be sent back as
 * an expectation without shipping the text itself, and it changes with any byte.
 */
const revisionOf = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

/**
 * Writes a temp file in the target directory, then publishes it. `exclusive`
 * uses a hard link, which fails with EEXIST instead of replacing a file that
 * appeared after the pre-check. The fallback is an exclusive `wx` open, still
 * unable to overwrite; it is only for filesystems without hard links.
 */
const writeAtomic = async (
  path: string,
  text: string,
  mode: number,
  options: { exclusive: boolean; expectedText?: string },
): Promise<void> => {
  await mkdir(dirname(path), { recursive: true });
  const temp = tempName(path);

  try {
    await writeFile(temp, text, { encoding: 'utf8', mode });
    // The temp file starts with `mode`; chmod covers a umask that narrowed it.
    await chmod(temp, mode).catch(() => undefined);

    if (options.exclusive) {
      try {
        await link(temp, path);
      } catch (error) {
        if (isCode(error, 'EEXIST')) throw error;
        // Hard links are unavailable on some filesystems. `wx` is still
        // exclusive, though it does not publish a fully written temp file.
        let handle;
        let createdHere = false;
        try {
          handle = await open(path, 'wx', mode);
          createdHere = true;
          await handle.writeFile(text, 'utf8');
          await handle.sync();
        } catch (fallbackError) {
          // Remove only the file this branch created; never an EEXIST rival.
          if (createdHere) await unlink(path).catch(() => undefined);
          throw fallbackError;
        } finally {
          await handle?.close().catch(() => undefined);
        }
      }
      return;
    }

    // Conflict check as close to publish as this process can get. A write in
    // another process between this read and the rename is not preventable.
    if (options.expectedText !== undefined) {
      let current: string;
      try {
        current = await readFile(path, 'utf8');
      } catch (error) {
        if (isCode(error, 'ENOENT')) {
          throw new ConfigWriteError('conflict', 'The config file disappeared; retry.');
        }
        throw new ConfigWriteError('conflict', 'The config file could not be re-read; retry.');
      }
      if (current !== options.expectedText) {
        throw new ConfigWriteError('conflict', 'The config file changed on disk; retry.');
      }
    }

    await rename(temp, path);
  } catch (error) {
    if (error instanceof ConfigWriteError) throw error;
    if (isCode(error, 'EEXIST')) {
      throw new ConfigWriteError('conflict', 'The config file appeared while it was being created.');
    }
    throw new ConfigWriteError('write-failed', 'The config file could not be written.');
  } finally {
    await unlink(temp).catch(() => undefined);
  }
};

const assertReadable = (
  file: Awaited<ReturnType<typeof readConfigFile>>,
): { kind: 'ok'; text: string } | { kind: 'missing' } => {
  if (file.kind === 'ok' || file.kind === 'missing') return file;
  if (file.kind === 'not-regular') {
    throw new ConfigWriteError('not-regular', 'The config path is not a regular file.');
  }
  throw new ConfigWriteError(
    'unreadable',
    `The config file could not be read (${file.code ?? 'unknown error'}).`,
  );
};

export type CreateResult = {
  created: boolean;
  present: true;
};

const createOnce = async (path: string, order: string[]): Promise<CreateResult> => {
  const existing = assertReadable(await readConfigFile(path));
  if (existing.kind === 'ok') return { created: false, present: true };

  try {
    await writeAtomic(path, renderConfigTemplate(order), 0o600, { exclusive: true });
    return { created: true, present: true };
  } catch (error) {
    if (!(error instanceof ConfigWriteError) || error.code !== 'conflict') throw error;
    // Another panel or process won the create. Keep its file untouched.
    const appeared = assertReadable(await readConfigFile(path));
    if (appeared.kind === 'ok') return { created: false, present: true };
    throw error;
  }
};

export type ConfigWriteHooks = {
  /** Test seam: runs after the fresh read and before the publish check. */
  beforePublish?: (path: string) => void | Promise<void>;
};

export type OrderSave = {
  /** The order as written, normalised by the caller's validation. */
  order: string[];
  /** Set when a structurally damaged file had to be rebuilt. */
  recovery: ConfigRecovery | null;
};

const saveOnce = async (
  path: string,
  order: string[],
  hooks?: ConfigWriteHooks,
): Promise<OrderSave> => {
  let existing = assertReadable(await readConfigFile(path));

  if (existing.kind === 'missing') {
    try {
      await writeAtomic(path, renderConfigTemplate(order), 0o600, { exclusive: true });
      return { order, recovery: null };
    } catch (error) {
      if (!(error instanceof ConfigWriteError) || error.code !== 'conflict') throw error;
      // The file appeared after the pre-check: merge into it instead of
      // overwriting whatever the user or another panel just created.
      existing = assertReadable(await readConfigFile(path));
      if (existing.kind === 'missing') throw error;
    }
  }

  const inspection = inspectConfigDocument(existing.text);
  const mode = await modeOf(path);

  if (inspection.state === 'ok') {
    const next = setCardOrderText(existing.text, order, inspection);
    if (next === null) {
      throw new ConfigWriteError('write-failed', 'The config file could not be edited.');
    }
    await hooks?.beforePublish?.(path);
    await writeAtomic(path, next, mode, { exclusive: false, expectedText: existing.text });
    return { order, recovery: null };
  }

  // Only a syntax error, duplicate key, or non-object root rebuilds the file.
  // Field-value problems stay in place and only `cardOrder` is edited above.
  const at = new Date().toISOString();
  const { body, bom } = splitLeadingBom(existing.text);
  const recovered = recoverConfigValues(body);
  const template = renderRebuiltConfig(body, order, recovered.values, at);
  const rebuilt = bom ? `\uFEFF${template}` : template;
  await hooks?.beforePublish?.(path);
  await writeAtomic(path, rebuilt, mode, { exclusive: false, expectedText: existing.text });
  return { order, recovery: recoveryReport(at, recovered) };
};

// One chain for every write in this process, so two panels cannot interleave a
// read-modify-write of the same file. A failed write does not block the queue.
let queue: Promise<unknown> = Promise.resolve();

const serialized = <T>(work: () => Promise<T>): Promise<T> => {
  const next = queue.then(work, work);
  queue = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
};

/** Creates the file when missing; an existing file is left untouched. */
export const createConfigFile = (path: string, order: string[]): Promise<CreateResult> =>
  serialized(() => createOnce(path, order));

/** Merges `cardOrder`, or rebuilds a structurally damaged file. */
export const saveCardOrder = (
  path: string,
  order: string[],
  hooks?: ConfigWriteHooks,
): Promise<OrderSave> => serialized(() => saveOnce(path, order, hooks));

export type SettingsSaveOptions = {
  /**
   * The exact text the caller last read. `string`: the file must still hold it;
   * `null`: the file must still be missing; `undefined`: no precondition.
   */
  expectedText?: string | null;
  /**
   * The file's SHA-256 hex digest as `/config/raw` reported it. `string`: the
   * file must still hash to it; `null`: the file must still be missing;
   * `undefined`: no precondition.
   */
  expectedRevision?: string | null;
  hooks?: ConfigWriteHooks;
};

export type SettingsSave = {
  /** Set only when a structurally damaged file had to be rebuilt. */
  recovery: ConfigRecovery | null;
};

type ExistingText = { kind: 'ok'; text: string } | { kind: 'missing' };

/**
 * The one optimistic-concurrency check shared by both save modes. It answers
 * the file state the write must work against and throws `conflict` (409) when
 * the caller's snapshot no longer matches. A `null` expectation means "the file
 * must not exist yet", so a file on disk is a conflict, never a merge.
 */
const resolveSaveBaseline = (
  existing: ExistingText,
  options: SettingsSaveOptions | undefined,
): ExistingText => {
  const { expectedText, expectedRevision } = options ?? {};

  if (expectedText === null || expectedRevision === null) {
    if (existing.kind === 'ok') {
      throw new ConfigWriteError('conflict', 'The config file appeared on disk; retry.');
    }
    return existing;
  }

  if (typeof expectedText === 'string' && (existing.kind === 'missing' || existing.text !== expectedText)) {
    throw new ConfigWriteError('conflict', 'The config file changed on disk; retry.');
  }

  if (
    typeof expectedRevision === 'string' &&
    (existing.kind === 'missing' || revisionOf(existing.text) !== expectedRevision)
  ) {
    throw new ConfigWriteError('conflict', 'The config file changed on disk; retry.');
  }

  return existing;
};

/** True when the caller required the file to stay absent. */
const requiresMissing = (options: SettingsSaveOptions | undefined): boolean =>
  options?.expectedText === null || options?.expectedRevision === null;

const saveFormOnce = async (
  path: string,
  values: ConfigSettingsValues,
  options?: SettingsSaveOptions,
): Promise<SettingsSave> => {
  let existing = resolveSaveBaseline(assertReadable(await readConfigFile(path)), options);

  if (existing.kind === 'missing') {
    try {
      await writeAtomic(path, renderConfigTemplate(values.cardOrder, values), 0o600, { exclusive: true });
      return { recovery: null };
    } catch (error) {
      if (!(error instanceof ConfigWriteError) || error.code !== 'conflict') throw error;
      // The caller required the file to stay absent: a rival file is a 409 and
      // is never merged into.
      if (requiresMissing(options)) throw error;
      // The file appeared after the pre-check: merge into it instead of
      // overwriting whatever the user or another panel just created.
      existing = assertReadable(await readConfigFile(path));
      if (existing.kind === 'missing') throw error;
    }
  }

  const inspection = inspectConfigDocument(existing.text);
  const mode = await modeOf(path);

  if (inspection.state === 'ok') {
    const next = setConfigValuesText(existing.text, values, inspection);
    if (next === null) {
      throw new ConfigWriteError('write-failed', 'The config file could not be edited.');
    }
    await options?.hooks?.beforePublish?.(path);
    await writeAtomic(path, next, mode, { exclusive: false, expectedText: existing.text });
    return { recovery: null };
  }

  // A structural problem rebuilds the file from the template, then keeps the
  // old text as comments. Field-value problems on a valid document stay in
  // place and are rewritten through `setConfigValuesText` above.
  const at = new Date().toISOString();
  const { body, bom } = splitLeadingBom(existing.text);
  const recovered = recoverConfigValues(body);
  const template = renderRebuiltConfig(body, values.cardOrder, values, at);
  const rebuilt = bom ? `\uFEFF${template}` : template;
  await options?.hooks?.beforePublish?.(path);
  await writeAtomic(path, rebuilt, mode, { exclusive: false, expectedText: existing.text });
  return { recovery: recoveryReport(at, recovered) };
};

const saveRawOnce = async (
  path: string,
  text: string,
  options?: SettingsSaveOptions,
): Promise<{ recovery: null }> => {
  const existing = resolveSaveBaseline(assertReadable(await readConfigFile(path)), options);

  if (existing.kind === 'missing') {
    // An exclusive create: a file that appears between the check and the
    // publish is a 409, never a silent overwrite.
    await writeAtomic(path, text, 0o600, { exclusive: true });
    return { recovery: null };
  }

  const mode = await modeOf(path);
  await options?.hooks?.beforePublish?.(path);
  await writeAtomic(path, text, mode, { exclusive: false, expectedText: existing.text });
  return { recovery: null };
};

/**
 * Writes all seven form settings. A missing file is created; a valid file is
 * edited in place; a structurally damaged file is rebuilt conservatively.
 */
export const saveConfigForm = (
  path: string,
  values: ConfigSettingsValues,
  options?: SettingsSaveOptions,
): Promise<SettingsSave> => serialized(() => saveFormOnce(path, values, options));

/**
 * Writes already-validated raw JSONC text verbatim, creating the file when
 * missing. The caller validates the text with `validateRawConfigText` first.
 */
export const saveConfigRaw = (
  path: string,
  text: string,
  options?: SettingsSaveOptions,
): Promise<SettingsSave> => serialized(() => saveRawOnce(path, text, options));
