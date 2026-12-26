/**
 * Contract shared by the panel and the local service: the configuration file,
 * the upstream payloads as they are normalised for the panel, and the error
 * vocabulary the panel renders.
 *
 * No Node or DOM imports. The panel bundle and the service both load this file.
 */

export const DEFAULT_BASE_URL = 'http://127.0.0.1:3425';
export const DEFAULT_REFRESH_SECONDS = 60;
export const MIN_REFRESH_SECONDS = 5;
export const MAX_REFRESH_SECONDS = 3600;

/**
 * The panel's base is 14px at 100%; the type was authored at 12px, so 100%
 * renders the old design at 14/12. The range mirrors the host's font-size slider.
 */
export const DEFAULT_FONT_SCALE = 100;
export const MIN_FONT_SCALE = 50;
export const MAX_FONT_SCALE = 200;

export const CONFIG_DIR_NAME = 'openchamber-magpie-usage';
/**
 * The only runtime file. The old `config.json` is deliberately not read: the
 * format change to JSONC is a manual migration, documented in
 * `docs/config-migration.md`.
 */
export const CONFIG_FILE_NAME = 'config.jsonc';
/** Shown in the README and in error text; the service reports the absolute path. */
export const CONFIG_RELATIVE_PATH = `~/.config/${CONFIG_DIR_NAME}/${CONFIG_FILE_NAME}`;

/** Periods the panel offers. The gateway also accepts `all` and date ranges; we do not. */
export const PERIODS = ['today', '7d', '30d'] as const;
export type Period = (typeof PERIODS)[number];

export const isPeriod = (value: unknown): value is Period =>
  typeof value === 'string' && (PERIODS as readonly string[]).includes(value);

/* -------------------------------------------------------------------------- */
/* Configuration                                                              */
/* -------------------------------------------------------------------------- */

export type ConfigSource = 'file' | 'default';

export type ConfigIssueKind =
  | 'invalid-json'
  | 'duplicate-key'
  | 'invalid'
  | 'unreadable';

/**
 * The file's overall state. `missing` and `unreadable` are deliberately
 * separate: a permissions failure is not an invitation to create the file.
 */
export type ConfigValidity = 'missing' | 'valid' | 'invalid' | 'unreadable';

/** Known config keys, plus `document` for a problem with the file as a whole. */
export type ConfigField =
  | 'document'
  | 'baseUrl'
  | 'apiKey'
  | 'apiKeyEnv'
  | 'refreshSeconds'
  | 'fontScale'
  | 'cardOrder'
  | 'language'
  | 'providerIcons'
  | 'lowQuotaThresholds';

/** Where the runtime API key is currently coming from. */
export type ApiKeySource = 'env' | 'config' | 'none';

/** Structured status returned by `POST /config/test`. */
export type ConnectionTestStatus =
  | 'ok'
  | 'env-missing'
  | 'auth-failed'
  | 'timeout'
  | 'unreachable'
  | 'upstream-error';

/** What `POST /config/test` answers. Never contains the secret value or upstream body. */
export type ConnectionTestReport = {
  ok: boolean;
  status: ConnectionTestStatus;
  endpoint: string;
  keySource: ApiKeySource;
  apiKeyEnv: string | null;
  /** True when `apiKeyEnv` was configured but the environment variable was unset or empty. */
  envMissing: boolean;
  httpStatus?: number;
  errorKind?: ServiceErrorKind;
  message: string;
};

/** Stable structured error codes for config parsing, validation, and file reads. */
export type ConfigErrorCode =
  | 'config.syntax'
  | 'config.duplicateKey'
  | 'config.notObject'
  | 'config.fileNotRegular'
  | 'config.fileUnreadable'
  | 'config.fileUnreadableCode'
  | 'config.baseUrl.notString'
  | 'config.baseUrl.empty'
  | 'config.baseUrl.notAbsolute'
  | 'config.baseUrl.invalidProtocol'
  | 'config.baseUrl.hasCredentials'
  | 'config.baseUrl.hasQueryOrFragment'
  | 'config.baseUrl.noHost'
  | 'config.baseUrl.httpsRequired'
  | 'config.apiKey.notString'
  | 'config.apiKey.empty'
  | 'config.apiKey.tooLong'
  | 'config.apiKey.invalidChars'
  | 'config.apiKeyEnv.notString'
  | 'config.apiKeyEnv.empty'
  | 'config.apiKeyEnv.tooLong'
  | 'config.apiKeyEnv.invalidName'
  | 'config.refreshSeconds.notInteger'
  | 'config.refreshSeconds.outOfRange'
  | 'config.fontScale.outOfRange'
  | 'config.language.invalid'
  | 'config.cardOrder.notArray'
  | 'config.cardOrder.tooMany'
  | 'config.cardOrder.invalidEntry'
  | 'config.cardOrder.droppedEntries'
  | 'config.providerIcons.notObject'
  | 'config.providerIcons.tooMany'
  | 'config.providerIcons.keyNotString'
  | 'config.providerIcons.invalidKey'
  | 'config.providerIcons.invalidValue'
  | 'config.lowQuotaThresholds.notObject'
  | 'config.lowQuotaThresholds.tooMany'
  | 'config.lowQuotaThresholds.keyNotString'
  | 'config.lowQuotaThresholds.invalidKey'
  | 'config.lowQuotaThresholds.invalidValue';

/** Safe interpolation parameters for localized config errors. Never carries secrets. */
export type ConfigErrorParams = Record<string, string | number>;

/** One safe, displayable problem. Never carries the key or the file text. */
export type ConfigFieldIssue = {
  field: ConfigField;
  kind: ConfigIssueKind;
  message: string;
  code?: ConfigErrorCode;
  params?: ConfigErrorParams;
  line?: number;
  column?: number;
};

/** Ceilings for `cardOrder`, so a runaway list cannot bloat the config file. */
export const MAX_CARD_ORDER = 500;
export const MAX_CARD_ORDER_KEY = 200;

/**
 * What the service did when it had to rebuild a structurally damaged file.
 * The previous text stays in the same file as line comments; no separate
 * backup is created. In memory only: a service restart clears it.
 */
export type ConfigRecovery = {
  /** When the rebuild happened, ISO 8601. */
  at: string;
  /** Known fields restored from provable top-level properties. */
  restored: ConfigField[];
  /** Known fields that fell back to defaults. */
  defaulted: ConfigField[];
  /** The previous text is appended to the same file as comments. */
  previousText: 'appended-comments';
};

