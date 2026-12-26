// Runs under the app's Node runtime on 127.0.0.1. The panel reaches it only
// through the host's authenticated `serviceRequest` proxy.
//
// Routes:
//   GET    /health                     unchanged contract
//   GET    /config                     path, endpoint, validity, card order
//   GET    /config/raw                 current text plus form values
//   POST   /config/create              idempotent creation of the JSONC file
//   POST   /config/order               merge `cardOrder`, or rebuild a damaged file
//   POST   /config/save                write form values or validated raw text
//   POST   /config/test                test gateway connection with saved or draft credentials
//   GET    /v1/magpie/usage?period=    normalised usage summary
//   GET    /v1/magpie/quotas[?kept=1]  normalised quota cards
//   GET    /v1/magpie/quotas?refresh=1 a fresh read, throttled
//   GET    /v1/magpie/snapshot         combined config, usage, and quotas
import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

import {
  MAX_CARD_ORDER,
  MAX_CARD_ORDER_KEY,
  decodeQuotas,
  decodeUsage,
  isPeriod,
  normaliseBaseUrl,
  parseApiKeyEnvValue,
  parseApiKeyValue,
  resolveEffectiveApiKey,
  validateConfigSettingsValues,
  type ConfigRawReport,
  type ConfigRecovery,
  type ConfigReport,
  type ConfigSettingsValues,
  type ConnectionTestReport,
  type ConnectionTestStatus,
  type Period,
  type QuotaCard,
  type QuotaReport,
  type ResolvedApiKey,
  type ServiceConfig,
  type ServiceErrorBody,
  type ServiceErrorKind,
  type SnapshotReport,
  type SnapshotResult,
  type UsageReport,
} from '../shared/magpie.ts';
import {
  parseConfigText,
  readCardOrderLenient,
  recoverConfigValues,
  validateRawConfigText,
} from '../shared/config-document.ts';
import { defaultConfigPath, readConfig, readConfigFile } from './config.ts';
import { TEMPLATE_DEFAULTS, renderConfigTemplate } from './config-template.ts';
import {
  ConfigWriteError,
  createConfigFile,
  saveCardOrder,
  saveConfigForm,
  saveConfigRaw,
} from './config-write.ts';
import { requestUpstream, type UpstreamFailure } from './upstream.ts';
import { SERVICE_API_VERSION, SERVICE_NAME } from '../shared/health.ts';

export type ServiceOptions = {
  /** 0 asks the OS for a free port. */
  port: number;
  token: string;
  /** Defaults to `~/.config/openchamber-magpie-usage/config.jsonc`. */
  configPath?: string;
  /** Upstream read timeout. Defaults to 15 s. */
  upstreamTimeoutMs?: number;
  /** Maximum upstream HTTP response body size in bytes. Defaults to 4 MiB. */
  maxUpstreamResponseBytes?: number;
  /** Shortest gap between two fresh quota reads. Defaults to 30 s. */
  refreshMinIntervalMs?: number;
  /** Test seam: runs between the fresh read and the publish check of an order save. */
  beforeConfigPublish?: (path: string) => void | Promise<void>;
  now?: () => number;
  /** Test seam; defaults to the runtime `fetch`. */
  fetchImpl?: typeof fetch;
  /** Test seam for environment variable resolution; defaults to `process.env`. */
  env?: Record<string, string | undefined>;
};

export type LocalService = {
  readonly url: string;
  start(): Promise<void>;
  stop(): Promise<void>;
};

const DEFAULT_UPSTREAM_TIMEOUT_MS = 15_000;
const DEFAULT_REFRESH_MIN_INTERVAL_MS = 30_000;
/** Cap for `/config/order` and `/config/create`; a 500-key order is far smaller. */
const MAX_ORDER_BODY_BYTES = 64 * 1024;
/** Cap for `/config/save`, which can carry up to 500 cardOrder keys, 200 providerIcons, and comments. */
const MAX_SAVE_BODY_BYTES = 256 * 1024;

const writeJson = (response: ServerResponse, status: number, body: unknown): void => {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(body));
};