export type ConfigIssue = {
  kind: ConfigIssueKind;
  /** Safe to show: never contains the API key. */
  message: string;
  code?: ConfigErrorCode;
  params?: ConfigErrorParams;
  line?: number;
  column?: number;
};

/** `auto` follows the host locale; any other value is matched against the locale registry. */
export const DEFAULT_LANGUAGE = 'auto';

export type ServiceConfig = {
  /** Normalised endpoint, no trailing slash. Always an absolute http(s) URL. */
  baseUrl: string;
  /** `URL.host`, i.e. host plus port when it is not the scheme default. */
  host: string;
  loopback: boolean;
  apiKey: string | null;
  /** Environment variable name holding the gateway key; checked before `apiKey`. */
  apiKeyEnv: string | null;
  refreshSeconds: number;
  /** Panel type scale in percent; 100 renders the 14px base. */
  fontScale: number;
  /** True when `fontScale` was present but not an integer in range. */
  fontScaleInvalid: boolean;
  /** Quota card order, oldest first. Lenient: a bad value never breaks the rest. */
  cardOrder: string[];
  /** True when `cardOrder` was present but not a clean array of valid keys. */
  cardOrderInvalid: boolean;
  /** Language setting; `auto` when missing or unusable. */
  language: string;
  /** True when `language` was present but not a non-empty string. */
  languageInvalid: boolean;
  /**
   * Per-provider icon overrides. Lenient by design: a missing or malformed
   * value yields `{}`, bad entries are dropped, and unknown icon names are
   * ignored by the panel. Nothing here can mark the config invalid.
   */
  providerIcons: Record<string, string>;
  /**
   * Per-provider low-quota warning thresholds (remaining percent, 0–100).
   * Lenient by design: a missing or malformed value yields `{}`, bad entries
   * are dropped, and unlisted providers fall back to `DEFAULT_LOW_QUOTA_THRESHOLD`.
   */
  lowQuotaThresholds: Record<string, number>;
  source: ConfigSource;
  /** Whether a config file was found at the configured path. */
  present: boolean;
  /** Overall file state, for the card title. */
  validity: ConfigValidity;
  /** Document-level or fatal issue; field-level notices are in `issues`. */
  issue: ConfigIssue | null;
  /** Every known problem, safe to display. Never carries the key. */
  issues: ConfigFieldIssue[];
};

/** What `/config` answers. Deliberately has no field that can carry the key. */
export type ConfigReport = {
  configPath: string;
  baseUrl: string;
  host: string;
  loopback: boolean;
  apiKeyConfigured: boolean;
  /** Configured environment variable name (never its value), or `null`. */
  apiKeyEnv: string | null;
  /** Currently effective API key source (`env`, `config`, or `none`). */
  apiKeySource: ApiKeySource;
  /** True when `apiKeyEnv` is configured and currently non-empty in the service environment. */
  apiKeyEnvPresent: boolean;
  refreshSeconds: number;
  fontScale: number;
  fontScaleInvalid: boolean;
  cardOrder: string[];
  cardOrderInvalid: boolean;
  /** Language setting; `auto` when missing or unusable. */
  language: string;
  /** True when `language` was present but not a non-empty string. */
  languageInvalid: boolean;
  /** Provider-to-icon-name overrides. Never carries anything derived from the key. */
  providerIcons: Record<string, string>;
  /** Per-provider low-quota warning thresholds (remaining percent, 0–100). */
  lowQuotaThresholds: Record<string, number>;
  /** Present after the service rebuilt a damaged file; `null` otherwise. */
  recovery: ConfigRecovery | null;
  source: ConfigSource;
  present: boolean;
  validity: ConfigValidity;
  issue: ConfigIssue | null;
  issues: ConfigFieldIssue[];
};

/**
 * The eight editable settings as the Settings modal submits them in form mode.
 * Unlike {@link ConfigReport}, this carries the key itself and only exists on
 * the service-to-panel `/config/raw`/`/config/save` paths; it is never part of
 * `GET /config`.
 */
export type ConfigSettingsValues = {
  baseUrl: string;
  apiKey: string | null;
  apiKeyEnv?: string | null;
  refreshSeconds: number;
  fontScale: number;
  cardOrder: string[];
  language: string;
  providerIcons: Record<string, string>;
  lowQuotaThresholds: Record<string, number>;
};

/**
 * `GET /config/raw`: the current file text plus the editable values in a
 * shape the Settings modal can populate a form with. `fromFile` is false when
 * the file is missing or unreadable, so the panel can warn before a raw save.
 */
export type ConfigRawReport = {
  configPath: string;
  present: boolean;
  validity: ConfigValidity;
  issue: ConfigIssue | null;
  issues: ConfigFieldIssue[];
  recovery: ConfigRecovery | null;
  rawText: string;
  fromFile: boolean;
  /**
   * SHA-256 hex digest of `rawText` when it came from the file; `null` when the
   * file is missing or unreadable, so a save can name the exact snapshot it
   * read without shipping the text itself as a precondition.
   */
  revision: string | null;
  /** Effective API key source for the currently saved config in the service environment. */
  apiKeySource: ApiKeySource;
  /** True when the saved `apiKeyEnv` is configured and currently non-empty in the service environment. */
  apiKeyEnvPresent: boolean;
  values: ConfigSettingsValues;
};

export const fallbackConfig = (): ServiceConfig => ({
  baseUrl: DEFAULT_BASE_URL,
  host: '127.0.0.1:3425',
  loopback: true,
  apiKey: null,
  apiKeyEnv: null,
  refreshSeconds: DEFAULT_REFRESH_SECONDS,
  fontScale: DEFAULT_FONT_SCALE,
  fontScaleInvalid: false,
  cardOrder: [],
  cardOrderInvalid: false,
  language: DEFAULT_LANGUAGE,
  languageInvalid: false,
  providerIcons: {},
  lowQuotaThresholds: {},
  source: 'default',
  present: false,
  validity: 'missing',
  issue: null,
  issues: [],
});

const LOOPBACK_V4 = /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/;

export const isLoopbackHostname = (hostname: string): boolean =>
  hostname === 'localhost' || hostname === '::1' || hostname === '[::1]' || LOOPBACK_V4.test(hostname);

type BaseUrlResult =
  | { ok: true; baseUrl: string; host: string; loopback: boolean }
  | { ok: false; message: string; code: ConfigErrorCode; params?: ConfigErrorParams };

/**
 * Normalises a configured endpoint.
 *
 * Rules: absolute http(s) URL, no credentials, no query, no hash; plain http
 * only for a loopback host. A path prefix is kept, so a gateway behind a
 * reverse-proxy prefix still works.
 */
export const normaliseBaseUrl = (raw: string): BaseUrlResult => {
  const text = raw.trim();
  if (text === '') return { ok: false, code: 'config.baseUrl.empty', message: 'baseUrl is empty.' };

  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return { ok: false, code: 'config.baseUrl.notAbsolute', message: 'baseUrl is not an absolute URL.' };
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { ok: false, code: 'config.baseUrl.invalidProtocol', message: 'baseUrl must use http or https.' };
  }
  if (url.username !== '' || url.password !== '') {
    return {
      ok: false,
      code: 'config.baseUrl.hasCredentials',
      message: 'baseUrl must not carry credentials; put the key in apiKey.',
    };
  }
  if (url.search !== '' || url.hash !== '') {
    return {
      ok: false,
      code: 'config.baseUrl.hasQueryOrFragment',
      message: 'baseUrl must not carry a query or a fragment.',
    };
  }
  if (url.hostname === '') return { ok: false, code: 'config.baseUrl.noHost', message: 'baseUrl has no host.' };

  const loopback = isLoopbackHostname(url.hostname);
  if (url.protocol === 'http:' && !loopback) {
    return { ok: false, code: 'config.baseUrl.httpsRequired', message: 'A non-loopback baseUrl must use https.' };
  }

  const path = url.pathname.replace(/\/+$/, '');
  return { ok: true, baseUrl: `${url.origin}${path}`, host: url.host, loopback };
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isControlOrSpace = /[\s\u0000-\u001f\u007f]/;

export type FieldParse<T> =
  | { ok: true; value: T }
  | { ok: false; message: string; code: ConfigErrorCode; params?: ConfigErrorParams };

/** Validates `apiKey` without ever echoing its value. */
export const parseApiKeyValue = (raw: unknown): FieldParse<string | null> => {
  if (raw === undefined || raw === null) return { ok: true, value: null };
  if (typeof raw !== 'string') {
    return { ok: false, code: 'config.apiKey.notString', message: 'apiKey must be a string.' };
  }
  const key = raw.trim();
  if (key === '') {
    return { ok: false, code: 'config.apiKey.empty', message: 'apiKey is empty; remove the field instead.' };
  }
  if (key.length > 4096) {
    return {
      ok: false,
      code: 'config.apiKey.tooLong',
      params: { max: 4096 },
      message: 'apiKey is longer than 4096 characters.',
    };
  }
  if (isControlOrSpace.test(key)) {
    return {
      ok: false,
      code: 'config.apiKey.invalidChars',
      message: 'apiKey must not contain whitespace or control characters.',
    };
  }
  return { ok: true, value: key };
};

export const MAX_API_KEY_ENV_LENGTH = 128;
const ENV_VAR_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Validates `apiKeyEnv` as a safe environment variable identifier, or `null`. */
export const parseApiKeyEnvValue = (raw: unknown): FieldParse<string | null> => {
  if (raw === undefined || raw === null) return { ok: true, value: null };
  if (typeof raw !== 'string') {
    return { ok: false, code: 'config.apiKeyEnv.notString', message: 'apiKeyEnv must be a string.' };
  }
  const name = raw.trim();
  if (name === '') {
    return {
      ok: false,
      code: 'config.apiKeyEnv.empty',
      message: 'apiKeyEnv is empty; remove the field or set it to null instead.',
    };
  }
  if (name.length > MAX_API_KEY_ENV_LENGTH) {
    return {
      ok: false,
      code: 'config.apiKeyEnv.tooLong',
      params: { max: MAX_API_KEY_ENV_LENGTH },
      message: `apiKeyEnv is longer than ${MAX_API_KEY_ENV_LENGTH} characters.`,
    };
  }
  if (!ENV_VAR_NAME.test(name)) {
    return {
      ok: false,
      code: 'config.apiKeyEnv.invalidName',
      message: 'apiKeyEnv must be a valid environment variable name (letters, digits, and underscores, not starting with a digit).',
    };
  }
  return { ok: true, value: name };
};

export type ResolvedApiKey = {
  apiKey: string | null;
  source: ApiKeySource;
  envName: string | null;
  envPresent: boolean;
  envMissing: boolean;
};

/**
 * Resolves the runtime API key with strict priority:
 * 1. `apiKeyEnv` (when configured and non-empty after trimming in `env`)
 * 2. `apiKey` from config (fallback when `apiKeyEnv` is unset or empty)
 * 3. `null` (not configured)
 */
export const resolveEffectiveApiKey = (
  config: { apiKey: string | null; apiKeyEnv?: string | null },
  env: Record<string, string | undefined>,
): ResolvedApiKey => {
  const envName = config.apiKeyEnv ?? null;
  if (envName !== null) {
    const raw = Object.prototype.hasOwnProperty.call(env, envName) ? env[envName] : undefined;
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    const parsedEnv = trimmed !== '' ? parseApiKeyValue(trimmed) : null;
    if (parsedEnv?.ok && parsedEnv.value !== null) {
      return { apiKey: parsedEnv.value, source: 'env', envName, envPresent: true, envMissing: false };
    }
    if (config.apiKey !== null) {
      return { apiKey: config.apiKey, source: 'config', envName, envPresent: false, envMissing: true };
    }
    return { apiKey: null, source: 'none', envName, envPresent: false, envMissing: true };
  }
  if (config.apiKey !== null) {
    return { apiKey: config.apiKey, source: 'config', envName: null, envPresent: false, envMissing: false };
  }
  return { apiKey: null, source: 'none', envName: null, envPresent: false, envMissing: false };
};

export const parseRefreshSecondsValue = (raw: unknown): FieldParse<number> => {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || !Number.isInteger(raw)) {
    return { ok: false, code: 'config.refreshSeconds.notInteger', message: 'refreshSeconds must be an integer.' };
  }
  if (raw < MIN_REFRESH_SECONDS || raw > MAX_REFRESH_SECONDS) {
    return {
      ok: false,
      code: 'config.refreshSeconds.outOfRange',
      params: { min: MIN_REFRESH_SECONDS, max: MAX_REFRESH_SECONDS },
      message: `refreshSeconds must be between ${MIN_REFRESH_SECONDS} and ${MAX_REFRESH_SECONDS}.`,
    };
  }
  return { ok: true, value: raw };
};