const statusFor = (kind: ServiceErrorKind): number => {
  if (kind === 'bad-request') return 400;
  if (kind === 'config-conflict') return 409;
  if (kind === 'internal') return 500;
  if (kind === 'upstream-timeout') return 504;
  return 502;
};

const fail = (
  response: ServerResponse,
  kind: ServiceErrorKind,
  extra: { status?: number; endpoint?: string; message?: string; retryAfterSeconds?: number } = {},
): void => {
  const body: ServiceErrorBody = {
    error: {
      kind,
      message: extra.message ?? 'The local service answered with an unknown error.',
      ...(extra.status === undefined ? {} : { status: extra.status }),
      ...(extra.endpoint === undefined ? {} : { endpoint: extra.endpoint }),
      ...(extra.retryAfterSeconds === undefined ? {} : { retryAfterSeconds: extra.retryAfterSeconds }),
    },
  };
  writeJson(response, statusFor(kind), body);
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

type BodyRead = { ok: true; text: string } | { ok: false };

/** Reads a bounded body; an oversized one is drained and reported, not buffered. */
const readBody = (request: IncomingMessage, maxBytes = MAX_ORDER_BODY_BYTES): Promise<BodyRead> =>
  new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let tooLarge = false;
    request.on('data', (chunk: Buffer) => {
      if (tooLarge) return;
      size += chunk.length;
      if (size > maxBytes) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => {
      resolve(tooLarge ? { ok: false } : { ok: true, text: Buffer.concat(chunks).toString('utf8') });
    });
    request.on('error', reject);
  });

/** 0–500 keys of 1–200 characters each. */
const parseOrderArray = (raw: unknown, allowEmpty: boolean): string[] | null => {
  if (!Array.isArray(raw)) return null;
  if (!allowEmpty && raw.length === 0) return null;
  if (raw.length > MAX_CARD_ORDER) return null;

  const order: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'string') return null;
    if (entry.length === 0 || entry.length > MAX_CARD_ORDER_KEY) return null;
    order.push(entry);
  }
  return order;
};

/** `{ "order": string[] }` with 1–500 keys, or `null`. */
const parseOrderBody = (text: string): string[] | null => {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(value)) return null;
  return parseOrderArray(value.order, false);
};

/**
 * `{}` or `{ "order"?: string[] }`. An empty body and an empty order are both
 * valid: the panel sends only its intent and, when it has one, the order it
 * currently shows. It never sends a path or config content.
 */
const parseCreateBody = (text: string): string[] | null => {
  if (text.trim() === '') return [];
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(value)) return null;
  if (value.order === undefined) return [];
  return parseOrderArray(value.order, true);
};

const digestAuthHeader = (value: string): Buffer => createHash('sha256').update(value, 'utf8').digest();

type QuotaMode = 'refresh' | 'kept' | 'plain';

const quotaModeFor = (kept: boolean, refresh: boolean): QuotaMode =>
  refresh ? 'refresh' : kept ? 'kept' : 'plain';

const inFlightKeyFor = (baseUrl: string, apiKey: string | null, scope: QuotaMode | Period): string => {
  const keyDigest =
    apiKey === null ? 'none' : `key:${createHash('sha256').update(apiKey, 'utf8').digest('hex')}`;
  return JSON.stringify([scope, baseUrl, keyDigest]);
};