export const parseFontScaleValue = (raw: unknown): FieldParse<number> => {
  if (
    typeof raw !== 'number' ||
    !Number.isFinite(raw) ||
    !Number.isInteger(raw) ||
    raw < MIN_FONT_SCALE ||
    raw > MAX_FONT_SCALE
  ) {
    return {
      ok: false,
      code: 'config.fontScale.outOfRange',
      params: { min: MIN_FONT_SCALE, max: MAX_FONT_SCALE },
      message: `fontScale must be an integer from ${MIN_FONT_SCALE} to ${MAX_FONT_SCALE}.`,
    };
  }
  return { ok: true, value: raw };
};

export const parseLanguageValue = (raw: unknown): FieldParse<string> => {
  if (typeof raw !== 'string' || raw === '') {
    return { ok: false, code: 'config.language.invalid', message: 'language must be a non-empty string.' };
  }
  return { ok: true, value: raw };
};

const defineOwnProperty = <T>(target: Record<string, T>, key: string, value: T): void => {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
};

type ConfigMapSpec<T> = {
  field: 'providerIcons' | 'lowQuotaThresholds';
  maxEntries: number;
  maxKeyLength: number;
  parseValue: (raw: unknown) => T | undefined;
  valueError: string;
  valueErrorParams: ConfigErrorParams;
};

/**
 * Reads a config mapping leniently. Only a plain object is considered; anything
 * else yields `{}`. Own enumerable string keys of `1..maxKeyLength` characters
 * and values accepted by `spec.parseValue` are kept, up to `spec.maxEntries`
 * entries. Bad entries are dropped silently.
 *
 * Every name is kept as an own data property through `defineProperty`, so
 * `__proto__`, `constructor`, and `prototype` stay ordinary mappings instead
 * of reaching through the prototype chain.
 */
const parseConfigMap = <T>(value: unknown, spec: ConfigMapSpec<T>): Record<string, T> => {
  const result: Record<string, T> = {};
  if (!isRecord(value)) return result;

  let count = 0;
  for (const key of Object.keys(value)) {
    if (count >= spec.maxEntries) break;
    if (key === '' || key.length > spec.maxKeyLength) continue;
    if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
    const parsed = spec.parseValue(value[key]);
    if (parsed === undefined) continue;
    defineOwnProperty(result, key, parsed);
    count += 1;
  }

  return result;
};

/**
 * Strict validation for a config mapping in form-mode saves. Rebuilds the
 * mapping on a fresh `{}` with `defineProperty` so prototype key names stay
 * ordinary own properties.
 */
const validateConfigMap = <T>(raw: unknown, spec: ConfigMapSpec<T>): FieldParse<Record<string, T>> => {
  const result: Record<string, T> = {};
  if (raw === undefined) return { ok: true, value: result };
  if (!isRecord(raw)) {
    return { ok: false, code: `config.${spec.field}.notObject`, message: `${spec.field} must be a JSON object.` };
  }
  const names = Object.keys(raw);
  if (names.length > spec.maxEntries) {
    return {
      ok: false,
      code: `config.${spec.field}.tooMany`,
      params: { max: spec.maxEntries },
      message: `${spec.field} must have at most ${spec.maxEntries} entries.`,
    };
  }
  for (const name of names) {
    if (name.length === 0 || name.length > spec.maxKeyLength) {
      return {
        ok: false,
        code: `config.${spec.field}.invalidKey`,
        params: { max: spec.maxKeyLength },
        message: `${spec.field} keys must be non-empty strings of at most ${spec.maxKeyLength} characters.`,
      };
    }
    const parsed = spec.parseValue(raw[name]);
    if (parsed === undefined) {
      return {
        ok: false,
        code: `config.${spec.field}.invalidValue`,
        params: spec.valueErrorParams,
        message: spec.valueError,
      };
    }
    defineOwnProperty(result, name, parsed);
  }
  return { ok: true, value: result };
};

/**
 * Ceilings for `providerIcons`: a mapping, not a data store. The key is the
 * last segment of a provider name, the value is a bundled icon name. Unknown
 * icon names are ignored by the panel, so this field can never mark the
 * config invalid.
 */
export const MAX_PROVIDER_ICONS = 200;
export const MAX_PROVIDER_ICON_LENGTH = 80;

/** The template's own default: only the `~keys` bucket is overridden. */
export const DEFAULT_PROVIDER_ICONS: Readonly<Record<string, string>> = Object.freeze({ '~keys': 'magpie' });

const PROVIDER_ICONS_SPEC: ConfigMapSpec<string> = {
  field: 'providerIcons',
  maxEntries: MAX_PROVIDER_ICONS,
  maxKeyLength: MAX_PROVIDER_ICON_LENGTH,
  parseValue: (raw) =>
    typeof raw === 'string' && raw.length > 0 && raw.length <= MAX_PROVIDER_ICON_LENGTH ? raw : undefined,
  valueError: `providerIcons values must be non-empty strings of at most ${MAX_PROVIDER_ICON_LENGTH} characters.`,
  valueErrorParams: { max: MAX_PROVIDER_ICON_LENGTH },
};

/**
 * Reads `providerIcons` leniently. Only a root-level object is considered;
 * anything else yields `{}`. Own enumerable string keys only, non-empty keys
 * and values of at most `MAX_PROVIDER_ICON_LENGTH` characters, at most
 * `MAX_PROVIDER_ICONS` entries. Bad entries are dropped; no default is ever
 * implied, so an old file without this field keeps no `~keys` mapping.
 *
 * Every name is kept as an own data property through `defineProperty`, so
 * `__proto__`, `constructor`, and `prototype` stay ordinary mappings instead
 * of reaching through the prototype chain. The result is a plain `{}`, so it
 * serialises and compares like any other mapping.
 */
export const parseProviderIcons = (value: unknown): Record<string, string> =>
  parseConfigMap(value, PROVIDER_ICONS_SPEC);

/**
 * Per-provider low-quota warning thresholds: remaining quota percentage at or
 * below which a window bar is marked low (`data-low="true"`). Providers without
 * an explicit override fall back to `DEFAULT_LOW_QUOTA_THRESHOLD` (10%).
 */