export const createService = (options: ServiceOptions): LocalService => {
  const {
    port,
    token,
    configPath = defaultConfigPath(),
    upstreamTimeoutMs = DEFAULT_UPSTREAM_TIMEOUT_MS,
    maxUpstreamResponseBytes,
    refreshMinIntervalMs = DEFAULT_REFRESH_MIN_INTERVAL_MS,
    beforeConfigPublish,
    now = Date.now,
    fetchImpl = fetch,
    env = process.env,
  } = options;

  const expectedAuthDigest = digestAuthHeader(`Bearer ${token}`);
  const isAuthorized = (header: string | string[] | undefined): boolean => {
    if (typeof header !== 'string' || header.length === 0) return false;
    return timingSafeEqual(digestAuthHeader(header), expectedAuthDigest);
  };

  let server: Server | undefined;
  let boundPort = port;

  // Cached quota reads come from the gateway's own snapshot; the fresh ones
  // also feed the throttle. `lastGood*` holds the newest non-empty list so an
  // empty `kept=1` answer never wipes the panel.
  let lastGoodCards: QuotaCard[] | null = null;
  let lastGoodAt: number | null = null;
  let lastFreshAt: number | null = null;
  let quotaCacheGeneration = 0;
  const inFlightQuotas = new Map<string, Promise<SnapshotResult<QuotaReport>>>();
  const inFlightUsage = new Map<string, Promise<SnapshotResult<UsageReport>>>();
  const invalidateQuotaCache = (): void => {
    quotaCacheGeneration += 1;
    inFlightQuotas.clear();
    inFlightUsage.clear();
    lastGoodCards = null;
    lastGoodAt = null;
    lastFreshAt = null;
  };
  // Set when a write rebuilt a damaged file. In memory only: the panel shows
  // it until the service restarts; the previous text stays in the file comments.
  let recoveryNotice: ConfigRecovery | null = null;

  const loadConfig = async () => readConfig(configPath);

  const resolveKey = (config: { apiKey: string | null; apiKeyEnv?: string | null }): ResolvedApiKey =>
    resolveEffectiveApiKey(config, env);

  const callUpstream = (baseUrl: string, apiKey: string | null, path: string, query: Record<string, string>) =>
    requestUpstream({
      baseUrl,
      apiKey,
      path,
      query,
      timeoutMs: upstreamTimeoutMs,
      fetchImpl,
      now,
      ...(maxUpstreamResponseBytes === undefined ? {} : { maxResponseBytes: maxUpstreamResponseBytes }),
    });

  const upstreamError = (failure: UpstreamFailure, endpoint: string): ServiceErrorBody['error'] => ({
    kind: failure.kind,
    message: failure.message,
    ...(failure.status === undefined ? {} : { status: failure.status }),
    ...(failure.retryAfterSeconds === undefined ? {} : { retryAfterSeconds: failure.retryAfterSeconds }),
    endpoint,
  });

  const buildConfigReport = (config: ServiceConfig, path: string): ConfigReport => {
    const resolved = resolveKey(config);
    return {
      configPath: path,
      baseUrl: config.baseUrl,
      host: config.host,
      loopback: config.loopback,
      // Never the key itself, nor its length or a prefix of it.
      apiKeyConfigured: resolved.apiKey !== null,
      apiKeyEnv: config.apiKeyEnv,
      apiKeySource: resolved.source,
      apiKeyEnvPresent: resolved.envPresent,
      refreshSeconds: config.refreshSeconds,
      fontScale: config.fontScale,
      fontScaleInvalid: config.fontScaleInvalid,
      cardOrder: config.cardOrder,
      cardOrderInvalid: config.cardOrderInvalid,
      language: config.language,
      languageInvalid: config.languageInvalid,
      providerIcons: config.providerIcons,
      lowQuotaThresholds: config.lowQuotaThresholds,
      recovery: recoveryNotice,
      source: config.source,
      present: config.present,
      validity: config.validity,
      issue: config.issue,
      issues: config.issues,
    };
  };

  const fetchUsage = async (config: ServiceConfig, period: Period): Promise<SnapshotResult<UsageReport>> => {
    const resolved = resolveKey(config);
    const key = inFlightKeyFor(config.baseUrl, resolved.apiKey, period);
    let pending = inFlightUsage.get(key);
    if (!pending) {
      const runUsageFetch = async (): Promise<SnapshotResult<UsageReport>> => {
        const answer = await callUpstream(config.baseUrl, resolved.apiKey, '/v1/magpie/usage', { period });
        if (!answer.ok) {
          return { ok: false, error: upstreamError(answer.error, config.baseUrl) };
        }

        const decoded = decodeUsage(answer.value);
        if (!decoded.ok) {
          return {
            ok: false,
            error: { kind: 'upstream-schema', endpoint: config.baseUrl, message: decoded.message },
          };
        }

        return {
          ok: true,
          value: {
            endpoint: config.baseUrl,
            host: config.host,
            loopback: config.loopback,
            fetchedAt: new Date(now()).toISOString(),
            period: decoded.value.period,
            since: decoded.value.since,
            totals: decoded.value.totals,
            series: decoded.value.series,
          },
        };
      };

      const created = runUsageFetch().finally(() => {
        if (inFlightUsage.get(key) === created) {
          inFlightUsage.delete(key);
        }
      });
      inFlightUsage.set(key, created);
      pending = created;
    }

    return pending;
  };

  const fetchQuotas = async (
    config: ServiceConfig,
    opts: { kept: boolean; refresh: boolean },
  ): Promise<SnapshotResult<QuotaReport>> => {
    const { kept, refresh } = opts;
    const current = now();

    // Manual refresh, inside the throttle window: answer from the last read.
    if (refresh && lastFreshAt !== null && lastGoodCards !== null && current - lastFreshAt < refreshMinIntervalMs) {
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((refreshMinIntervalMs - (current - lastFreshAt)) / 1000),
      );
      return {
        ok: true,
        value: {
          endpoint: config.baseUrl,
          host: config.host,
          loopback: config.loopback,
          fetchedAt: new Date(current).toISOString(),
          kept: false,
          throttled: true,
          retryAfterSeconds,
          stale: true,
          asOf: lastGoodAt === null ? null : new Date(lastGoodAt).toISOString(),
          cards: lastGoodCards,
        },
      };
    }

    const mode = quotaModeFor(kept, refresh);
    const effectiveApiKey = resolveKey(config).apiKey;
    const key = inFlightKeyFor(config.baseUrl, effectiveApiKey, mode);
    let pending = inFlightQuotas.get(key);
    if (!pending) {
      const generation = quotaCacheGeneration;
      const runQuotaFetch = async (): Promise<SnapshotResult<QuotaReport>> => {
        const answer = await callUpstream(
          config.baseUrl,
          effectiveApiKey,
          '/v1/magpie/quotas',
          kept && !refresh ? { kept: '1' } : {},
        );
        if (!answer.ok) {
          return { ok: false, error: upstreamError(answer.error, config.baseUrl) };
        }

        const decoded = decodeQuotas(answer.value);
        if (!decoded.ok) {
          return {
            ok: false,
            error: { kind: 'upstream-schema', endpoint: config.baseUrl, message: decoded.message },
          };
        }

        let cards = decoded.value;
        let stale = false;
        let asOf = current;
        // Whether the cards are the gateway's own cached answer. A fallback read
        // below is a real read, so it clears this.
        let fromCache = kept && !refresh;

        if (kept && !refresh && cards.length === 0) {
          // The gateway answered `kept=1` with nothing. Its cache is empty on
          // this machine, so fall back to the last list we read; with none, make
          // one ordinary read so the panel opens with cards instead of a blank.
          fromCache = false;
          if (generation === quotaCacheGeneration && lastGoodCards !== null) {
            cards = lastGoodCards;
            stale = true;
            asOf = lastGoodAt ?? current;
          } else {
            const full = await callUpstream(config.baseUrl, effectiveApiKey, '/v1/magpie/quotas', {});
            if (!full.ok) {
              return { ok: false, error: upstreamError(full.error, config.baseUrl) };
            }
            const fullDecoded = decodeQuotas(full.value);
            if (!fullDecoded.ok) {
              return {
                ok: false,
                error: { kind: 'upstream-schema', endpoint: config.baseUrl, message: fullDecoded.message },
              };
            }
            cards = fullDecoded.value;
          }
        }

        if (generation === quotaCacheGeneration) {
          if (refresh) lastFreshAt = current;
          if (cards.length > 0 && !stale) {
            lastGoodCards = cards;
            lastGoodAt = current;
          }
        }

        return {
          ok: true,
          value: {
            endpoint: config.baseUrl,
            host: config.host,
            loopback: config.loopback,
            fetchedAt: new Date(current).toISOString(),
            kept: fromCache,
            throttled: false,
            stale,
            asOf: new Date(asOf).toISOString(),
            cards,
          },
        };
      };

      const created = runQuotaFetch().finally(() => {
        if (inFlightQuotas.get(key) === created) {
          inFlightQuotas.delete(key);
        }
      });
      inFlightQuotas.set(key, created);
      pending = created;
    }

    return pending;
  };

  const handle = async (requestUrl: URL, response: ServerResponse): Promise<void> => {
    const { pathname } = requestUrl;

    if (pathname === '/health') {
      writeJson(response, 200, { ok: true, name: SERVICE_NAME, apiVersion: SERVICE_API_VERSION });
      return;
    }

    if (pathname === '/config') {
      const { config, path } = await loadConfig();
      writeJson(response, 200, buildConfigReport(config, path));
      return;
    }

    if (pathname === '/config/raw') {
      // One atomic read: `rawText`, `revision`, `validity`, `issue`, `issues`,
      // and `values` all describe the same bytes. A second `loadConfig()` could
      // read a file that changed in between.
      const file = await readConfigFile(configPath);

      if (file.kind === 'ok') {
        const config = parseConfigText(file.text).config;

        let values: ConfigSettingsValues;
        if (config.issue === null) {
          // Valid or only a lenient field problem: the config already holds the
          // effective values (bad lenient fields fall back to their defaults).
          values = {
            baseUrl: config.baseUrl,
            apiKey: config.apiKey,
            apiKeyEnv: config.apiKeyEnv,
            refreshSeconds: config.refreshSeconds,
            fontScale: config.fontScale,
            cardOrder: config.cardOrder,
            language: config.language,
            providerIcons: config.providerIcons,
            lowQuotaThresholds: config.lowQuotaThresholds,
          };
        } else {
          // Structurally damaged or a fatal field error: recover what is
          // provable and keep a readable cardOrder, so the Form view can edit
          // instead of starting from an empty template.
          values = {
            ...recoverConfigValues(file.text).values,
            cardOrder: readCardOrderLenient(file.text),
          };
        }

        const resolved = resolveKey(config);
        const report: ConfigRawReport = {
          configPath,
          present: true,
          validity: config.validity,
          issue: config.issue,
          issues: config.issues,
          recovery: recoveryNotice,
          rawText: file.text,
          fromFile: true,
          revision: createHash('sha256').update(file.text, 'utf8').digest('hex'),
          apiKeySource: resolved.source,
          apiKeyEnvPresent: resolved.envPresent,
          values,
        };
        writeJson(response, 200, report);
        return;
      }

      // A missing or unreadable file gets the template text and defaults; a
      // raw create is only allowed when the file is genuinely missing.
      const defaults: ConfigSettingsValues = { ...TEMPLATE_DEFAULTS, cardOrder: [] };
      if (file.kind === 'missing') {
        const report: ConfigRawReport = {
          configPath,
          present: false,
          validity: 'missing',
          issue: null,
          issues: [],
          recovery: recoveryNotice,
          rawText: renderConfigTemplate([]),
          fromFile: false,
          revision: null,
          apiKeySource: 'none',
          apiKeyEnvPresent: false,
          values: defaults,
        };
        writeJson(response, 200, report);
        return;
      }

      // Not a regular file or not readable: the same safe issue `config.ts`
      // reports, built from this read instead of a second one.
      const isNotRegular = file.kind === 'not-regular';
      const errorCode = isNotRegular ? null : file.code;
      const issueCode = isNotRegular
        ? ('config.fileNotRegular' as const)
        : errorCode
          ? ('config.fileUnreadableCode' as const)
          : ('config.fileUnreadable' as const);
      const issueParams = errorCode ? { errorCode } : undefined;
      const message = isNotRegular
        ? 'The config path is not a regular file.'
        : `The config file could not be read (${errorCode ?? 'unknown error'}).`;
      const report: ConfigRawReport = {
        configPath,
        present: false,
        validity: 'unreadable',
        issue: { kind: 'unreadable', code: issueCode, ...(issueParams ? { params: issueParams } : {}), message },
        issues: [
          {
            field: 'document',
            kind: 'unreadable',
            code: issueCode,
            ...(issueParams ? { params: issueParams } : {}),
            message,
          },
        ],
        recovery: recoveryNotice,
        rawText: renderConfigTemplate([]),
        fromFile: false,
        revision: null,
        apiKeySource: 'none',
        apiKeyEnvPresent: false,
        values: defaults,
      };
      writeJson(response, 200, report);
      return;
    }

    if (pathname === '/v1/magpie/usage') {
      const raw = requestUrl.searchParams.get('period') ?? 'today';
      if (!isPeriod(raw)) {
        fail(response, 'bad-request', { message: 'period must be one of today, 7d, 30d.' });
        return;
      }

      const { config } = await loadConfig();
      const result = await fetchUsage(config, raw);
      if (!result.ok) {
        fail(response, result.error.kind, result.error);
        return;
      }
      writeJson(response, 200, result.value);
      return;
    }

    if (pathname === '/v1/magpie/quotas') {
      const kept = requestUrl.searchParams.get('kept') === '1';
      const refresh = requestUrl.searchParams.get('refresh') === '1';
      const { config } = await loadConfig();
      const result = await fetchQuotas(config, { kept, refresh });
      if (!result.ok) {
        fail(response, result.error.kind, result.error);
        return;
      }
      writeJson(response, 200, result.value);
      return;
    }

    if (pathname === '/v1/magpie/snapshot') {
      const raw = requestUrl.searchParams.get('period') ?? 'today';
      if (!isPeriod(raw)) {
        fail(response, 'bad-request', { message: 'period must be one of today, 7d, 30d.' });
        return;
      }
      const kept = requestUrl.searchParams.get('kept') === '1';
      const refresh = requestUrl.searchParams.get('refresh') === '1';

      const { config, path } = await loadConfig();
      const configReport = buildConfigReport(config, path);
      const [usage, quotas] = await Promise.all([
        fetchUsage(config, raw),
        fetchQuotas(config, { kept, refresh }),
      ]);
      const report: SnapshotReport = { config: configReport, usage, quotas };
      writeJson(response, 200, report);
      return;
    }

    writeJson(response, 404, { error: 'not-found' });
  };

  const failWrite = (response: ServerResponse, error: unknown): void => {
    if (error instanceof ConfigWriteError) {
      if (error.code === 'conflict') {
        fail(response, 'config-conflict', { message: error.message });
        return;
      }
      fail(response, 'internal', { message: error.message });
      return;
    }
    fail(response, 'internal', { message: 'The config file could not be written.' });
  };

  const handleConfigWrite = async (
    pathname: string,
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> => {
    const maxBytes = pathname === '/config/save' ? MAX_SAVE_BODY_BYTES : MAX_ORDER_BODY_BYTES;
    const body = await readBody(request, maxBytes);
    if (!body.ok) {
      fail(response, 'bad-request', { message: `The body must be JSON under ${maxBytes} bytes.` });
      return;
    }

    if (pathname === '/config/create') {
      const order = parseCreateBody(body.text);
      if (order === null) {
        fail(response, 'bad-request', {
          message: `order, when present, must be an array of 0 to ${MAX_CARD_ORDER} strings, each 1 to ${MAX_CARD_ORDER_KEY} characters.`,
        });
        return;
      }
      try {
        const created = await createConfigFile(configPath, order);
        writeJson(response, 200, { ok: true, created: created.created, present: created.present });
      } catch (error) {
        failWrite(response, error);
      }
      return;
    }

    if (pathname === '/config/test') {
      let value: Record<string, unknown> = {};
      if (body.text.trim() !== '') {
        let parsed: unknown;
        try {
          parsed = JSON.parse(body.text);
        } catch {
          parsed = undefined;
        }
        if (!isRecord(parsed)) {
          fail(response, 'bad-request', { message: 'The test body must be a JSON object.' });
          return;
        }
        value = parsed;
      }

      const { config: current } = await loadConfig();

      let baseUrl = current.baseUrl;
      if (value.baseUrl !== undefined) {
        if (typeof value.baseUrl !== 'string') {
          fail(response, 'bad-request', { message: 'baseUrl must be a string.' });
          return;
        }
        const endpoint = normaliseBaseUrl(value.baseUrl);
        if (!endpoint.ok) {
          fail(response, 'bad-request', { message: endpoint.message });
          return;
        }
        baseUrl = endpoint.baseUrl;
      }

      let apiKey = current.apiKey;
      if (value.apiKey !== undefined) {
        const parsedKey = parseApiKeyValue(value.apiKey);
        if (!parsedKey.ok) {
          fail(response, 'bad-request', { message: parsedKey.message });
          return;
        }
        apiKey = parsedKey.value;
      }

      let apiKeyEnv = current.apiKeyEnv;
      if (value.apiKeyEnv !== undefined) {
        const parsedEnv = parseApiKeyEnvValue(value.apiKeyEnv);
        if (!parsedEnv.ok) {
          fail(response, 'bad-request', { message: parsedEnv.message });
          return;
        }
        apiKeyEnv = parsedEnv.value;
      }

      const resolved = resolveKey({ apiKey, apiKeyEnv });
      if (resolved.envMissing && resolved.apiKey === null) {
        const report: ConnectionTestReport = {
          ok: false,
          status: 'env-missing',
          endpoint: baseUrl,
          keySource: 'none',
          apiKeyEnv: resolved.envName,
          envMissing: true,
          message: `Environment variable ${resolved.envName} is not set or is empty.`,
        };
        writeJson(response, 200, report);
        return;
      }

      const answer = await callUpstream(baseUrl, resolved.apiKey, '/v1/magpie/usage', { period: 'today' });
      if (!answer.ok) {
        const status: ConnectionTestStatus =
          answer.error.kind === 'upstream-unauthorized' || answer.error.kind === 'upstream-forbidden'
            ? 'auth-failed'
            : answer.error.kind === 'upstream-timeout'
              ? 'timeout'
              : answer.error.kind === 'upstream-network'
                ? 'unreachable'
                : 'upstream-error';
        const report: ConnectionTestReport = {
          ok: false,
          status,
          endpoint: baseUrl,
          keySource: resolved.source,
          apiKeyEnv: resolved.envName,
          envMissing: resolved.envMissing,
          ...(answer.error.status === undefined ? {} : { httpStatus: answer.error.status }),
          errorKind: answer.error.kind,
          message: answer.error.message,
        };
        writeJson(response, 200, report);
        return;
      }

      const decoded = decodeUsage(answer.value);
      if (!decoded.ok) {
        const report: ConnectionTestReport = {
          ok: false,
          status: 'upstream-error',
          endpoint: baseUrl,
          keySource: resolved.source,
          apiKeyEnv: resolved.envName,
          envMissing: resolved.envMissing,
          errorKind: 'upstream-schema',
          message: decoded.message,
        };
        writeJson(response, 200, report);
        return;
      }

      const report: ConnectionTestReport = {
        ok: true,
        status: 'ok',
        endpoint: baseUrl,
        keySource: resolved.source,
        apiKeyEnv: resolved.envName,
        envMissing: resolved.envMissing,
        message: 'Connected to the gateway.',
      };
      writeJson(response, 200, report);
      return;
    }

    if (pathname === '/config/save') {
      let value: unknown;
      try {
        value = JSON.parse(body.text);
      } catch {
        value = undefined;
      }
      if (!isRecord(value)) {
        fail(response, 'bad-request', { message: 'The save body must be a JSON object.' });
        return;
      }
      // Optimistic concurrency: `undefined` means no precondition, `null` means
      // "the file must still be missing", and a string is the exact text or
      // SHA-256 hex digest `/config/raw` reported.
      for (const key of ['expectedText', 'expectedRevision'] as const) {
        const raw = value[key];
        if (raw !== undefined && raw !== null && typeof raw !== 'string') {
          fail(response, 'bad-request', { message: `${key}, when present, must be a string or null.` });
          return;
        }
      }
      const expectedText = value.expectedText as string | null | undefined;
      const expectedRevision = value.expectedRevision as string | null | undefined;
      const hooks = beforeConfigPublish === undefined ? undefined : { beforePublish: beforeConfigPublish };

      let saved: { recovery: ConfigRecovery | null };
      try {
        if (value.mode === 'form') {
          const validated = validateConfigSettingsValues(value.values);
          if (!validated.ok) {
            fail(response, 'bad-request', { message: validated.message });
            return;
          }
          const before = await loadConfig();
          saved = await saveConfigForm(configPath, validated.value, { expectedText, expectedRevision, hooks });
          if (
            validated.value.baseUrl !== before.config.baseUrl ||
            validated.value.apiKey !== before.config.apiKey ||
            (validated.value.apiKeyEnv ?? null) !== before.config.apiKeyEnv
          ) {
            // A different gateway or key config: the cached cards belong to the old one.
            invalidateQuotaCache();
          }
        } else if (value.mode === 'raw') {
          if (typeof value.text !== 'string') {
            fail(response, 'bad-request', { message: 'text must be a string in raw mode.' });
            return;
          }
          const validated = validateRawConfigText(value.text);
          if (!validated.ok) {
            fail(response, 'bad-request', { message: validated.message });
            return;
          }
          const before = await loadConfig();
          saved = await saveConfigRaw(configPath, value.text, { expectedText, expectedRevision, hooks });
          if (
            validated.values.baseUrl !== before.config.baseUrl ||
            validated.values.apiKey !== before.config.apiKey ||
            (validated.values.apiKeyEnv ?? null) !== before.config.apiKeyEnv
          ) {
            invalidateQuotaCache();
          }
        } else {
          fail(response, 'bad-request', { message: 'mode must be "form" or "raw".' });
          return;
        }
      } catch (error) {
        failWrite(response, error);
        return;
      }

      if (saved.recovery) recoveryNotice = saved.recovery;
      writeJson(response, 200, { ok: true, recovery: saved.recovery ?? null });
      return;
    }

    const order = parseOrderBody(body.text);
    if (order === null) {
      fail(response, 'bad-request', {
        message: `order must be an array of 1 to ${MAX_CARD_ORDER} strings, each 1 to ${MAX_CARD_ORDER_KEY} characters.`,
      });
      return;
    }
    try {
      const saved = await saveCardOrder(
        configPath,
        order,
        beforeConfigPublish === undefined ? undefined : { beforePublish: beforeConfigPublish },
      );
      if (saved.recovery) recoveryNotice = saved.recovery;
      writeJson(response, 200, { ok: true, order: saved.order, recovery: saved.recovery });
    } catch (error) {
      failWrite(response, error);
    }
  };

  return {
    get url(): string {
      return `http://127.0.0.1:${boundPort}`;
    },

    async start(): Promise<void> {
      if (server) return;
      const next = createServer((request, response) => {
        if (!isAuthorized(request.headers.authorization)) {
          writeJson(response, 401, { error: 'unauthorized' });
          return;
        }
        const method = request.method ?? 'GET';
        let url: URL;
        try {
          url = new URL(request.url ?? '/', 'http://127.0.0.1');
        } catch {
          request.resume();
          fail(response, 'bad-request', { message: 'Invalid request URL.' });
          return;
        }
        if (method === 'GET') {
          void handle(url, response).catch(() => {
            if (!response.headersSent) fail(response, 'internal');
            else response.end();
          });
          return;
        }
        if (
          method === 'POST' &&
          (url.pathname === '/config/order' ||
            url.pathname === '/config/create' ||
            url.pathname === '/config/save' ||
            url.pathname === '/config/test')
        ) {
          void handleConfigWrite(url.pathname, request, response).catch(() => {
            if (!response.headersSent) fail(response, 'internal');
            else response.end();
          });
          return;
        }
        request.resume();
        response.setHeader('Allow', 'GET, POST');
        writeJson(response, 405, { error: 'method-not-allowed' });
      });

      await new Promise<void>((resolve, reject) => {
        next.once('error', reject);
        next.listen(port, '127.0.0.1', () => {
          next.off('error', reject);
          resolve();
        });
      });

      const address = next.address();
      if (address && typeof address === 'object') boundPort = address.port;
      server = next;
    },

    async stop(): Promise<void> {
      const current = server;
      server = undefined;
      if (!current) return;
      await new Promise<void>((resolve) => current.close(() => resolve()));
    },
  };
};