export const DEFAULT_LOW_QUOTA_THRESHOLD = 10;
export const MIN_LOW_QUOTA_THRESHOLD = 0;
export const MAX_LOW_QUOTA_THRESHOLD = 100;
export const MAX_LOW_QUOTA_THRESHOLDS = 200;
export const MAX_LOW_QUOTA_PROVIDER_LENGTH = 80;

/** The template's own default: no per-provider overrides (all providers use 10%). */
export const DEFAULT_LOW_QUOTA_THRESHOLDS: Readonly<Record<string, number>> = Object.freeze({});

const LOW_QUOTA_THRESHOLDS_SPEC: ConfigMapSpec<number> = {
  field: 'lowQuotaThresholds',
  maxEntries: MAX_LOW_QUOTA_THRESHOLDS,
  maxKeyLength: MAX_LOW_QUOTA_PROVIDER_LENGTH,
  parseValue: (raw) =>
    typeof raw === 'number' &&
    Number.isFinite(raw) &&
    raw >= MIN_LOW_QUOTA_THRESHOLD &&
    raw <= MAX_LOW_QUOTA_THRESHOLD
      ? raw === 0
        ? 0
        : raw
      : undefined,
  valueError: `lowQuotaThresholds values must be numbers from ${MIN_LOW_QUOTA_THRESHOLD} to ${MAX_LOW_QUOTA_THRESHOLD}.`,
  valueErrorParams: { min: MIN_LOW_QUOTA_THRESHOLD, max: MAX_LOW_QUOTA_THRESHOLD },
};

/**
 * Reads `lowQuotaThresholds` leniently. Only a root-level object is considered;
 * anything else yields `{}`. Own enumerable string keys of 1..80 characters and
 * finite numbers in `0..100` are kept (normalising `-0` to `0`), up to
 * `MAX_LOW_QUOTA_THRESHOLDS` entries. Bad entries are dropped silently without
 * marking the config invalid.
 *
 * Every name is kept as an own data property through `defineProperty`, so
 * `__proto__`, `constructor`, and `prototype` stay ordinary mappings instead
 * of reaching through the prototype chain.
 */
export const parseLowQuotaThresholds = (value: unknown): Record<string, number> =>
  parseConfigMap(value, LOW_QUOTA_THRESHOLDS_SPEC);

export type CardOrderParse = {
  order: string[];
  invalid: boolean;
  message: string | null;
  code?: ConfigErrorCode;
  params?: ConfigErrorParams;
};

/**
 * Reads `cardOrder`. Unlike `baseUrl` and `apiKey`, a bad value is dropped
 * entry by entry: the order is cosmetic, so it can never degrade the endpoint.
 * `invalid` is separate, so the card can report the problem without changing
 * what the endpoint or the key do.
 */
export const parseCardOrderDetailed = (value: unknown): CardOrderParse => {
  if (value === undefined) return { order: [], invalid: false, message: null };
  if (!Array.isArray(value)) {
    return {
      order: [],
      invalid: true,
      code: 'config.cardOrder.notArray',
      message: 'cardOrder must be an array of strings.',
    };
  }

  const order: string[] = [];
  let invalid = false;
  for (const entry of value) {
    if (order.length >= MAX_CARD_ORDER) {
      invalid = true;
      break;
    }
    if (typeof entry !== 'string' || entry.length === 0 || entry.length > MAX_CARD_ORDER_KEY) {
      invalid = true;
      continue;
    }
    order.push(entry);
  }

  return {
    order,
    invalid,
    ...(invalid
      ? {
          code: 'config.cardOrder.droppedEntries' as const,
          params: { max: MAX_CARD_ORDER_KEY },
        }
      : {}),
    message: invalid
      ? `cardOrder entries must be non-empty strings of at most ${MAX_CARD_ORDER_KEY} characters; bad entries were dropped.`
      : null,
  };
};

export const parseCardOrder = (value: unknown): string[] => parseCardOrderDetailed(value).order;

/**
 * Strict validation for a form-mode save. Unlike the lenient file readers,
 * every rejected value aborts the save with a message the Settings modal can
 * show; nothing is silently dropped and the caller never guesses a default.
 *
 * `providerIcons` is rebuilt on a fresh `{}` with `defineProperty`, so own
 * `__proto__`, `constructor`, and `prototype` names stay ordinary mappings
 * instead of reaching the prototype chain.
 */
export const validateConfigSettingsValues = (
  raw: unknown,
):
  | { ok: true; value: ConfigSettingsValues }
  | { ok: false; message: string; code: ConfigErrorCode; params?: ConfigErrorParams } => {
  if (!isRecord(raw)) {
    return { ok: false, code: 'config.notObject', message: 'The settings must be a JSON object.' };
  }

  if (typeof raw.baseUrl !== 'string') {
    return { ok: false, code: 'config.baseUrl.notString', message: 'baseUrl must be a string.' };
  }
  const baseUrl = normaliseBaseUrl(raw.baseUrl);
  if (!baseUrl.ok) {
    return { ok: false, code: baseUrl.code, ...(baseUrl.params ? { params: baseUrl.params } : {}), message: baseUrl.message };
  }

  const apiKey = parseApiKeyValue(raw.apiKey);
  if (!apiKey.ok) {
    return { ok: false, code: apiKey.code, ...(apiKey.params ? { params: apiKey.params } : {}), message: apiKey.message };
  }

  const apiKeyEnv = parseApiKeyEnvValue(raw.apiKeyEnv);
  if (!apiKeyEnv.ok) {
    return {
      ok: false,
      code: apiKeyEnv.code,
      ...(apiKeyEnv.params ? { params: apiKeyEnv.params } : {}),
      message: apiKeyEnv.message,
    };
  }

  const refreshSeconds = parseRefreshSecondsValue(raw.refreshSeconds);
  if (!refreshSeconds.ok) {
    return {
      ok: false,
      code: refreshSeconds.code,
      ...(refreshSeconds.params ? { params: refreshSeconds.params } : {}),
      message: refreshSeconds.message,
    };
  }

  const fontScale = parseFontScaleValue(raw.fontScale);
  if (!fontScale.ok) {
    return {
      ok: false,
      code: fontScale.code,
      ...(fontScale.params ? { params: fontScale.params } : {}),
      message: fontScale.message,
    };
  }

  const language = parseLanguageValue(raw.language);
  if (!language.ok) {
    return {
      ok: false,
      code: language.code,
      ...(language.params ? { params: language.params } : {}),
      message: language.message,
    };
  }

  let cardOrder: string[] = [];
  if (raw.cardOrder !== undefined) {
    if (!Array.isArray(raw.cardOrder)) {
      return { ok: false, code: 'config.cardOrder.notArray', message: 'cardOrder must be an array of strings.' };
    }
    if (raw.cardOrder.length > MAX_CARD_ORDER) {
      return {
        ok: false,
        code: 'config.cardOrder.tooMany',
        params: { max: MAX_CARD_ORDER },
        message: `cardOrder must have at most ${MAX_CARD_ORDER} entries.`,
      };
    }
    for (const entry of raw.cardOrder) {
      if (typeof entry !== 'string' || entry.length === 0 || entry.length > MAX_CARD_ORDER_KEY) {
        return {
          ok: false,
          code: 'config.cardOrder.invalidEntry',
          params: { max: MAX_CARD_ORDER_KEY },
          message: `cardOrder entries must be non-empty strings of at most ${MAX_CARD_ORDER_KEY} characters.`,
        };
      }
      cardOrder.push(entry);
    }
  }

  const providerIcons = validateConfigMap(raw.providerIcons, PROVIDER_ICONS_SPEC);
  if (!providerIcons.ok) {
    return {
      ok: false,
      code: providerIcons.code,
      ...(providerIcons.params ? { params: providerIcons.params } : {}),
      message: providerIcons.message,
    };
  }

  const lowQuotaThresholds = validateConfigMap(raw.lowQuotaThresholds, LOW_QUOTA_THRESHOLDS_SPEC);
  if (!lowQuotaThresholds.ok) {
    return {
      ok: false,
      code: lowQuotaThresholds.code,
      ...(lowQuotaThresholds.params ? { params: lowQuotaThresholds.params } : {}),
      message: lowQuotaThresholds.message,
    };
  }

  return {
    ok: true,
    value: {
      baseUrl: baseUrl.baseUrl,
      apiKey: apiKey.value,
      apiKeyEnv: apiKeyEnv.value,
      refreshSeconds: refreshSeconds.value,
      fontScale: fontScale.value,
      language: language.value,
      cardOrder,
      providerIcons: providerIcons.value,
      lowQuotaThresholds: lowQuotaThresholds.value,
    },
  };
};

export type ConfigObjectParse =
  | { ok: true; config: ServiceConfig; issues: ConfigFieldIssue[] }
  | { ok: false; field: ConfigField; message: string; code: ConfigErrorCode; params?: ConfigErrorParams };

/**
 * Reads the seven known keys from a root object. Fatal endpoint, key, and
 * interval errors fall back to the whole default config; `fontScale`,
 * `language`, `cardOrder`, and `providerIcons` are lenient and never degrade
 * the endpoint.
 *
 * Every field is read through `Object.hasOwn`. jsonc-parser materialises an
 * object with `obj[key] = value`, so a root-level `"__proto__"` property
 * replaces the object's prototype; an inherited `baseUrl` or `apiKey` must
 * never be mistaken for a configured one.
 */
export const parseConfigObject = (value: Record<string, unknown>): ConfigObjectParse => {
  const own = (key: string): unknown => (Object.hasOwn(value, key) ? value[key] : undefined);

  let baseUrl = DEFAULT_BASE_URL;
  let host = '127.0.0.1:3425';
  let loopback = true;

  const rawBaseUrl = own('baseUrl');
  if (rawBaseUrl !== undefined) {
    if (typeof rawBaseUrl !== 'string') {
      return { ok: false, field: 'baseUrl', code: 'config.baseUrl.notString', message: 'baseUrl must be a string.' };
    }
    const parsed = normaliseBaseUrl(rawBaseUrl);
    if (!parsed.ok) {
      return {
        ok: false,
        field: 'baseUrl',
        code: parsed.code,
        ...(parsed.params ? { params: parsed.params } : {}),
        message: parsed.message,
      };
    }
    baseUrl = parsed.baseUrl;
    host = parsed.host;
    loopback = parsed.loopback;
  }

  const apiKeyResult = parseApiKeyValue(own('apiKey'));
  if (!apiKeyResult.ok) {
    return {
      ok: false,
      field: 'apiKey',
      code: apiKeyResult.code,
      ...(apiKeyResult.params ? { params: apiKeyResult.params } : {}),
      message: apiKeyResult.message,
    };
  }

  const apiKeyEnvResult = parseApiKeyEnvValue(own('apiKeyEnv'));
  if (!apiKeyEnvResult.ok) {
    return {
      ok: false,
      field: 'apiKeyEnv',
      code: apiKeyEnvResult.code,
      ...(apiKeyEnvResult.params ? { params: apiKeyEnvResult.params } : {}),
      message: apiKeyEnvResult.message,
    };
  }

  let refreshSeconds = DEFAULT_REFRESH_SECONDS;
  const rawRefreshSeconds = own('refreshSeconds');
  if (rawRefreshSeconds !== undefined) {
    const parsed = parseRefreshSecondsValue(rawRefreshSeconds);
    if (!parsed.ok) {
      return {
        ok: false,
        field: 'refreshSeconds',
        code: parsed.code,
        ...(parsed.params ? { params: parsed.params } : {}),
        message: parsed.message,
      };
    }
    refreshSeconds = parsed.value;
  }

  const issues: ConfigFieldIssue[] = [];

  // A bad type scale is cosmetic: keep the endpoint and key and fall back to 100.
  let fontScale = DEFAULT_FONT_SCALE;
  let fontScaleInvalid = false;
  const rawFontScale = own('fontScale');
  if (rawFontScale !== undefined) {
    const parsed = parseFontScaleValue(rawFontScale);
    if (parsed.ok) {
      fontScale = parsed.value;
    } else {
      fontScaleInvalid = true;
      issues.push({
        field: 'fontScale',
        kind: 'invalid',
        code: parsed.code,
        ...(parsed.params ? { params: parsed.params } : {}),
        message: parsed.message,
      });
    }
  }

  // A bad language never resets the endpoint or the key: it falls back to auto
  // and the panel shows a notice. The service does not decide whether the code
  // exists; the panel checks it against the locale registry.
  let language = DEFAULT_LANGUAGE;
  let languageInvalid = false;
  const rawLanguage = own('language');
  if (rawLanguage !== undefined) {
    const parsed = parseLanguageValue(rawLanguage);
    if (parsed.ok) language = parsed.value;
    else {
      languageInvalid = true;
      issues.push({
        field: 'language',
        kind: 'invalid',
        code: parsed.code,
        ...(parsed.params ? { params: parsed.params } : {}),
        message: parsed.message,
      });
    }
  }

  const cardOrder = parseCardOrderDetailed(own('cardOrder'));
  if (cardOrder.invalid) {
    issues.push({
      field: 'cardOrder',
      kind: 'invalid',
      ...(cardOrder.code ? { code: cardOrder.code } : {}),
      ...(cardOrder.params ? { params: cardOrder.params } : {}),
      message: cardOrder.message ?? 'cardOrder is invalid.',
    });
  }

  // Cosmetic and panel-filtered: bad entries are dropped, unknown icon names
  // are ignored by the panel, and this never changes `validity`.
  const providerIcons = parseProviderIcons(own('providerIcons'));

  // Lenient per-provider thresholds: bad entries are dropped and unlisted
  // providers fall back to `DEFAULT_LOW_QUOTA_THRESHOLD` without changing `validity`.
  const lowQuotaThresholds = parseLowQuotaThresholds(own('lowQuotaThresholds'));

  return {
    ok: true,
    issues,
    config: {
      baseUrl,
      host,
      loopback,
      apiKey: apiKeyResult.value,
      apiKeyEnv: apiKeyEnvResult.value,
      refreshSeconds,
      fontScale,
      fontScaleInvalid,
      cardOrder: cardOrder.order,
      cardOrderInvalid: cardOrder.invalid,
      language,
      languageInvalid,
      providerIcons,
      lowQuotaThresholds,
      source: 'file',
      present: true,
      validity: issues.length === 0 ? 'valid' : 'invalid',
      issue: null,
      issues,
    },
  };
};

/* -------------------------------------------------------------------------- */
/* Usage summary                                                              */
/* -------------------------------------------------------------------------- */

export type UsageTotals = {
  calls: number;
  errors: number;
  retried: number;
  loops: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
  /** `null` when the gateway sent no usable number, so the panel can print a dash. */
  cost: number | null;
  unpriced: number;
  credits: number | null;
  credited: number;
};

export type UsageBucket = {
  label: string;
  time: string | null;
  calls: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number | null;
};

export type UsageReport = {
  endpoint: string;
  host: string;
  loopback: boolean;
  fetchedAt: string;
  period: string;
  since: string | null;
  totals: UsageTotals;
  series: UsageBucket[];
};

const finite = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;

const count = (value: unknown): number => finite(value) ?? 0;

const text = (value: unknown): string | null =>
  typeof value === 'string' && value !== '' ? value : null;

const readBucket = (value: unknown): UsageBucket | null => {
  if (!isRecord(value)) return null;
  const label = text(value.label) ?? text(value.time);
  if (label === null) return null;
  return {
    label,
    time: text(value.time),
    calls: count(value.calls),
    input: count(value.input),
    output: count(value.output),
    cacheRead: count(value.cache_read),
    cacheWrite: count(value.cache_write),
    cost: finite(value.cost),
  };
};

export type Decoded<T> = { ok: true; value: T } | { ok: false; message: string };

/** Reads `GET /v1/magpie/usage` from the gateway. */
export const decodeUsage = (value: unknown): Decoded<{ period: string; since: string | null; totals: UsageTotals; series: UsageBucket[] }> => {
  if (!isRecord(value)) return { ok: false, message: 'The gateway answer is not a JSON object.' };
  if (finite(value.calls) === null) {
    return { ok: false, message: 'The gateway answer has no numeric `calls` field.' };
  }
  if (!Array.isArray(value.series)) {
    return { ok: false, message: 'The gateway answer has no `series` array.' };
  }

  const series: UsageBucket[] = [];
  for (const entry of value.series) {
    const bucket = readBucket(entry);
    if (bucket) series.push(bucket);
  }

  return {
    ok: true,
    value: {
      period: text(value.period) ?? 'unknown',
      since: text(value.since),
      totals: {
        calls: count(value.calls),
        errors: count(value.errors),
        retried: count(value.retried),
        loops: count(value.loops),
        input: count(value.input),
        output: count(value.output),
        cacheRead: count(value.cache_read),
        cacheWrite: count(value.cache_write),
        reasoning: count(value.reasoning),
        cost: finite(value.cost),
        unpriced: count(value.unpriced),
        credits: finite(value.credits),
        credited: count(value.credited),
      },
      series,
    },
  };
};

/* -------------------------------------------------------------------------- */
/* Quota cards                                                                */
/* -------------------------------------------------------------------------- */

export type QuotaWindow = {
  name: string | null;
  used: number | null;
  remaining: number | null;
  amount: number | null;
  limit: number | null;
  unit: string | null;
  display: string | null;
  resetsAt: string | null;
  runsOutAt: string | null;
  runsOut: number | null;
  pool: string | null;
  unlimited: boolean;
};

export type QuotaCard = {
  provider: string | null;
  name: string;
  /**
   * The gateway's own icon name for this card (magpie's `SubscriptionQuota.icon`):
   * a bundled name such as `claude-color` or `magpie`, `generic`, or a name the
   * bundle does not carry (`file:...` uploads). Optional so hand-built cards and
   * older fixtures stay valid; the panel skips names it cannot render.
   */
  icon?: string | null;
  kind: string | null;
  plan: string | null;
  user: string | null;
  balance: string | null;
  error: string | null;
  readAt: string | null;
  from: string | null;
  windows: QuotaWindow[];
};

export type QuotaReport = {
  endpoint: string;
  host: string;
  loopback: boolean;
  fetchedAt: string;
  /** Whether these cards are the gateway's own cached answer (`kept=1`). */
  kept: boolean;
  /** True when a manual refresh was served from the throttle window. */
  throttled: boolean;
  /** Remaining throttle cooldown in seconds when `throttled` is true. */
  retryAfterSeconds?: number;
  /**
   * True when the cards are an earlier snapshot: the gateway's `kept=1` cache
   * was empty, or the manual refresh was throttled.
   */
  stale: boolean;
  /** When the returned cards were read from the gateway. */
  asOf: string | null;
  cards: QuotaCard[];
};

const readWindow = (value: unknown): QuotaWindow | null => {
  if (!isRecord(value)) return null;
  return {
    name: text(value.name),
    used: finite(value.used),
    remaining: finite(value.remaining),
    amount: finite(value.amount),
    limit: finite(value.limit),
    unit: text(value.unit),
    display: text(value.display),
    resetsAt: text(value.resetsAt),
    runsOutAt: text(value.runsOutAt),
    runsOut: finite(value.runsOut),
    pool: text(value.pool),
    unlimited: value.unlimited === true,
  };
};

const readCard = (value: unknown): QuotaCard | null => {
  if (!isRecord(value)) return null;
  const windows: QuotaWindow[] = [];
  if (Array.isArray(value.windows)) {
    for (const entry of value.windows) {
      const window = readWindow(entry);
      if (window) windows.push(window);
    }
  }
  const provider = text(value.provider);
  const name = text(value.name) ?? provider;
  return {
    provider,
    // Empty when neither name nor provider exists; the panel localizes it.
    name: name ?? '',
    // The gateway's own icon choice; the panel resolves it ahead of provider keys.
    icon: text(value.icon),
    kind: text(value.kind),
    plan: text(value.plan),
    user: text(value.user),
    balance: text(value.balance),
    error: text(value.error),
    readAt: text(value.readAt),
    from: text(value.from),
    windows,
  };
};

/** Reads `GET /v1/magpie/quotas` from the gateway: `{ data: QuotaCard[] }`. */
export const decodeQuotas = (value: unknown): Decoded<QuotaCard[]> => {
  if (!isRecord(value)) return { ok: false, message: 'The gateway answer is not a JSON object.' };
  if (!Array.isArray(value.data)) {
    return { ok: false, message: 'The gateway answer has no `data` array of quota cards.' };
  }
  const cards: QuotaCard[] = [];
  for (const entry of value.data) {
    const card = readCard(entry);
    if (card) cards.push(card);
  }
  return { ok: true, value: cards };
};

/* -------------------------------------------------------------------------- */
/* Quota card order                                                           */
/* -------------------------------------------------------------------------- */

/**
 * A card's stable identity in `cardOrder`.
 *
 * Percent-encoded so `|` inside a provider, kind, or user cannot collide, and
 * so two cards that differ only by kind (the two `commandcode` cards) stay
 * distinct. Two cards with an identical triple get `#2`, `#3` in gateway
 * order, assigned by {@link cardOrderKeys}.
 */
export const cardOrderKey = (card: QuotaCard): string =>
  `${encodeURIComponent(card.provider ?? '')}|${encodeURIComponent(card.kind ?? '')}|${encodeURIComponent(
    card.user ?? '',
  )}`;

export type OrderedCard = {
  key: string;
  card: QuotaCard;
};

/** One key per card, in gateway order, suffixed when a triple repeats. */
export const cardOrderKeys = (cards: QuotaCard[]): string[] => {
  const seen = new Map<string, number>();
  return cards.map((card) => {
    const base = cardOrderKey(card);
    const count = (seen.get(base) ?? 0) + 1;
    seen.set(base, count);
    return count === 1 ? base : `${base}#${count}`;
  });
};

/**
 * Sorts cards by the stored order. Keys the gateway no longer reports are
 * ignored; cards the order does not mention keep gateway order at the end.
 */
export const applyCardOrder = (cards: QuotaCard[], order: string[]): OrderedCard[] => {
  const keys = cardOrderKeys(cards);
  const rank = new Map<string, number>();
  order.forEach((key, index) => {
    if (!rank.has(key)) rank.set(key, index);
  });

  const known: OrderedCard[] = [];
  const rest: OrderedCard[] = [];
  cards.forEach((card, index) => {
    const entry: OrderedCard = { key: keys[index] ?? cardOrderKey(card), card };
    if (rank.has(entry.key)) known.push(entry);
    else rest.push(entry);
  });
  known.sort((left, right) => (rank.get(left.key) ?? 0) - (rank.get(right.key) ?? 0));
  return [...known, ...rest];
};

/* -------------------------------------------------------------------------- */
/* Errors                                                                     */
/* -------------------------------------------------------------------------- */

export type ServiceErrorKind =
  | 'bad-request'
  | 'config-conflict'
  | 'internal'
  | 'upstream-unauthorized'
  | 'upstream-forbidden'
  | 'upstream-rate-limited'
  | 'upstream-status'
  | 'upstream-timeout'
  | 'upstream-network'
  | 'upstream-not-json'
  | 'upstream-schema'
  | 'upstream-redirect'
  | 'upstream-too-large';

export type ServiceErrorBody = {
  error: {
    kind: ServiceErrorKind;
    message: string;
    status?: number;
    endpoint?: string;
    retryAfterSeconds?: number;
  };
};

/** Discriminated result for one independent section of a combined snapshot. */
export type SnapshotResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: ServiceErrorBody['error'] };

/** What `GET /v1/magpie/snapshot` answers in a single round trip. */
export type SnapshotReport = {
  config: ConfigReport;
  usage: SnapshotResult<UsageReport>;
  quotas: SnapshotResult<QuotaReport>;
};

/** One sentence per kind, so the panel and the tests agree on the wording. */
export const describeServiceError = (kind: ServiceErrorKind | undefined): string => {
  switch (kind) {
    case 'bad-request':
      return 'The panel asked for something the service does not serve.';
    case 'config-conflict':
      return 'The config file changed on disk. Nothing was overwritten; retry.';
    case 'internal':
      return 'The local service failed to build an answer.';
    case 'upstream-unauthorized':
      return 'The gateway rejected the API key (HTTP 401). Check apiKey in the config file.';
    case 'upstream-forbidden':
      return 'The gateway refused this key (HTTP 403). It is limited to other models or accounts.';
    case 'upstream-rate-limited':
      return 'The gateway is rate limiting requests (HTTP 429).';
    case 'upstream-status':
      return 'The gateway answered with an unexpected status.';
    case 'upstream-timeout':
      return 'The gateway did not answer in time.';
    case 'upstream-network':
      return 'The gateway could not be reached.';
    case 'upstream-not-json':
      return 'The gateway answered, but not with JSON.';
    case 'upstream-schema':
      return 'The gateway answered with JSON, but not with magpie usage data.';
    case 'upstream-redirect':
      return 'The gateway redirected to another origin. The redirect was not followed, so the key never leaves its origin.';
    case 'upstream-too-large':
      return 'The gateway response was too large.';
    default:
      return 'The local service answered with an unknown error.';
  }
};

export const isServiceError = (value: unknown): value is ServiceErrorBody['error'] =>
  isRecord(value) && typeof value.kind === 'string' && typeof value.message === 'string';

export const isServiceErrorBody = (value: unknown): value is ServiceErrorBody =>
  isRecord(value) && isServiceError(value.error);
