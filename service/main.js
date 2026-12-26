// src/service/server.ts
import { createHash as createHash2, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";

// src/shared/magpie.ts
var DEFAULT_BASE_URL = "http://127.0.0.1:3425";
var DEFAULT_REFRESH_SECONDS = 60;
var MIN_REFRESH_SECONDS = 5;
var MAX_REFRESH_SECONDS = 3600;
var DEFAULT_FONT_SCALE = 100;
var MIN_FONT_SCALE = 50;
var MAX_FONT_SCALE = 200;
var CONFIG_DIR_NAME = "openchamber-magpie-usage";
var CONFIG_FILE_NAME = "config.jsonc";
var CONFIG_RELATIVE_PATH = `~/.config/${CONFIG_DIR_NAME}/${CONFIG_FILE_NAME}`;
var PERIODS = ["today", "7d", "30d"];
var isPeriod = (value) => typeof value === "string" && PERIODS.includes(value);
var MAX_CARD_ORDER = 500;
var MAX_CARD_ORDER_KEY = 200;
var DEFAULT_LANGUAGE = "auto";
var fallbackConfig = () => ({
  baseUrl: DEFAULT_BASE_URL,
  host: "127.0.0.1:3425",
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
  source: "default",
  present: false,
  validity: "missing",
  issue: null,
  issues: []
});
var LOOPBACK_V4 = /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/;
var isLoopbackHostname = (hostname) => hostname === "localhost" || hostname === "::1" || hostname === "[::1]" || LOOPBACK_V4.test(hostname);
var normaliseBaseUrl = (raw) => {
  const text = raw.trim();
  if (text === "")
    return { ok: false, code: "config.baseUrl.empty", message: "baseUrl is empty." };
  let url;
  try {
    url = new URL(text);
  } catch {
    return { ok: false, code: "config.baseUrl.notAbsolute", message: "baseUrl is not an absolute URL." };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { ok: false, code: "config.baseUrl.invalidProtocol", message: "baseUrl must use http or https." };
  }
  if (url.username !== "" || url.password !== "") {
    return {
      ok: false,
      code: "config.baseUrl.hasCredentials",
      message: "baseUrl must not carry credentials; put the key in apiKey."
    };
  }
  if (url.search !== "" || url.hash !== "") {
    return {
      ok: false,
      code: "config.baseUrl.hasQueryOrFragment",
      message: "baseUrl must not carry a query or a fragment."
    };
  }
  if (url.hostname === "")
    return { ok: false, code: "config.baseUrl.noHost", message: "baseUrl has no host." };
  const loopback = isLoopbackHostname(url.hostname);
  if (url.protocol === "http:" && !loopback) {
    return { ok: false, code: "config.baseUrl.httpsRequired", message: "A non-loopback baseUrl must use https." };
  }
  const path = url.pathname.replace(/\/+$/, "");
  return { ok: true, baseUrl: `${url.origin}${path}`, host: url.host, loopback };
};
var isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
var isControlOrSpace = /[\s\u0000-\u001f\u007f]/;
var parseApiKeyValue = (raw) => {
  if (raw === undefined || raw === null)
    return { ok: true, value: null };
  if (typeof raw !== "string") {
    return { ok: false, code: "config.apiKey.notString", message: "apiKey must be a string." };
  }
  const key = raw.trim();
  if (key === "") {
    return { ok: false, code: "config.apiKey.empty", message: "apiKey is empty; remove the field instead." };
  }
  if (key.length > 4096) {
    return {
      ok: false,
      code: "config.apiKey.tooLong",
      params: { max: 4096 },
      message: "apiKey is longer than 4096 characters."
    };
  }
  if (isControlOrSpace.test(key)) {
    return {
      ok: false,
      code: "config.apiKey.invalidChars",
      message: "apiKey must not contain whitespace or control characters."
    };
  }
  return { ok: true, value: key };
};
var MAX_API_KEY_ENV_LENGTH = 128;
var ENV_VAR_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
var parseApiKeyEnvValue = (raw) => {
  if (raw === undefined || raw === null)
    return { ok: true, value: null };
  if (typeof raw !== "string") {
    return { ok: false, code: "config.apiKeyEnv.notString", message: "apiKeyEnv must be a string." };
  }
  const name = raw.trim();
  if (name === "") {
    return {
      ok: false,
      code: "config.apiKeyEnv.empty",
      message: "apiKeyEnv is empty; remove the field or set it to null instead."
    };
  }
  if (name.length > MAX_API_KEY_ENV_LENGTH) {
    return {
      ok: false,
      code: "config.apiKeyEnv.tooLong",
      params: { max: MAX_API_KEY_ENV_LENGTH },
      message: `apiKeyEnv is longer than ${MAX_API_KEY_ENV_LENGTH} characters.`
    };
  }
  if (!ENV_VAR_NAME.test(name)) {
    return {
      ok: false,
      code: "config.apiKeyEnv.invalidName",
      message: "apiKeyEnv must be a valid environment variable name (letters, digits, and underscores, not starting with a digit)."
    };
  }
  return { ok: true, value: name };
};
var resolveEffectiveApiKey = (config, env) => {
  const envName = config.apiKeyEnv ?? null;
  if (envName !== null) {
    const raw = Object.prototype.hasOwnProperty.call(env, envName) ? env[envName] : undefined;
    const trimmed = typeof raw === "string" ? raw.trim() : "";
    const parsedEnv = trimmed !== "" ? parseApiKeyValue(trimmed) : null;
    if (parsedEnv?.ok && parsedEnv.value !== null) {
      return { apiKey: parsedEnv.value, source: "env", envName, envPresent: true, envMissing: false };
    }
    if (config.apiKey !== null) {
      return { apiKey: config.apiKey, source: "config", envName, envPresent: false, envMissing: true };
    }
    return { apiKey: null, source: "none", envName, envPresent: false, envMissing: true };
  }
  if (config.apiKey !== null) {
    return { apiKey: config.apiKey, source: "config", envName: null, envPresent: false, envMissing: false };
  }
  return { apiKey: null, source: "none", envName: null, envPresent: false, envMissing: false };
};
var parseRefreshSecondsValue = (raw) => {
  if (typeof raw !== "number" || !Number.isFinite(raw) || !Number.isInteger(raw)) {
    return { ok: false, code: "config.refreshSeconds.notInteger", message: "refreshSeconds must be an integer." };
  }
  if (raw < MIN_REFRESH_SECONDS || raw > MAX_REFRESH_SECONDS) {
    return {
      ok: false,
      code: "config.refreshSeconds.outOfRange",
      params: { min: MIN_REFRESH_SECONDS, max: MAX_REFRESH_SECONDS },
      message: `refreshSeconds must be between ${MIN_REFRESH_SECONDS} and ${MAX_REFRESH_SECONDS}.`
    };
  }
  return { ok: true, value: raw };
};
var parseFontScaleValue = (raw) => {
  if (typeof raw !== "number" || !Number.isFinite(raw) || !Number.isInteger(raw) || raw < MIN_FONT_SCALE || raw > MAX_FONT_SCALE) {
    return {
      ok: false,
      code: "config.fontScale.outOfRange",
      params: { min: MIN_FONT_SCALE, max: MAX_FONT_SCALE },
      message: `fontScale must be an integer from ${MIN_FONT_SCALE} to ${MAX_FONT_SCALE}.`
    };
  }
  return { ok: true, value: raw };
};
var parseLanguageValue = (raw) => {
  if (typeof raw !== "string" || raw === "") {
    return { ok: false, code: "config.language.invalid", message: "language must be a non-empty string." };
  }
  return { ok: true, value: raw };
};
var MAX_PROVIDER_ICONS = 200;
var MAX_PROVIDER_ICON_LENGTH = 80;
var DEFAULT_PROVIDER_ICONS = Object.freeze({ "~keys": "magpie" });
var parseProviderIcons = (value) => {
  const icons = {};
  if (!isRecord(value))
    return icons;
  let count = 0;
  for (const key of Object.keys(value)) {
    if (count >= MAX_PROVIDER_ICONS)
      break;
    if (key === "" || key.length > MAX_PROVIDER_ICON_LENGTH)
      continue;
    if (!Object.prototype.hasOwnProperty.call(value, key))
      continue;
    const raw = value[key];
    if (typeof raw !== "string" || raw === "" || raw.length > MAX_PROVIDER_ICON_LENGTH)
      continue;
    Object.defineProperty(icons, key, {
      value: raw,
      enumerable: true,
      writable: true,
      configurable: true
    });
    count += 1;
  }
  return icons;
};
var DEFAULT_LOW_QUOTA_THRESHOLD = 0.5;
var MIN_LOW_QUOTA_THRESHOLD = 0;
var MAX_LOW_QUOTA_THRESHOLD = 100;
var MAX_LOW_QUOTA_THRESHOLDS = 200;
var MAX_LOW_QUOTA_PROVIDER_LENGTH = 80;
var DEFAULT_LOW_QUOTA_THRESHOLDS = Object.freeze({});
var parseLowQuotaThresholds = (value) => {
  const thresholds = {};
  if (!isRecord(value))
    return thresholds;
  let count = 0;
  for (const key of Object.keys(value)) {
    if (count >= MAX_LOW_QUOTA_THRESHOLDS)
      break;
    if (key === "" || key.length > MAX_LOW_QUOTA_PROVIDER_LENGTH)
      continue;
    if (!Object.prototype.hasOwnProperty.call(value, key))
      continue;
    const raw = value[key];
    if (typeof raw !== "number" || !Number.isFinite(raw) || raw < MIN_LOW_QUOTA_THRESHOLD || raw > MAX_LOW_QUOTA_THRESHOLD) {
      continue;
    }
    Object.defineProperty(thresholds, key, {
      value: raw === 0 ? 0 : raw,
      enumerable: true,
      writable: true,
      configurable: true
    });
    count += 1;
  }
  return thresholds;
};
var parseCardOrderDetailed = (value) => {
  if (value === undefined)
    return { order: [], invalid: false, message: null };
  if (!Array.isArray(value)) {
    return {
      order: [],
      invalid: true,
      code: "config.cardOrder.notArray",
      message: "cardOrder must be an array of strings."
    };
  }
  const order = [];
  let invalid = false;
  for (const entry of value) {
    if (order.length >= MAX_CARD_ORDER) {
      invalid = true;
      break;
    }
    if (typeof entry !== "string" || entry.length === 0 || entry.length > MAX_CARD_ORDER_KEY) {
      invalid = true;
      continue;
    }
    order.push(entry);
  }
  return {
    order,
    invalid,
    ...invalid ? {
      code: "config.cardOrder.droppedEntries",
      params: { max: MAX_CARD_ORDER_KEY }
    } : {},
    message: invalid ? `cardOrder entries must be non-empty strings of at most ${MAX_CARD_ORDER_KEY} characters; bad entries were dropped.` : null
  };
};
var parseCardOrder = (value) => parseCardOrderDetailed(value).order;
var validateConfigSettingsValues = (raw) => {
  if (!isRecord(raw)) {
    return { ok: false, code: "config.notObject", message: "The settings must be a JSON object." };
  }
  if (typeof raw.baseUrl !== "string") {
    return { ok: false, code: "config.baseUrl.notString", message: "baseUrl must be a string." };
  }
  const baseUrl = normaliseBaseUrl(raw.baseUrl);
  if (!baseUrl.ok) {
    return { ok: false, code: baseUrl.code, ...baseUrl.params ? { params: baseUrl.params } : {}, message: baseUrl.message };
  }
  const apiKey = parseApiKeyValue(raw.apiKey);
  if (!apiKey.ok) {
    return { ok: false, code: apiKey.code, ...apiKey.params ? { params: apiKey.params } : {}, message: apiKey.message };
  }
  const apiKeyEnv = parseApiKeyEnvValue(raw.apiKeyEnv);
  if (!apiKeyEnv.ok) {
    return {
      ok: false,
      code: apiKeyEnv.code,
      ...apiKeyEnv.params ? { params: apiKeyEnv.params } : {},
      message: apiKeyEnv.message
    };
  }
  const refreshSeconds = parseRefreshSecondsValue(raw.refreshSeconds);
  if (!refreshSeconds.ok) {
    return {
      ok: false,
      code: refreshSeconds.code,
      ...refreshSeconds.params ? { params: refreshSeconds.params } : {},
      message: refreshSeconds.message
    };
  }
  const fontScale = parseFontScaleValue(raw.fontScale);
  if (!fontScale.ok) {
    return {
      ok: false,
      code: fontScale.code,
      ...fontScale.params ? { params: fontScale.params } : {},
      message: fontScale.message
    };
  }
  const language = parseLanguageValue(raw.language);
  if (!language.ok) {
    return {
      ok: false,
      code: language.code,
      ...language.params ? { params: language.params } : {},
      message: language.message
    };
  }
  let cardOrder = [];
  if (raw.cardOrder !== undefined) {
    if (!Array.isArray(raw.cardOrder)) {
      return { ok: false, code: "config.cardOrder.notArray", message: "cardOrder must be an array of strings." };
    }
    if (raw.cardOrder.length > MAX_CARD_ORDER) {
      return {
        ok: false,
        code: "config.cardOrder.tooMany",
        params: { max: MAX_CARD_ORDER },
        message: `cardOrder must have at most ${MAX_CARD_ORDER} entries.`
      };
    }
    for (const entry of raw.cardOrder) {
      if (typeof entry !== "string" || entry.length === 0 || entry.length > MAX_CARD_ORDER_KEY) {
        return {
          ok: false,
          code: "config.cardOrder.invalidEntry",
          params: { max: MAX_CARD_ORDER_KEY },
          message: `cardOrder entries must be non-empty strings of at most ${MAX_CARD_ORDER_KEY} characters.`
        };
      }
      cardOrder.push(entry);
    }
  }
  const providerIcons = {};
  if (raw.providerIcons !== undefined) {
    if (!isRecord(raw.providerIcons)) {
      return { ok: false, code: "config.providerIcons.notObject", message: "providerIcons must be a JSON object." };
    }
    const names = Object.keys(raw.providerIcons);
    if (names.length > MAX_PROVIDER_ICONS) {
      return {
        ok: false,
        code: "config.providerIcons.tooMany",
        params: { max: MAX_PROVIDER_ICONS },
        message: `providerIcons must have at most ${MAX_PROVIDER_ICONS} entries.`
      };
    }
    for (const name of names) {
      if (name.length === 0 || name.length > MAX_PROVIDER_ICON_LENGTH) {
        return {
          ok: false,
          code: "config.providerIcons.invalidKey",
          params: { max: MAX_PROVIDER_ICON_LENGTH },
          message: `providerIcons keys must be non-empty strings of at most ${MAX_PROVIDER_ICON_LENGTH} characters.`
        };
      }
      const value = raw.providerIcons[name];
      if (typeof value !== "string" || value.length === 0 || value.length > MAX_PROVIDER_ICON_LENGTH) {
        return {
          ok: false,
          code: "config.providerIcons.invalidValue",
          params: { max: MAX_PROVIDER_ICON_LENGTH },
          message: `providerIcons values must be non-empty strings of at most ${MAX_PROVIDER_ICON_LENGTH} characters.`
        };
      }
      Object.defineProperty(providerIcons, name, {
        value,
        enumerable: true,
        writable: true,
        configurable: true
      });
    }
  }
  const lowQuotaThresholds = {};
  if (raw.lowQuotaThresholds !== undefined) {
    if (!isRecord(raw.lowQuotaThresholds)) {
      return {
        ok: false,
        code: "config.lowQuotaThresholds.notObject",
        message: "lowQuotaThresholds must be a JSON object."
      };
    }
    const names = Object.keys(raw.lowQuotaThresholds);
    if (names.length > MAX_LOW_QUOTA_THRESHOLDS) {
      return {
        ok: false,
        code: "config.lowQuotaThresholds.tooMany",
        params: { max: MAX_LOW_QUOTA_THRESHOLDS },
        message: `lowQuotaThresholds must have at most ${MAX_LOW_QUOTA_THRESHOLDS} entries.`
      };
    }
    for (const name of names) {
      if (name.length === 0 || name.length > MAX_LOW_QUOTA_PROVIDER_LENGTH) {
        return {
          ok: false,
          code: "config.lowQuotaThresholds.invalidKey",
          params: { max: MAX_LOW_QUOTA_PROVIDER_LENGTH },
          message: `lowQuotaThresholds keys must be non-empty strings of at most ${MAX_LOW_QUOTA_PROVIDER_LENGTH} characters.`
        };
      }
      const value = raw.lowQuotaThresholds[name];
      if (typeof value !== "number" || !Number.isFinite(value) || value < MIN_LOW_QUOTA_THRESHOLD || value > MAX_LOW_QUOTA_THRESHOLD) {
        return {
          ok: false,
          code: "config.lowQuotaThresholds.invalidValue",
          params: { min: MIN_LOW_QUOTA_THRESHOLD, max: MAX_LOW_QUOTA_THRESHOLD },
          message: `lowQuotaThresholds values must be numbers from ${MIN_LOW_QUOTA_THRESHOLD} to ${MAX_LOW_QUOTA_THRESHOLD}.`
        };
      }
      Object.defineProperty(lowQuotaThresholds, name, {
        value: value === 0 ? 0 : value,
        enumerable: true,
        writable: true,
        configurable: true
      });
    }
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
      providerIcons,
      lowQuotaThresholds
    }
  };
};
var parseConfigObject = (value) => {
  const own = (key) => Object.hasOwn(value, key) ? value[key] : undefined;
  let baseUrl = DEFAULT_BASE_URL;
  let host = "127.0.0.1:3425";
  let loopback = true;
  const rawBaseUrl = own("baseUrl");
  if (rawBaseUrl !== undefined) {
    if (typeof rawBaseUrl !== "string") {
      return { ok: false, field: "baseUrl", code: "config.baseUrl.notString", message: "baseUrl must be a string." };
    }
    const parsed = normaliseBaseUrl(rawBaseUrl);
    if (!parsed.ok) {
      return {
        ok: false,
        field: "baseUrl",
        code: parsed.code,
        ...parsed.params ? { params: parsed.params } : {},
        message: parsed.message
      };
    }
    baseUrl = parsed.baseUrl;
    host = parsed.host;
    loopback = parsed.loopback;
  }
  const apiKeyResult = parseApiKeyValue(own("apiKey"));
  if (!apiKeyResult.ok) {
    return {
      ok: false,
      field: "apiKey",
      code: apiKeyResult.code,
      ...apiKeyResult.params ? { params: apiKeyResult.params } : {},
      message: apiKeyResult.message
    };
  }
  const apiKeyEnvResult = parseApiKeyEnvValue(own("apiKeyEnv"));
  if (!apiKeyEnvResult.ok) {
    return {
      ok: false,
      field: "apiKeyEnv",
      code: apiKeyEnvResult.code,
      ...apiKeyEnvResult.params ? { params: apiKeyEnvResult.params } : {},
      message: apiKeyEnvResult.message
    };
  }
  let refreshSeconds = DEFAULT_REFRESH_SECONDS;
  const rawRefreshSeconds = own("refreshSeconds");
  if (rawRefreshSeconds !== undefined) {
    const parsed = parseRefreshSecondsValue(rawRefreshSeconds);
    if (!parsed.ok) {
      return {
        ok: false,
        field: "refreshSeconds",
        code: parsed.code,
        ...parsed.params ? { params: parsed.params } : {},
        message: parsed.message
      };
    }
    refreshSeconds = parsed.value;
  }
  const issues = [];
  let fontScale = DEFAULT_FONT_SCALE;
  let fontScaleInvalid = false;
  const rawFontScale = own("fontScale");
  if (rawFontScale !== undefined) {
    const parsed = parseFontScaleValue(rawFontScale);
    if (parsed.ok) {
      fontScale = parsed.value;
    } else {
      fontScaleInvalid = true;
      issues.push({
        field: "fontScale",
        kind: "invalid",
        code: parsed.code,
        ...parsed.params ? { params: parsed.params } : {},
        message: parsed.message
      });
    }
  }
  let language = DEFAULT_LANGUAGE;
  let languageInvalid = false;
  const rawLanguage = own("language");
  if (rawLanguage !== undefined) {
    const parsed = parseLanguageValue(rawLanguage);
    if (parsed.ok)
      language = parsed.value;
    else {
      languageInvalid = true;
      issues.push({
        field: "language",
        kind: "invalid",
        code: parsed.code,
        ...parsed.params ? { params: parsed.params } : {},
        message: parsed.message
      });
    }
  }
  const cardOrder = parseCardOrderDetailed(own("cardOrder"));
  if (cardOrder.invalid) {
    issues.push({
      field: "cardOrder",
      kind: "invalid",
      ...cardOrder.code ? { code: cardOrder.code } : {},
      ...cardOrder.params ? { params: cardOrder.params } : {},
      message: cardOrder.message ?? "cardOrder is invalid."
    });
  }
  const providerIcons = parseProviderIcons(own("providerIcons"));
  const lowQuotaThresholds = parseLowQuotaThresholds(own("lowQuotaThresholds"));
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
      source: "file",
      present: true,
      validity: issues.length === 0 ? "valid" : "invalid",
      issue: null,
      issues
    }
  };
};
var finite = (value) => typeof value === "number" && Number.isFinite(value) ? value : null;
var count = (value) => finite(value) ?? 0;
var text = (value) => typeof value === "string" && value !== "" ? value : null;
var readBucket = (value) => {
  if (!isRecord(value))
    return null;
  const label = text(value.label) ?? text(value.time);
  if (label === null)
    return null;
  return {
    label,
    time: text(value.time),
    calls: count(value.calls),
    input: count(value.input),
    output: count(value.output),
    cacheRead: count(value.cache_read),
    cacheWrite: count(value.cache_write),
    cost: finite(value.cost)
  };
};
var decodeUsage = (value) => {
  if (!isRecord(value))
    return { ok: false, message: "The gateway answer is not a JSON object." };
  if (finite(value.calls) === null) {
    return { ok: false, message: "The gateway answer has no numeric `calls` field." };
  }
  if (!Array.isArray(value.series)) {
    return { ok: false, message: "The gateway answer has no `series` array." };
  }
  const series = [];
  for (const entry of value.series) {
    const bucket = readBucket(entry);
    if (bucket)
      series.push(bucket);
  }
  return {
    ok: true,
    value: {
      period: text(value.period) ?? "unknown",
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
        credited: count(value.credited)
      },
      series
    }
  };
};
var readWindow = (value) => {
  if (!isRecord(value))
    return null;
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
    unlimited: value.unlimited === true
  };
};
var readCard = (value) => {
  if (!isRecord(value))
    return null;
  const windows = [];
  if (Array.isArray(value.windows)) {
    for (const entry of value.windows) {
      const window = readWindow(entry);
      if (window)
        windows.push(window);
    }
  }
  const provider = text(value.provider);
  const name = text(value.name) ?? provider;
  return {
    provider,
    name: name ?? "",
    icon: text(value.icon),
    kind: text(value.kind),
    plan: text(value.plan),
    user: text(value.user),
    balance: text(value.balance),
    error: text(value.error),
    readAt: text(value.readAt),
    from: text(value.from),
    windows
  };
};
var decodeQuotas = (value) => {
  if (!isRecord(value))
    return { ok: false, message: "The gateway answer is not a JSON object." };
  if (!Array.isArray(value.data)) {
    return { ok: false, message: "The gateway answer has no `data` array of quota cards." };
  }
  const cards = [];
  for (const entry of value.data) {
    const card = readCard(entry);
    if (card)
      cards.push(card);
  }
  return { ok: true, value: cards };
};
var describeServiceError = (kind) => {
  switch (kind) {
    case "bad-request":
      return "The panel asked for something the service does not serve.";
    case "config-conflict":
      return "The config file changed on disk. Nothing was overwritten; retry.";
    case "internal":
      return "The local service failed to build an answer.";
    case "upstream-unauthorized":
      return "The gateway rejected the API key (HTTP 401). Check apiKey in the config file.";
    case "upstream-forbidden":
      return "The gateway refused this key (HTTP 403). It is limited to other models or accounts.";
    case "upstream-rate-limited":
      return "The gateway is rate limiting requests (HTTP 429).";
    case "upstream-status":
      return "The gateway answered with an unexpected status.";
    case "upstream-timeout":
      return "The gateway did not answer in time.";
    case "upstream-network":
      return "The gateway could not be reached.";
    case "upstream-not-json":
      return "The gateway answered, but not with JSON.";
    case "upstream-schema":
      return "The gateway answered with JSON, but not with magpie usage data.";
    case "upstream-redirect":
      return "The gateway redirected to another origin. The redirect was not followed, so the key never leaves its origin.";
    case "upstream-too-large":
      return "The gateway response was too large.";
    default:
      return "The local service answered with an unknown error.";
  }
};

// node_modules/jsonc-parser/lib/esm/impl/scanner.js
function createScanner(text, ignoreTrivia = false) {
  const len = text.length;
  let pos = 0, value = "", tokenOffset = 0, token = 16, lineNumber = 0, lineStartOffset = 0, tokenLineStartOffset = 0, prevTokenLineStartOffset = 0, scanError = 0;
  function scanHexDigits(count, exact) {
    let digits = 0;
    let value = 0;
    while (digits < count || !exact) {
      let ch = text.charCodeAt(pos);
      if (ch >= 48 && ch <= 57) {
        value = value * 16 + ch - 48;
      } else if (ch >= 65 && ch <= 70) {
        value = value * 16 + ch - 65 + 10;
      } else if (ch >= 97 && ch <= 102) {
        value = value * 16 + ch - 97 + 10;
      } else {
        break;
      }
      pos++;
      digits++;
    }
    if (digits < count) {
      value = -1;
    }
    return value;
  }
  function setPosition(newPosition) {
    pos = newPosition;
    value = "";
    tokenOffset = 0;
    token = 16;
    scanError = 0;
  }
  function scanNumber() {
    let start = pos;
    if (text.charCodeAt(pos) === 48) {
      pos++;
    } else {
      pos++;
      while (pos < text.length && isDigit(text.charCodeAt(pos))) {
        pos++;
      }
    }
    if (pos < text.length && text.charCodeAt(pos) === 46) {
      pos++;
      if (pos < text.length && isDigit(text.charCodeAt(pos))) {
        pos++;
        while (pos < text.length && isDigit(text.charCodeAt(pos))) {
          pos++;
        }
      } else {
        scanError = 3;
        return text.substring(start, pos);
      }
    }
    let end = pos;
    if (pos < text.length && (text.charCodeAt(pos) === 69 || text.charCodeAt(pos) === 101)) {
      pos++;
      if (pos < text.length && text.charCodeAt(pos) === 43 || text.charCodeAt(pos) === 45) {
        pos++;
      }
      if (pos < text.length && isDigit(text.charCodeAt(pos))) {
        pos++;
        while (pos < text.length && isDigit(text.charCodeAt(pos))) {
          pos++;
        }
        end = pos;
      } else {
        scanError = 3;
      }
    }
    return text.substring(start, end);
  }
  function scanString() {
    let result = "", start = pos;
    while (true) {
      if (pos >= len) {
        result += text.substring(start, pos);
        scanError = 2;
        break;
      }
      const ch = text.charCodeAt(pos);
      if (ch === 34) {
        result += text.substring(start, pos);
        pos++;
        break;
      }
      if (ch === 92) {
        result += text.substring(start, pos);
        pos++;
        if (pos >= len) {
          scanError = 2;
          break;
        }
        const ch2 = text.charCodeAt(pos++);
        switch (ch2) {
          case 34:
            result += '"';
            break;
          case 92:
            result += "\\";
            break;
          case 47:
            result += "/";
            break;
          case 98:
            result += "\b";
            break;
          case 102:
            result += "\f";
            break;
          case 110:
            result += `
`;
            break;
          case 114:
            result += "\r";
            break;
          case 116:
            result += "\t";
            break;
          case 117:
            const ch3 = scanHexDigits(4, true);
            if (ch3 >= 0) {
              result += String.fromCharCode(ch3);
            } else {
              scanError = 4;
            }
            break;
          default:
            scanError = 5;
        }
        start = pos;
        continue;
      }
      if (ch >= 0 && ch <= 31) {
        if (isLineBreak(ch)) {
          result += text.substring(start, pos);
          scanError = 2;
          break;
        } else {
          scanError = 6;
        }
      }
      pos++;
    }
    return result;
  }
  function scanNext() {
    value = "";
    scanError = 0;
    tokenOffset = pos;
    lineStartOffset = lineNumber;
    prevTokenLineStartOffset = tokenLineStartOffset;
    if (pos >= len) {
      tokenOffset = len;
      return token = 17;
    }
    let code = text.charCodeAt(pos);
    if (isWhiteSpace(code)) {
      do {
        pos++;
        value += String.fromCharCode(code);
        code = text.charCodeAt(pos);
      } while (isWhiteSpace(code));
      return token = 15;
    }
    if (isLineBreak(code)) {
      pos++;
      value += String.fromCharCode(code);
      if (code === 13 && text.charCodeAt(pos) === 10) {
        pos++;
        value += `
`;
      }
      lineNumber++;
      tokenLineStartOffset = pos;
      return token = 14;
    }
    switch (code) {
      case 123:
        pos++;
        return token = 1;
      case 125:
        pos++;
        return token = 2;
      case 91:
        pos++;
        return token = 3;
      case 93:
        pos++;
        return token = 4;
      case 58:
        pos++;
        return token = 6;
      case 44:
        pos++;
        return token = 5;
      case 34:
        pos++;
        value = scanString();
        return token = 10;
      case 47:
        const start = pos - 1;
        if (text.charCodeAt(pos + 1) === 47) {
          pos += 2;
          while (pos < len) {
            if (isLineBreak(text.charCodeAt(pos))) {
              break;
            }
            pos++;
          }
          value = text.substring(start, pos);
          return token = 12;
        }
        if (text.charCodeAt(pos + 1) === 42) {
          pos += 2;
          const safeLength = len - 1;
          let commentClosed = false;
          while (pos < safeLength) {
            const ch = text.charCodeAt(pos);
            if (ch === 42 && text.charCodeAt(pos + 1) === 47) {
              pos += 2;
              commentClosed = true;
              break;
            }
            pos++;
            if (isLineBreak(ch)) {
              if (ch === 13 && text.charCodeAt(pos) === 10) {
                pos++;
              }
              lineNumber++;
              tokenLineStartOffset = pos;
            }
          }
          if (!commentClosed) {
            pos++;
            scanError = 1;
          }
          value = text.substring(start, pos);
          return token = 13;
        }
        value += String.fromCharCode(code);
        pos++;
        return token = 16;
      case 45:
        value += String.fromCharCode(code);
        pos++;
        if (pos === len || !isDigit(text.charCodeAt(pos))) {
          return token = 16;
        }
      case 48:
      case 49:
      case 50:
      case 51:
      case 52:
      case 53:
      case 54:
      case 55:
      case 56:
      case 57:
        value += scanNumber();
        return token = 11;
      default:
        while (pos < len && isUnknownContentCharacter(code)) {
          pos++;
          code = text.charCodeAt(pos);
        }
        if (tokenOffset !== pos) {
          value = text.substring(tokenOffset, pos);
          switch (value) {
            case "true":
              return token = 8;
            case "false":
              return token = 9;
            case "null":
              return token = 7;
          }
          return token = 16;
        }
        value += String.fromCharCode(code);
        pos++;
        return token = 16;
    }
  }
  function isUnknownContentCharacter(code) {
    if (isWhiteSpace(code) || isLineBreak(code)) {
      return false;
    }
    switch (code) {
      case 125:
      case 93:
      case 123:
      case 91:
      case 34:
      case 58:
      case 44:
      case 47:
        return false;
    }
    return true;
  }
  function scanNextNonTrivia() {
    let result;
    do {
      result = scanNext();
    } while (result >= 12 && result <= 15);
    return result;
  }
  return {
    setPosition,
    getPosition: () => pos,
    scan: ignoreTrivia ? scanNextNonTrivia : scanNext,
    getToken: () => token,
    getTokenValue: () => value,
    getTokenOffset: () => tokenOffset,
    getTokenLength: () => pos - tokenOffset,
    getTokenStartLine: () => lineStartOffset,
    getTokenStartCharacter: () => tokenOffset - prevTokenLineStartOffset,
    getTokenError: () => scanError
  };
}
function isWhiteSpace(ch) {
  return ch === 32 || ch === 9;
}
function isLineBreak(ch) {
  return ch === 10 || ch === 13;
}
function isDigit(ch) {
  return ch >= 48 && ch <= 57;
}
var CharacterCodes;
(function(CharacterCodes) {
  CharacterCodes[CharacterCodes["lineFeed"] = 10] = "lineFeed";
  CharacterCodes[CharacterCodes["carriageReturn"] = 13] = "carriageReturn";
  CharacterCodes[CharacterCodes["space"] = 32] = "space";
  CharacterCodes[CharacterCodes["_0"] = 48] = "_0";
  CharacterCodes[CharacterCodes["_1"] = 49] = "_1";
  CharacterCodes[CharacterCodes["_2"] = 50] = "_2";
  CharacterCodes[CharacterCodes["_3"] = 51] = "_3";
  CharacterCodes[CharacterCodes["_4"] = 52] = "_4";
  CharacterCodes[CharacterCodes["_5"] = 53] = "_5";
  CharacterCodes[CharacterCodes["_6"] = 54] = "_6";
  CharacterCodes[CharacterCodes["_7"] = 55] = "_7";
  CharacterCodes[CharacterCodes["_8"] = 56] = "_8";
  CharacterCodes[CharacterCodes["_9"] = 57] = "_9";
  CharacterCodes[CharacterCodes["a"] = 97] = "a";
  CharacterCodes[CharacterCodes["b"] = 98] = "b";
  CharacterCodes[CharacterCodes["c"] = 99] = "c";
  CharacterCodes[CharacterCodes["d"] = 100] = "d";
  CharacterCodes[CharacterCodes["e"] = 101] = "e";
  CharacterCodes[CharacterCodes["f"] = 102] = "f";
  CharacterCodes[CharacterCodes["g"] = 103] = "g";
  CharacterCodes[CharacterCodes["h"] = 104] = "h";
  CharacterCodes[CharacterCodes["i"] = 105] = "i";
  CharacterCodes[CharacterCodes["j"] = 106] = "j";
  CharacterCodes[CharacterCodes["k"] = 107] = "k";
  CharacterCodes[CharacterCodes["l"] = 108] = "l";
  CharacterCodes[CharacterCodes["m"] = 109] = "m";
  CharacterCodes[CharacterCodes["n"] = 110] = "n";
  CharacterCodes[CharacterCodes["o"] = 111] = "o";
  CharacterCodes[CharacterCodes["p"] = 112] = "p";
  CharacterCodes[CharacterCodes["q"] = 113] = "q";
  CharacterCodes[CharacterCodes["r"] = 114] = "r";
  CharacterCodes[CharacterCodes["s"] = 115] = "s";
  CharacterCodes[CharacterCodes["t"] = 116] = "t";
  CharacterCodes[CharacterCodes["u"] = 117] = "u";
  CharacterCodes[CharacterCodes["v"] = 118] = "v";
  CharacterCodes[CharacterCodes["w"] = 119] = "w";
  CharacterCodes[CharacterCodes["x"] = 120] = "x";
  CharacterCodes[CharacterCodes["y"] = 121] = "y";
  CharacterCodes[CharacterCodes["z"] = 122] = "z";
  CharacterCodes[CharacterCodes["A"] = 65] = "A";
  CharacterCodes[CharacterCodes["B"] = 66] = "B";
  CharacterCodes[CharacterCodes["C"] = 67] = "C";
  CharacterCodes[CharacterCodes["D"] = 68] = "D";
  CharacterCodes[CharacterCodes["E"] = 69] = "E";
  CharacterCodes[CharacterCodes["F"] = 70] = "F";
  CharacterCodes[CharacterCodes["G"] = 71] = "G";
  CharacterCodes[CharacterCodes["H"] = 72] = "H";
  CharacterCodes[CharacterCodes["I"] = 73] = "I";
  CharacterCodes[CharacterCodes["J"] = 74] = "J";
  CharacterCodes[CharacterCodes["K"] = 75] = "K";
  CharacterCodes[CharacterCodes["L"] = 76] = "L";
  CharacterCodes[CharacterCodes["M"] = 77] = "M";
  CharacterCodes[CharacterCodes["N"] = 78] = "N";
  CharacterCodes[CharacterCodes["O"] = 79] = "O";
  CharacterCodes[CharacterCodes["P"] = 80] = "P";
  CharacterCodes[CharacterCodes["Q"] = 81] = "Q";
  CharacterCodes[CharacterCodes["R"] = 82] = "R";
  CharacterCodes[CharacterCodes["S"] = 83] = "S";
  CharacterCodes[CharacterCodes["T"] = 84] = "T";
  CharacterCodes[CharacterCodes["U"] = 85] = "U";
  CharacterCodes[CharacterCodes["V"] = 86] = "V";
  CharacterCodes[CharacterCodes["W"] = 87] = "W";
  CharacterCodes[CharacterCodes["X"] = 88] = "X";
  CharacterCodes[CharacterCodes["Y"] = 89] = "Y";
  CharacterCodes[CharacterCodes["Z"] = 90] = "Z";
  CharacterCodes[CharacterCodes["asterisk"] = 42] = "asterisk";
  CharacterCodes[CharacterCodes["backslash"] = 92] = "backslash";
  CharacterCodes[CharacterCodes["closeBrace"] = 125] = "closeBrace";
  CharacterCodes[CharacterCodes["closeBracket"] = 93] = "closeBracket";
  CharacterCodes[CharacterCodes["colon"] = 58] = "colon";
  CharacterCodes[CharacterCodes["comma"] = 44] = "comma";
  CharacterCodes[CharacterCodes["dot"] = 46] = "dot";
  CharacterCodes[CharacterCodes["doubleQuote"] = 34] = "doubleQuote";
  CharacterCodes[CharacterCodes["minus"] = 45] = "minus";
  CharacterCodes[CharacterCodes["openBrace"] = 123] = "openBrace";
  CharacterCodes[CharacterCodes["openBracket"] = 91] = "openBracket";
  CharacterCodes[CharacterCodes["plus"] = 43] = "plus";
  CharacterCodes[CharacterCodes["slash"] = 47] = "slash";
  CharacterCodes[CharacterCodes["formFeed"] = 12] = "formFeed";
  CharacterCodes[CharacterCodes["tab"] = 9] = "tab";
})(CharacterCodes || (CharacterCodes = {}));

// node_modules/jsonc-parser/lib/esm/impl/string-intern.js
var cachedSpaces = new Array(20).fill(0).map((_, index) => {
  return " ".repeat(index);
});
var maxCachedValues = 200;
var cachedBreakLinesWithSpaces = {
  " ": {
    "\n": new Array(maxCachedValues).fill(0).map((_, index) => {
      return `
` + " ".repeat(index);
    }),
    "\r": new Array(maxCachedValues).fill(0).map((_, index) => {
      return "\r" + " ".repeat(index);
    }),
    "\r\n": new Array(maxCachedValues).fill(0).map((_, index) => {
      return `\r
` + " ".repeat(index);
    })
  },
  "\t": {
    "\n": new Array(maxCachedValues).fill(0).map((_, index) => {
      return `
` + "\t".repeat(index);
    }),
    "\r": new Array(maxCachedValues).fill(0).map((_, index) => {
      return "\r" + "\t".repeat(index);
    }),
    "\r\n": new Array(maxCachedValues).fill(0).map((_, index) => {
      return `\r
` + "\t".repeat(index);
    })
  }
};
var supportedEols = [`
`, "\r", `\r
`];

// node_modules/jsonc-parser/lib/esm/impl/format.js
function format(documentText, range, options) {
  let initialIndentLevel;
  let formatText;
  let formatTextStart;
  let rangeStart;
  let rangeEnd;
  if (range) {
    rangeStart = range.offset;
    rangeEnd = rangeStart + range.length;
    formatTextStart = rangeStart;
    while (formatTextStart > 0 && !isEOL(documentText, formatTextStart - 1)) {
      formatTextStart--;
    }
    let endOffset = rangeEnd;
    while (endOffset < documentText.length && !isEOL(documentText, endOffset)) {
      endOffset++;
    }
    formatText = documentText.substring(formatTextStart, endOffset);
    initialIndentLevel = computeIndentLevel(formatText, options);
  } else {
    formatText = documentText;
    initialIndentLevel = 0;
    formatTextStart = 0;
    rangeStart = 0;
    rangeEnd = documentText.length;
  }
  const eol = getEOL(options, documentText);
  const eolFastPathSupported = supportedEols.includes(eol);
  let numberLineBreaks = 0;
  let indentLevel = 0;
  let indentValue;
  if (options.insertSpaces) {
    indentValue = cachedSpaces[options.tabSize || 4] ?? repeat(cachedSpaces[1], options.tabSize || 4);
  } else {
    indentValue = "\t";
  }
  const indentType = indentValue === "\t" ? "\t" : " ";
  let scanner = createScanner(formatText, false);
  let hasError = false;
  function newLinesAndIndent() {
    if (numberLineBreaks > 1) {
      return repeat(eol, numberLineBreaks) + repeat(indentValue, initialIndentLevel + indentLevel);
    }
    const amountOfSpaces = indentValue.length * (initialIndentLevel + indentLevel);
    if (!eolFastPathSupported || amountOfSpaces > cachedBreakLinesWithSpaces[indentType][eol].length) {
      return eol + repeat(indentValue, initialIndentLevel + indentLevel);
    }
    if (amountOfSpaces <= 0) {
      return eol;
    }
    return cachedBreakLinesWithSpaces[indentType][eol][amountOfSpaces];
  }
  function scanNext() {
    let token = scanner.scan();
    numberLineBreaks = 0;
    while (token === 15 || token === 14) {
      if (token === 14 && options.keepLines) {
        numberLineBreaks += 1;
      } else if (token === 14) {
        numberLineBreaks = 1;
      }
      token = scanner.scan();
    }
    hasError = token === 16 || scanner.getTokenError() !== 0;
    return token;
  }
  const editOperations = [];
  function addEdit(text, startOffset, endOffset) {
    if (!hasError && (!range || startOffset < rangeEnd && endOffset > rangeStart) && documentText.substring(startOffset, endOffset) !== text) {
      editOperations.push({ offset: startOffset, length: endOffset - startOffset, content: text });
    }
  }
  let firstToken = scanNext();
  if (options.keepLines && numberLineBreaks > 0) {
    addEdit(repeat(eol, numberLineBreaks), 0, 0);
  }
  if (firstToken !== 17) {
    let firstTokenStart = scanner.getTokenOffset() + formatTextStart;
    let initialIndent = indentValue.length * initialIndentLevel < 20 && options.insertSpaces ? cachedSpaces[indentValue.length * initialIndentLevel] : repeat(indentValue, initialIndentLevel);
    addEdit(initialIndent, formatTextStart, firstTokenStart);
  }
  while (firstToken !== 17) {
    let firstTokenEnd = scanner.getTokenOffset() + scanner.getTokenLength() + formatTextStart;
    let secondToken = scanNext();
    let replaceContent = "";
    let needsLineBreak = false;
    while (numberLineBreaks === 0 && (secondToken === 12 || secondToken === 13)) {
      let commentTokenStart = scanner.getTokenOffset() + formatTextStart;
      addEdit(cachedSpaces[1], firstTokenEnd, commentTokenStart);
      firstTokenEnd = scanner.getTokenOffset() + scanner.getTokenLength() + formatTextStart;
      needsLineBreak = secondToken === 12;
      replaceContent = needsLineBreak ? newLinesAndIndent() : "";
      secondToken = scanNext();
    }
    if (secondToken === 2) {
      if (firstToken !== 1) {
        indentLevel--;
      }
      if (options.keepLines && numberLineBreaks > 0 || !options.keepLines && firstToken !== 1) {
        replaceContent = newLinesAndIndent();
      } else if (options.keepLines) {
        replaceContent = cachedSpaces[1];
      }
    } else if (secondToken === 4) {
      if (firstToken !== 3) {
        indentLevel--;
      }
      if (options.keepLines && numberLineBreaks > 0 || !options.keepLines && firstToken !== 3) {
        replaceContent = newLinesAndIndent();
      } else if (options.keepLines) {
        replaceContent = cachedSpaces[1];
      }
    } else {
      switch (firstToken) {
        case 3:
        case 1:
          indentLevel++;
          if (options.keepLines && numberLineBreaks > 0 || !options.keepLines) {
            replaceContent = newLinesAndIndent();
          } else {
            replaceContent = cachedSpaces[1];
          }
          break;
        case 5:
          if (options.keepLines && numberLineBreaks > 0 || !options.keepLines) {
            replaceContent = newLinesAndIndent();
          } else {
            replaceContent = cachedSpaces[1];
          }
          break;
        case 12:
          replaceContent = newLinesAndIndent();
          break;
        case 13:
          if (numberLineBreaks > 0) {
            replaceContent = newLinesAndIndent();
          } else if (!needsLineBreak) {
            replaceContent = cachedSpaces[1];
          }
          break;
        case 6:
          if (options.keepLines && numberLineBreaks > 0) {
            replaceContent = newLinesAndIndent();
          } else if (!needsLineBreak) {
            replaceContent = cachedSpaces[1];
          }
          break;
        case 10:
          if (options.keepLines && numberLineBreaks > 0) {
            replaceContent = newLinesAndIndent();
          } else if (secondToken === 6 && !needsLineBreak) {
            replaceContent = "";
          }
          break;
        case 7:
        case 8:
        case 9:
        case 11:
        case 2:
        case 4:
          if (options.keepLines && numberLineBreaks > 0) {
            replaceContent = newLinesAndIndent();
          } else {
            if ((secondToken === 12 || secondToken === 13) && !needsLineBreak) {
              replaceContent = cachedSpaces[1];
            } else if (secondToken !== 5 && secondToken !== 17) {
              hasError = true;
            }
          }
          break;
        case 16:
          hasError = true;
          break;
      }
      if (numberLineBreaks > 0 && (secondToken === 12 || secondToken === 13)) {
        replaceContent = newLinesAndIndent();
      }
    }
    if (secondToken === 17) {
      if (options.keepLines && numberLineBreaks > 0) {
        replaceContent = newLinesAndIndent();
      } else {
        replaceContent = options.insertFinalNewline ? eol : "";
      }
    }
    const secondTokenStart = scanner.getTokenOffset() + formatTextStart;
    addEdit(replaceContent, firstTokenEnd, secondTokenStart);
    firstToken = secondToken;
  }
  return editOperations;
}
function repeat(s, count) {
  let result = "";
  for (let i = 0;i < count; i++) {
    result += s;
  }
  return result;
}
function computeIndentLevel(content, options) {
  let i = 0;
  let nChars = 0;
  const tabSize = options.tabSize || 4;
  while (i < content.length) {
    let ch = content.charAt(i);
    if (ch === cachedSpaces[1]) {
      nChars++;
    } else if (ch === "\t") {
      nChars += tabSize;
    } else {
      break;
    }
    i++;
  }
  return Math.floor(nChars / tabSize);
}
function getEOL(options, text) {
  for (let i = 0;i < text.length; i++) {
    const ch = text.charAt(i);
    if (ch === "\r") {
      if (i + 1 < text.length && text.charAt(i + 1) === `
`) {
        return `\r
`;
      }
      return "\r";
    } else if (ch === `
`) {
      return `
`;
    }
  }
  return options && options.eol || `
`;
}
function isEOL(text, offset) {
  return `\r
`.indexOf(text.charAt(offset)) !== -1;
}

// node_modules/jsonc-parser/lib/esm/impl/parser.js
var ParseOptions;
(function(ParseOptions) {
  ParseOptions.DEFAULT = {
    allowTrailingComma: false
  };
})(ParseOptions || (ParseOptions = {}));
function parse(text, errors = [], options = ParseOptions.DEFAULT) {
  let currentProperty = null;
  let currentParent = [];
  const previousParents = [];
  function onValue(value) {
    if (Array.isArray(currentParent)) {
      currentParent.push(value);
    } else if (currentProperty !== null) {
      currentParent[currentProperty] = value;
    }
  }
  const visitor = {
    onObjectBegin: () => {
      const object = {};
      onValue(object);
      previousParents.push(currentParent);
      currentParent = object;
      currentProperty = null;
    },
    onObjectProperty: (name) => {
      currentProperty = name;
    },
    onObjectEnd: () => {
      currentParent = previousParents.pop();
    },
    onArrayBegin: () => {
      const array = [];
      onValue(array);
      previousParents.push(currentParent);
      currentParent = array;
      currentProperty = null;
    },
    onArrayEnd: () => {
      currentParent = previousParents.pop();
    },
    onLiteralValue: onValue,
    onError: (error, offset, length) => {
      errors.push({ error, offset, length });
    }
  };
  visit(text, visitor, options);
  return currentParent[0];
}
function parseTree(text, errors = [], options = ParseOptions.DEFAULT) {
  let currentParent = { type: "array", offset: -1, length: -1, children: [], parent: undefined };
  function ensurePropertyComplete(endOffset) {
    if (currentParent.type === "property") {
      currentParent.length = endOffset - currentParent.offset;
      currentParent = currentParent.parent;
    }
  }
  function onValue(valueNode) {
    currentParent.children.push(valueNode);
    return valueNode;
  }
  const visitor = {
    onObjectBegin: (offset) => {
      currentParent = onValue({ type: "object", offset, length: -1, parent: currentParent, children: [] });
    },
    onObjectProperty: (name, offset, length) => {
      currentParent = onValue({ type: "property", offset, length: -1, parent: currentParent, children: [] });
      currentParent.children.push({ type: "string", value: name, offset, length, parent: currentParent });
    },
    onObjectEnd: (offset, length) => {
      ensurePropertyComplete(offset + length);
      currentParent.length = offset + length - currentParent.offset;
      currentParent = currentParent.parent;
      ensurePropertyComplete(offset + length);
    },
    onArrayBegin: (offset, length) => {
      currentParent = onValue({ type: "array", offset, length: -1, parent: currentParent, children: [] });
    },
    onArrayEnd: (offset, length) => {
      currentParent.length = offset + length - currentParent.offset;
      currentParent = currentParent.parent;
      ensurePropertyComplete(offset + length);
    },
    onLiteralValue: (value, offset, length) => {
      onValue({ type: getNodeType(value), offset, length, parent: currentParent, value });
      ensurePropertyComplete(offset + length);
    },
    onSeparator: (sep, offset, length) => {
      if (currentParent.type === "property") {
        if (sep === ":") {
          currentParent.colonOffset = offset;
        } else if (sep === ",") {
          ensurePropertyComplete(offset);
        }
      }
    },
    onError: (error, offset, length) => {
      errors.push({ error, offset, length });
    }
  };
  visit(text, visitor, options);
  const result = currentParent.children[0];
  if (result) {
    delete result.parent;
  }
  return result;
}
function findNodeAtLocation(root, path) {
  if (!root) {
    return;
  }
  let node = root;
  for (let segment of path) {
    if (typeof segment === "string") {
      if (node.type !== "object" || !Array.isArray(node.children)) {
        return;
      }
      let found = false;
      for (const propertyNode of node.children) {
        if (Array.isArray(propertyNode.children) && propertyNode.children[0].value === segment && propertyNode.children.length === 2) {
          node = propertyNode.children[1];
          found = true;
          break;
        }
      }
      if (!found) {
        return;
      }
    } else {
      const index = segment;
      if (node.type !== "array" || index < 0 || !Array.isArray(node.children) || index >= node.children.length) {
        return;
      }
      node = node.children[index];
    }
  }
  return node;
}
function getNodeValue(node) {
  switch (node.type) {
    case "array":
      return node.children.map(getNodeValue);
    case "object":
      const obj = Object.create(null);
      for (let prop of node.children) {
        const valueNode = prop.children[1];
        if (valueNode) {
          obj[prop.children[0].value] = getNodeValue(valueNode);
        }
      }
      return obj;
    case "null":
    case "string":
    case "number":
    case "boolean":
      return node.value;
    default:
      return;
  }
}
function visit(text, visitor, options = ParseOptions.DEFAULT) {
  const _scanner = createScanner(text, false);
  const _jsonPath = [];
  let suppressedCallbacks = 0;
  function toNoArgVisit(visitFunction) {
    return visitFunction ? () => suppressedCallbacks === 0 && visitFunction(_scanner.getTokenOffset(), _scanner.getTokenLength(), _scanner.getTokenStartLine(), _scanner.getTokenStartCharacter()) : () => true;
  }
  function toOneArgVisit(visitFunction) {
    return visitFunction ? (arg) => suppressedCallbacks === 0 && visitFunction(arg, _scanner.getTokenOffset(), _scanner.getTokenLength(), _scanner.getTokenStartLine(), _scanner.getTokenStartCharacter()) : () => true;
  }
  function toOneArgVisitWithPath(visitFunction) {
    return visitFunction ? (arg) => suppressedCallbacks === 0 && visitFunction(arg, _scanner.getTokenOffset(), _scanner.getTokenLength(), _scanner.getTokenStartLine(), _scanner.getTokenStartCharacter(), () => _jsonPath.slice()) : () => true;
  }
  function toBeginVisit(visitFunction) {
    return visitFunction ? () => {
      if (suppressedCallbacks > 0) {
        suppressedCallbacks++;
      } else {
        let cbReturn = visitFunction(_scanner.getTokenOffset(), _scanner.getTokenLength(), _scanner.getTokenStartLine(), _scanner.getTokenStartCharacter(), () => _jsonPath.slice());
        if (cbReturn === false) {
          suppressedCallbacks = 1;
        }
      }
    } : () => true;
  }
  function toEndVisit(visitFunction) {
    return visitFunction ? () => {
      if (suppressedCallbacks > 0) {
        suppressedCallbacks--;
      }
      if (suppressedCallbacks === 0) {
        visitFunction(_scanner.getTokenOffset(), _scanner.getTokenLength(), _scanner.getTokenStartLine(), _scanner.getTokenStartCharacter());
      }
    } : () => true;
  }
  const onObjectBegin = toBeginVisit(visitor.onObjectBegin), onObjectProperty = toOneArgVisitWithPath(visitor.onObjectProperty), onObjectEnd = toEndVisit(visitor.onObjectEnd), onArrayBegin = toBeginVisit(visitor.onArrayBegin), onArrayEnd = toEndVisit(visitor.onArrayEnd), onLiteralValue = toOneArgVisitWithPath(visitor.onLiteralValue), onSeparator = toOneArgVisit(visitor.onSeparator), onComment = toNoArgVisit(visitor.onComment), onError = toOneArgVisit(visitor.onError);
  const disallowComments = options && options.disallowComments;
  const allowTrailingComma = options && options.allowTrailingComma;
  function scanNext() {
    while (true) {
      const token = _scanner.scan();
      switch (_scanner.getTokenError()) {
        case 4:
          handleError(14);
          break;
        case 5:
          handleError(15);
          break;
        case 3:
          handleError(13);
          break;
        case 1:
          if (!disallowComments) {
            handleError(11);
          }
          break;
        case 2:
          handleError(12);
          break;
        case 6:
          handleError(16);
          break;
      }
      switch (token) {
        case 12:
        case 13:
          if (disallowComments) {
            handleError(10);
          } else {
            onComment();
          }
          break;
        case 16:
          handleError(1);
          break;
        case 15:
        case 14:
          break;
        default:
          return token;
      }
    }
  }
  function handleError(error, skipUntilAfter = [], skipUntil = []) {
    onError(error);
    if (skipUntilAfter.length + skipUntil.length > 0) {
      let token = _scanner.getToken();
      while (token !== 17) {
        if (skipUntilAfter.indexOf(token) !== -1) {
          scanNext();
          break;
        } else if (skipUntil.indexOf(token) !== -1) {
          break;
        }
        token = scanNext();
      }
    }
  }
  function parseString(isValue) {
    const value = _scanner.getTokenValue();
    if (isValue) {
      onLiteralValue(value);
    } else {
      onObjectProperty(value);
      _jsonPath.push(value);
    }
    scanNext();
    return true;
  }
  function parseLiteral() {
    switch (_scanner.getToken()) {
      case 11:
        const tokenValue = _scanner.getTokenValue();
        let value = Number(tokenValue);
        if (isNaN(value)) {
          handleError(2);
          value = 0;
        }
        onLiteralValue(value);
        break;
      case 7:
        onLiteralValue(null);
        break;
      case 8:
        onLiteralValue(true);
        break;
      case 9:
        onLiteralValue(false);
        break;
      default:
        return false;
    }
    scanNext();
    return true;
  }
  function parseProperty() {
    if (_scanner.getToken() !== 10) {
      handleError(3, [], [2, 5]);
      return false;
    }
    parseString(false);
    if (_scanner.getToken() === 6) {
      onSeparator(":");
      scanNext();
      if (!parseValue()) {
        handleError(4, [], [2, 5]);
      }
    } else {
      handleError(5, [], [2, 5]);
    }
    _jsonPath.pop();
    return true;
  }
  function parseObject() {
    onObjectBegin();
    scanNext();
    let needsComma = false;
    while (_scanner.getToken() !== 2 && _scanner.getToken() !== 17) {
      if (_scanner.getToken() === 5) {
        if (!needsComma) {
          handleError(4, [], []);
        }
        onSeparator(",");
        scanNext();
        if (_scanner.getToken() === 2 && allowTrailingComma) {
          break;
        }
      } else if (needsComma) {
        handleError(6, [], []);
      }
      if (!parseProperty()) {
        handleError(4, [], [2, 5]);
      }
      needsComma = true;
    }
    onObjectEnd();
    if (_scanner.getToken() !== 2) {
      handleError(7, [2], []);
    } else {
      scanNext();
    }
    return true;
  }
  function parseArray() {
    onArrayBegin();
    scanNext();
    let isFirstElement = true;
    let needsComma = false;
    while (_scanner.getToken() !== 4 && _scanner.getToken() !== 17) {
      if (_scanner.getToken() === 5) {
        if (!needsComma) {
          handleError(4, [], []);
        }
        onSeparator(",");
        scanNext();
        if (_scanner.getToken() === 4 && allowTrailingComma) {
          break;
        }
      } else if (needsComma) {
        handleError(6, [], []);
      }
      if (isFirstElement) {
        _jsonPath.push(0);
        isFirstElement = false;
      } else {
        _jsonPath[_jsonPath.length - 1]++;
      }
      if (!parseValue()) {
        handleError(4, [], [4, 5]);
      }
      needsComma = true;
    }
    onArrayEnd();
    if (!isFirstElement) {
      _jsonPath.pop();
    }
    if (_scanner.getToken() !== 4) {
      handleError(8, [4], []);
    } else {
      scanNext();
    }
    return true;
  }
  function parseValue() {
    switch (_scanner.getToken()) {
      case 3:
        return parseArray();
      case 1:
        return parseObject();
      case 10:
        return parseString(true);
      default:
        return parseLiteral();
    }
  }
  scanNext();
  if (_scanner.getToken() === 17) {
    if (options.allowEmptyContent) {
      return true;
    }
    handleError(4, [], []);
    return false;
  }
  if (!parseValue()) {
    handleError(4, [], []);
    return false;
  }
  if (_scanner.getToken() !== 17) {
    handleError(9, [], []);
  }
  return true;
}
function getNodeType(value) {
  switch (typeof value) {
    case "boolean":
      return "boolean";
    case "number":
      return "number";
    case "string":
      return "string";
    case "object": {
      if (!value) {
        return "null";
      } else if (Array.isArray(value)) {
        return "array";
      }
      return "object";
    }
    default:
      return "null";
  }
}

// node_modules/jsonc-parser/lib/esm/impl/edit.js
function setProperty(text, originalPath, value, options) {
  const path = originalPath.slice();
  const errors = [];
  const root = parseTree(text, errors);
  let parent = undefined;
  let lastSegment = undefined;
  while (path.length > 0) {
    lastSegment = path.pop();
    parent = findNodeAtLocation(root, path);
    if (parent === undefined && value !== undefined) {
      if (typeof lastSegment === "string") {
        value = { [lastSegment]: value };
      } else {
        value = [value];
      }
    } else {
      break;
    }
  }
  if (!parent) {
    if (value === undefined) {
      throw new Error("Can not delete in empty document");
    }
    return withFormatting(text, { offset: root ? root.offset : 0, length: root ? root.length : 0, content: JSON.stringify(value) }, options);
  } else if (parent.type === "object" && typeof lastSegment === "string" && Array.isArray(parent.children)) {
    const existing = findNodeAtLocation(parent, [lastSegment]);
    if (existing !== undefined) {
      if (value === undefined) {
        if (!existing.parent) {
          throw new Error("Malformed AST");
        }
        const propertyIndex = parent.children.indexOf(existing.parent);
        let removeBegin;
        let removeEnd = existing.parent.offset + existing.parent.length;
        if (propertyIndex > 0) {
          let previous = parent.children[propertyIndex - 1];
          removeBegin = previous.offset + previous.length;
        } else {
          removeBegin = parent.offset + 1;
          if (parent.children.length > 1) {
            let next = parent.children[1];
            removeEnd = next.offset;
          }
        }
        return withFormatting(text, { offset: removeBegin, length: removeEnd - removeBegin, content: "" }, options);
      } else {
        return withFormatting(text, { offset: existing.offset, length: existing.length, content: JSON.stringify(value) }, options);
      }
    } else {
      if (value === undefined) {
        return [];
      }
      const newProperty = `${JSON.stringify(lastSegment)}: ${JSON.stringify(value)}`;
      const index = options.getInsertionIndex ? options.getInsertionIndex(parent.children.map((p) => p.children[0].value)) : parent.children.length;
      let edit;
      if (index > 0) {
        let previous = parent.children[index - 1];
        edit = { offset: previous.offset + previous.length, length: 0, content: "," + newProperty };
      } else if (parent.children.length === 0) {
        edit = { offset: parent.offset + 1, length: 0, content: newProperty };
      } else {
        edit = { offset: parent.offset + 1, length: 0, content: newProperty + "," };
      }
      return withFormatting(text, edit, options);
    }
  } else if (parent.type === "array" && typeof lastSegment === "number" && Array.isArray(parent.children)) {
    const insertIndex = lastSegment;
    if (insertIndex === -1) {
      const newProperty = `${JSON.stringify(value)}`;
      let edit;
      if (parent.children.length === 0) {
        edit = { offset: parent.offset + 1, length: 0, content: newProperty };
      } else {
        const previous = parent.children[parent.children.length - 1];
        edit = { offset: previous.offset + previous.length, length: 0, content: "," + newProperty };
      }
      return withFormatting(text, edit, options);
    } else if (value === undefined && parent.children.length >= 0) {
      const removalIndex = lastSegment;
      const toRemove = parent.children[removalIndex];
      let edit;
      if (parent.children.length === 1) {
        edit = { offset: parent.offset + 1, length: parent.length - 2, content: "" };
      } else if (parent.children.length - 1 === removalIndex) {
        let previous = parent.children[removalIndex - 1];
        let offset = previous.offset + previous.length;
        let parentEndOffset = parent.offset + parent.length;
        edit = { offset, length: parentEndOffset - 2 - offset, content: "" };
      } else {
        edit = { offset: toRemove.offset, length: parent.children[removalIndex + 1].offset - toRemove.offset, content: "" };
      }
      return withFormatting(text, edit, options);
    } else if (value !== undefined) {
      let edit;
      const newProperty = `${JSON.stringify(value)}`;
      if (!options.isArrayInsertion && parent.children.length > lastSegment) {
        const toModify = parent.children[lastSegment];
        edit = { offset: toModify.offset, length: toModify.length, content: newProperty };
      } else if (parent.children.length === 0 || lastSegment === 0) {
        edit = { offset: parent.offset + 1, length: 0, content: parent.children.length === 0 ? newProperty : newProperty + "," };
      } else {
        const index = lastSegment > parent.children.length ? parent.children.length : lastSegment;
        const previous = parent.children[index - 1];
        edit = { offset: previous.offset + previous.length, length: 0, content: "," + newProperty };
      }
      return withFormatting(text, edit, options);
    } else {
      throw new Error(`Can not ${value === undefined ? "remove" : options.isArrayInsertion ? "insert" : "modify"} Array index ${insertIndex} as length is not sufficient`);
    }
  } else {
    throw new Error(`Can not add ${typeof lastSegment !== "number" ? "index" : "property"} to parent of type ${parent.type}`);
  }
}
function withFormatting(text, edit, options) {
  if (!options.formattingOptions) {
    return [edit];
  }
  let newText = applyEdit(text, edit);
  let begin = edit.offset;
  let end = edit.offset + edit.content.length;
  if (edit.length === 0 || edit.content.length === 0) {
    while (begin > 0 && !isEOL(newText, begin - 1)) {
      begin--;
    }
    while (end < newText.length && !isEOL(newText, end)) {
      end++;
    }
  }
  const edits = format(newText, { offset: begin, length: end - begin }, { ...options.formattingOptions, keepLines: false });
  for (let i = edits.length - 1;i >= 0; i--) {
    const edit = edits[i];
    newText = applyEdit(newText, edit);
    begin = Math.min(begin, edit.offset);
    end = Math.max(end, edit.offset + edit.length);
    end += edit.content.length - edit.length;
  }
  const editLength = text.length - (newText.length - end) - begin;
  return [{ offset: begin, length: editLength, content: newText.substring(begin, end) }];
}
function applyEdit(text, edit) {
  return text.substring(0, edit.offset) + edit.content + text.substring(edit.offset + edit.length);
}

// node_modules/jsonc-parser/lib/esm/main.js
var ScanError;
(function(ScanError) {
  ScanError[ScanError["None"] = 0] = "None";
  ScanError[ScanError["UnexpectedEndOfComment"] = 1] = "UnexpectedEndOfComment";
  ScanError[ScanError["UnexpectedEndOfString"] = 2] = "UnexpectedEndOfString";
  ScanError[ScanError["UnexpectedEndOfNumber"] = 3] = "UnexpectedEndOfNumber";
  ScanError[ScanError["InvalidUnicode"] = 4] = "InvalidUnicode";
  ScanError[ScanError["InvalidEscapeCharacter"] = 5] = "InvalidEscapeCharacter";
  ScanError[ScanError["InvalidCharacter"] = 6] = "InvalidCharacter";
})(ScanError || (ScanError = {}));
var SyntaxKind;
(function(SyntaxKind) {
  SyntaxKind[SyntaxKind["OpenBraceToken"] = 1] = "OpenBraceToken";
  SyntaxKind[SyntaxKind["CloseBraceToken"] = 2] = "CloseBraceToken";
  SyntaxKind[SyntaxKind["OpenBracketToken"] = 3] = "OpenBracketToken";
  SyntaxKind[SyntaxKind["CloseBracketToken"] = 4] = "CloseBracketToken";
  SyntaxKind[SyntaxKind["CommaToken"] = 5] = "CommaToken";
  SyntaxKind[SyntaxKind["ColonToken"] = 6] = "ColonToken";
  SyntaxKind[SyntaxKind["NullKeyword"] = 7] = "NullKeyword";
  SyntaxKind[SyntaxKind["TrueKeyword"] = 8] = "TrueKeyword";
  SyntaxKind[SyntaxKind["FalseKeyword"] = 9] = "FalseKeyword";
  SyntaxKind[SyntaxKind["StringLiteral"] = 10] = "StringLiteral";
  SyntaxKind[SyntaxKind["NumericLiteral"] = 11] = "NumericLiteral";
  SyntaxKind[SyntaxKind["LineCommentTrivia"] = 12] = "LineCommentTrivia";
  SyntaxKind[SyntaxKind["BlockCommentTrivia"] = 13] = "BlockCommentTrivia";
  SyntaxKind[SyntaxKind["LineBreakTrivia"] = 14] = "LineBreakTrivia";
  SyntaxKind[SyntaxKind["Trivia"] = 15] = "Trivia";
  SyntaxKind[SyntaxKind["Unknown"] = 16] = "Unknown";
  SyntaxKind[SyntaxKind["EOF"] = 17] = "EOF";
})(SyntaxKind || (SyntaxKind = {}));
var parse2 = parse;
var parseTree2 = parseTree;
var findNodeAtLocation2 = findNodeAtLocation;
var getNodeValue2 = getNodeValue;
var ParseErrorCode;
(function(ParseErrorCode) {
  ParseErrorCode[ParseErrorCode["InvalidSymbol"] = 1] = "InvalidSymbol";
  ParseErrorCode[ParseErrorCode["InvalidNumberFormat"] = 2] = "InvalidNumberFormat";
  ParseErrorCode[ParseErrorCode["PropertyNameExpected"] = 3] = "PropertyNameExpected";
  ParseErrorCode[ParseErrorCode["ValueExpected"] = 4] = "ValueExpected";
  ParseErrorCode[ParseErrorCode["ColonExpected"] = 5] = "ColonExpected";
  ParseErrorCode[ParseErrorCode["CommaExpected"] = 6] = "CommaExpected";
  ParseErrorCode[ParseErrorCode["CloseBraceExpected"] = 7] = "CloseBraceExpected";
  ParseErrorCode[ParseErrorCode["CloseBracketExpected"] = 8] = "CloseBracketExpected";
  ParseErrorCode[ParseErrorCode["EndOfFileExpected"] = 9] = "EndOfFileExpected";
  ParseErrorCode[ParseErrorCode["InvalidCommentToken"] = 10] = "InvalidCommentToken";
  ParseErrorCode[ParseErrorCode["UnexpectedEndOfComment"] = 11] = "UnexpectedEndOfComment";
  ParseErrorCode[ParseErrorCode["UnexpectedEndOfString"] = 12] = "UnexpectedEndOfString";
  ParseErrorCode[ParseErrorCode["UnexpectedEndOfNumber"] = 13] = "UnexpectedEndOfNumber";
  ParseErrorCode[ParseErrorCode["InvalidUnicode"] = 14] = "InvalidUnicode";
  ParseErrorCode[ParseErrorCode["InvalidEscapeCharacter"] = 15] = "InvalidEscapeCharacter";
  ParseErrorCode[ParseErrorCode["InvalidCharacter"] = 16] = "InvalidCharacter";
})(ParseErrorCode || (ParseErrorCode = {}));
function printParseErrorCode(code) {
  switch (code) {
    case 1:
      return "InvalidSymbol";
    case 2:
      return "InvalidNumberFormat";
    case 3:
      return "PropertyNameExpected";
    case 4:
      return "ValueExpected";
    case 5:
      return "ColonExpected";
    case 6:
      return "CommaExpected";
    case 7:
      return "CloseBraceExpected";
    case 8:
      return "CloseBracketExpected";
    case 9:
      return "EndOfFileExpected";
    case 10:
      return "InvalidCommentToken";
    case 11:
      return "UnexpectedEndOfComment";
    case 12:
      return "UnexpectedEndOfString";
    case 13:
      return "UnexpectedEndOfNumber";
    case 14:
      return "InvalidUnicode";
    case 15:
      return "InvalidEscapeCharacter";
    case 16:
      return "InvalidCharacter";
  }
  return "<unknown ParseErrorCode>";
}
function modify(text, path, value, options) {
  return setProperty(text, path, value, options);
}
function applyEdits(text, edits) {
  let sortedEdits = edits.slice(0).sort((a, b) => {
    const diff = a.offset - b.offset;
    if (diff === 0) {
      return a.length - b.length;
    }
    return diff;
  });
  let lastModifiedOffset = text.length;
  for (let i = sortedEdits.length - 1;i >= 0; i--) {
    let e = sortedEdits[i];
    if (e.offset + e.length <= lastModifiedOffset) {
      text = applyEdit(text, e);
    } else {
      throw new Error("Overlapping edit");
    }
    lastModifiedOffset = e.offset;
  }
  return text;
}

// src/shared/config-document.ts
var JSONC_PARSE_OPTIONS = {
  allowTrailingComma: false,
  disallowComments: false,
  allowEmptyContent: false
};
var isRecord2 = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
var splitLeadingBom = (text) => text.startsWith("\uFEFF") ? { body: text.slice(1), bom: true } : { body: text, bom: false };
var offsetToLineColumn = (body, offset) => {
  const limit = Math.max(0, Math.min(offset, body.length));
  let line = 1;
  let column = 1;
  for (let i = 0;i < limit; i += 1) {
    const ch = body.charCodeAt(i);
    if (ch === 13) {
      if (i + 1 < limit && body.charCodeAt(i + 1) === 10)
        i += 1;
      line += 1;
      column = 1;
    } else if (ch === 10) {
      line += 1;
      column = 1;
    } else {
      column += 1;
    }
  }
  return { line, column };
};
var topLevelPropertyCounts = (root) => {
  const counts = new Map;
  if (root.type !== "object" || !root.children)
    return counts;
  for (const child of root.children) {
    if (child.type !== "property")
      continue;
    const key = child.children?.[0]?.value;
    if (typeof key !== "string")
      continue;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
};
var inspectConfigDocument = (text) => {
  const { body } = splitLeadingBom(text);
  const errors = [];
  const tree = parseTree2(body, errors, JSONC_PARSE_OPTIONS);
  if (errors.length > 0) {
    const details = errors.map((error) => {
      const { line, column } = offsetToLineColumn(body, error.offset);
      return {
        code: printParseErrorCode(error.error),
        offset: error.offset,
        length: error.length,
        line,
        column
      };
    });
    const codes = [...new Set(details.map((entry) => entry.code))];
    return { state: "syntax", errors: codes, details };
  }
  if (!tree || tree.type !== "object")
    return { state: "non-object" };
  const keys = [...topLevelPropertyCounts(tree)].filter(([, count]) => count > 1).map(([key]) => key).sort();
  if (keys.length > 0)
    return { state: "duplicate", keys };
  return { state: "ok", value: getNodeValue2(tree), tree };
};
var invalidConfig = (issue, message) => ({
  config: {
    ...fallbackConfig(),
    present: true,
    source: "file",
    validity: "invalid",
    issue: {
      kind: issue.kind,
      message,
      ...issue.code !== undefined ? { code: issue.code } : {},
      ...issue.params !== undefined ? { params: issue.params } : {},
      ...issue.line !== undefined ? { line: issue.line } : {},
      ...issue.column !== undefined ? { column: issue.column } : {}
    },
    issues: [issue]
  }
});
var materialiseIconMap = (node) => {
  const bag = {};
  if (node.type !== "object" || !node.children)
    return bag;
  for (const child of node.children) {
    if (child.type !== "property")
      continue;
    const keyNode = child.children?.[0];
    const valueNode = child.children?.[1];
    if (!keyNode || typeof keyNode.value !== "string" || !valueNode)
      continue;
    Object.defineProperty(bag, keyNode.value, {
      value: valueNode.type === "string" ? valueNode.value : null,
      enumerable: true,
      writable: true,
      configurable: true
    });
  }
  return bag;
};
var providerIconsFromTree = (tree) => {
  if (!tree || tree.type !== "object" || !tree.children)
    return null;
  let valueNode;
  for (const child of tree.children) {
    if (child.type !== "property")
      continue;
    const key = child.children?.[0]?.value;
    if (key === "providerIcons")
      valueNode = child.children?.[1];
  }
  if (!valueNode)
    return null;
  if (valueNode.type !== "object")
    return {};
  return parseProviderIcons(materialiseIconMap(valueNode));
};
var provedProviderIcons = (property, body) => {
  const valueNode = property.children?.[1];
  if (!valueNode || valueNode.length <= 0)
    return null;
  const slice = body.slice(valueNode.offset, valueNode.offset + valueNode.length);
  if (slice.trim() === "")
    return null;
  const errors = [];
  parse2(slice, errors, JSONC_PARSE_OPTIONS);
  if (errors.length > 0)
    return null;
  const node = parseTree2(slice, [], JSONC_PARSE_OPTIONS);
  if (!node || node.type !== "object")
    return null;
  return parseProviderIcons(materialiseIconMap(node));
};
var materialiseThresholdMap = (node) => {
  const bag = {};
  if (node.type !== "object" || !node.children)
    return bag;
  for (const child of node.children) {
    if (child.type !== "property")
      continue;
    const keyNode = child.children?.[0];
    const valueNode = child.children?.[1];
    if (!keyNode || typeof keyNode.value !== "string" || !valueNode)
      continue;
    Object.defineProperty(bag, keyNode.value, {
      value: valueNode.type === "number" && typeof valueNode.value === "number" ? valueNode.value : null,
      enumerable: true,
      writable: true,
      configurable: true
    });
  }
  return bag;
};
var lowQuotaThresholdsFromTree = (tree) => {
  if (!tree || tree.type !== "object" || !tree.children)
    return null;
  let valueNode;
  for (const child of tree.children) {
    if (child.type !== "property")
      continue;
    const key = child.children?.[0]?.value;
    if (key === "lowQuotaThresholds")
      valueNode = child.children?.[1];
  }
  if (!valueNode)
    return null;
  if (valueNode.type !== "object")
    return {};
  return parseLowQuotaThresholds(materialiseThresholdMap(valueNode));
};
var provedLowQuotaThresholds = (property, body) => {
  const valueNode = property.children?.[1];
  if (!valueNode || valueNode.length <= 0)
    return null;
  const slice = body.slice(valueNode.offset, valueNode.offset + valueNode.length);
  if (slice.trim() === "")
    return null;
  const errors = [];
  parse2(slice, errors, JSONC_PARSE_OPTIONS);
  if (errors.length > 0)
    return null;
  const node = parseTree2(slice, [], JSONC_PARSE_OPTIONS);
  if (!node || node.type !== "object")
    return null;
  return parseLowQuotaThresholds(materialiseThresholdMap(node));
};
var parseConfigText = (text) => {
  const inspection = inspectConfigDocument(text);
  if (inspection.state === "syntax") {
    const first = inspection.details[0];
    const detail = inspection.errors.length > 0 ? ` (${inspection.errors.join(", ")})` : "";
    const message = `The config file is not valid JSONC${detail}.`;
    return invalidConfig({
      field: "document",
      kind: "invalid-json",
      code: "config.syntax",
      ...first ? { params: { syntaxError: first.code }, line: first.line, column: first.column } : {},
      message
    }, message);
  }
  if (inspection.state === "duplicate") {
    const keys = inspection.keys.join(", ");
    const message = `The config file repeats top-level keys: ${keys}.`;
    return invalidConfig({
      field: "document",
      kind: "duplicate-key",
      code: "config.duplicateKey",
      params: { keys },
      message
    }, message);
  }
  if (inspection.state === "non-object") {
    const message = "The config file must hold a JSON object.";
    return invalidConfig({
      field: "document",
      kind: "invalid",
      code: "config.notObject",
      message
    }, message);
  }
  const parsed = parseConfigObject(inspection.value);
  if (!parsed.ok) {
    return invalidConfig({
      field: parsed.field,
      kind: "invalid",
      code: parsed.code,
      ...parsed.params ? { params: parsed.params } : {},
      message: parsed.message
    }, parsed.message);
  }
  const icons = providerIconsFromTree(inspection.tree);
  if (icons !== null)
    parsed.config.providerIcons = icons;
  const thresholds = lowQuotaThresholdsFromTree(inspection.tree);
  if (thresholds !== null)
    parsed.config.lowQuotaThresholds = thresholds;
  return { config: parsed.config };
};
var RECOVERABLE_FIELDS = [
  "baseUrl",
  "apiKey",
  "apiKeyEnv",
  "refreshSeconds",
  "fontScale",
  "language",
  "providerIcons",
  "lowQuotaThresholds"
];
var allDefaulted = () => ({
  values: {
    baseUrl: DEFAULT_BASE_URL,
    apiKey: null,
    apiKeyEnv: null,
    refreshSeconds: DEFAULT_REFRESH_SECONDS,
    fontScale: DEFAULT_FONT_SCALE,
    language: DEFAULT_LANGUAGE,
    providerIcons: { ...DEFAULT_PROVIDER_ICONS },
    lowQuotaThresholds: { ...DEFAULT_LOW_QUOTA_THRESHOLDS }
  },
  restored: [],
  defaulted: [...RECOVERABLE_FIELDS]
});
var recoverConfigValues = (text) => {
  const { body } = splitLeadingBom(text);
  const tree = parseTree2(body, [], JSONC_PARSE_OPTIONS);
  if (!tree || tree.type !== "object")
    return allDefaulted();
  const properties = new Map;
  for (const child of tree.children ?? []) {
    if (child.type !== "property")
      continue;
    const key = child.children?.[0]?.value;
    if (typeof key !== "string")
      continue;
    const list = properties.get(key) ?? [];
    list.push(child);
    properties.set(key, list);
  }
  const uniqueProperty = (key) => {
    const nodes = properties.get(key);
    return nodes && nodes.length === 1 ? nodes[0] ?? null : null;
  };
  const provableValue = (key) => {
    const property = uniqueProperty(key);
    if (!property)
      return;
    const valueNode = property.children?.[1];
    if (!valueNode || valueNode.length <= 0)
      return;
    const slice = body.slice(valueNode.offset, valueNode.offset + valueNode.length);
    if (slice.trim() === "")
      return;
    const errors = [];
    const value = parse2(slice, errors, JSONC_PARSE_OPTIONS);
    return errors.length === 0 ? value : undefined;
  };
  const has = (key) => (properties.get(key)?.length ?? 0) > 0;
  const result = allDefaulted();
  const restored = new Set;
  const defaulted = new Set;
  const groupDuplicated = (properties.get("baseUrl")?.length ?? 0) > 1 || (properties.get("apiKey")?.length ?? 0) > 1 || (properties.get("apiKeyEnv")?.length ?? 0) > 1;
  if (groupDuplicated) {
    defaulted.add("baseUrl");
    defaulted.add("apiKey");
    defaulted.add("apiKeyEnv");
  } else {
    const rawBase = provableValue("baseUrl");
    const rawKey = provableValue("apiKey");
    const rawKeyEnv = provableValue("apiKeyEnv");
    const basePresent = has("baseUrl");
    const keyPresent = has("apiKey");
    const keyEnvPresent = has("apiKeyEnv");
    if (basePresent && typeof rawBase === "string") {
      const endpoint = normaliseBaseUrl(rawBase);
      if (endpoint.ok) {
        result.values.baseUrl = endpoint.baseUrl;
        restored.add("baseUrl");
        if (!keyPresent) {
          defaulted.add("apiKey");
        } else {
          const parsedKey = parseApiKeyValue(rawKey);
          if (parsedKey.ok && parsedKey.value !== null) {
            result.values.apiKey = parsedKey.value;
            restored.add("apiKey");
          } else {
            defaulted.add("apiKey");
          }
        }
        if (!keyEnvPresent) {
          defaulted.add("apiKeyEnv");
        } else {
          const parsedKeyEnv = parseApiKeyEnvValue(rawKeyEnv);
          if (parsedKeyEnv.ok && parsedKeyEnv.value !== null) {
            result.values.apiKeyEnv = parsedKeyEnv.value;
            restored.add("apiKeyEnv");
          } else {
            defaulted.add("apiKeyEnv");
          }
        }
      } else {
        defaulted.add("baseUrl");
        defaulted.add("apiKey");
        defaulted.add("apiKeyEnv");
      }
    } else {
      defaulted.add("baseUrl");
      defaulted.add("apiKey");
      defaulted.add("apiKeyEnv");
    }
  }
  const scalar = (key, parseValue, accept, assign) => {
    if (!has(key)) {
      defaulted.add(key);
      return;
    }
    const raw = provableValue(key);
    if (raw === undefined) {
      defaulted.add(key);
      return;
    }
    const parsed = parseValue(raw);
    if (!parsed.ok || !accept(parsed.value)) {
      defaulted.add(key);
      return;
    }
    assign(parsed.value);
    restored.add(key);
  };
  scalar("refreshSeconds", parseRefreshSecondsValue, () => true, (value) => {
    result.values.refreshSeconds = value;
  });
  scalar("fontScale", parseFontScaleValue, () => true, (value) => {
    result.values.fontScale = value;
  });
  scalar("language", parseLanguageValue, (value) => value === "auto" || value === "en" || value === "zh-CN", (value) => {
    result.values.language = value;
  });
  if (!has("providerIcons")) {
    defaulted.add("providerIcons");
  } else {
    const property = uniqueProperty("providerIcons");
    const proved = property ? provedProviderIcons(property, body) : null;
    if (proved !== null) {
      result.values.providerIcons = proved;
      restored.add("providerIcons");
    } else {
      defaulted.add("providerIcons");
    }
  }
  if (!has("lowQuotaThresholds")) {
    defaulted.add("lowQuotaThresholds");
  } else {
    const property = uniqueProperty("lowQuotaThresholds");
    const proved = property ? provedLowQuotaThresholds(property, body) : null;
    if (proved !== null) {
      result.values.lowQuotaThresholds = proved;
      restored.add("lowQuotaThresholds");
    } else {
      defaulted.add("lowQuotaThresholds");
    }
  }
  result.restored = RECOVERABLE_FIELDS.filter((field) => restored.has(field));
  result.defaulted = RECOVERABLE_FIELDS.filter((field) => defaulted.has(field));
  return result;
};
var applyCardOrderToTree = (body, bom, tree, order) => {
  if (tree.type !== "object")
    return null;
  const eol = body.includes(`\r
`) ? `\r
` : `
`;
  const indentMatch = /^([ \t]+)"/m.exec(body);
  const indent = indentMatch?.[1];
  const insertSpaces = indent ? !indent.includes("\t") : true;
  const unit = insertSpaces ? " ".repeat(indent?.length ?? 2) : "\t";
  const propertyIndent = (node) => {
    const lineStart = body.lastIndexOf(`
`, node.offset - 1) + 1;
    return /^[ \t]*/.exec(body.slice(lineStart, node.offset))?.[0] ?? "";
  };
  const arrayText = (propertyIndentText) => {
    if (order.length === 0)
      return "[]";
    const childIndent = propertyIndentText + unit;
    const items = order.map((key) => `${childIndent}${JSON.stringify(key)}`).join(`,${eol}`);
    return `[${eol}${items}${eol}${propertyIndentText}]`;
  };
  const valueNode = findNodeAtLocation2(tree, ["cardOrder"]);
  if (valueNode) {
    const parent = valueNode.parent;
    const indentText = parent && parent.type === "property" ? propertyIndent(parent) : unit;
    const next = body.slice(0, valueNode.offset) + arrayText(indentText || unit) + body.slice(valueNode.offset + valueNode.length);
    return bom ? `\uFEFF${next}` : next;
  }
  const properties = (tree.children ?? []).filter((child) => child.type === "property");
  const last = properties[properties.length - 1];
  const indentText = last ? propertyIndent(last) || unit : unit;
  const anchor = last ? last.offset + last.length : tree.offset + 1;
  const prefix = last ? `,${eol}` : eol;
  const tail = body.slice(anchor);
  const tailStartsWithBreak = /^[ \t]*\r?\n/.test(tail);
  const insertion = `${prefix}${indentText}"cardOrder": ${arrayText(indentText)}${tailStartsWithBreak ? "" : eol}`;
  const next = body.slice(0, anchor) + insertion + tail;
  return bom ? `\uFEFF${next}` : next;
};
var setCardOrderText = (text, order, inspection) => {
  const { body, bom } = splitLeadingBom(text);
  const checked = inspection ?? inspectConfigDocument(text);
  if (checked.state !== "ok")
    return null;
  return applyCardOrderToTree(body, bom, checked.tree, order);
};
var findRootProperty = (tree, key) => {
  if (!tree || tree.type !== "object" || !tree.children)
    return;
  let found;
  for (const child of tree.children) {
    if (child.type !== "property")
      continue;
    if (child.children?.[0]?.value === key)
      found = child;
  }
  return found;
};
var validateProviderIconsNode = (node) => {
  if (!node || node.type !== "object" || !node.children) {
    return { ok: false, code: "config.providerIcons.notObject", message: "providerIcons must be a JSON object." };
  }
  const icons = {};
  let count = 0;
  for (const child of node.children) {
    if (child.type !== "property")
      continue;
    const keyNode = child.children?.[0];
    const valueNode = child.children?.[1];
    if (!keyNode || typeof keyNode.value !== "string") {
      return { ok: false, code: "config.providerIcons.keyNotString", message: "providerIcons keys must be strings." };
    }
    const key = keyNode.value;
    if (key.length === 0 || key.length > MAX_PROVIDER_ICON_LENGTH) {
      return {
        ok: false,
        code: "config.providerIcons.invalidKey",
        params: { max: MAX_PROVIDER_ICON_LENGTH },
        message: `providerIcons keys must be non-empty strings of at most ${MAX_PROVIDER_ICON_LENGTH} characters.`
      };
    }
    if (!valueNode || valueNode.type !== "string" || typeof valueNode.value !== "string" || valueNode.value.length === 0 || valueNode.value.length > MAX_PROVIDER_ICON_LENGTH) {
      return {
        ok: false,
        code: "config.providerIcons.invalidValue",
        params: { max: MAX_PROVIDER_ICON_LENGTH },
        message: `providerIcons values must be non-empty strings of at most ${MAX_PROVIDER_ICON_LENGTH} characters.`
      };
    }
    if (!Object.hasOwn(icons, key))
      count += 1;
    Object.defineProperty(icons, key, {
      value: valueNode.value,
      enumerable: true,
      writable: true,
      configurable: true
    });
    if (count > MAX_PROVIDER_ICONS) {
      return {
        ok: false,
        code: "config.providerIcons.tooMany",
        params: { max: MAX_PROVIDER_ICONS },
        message: `providerIcons must have at most ${MAX_PROVIDER_ICONS} entries.`
      };
    }
  }
  return { ok: true, value: icons };
};
var validateLowQuotaThresholdsNode = (node) => {
  if (!node || node.type !== "object" || !node.children) {
    return {
      ok: false,
      code: "config.lowQuotaThresholds.notObject",
      message: "lowQuotaThresholds must be a JSON object."
    };
  }
  const thresholds = {};
  let count = 0;
  for (const child of node.children) {
    if (child.type !== "property")
      continue;
    const keyNode = child.children?.[0];
    const valueNode = child.children?.[1];
    if (!keyNode || typeof keyNode.value !== "string") {
      return {
        ok: false,
        code: "config.lowQuotaThresholds.keyNotString",
        message: "lowQuotaThresholds keys must be strings."
      };
    }
    const key = keyNode.value;
    if (key.length === 0 || key.length > MAX_LOW_QUOTA_PROVIDER_LENGTH) {
      return {
        ok: false,
        code: "config.lowQuotaThresholds.invalidKey",
        params: { max: MAX_LOW_QUOTA_PROVIDER_LENGTH },
        message: `lowQuotaThresholds keys must be non-empty strings of at most ${MAX_LOW_QUOTA_PROVIDER_LENGTH} characters.`
      };
    }
    if (!valueNode || valueNode.type !== "number" || typeof valueNode.value !== "number" || !Number.isFinite(valueNode.value) || valueNode.value < MIN_LOW_QUOTA_THRESHOLD || valueNode.value > MAX_LOW_QUOTA_THRESHOLD) {
      return {
        ok: false,
        code: "config.lowQuotaThresholds.invalidValue",
        params: { min: MIN_LOW_QUOTA_THRESHOLD, max: MAX_LOW_QUOTA_THRESHOLD },
        message: `lowQuotaThresholds values must be numbers from ${MIN_LOW_QUOTA_THRESHOLD} to ${MAX_LOW_QUOTA_THRESHOLD}.`
      };
    }
    if (!Object.hasOwn(thresholds, key))
      count += 1;
    Object.defineProperty(thresholds, key, {
      value: valueNode.value === 0 ? 0 : valueNode.value,
      enumerable: true,
      writable: true,
      configurable: true
    });
    if (count > MAX_LOW_QUOTA_THRESHOLDS) {
      return {
        ok: false,
        code: "config.lowQuotaThresholds.tooMany",
        params: { max: MAX_LOW_QUOTA_THRESHOLDS },
        message: `lowQuotaThresholds must have at most ${MAX_LOW_QUOTA_THRESHOLDS} entries.`
      };
    }
  }
  return { ok: true, value: thresholds };
};
var setConfigValuesText = (text, values, inspection) => {
  const { body, bom } = splitLeadingBom(text);
  const checked = inspection ?? inspectConfigDocument(text);
  if (checked.state !== "ok")
    return null;
  const eol = body.includes(`\r
`) ? `\r
` : `
`;
  const indentMatch = /^([ \t]+)"/m.exec(body);
  const indent = indentMatch?.[1];
  const insertSpaces = indent ? !indent.includes("\t") : true;
  const formattingOptions = {
    insertSpaces,
    tabSize: insertSpaces ? indent?.length ?? 2 : 2,
    eol
  };
  const entries = [
    ["baseUrl", values.baseUrl],
    ["apiKey", values.apiKey],
    ["apiKeyEnv", values.apiKeyEnv ?? null],
    ["refreshSeconds", values.refreshSeconds],
    ["fontScale", values.fontScale],
    ["language", values.language],
    ["providerIcons", values.providerIcons],
    ["lowQuotaThresholds", values.lowQuotaThresholds]
  ];
  let edited = body;
  for (const [key, value] of entries) {
    edited = applyEdits(edited, modify(edited, [key], value, { formattingOptions }));
  }
  const editedTree = parseTree2(edited, [], JSONC_PARSE_OPTIONS);
  if (!editedTree || editedTree.type !== "object")
    return null;
  return applyCardOrderToTree(edited, bom, editedTree, values.cardOrder);
};
var readCardOrderLenient = (text) => {
  const { body } = splitLeadingBom(text);
  const errors = [];
  const value = parse2(body, errors, JSONC_PARSE_OPTIONS);
  if (!isRecord2(value))
    return [];
  return parseCardOrder(Object.hasOwn(value, "cardOrder") ? value.cardOrder : undefined);
};
var validateRawConfigDocument = (text, defaultBaseUrl) => {
  const inspection = inspectConfigDocument(text);
  if (inspection.state === "syntax") {
    const first = inspection.details[0];
    const detail = inspection.errors.length > 0 ? ` (${inspection.errors.join(", ")})` : "";
    return {
      ok: false,
      code: "config.syntax",
      ...first ? { params: { syntaxError: first.code }, line: first.line, column: first.column } : {},
      message: `The config file is not valid JSONC${detail}.`
    };
  }
  if (inspection.state === "duplicate") {
    const keys = inspection.keys.join(", ");
    return {
      ok: false,
      code: "config.duplicateKey",
      params: { keys },
      message: `The config file repeats top-level keys: ${keys}.`
    };
  }
  if (inspection.state === "non-object") {
    return { ok: false, code: "config.notObject", message: "The config file must hold a JSON object." };
  }
  const raw = inspection.value;
  const ownOrDefault = (key, fallback) => Object.hasOwn(raw, key) ? raw[key] : fallback;
  const validated = validateConfigSettingsValues({
    baseUrl: ownOrDefault("baseUrl", defaultBaseUrl),
    apiKey: ownOrDefault("apiKey", null),
    apiKeyEnv: ownOrDefault("apiKeyEnv", null),
    refreshSeconds: ownOrDefault("refreshSeconds", DEFAULT_REFRESH_SECONDS),
    fontScale: ownOrDefault("fontScale", DEFAULT_FONT_SCALE),
    cardOrder: ownOrDefault("cardOrder", []),
    language: ownOrDefault("language", DEFAULT_LANGUAGE),
    providerIcons: ownOrDefault("providerIcons", {}),
    lowQuotaThresholds: ownOrDefault("lowQuotaThresholds", {})
  });
  if (!validated.ok) {
    return {
      ok: false,
      code: validated.code,
      ...validated.params ? { params: validated.params } : {},
      message: validated.message
    };
  }
  let providerIcons = validated.value.providerIcons;
  const property = findRootProperty(inspection.tree, "providerIcons");
  if (property) {
    const strict = validateProviderIconsNode(property.children?.[1]);
    if (!strict.ok) {
      return {
        ok: false,
        code: strict.code,
        ...strict.params ? { params: strict.params } : {},
        message: strict.message
      };
    }
    providerIcons = strict.value;
  }
  let lowQuotaThresholds = validated.value.lowQuotaThresholds;
  const thresholdProperty = findRootProperty(inspection.tree, "lowQuotaThresholds");
  if (thresholdProperty) {
    const strict = validateLowQuotaThresholdsNode(thresholdProperty.children?.[1]);
    if (!strict.ok) {
      return {
        ok: false,
        code: strict.code,
        ...strict.params ? { params: strict.params } : {},
        message: strict.message
      };
    }
    lowQuotaThresholds = strict.value;
  }
  return { ok: true, values: { ...validated.value, providerIcons, lowQuotaThresholds } };
};
var validateRawConfigText = (text) => validateRawConfigDocument(text, DEFAULT_BASE_URL);

// src/service/config.ts
import { lstat, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
var defaultConfigPath = () => {
  const xdg = process.env.XDG_CONFIG_HOME?.trim();
  const base = xdg && xdg !== "" ? xdg : join(homedir(), ".config");
  return join(base, CONFIG_DIR_NAME, CONFIG_FILE_NAME);
};
var readConfigFile = async (path) => {
  let info;
  try {
    info = await lstat(path);
  } catch (error) {
    const code = error.code;
    if (code === "ENOENT")
      return { kind: "missing" };
    return { kind: "unreadable", code: code ?? null };
  }
  if (!info.isFile())
    return { kind: "not-regular" };
  try {
    return { kind: "ok", text: await readFile(path, "utf8") };
  } catch (error) {
    return { kind: "unreadable", code: error.code ?? null };
  }
};
var modeOf = async (path) => {
  try {
    const info = await stat(path);
    const mode = info.mode & 511;
    return mode === 0 ? 384 : mode;
  } catch {
    return 384;
  }
};
var unreadable = (present, message, code, params) => ({
  ...fallbackConfig(),
  present,
  validity: "unreadable",
  issue: { kind: "unreadable", code, ...params ? { params } : {}, message },
  issues: [{ field: "document", kind: "unreadable", code, ...params ? { params } : {}, message }]
});
var MAX_CONFIG_CACHE_ENTRIES = 64;
var configCache = new Map;
var setCachedConfig = (path, entry) => {
  configCache.delete(path);
  if (configCache.size >= MAX_CONFIG_CACHE_ENTRIES) {
    const oldest = configCache.keys().next().value;
    if (oldest !== undefined)
      configCache.delete(oldest);
  }
  configCache.set(path, entry);
};
var readConfig = async (path) => {
  let info;
  try {
    info = await lstat(path);
  } catch (error) {
    configCache.delete(path);
    const code = error.code;
    if (code === "ENOENT") {
      return { config: fallbackConfig(), path };
    }
    return {
      config: unreadable(false, `The config file could not be read (${code ?? "unknown error"}).`, code ? "config.fileUnreadableCode" : "config.fileUnreadable", code ? { errorCode: code } : undefined),
      path
    };
  }
  if (!info.isFile()) {
    configCache.delete(path);
    return {
      config: unreadable(false, "The config path is not a regular file.", "config.fileNotRegular"),
      path
    };
  }
  const cached = configCache.get(path);
  if (cached !== undefined && cached.mtimeMs === info.mtimeMs && cached.ctimeMs === info.ctimeMs && cached.size === info.size && cached.ino === info.ino) {
    configCache.delete(path);
    configCache.set(path, cached);
    return { config: cached.config, path };
  }
  let text;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    configCache.delete(path);
    const code = error.code ?? null;
    return {
      config: unreadable(false, `The config file could not be read (${code ?? "unknown error"}).`, code ? "config.fileUnreadableCode" : "config.fileUnreadable", code ? { errorCode: code } : undefined),
      path
    };
  }
  const config = parseConfigText(text).config;
  setCachedConfig(path, {
    mtimeMs: info.mtimeMs,
    ctimeMs: info.ctimeMs,
    size: info.size,
    ino: info.ino,
    config
  });
  return { config, path };
};

// src/service/config-template.ts
var TEMPLATE_DEFAULTS = {
  baseUrl: "http://127.0.0.1:3425",
  apiKey: null,
  apiKeyEnv: null,
  refreshSeconds: 60,
  fontScale: 100,
  language: "auto",
  providerIcons: { ...DEFAULT_PROVIDER_ICONS },
  lowQuotaThresholds: { ...DEFAULT_LOW_QUOTA_THRESHOLDS }
};
var orderBlock = (order) => JSON.stringify(order, null, 2).split(`
`).map((line, index) => index === 0 ? line : `  ${line}`).join(`
`);
var renderConfigTemplate = (order = [], values = TEMPLATE_DEFAULTS) => {
  const key = values.apiKey === null ? "null" : JSON.stringify(values.apiKey);
  const keyEnv = values.apiKeyEnv === undefined || values.apiKeyEnv === null ? "null" : JSON.stringify(values.apiKeyEnv);
  return [
    "{",
    "  // baseUrl: absolute http(s) URL of the magpie gateway. Plain http is accepted only for a loopback host.",
    "  // baseUrl：magpie 网关的绝对 http(s) URL；仅环回地址允许使用明文 http。",
    `  "baseUrl": ${JSON.stringify(values.baseUrl)},`,
    "",
    "  // apiKey: the gateway key. Sent to the gateway only by the local service; editable in the panel Settings dialog.",
    "  // apiKey：网关密钥。仅由本地服务发往网关，可在面板设置弹窗中查看与编辑。",
    '  // Example / 示例: "apiKey": "replace-with-your-gateway-key"',
    `  "apiKey": ${key},`,
    "",
    "  // apiKeyEnv: environment variable name holding the gateway key. Checked first; falls back to apiKey when unset or empty.",
    "  // apiKeyEnv：存放网关密钥的环境变量名。优先读取；当环境变量未设置或为空时，自动回退使用 apiKey。",
    '  // Example / 示例: "apiKeyEnv": "MAGPIE_API_KEY"',
    `  "apiKeyEnv": ${keyEnv},`,
    "",
    "  // refreshSeconds: integer from 5 to 3600.",
    "  // refreshSeconds：5 到 3600 的整数。",
    `  "refreshSeconds": ${values.refreshSeconds},`,
    "",
    "  // fontScale: integer from 50 to 200, the panel's type scale in percent.",
    "  // fontScale：50 到 200 的整数，面板字号百分比。",
    `  "fontScale": ${values.fontScale},`,
    "",
    "  // cardOrder is managed by the panel's drag and keyboard reordering. The whole array",
    "  // is replaced on save, so comments inside the array may be dropped.",
    "  // cardOrder 由面板拖拽与键盘排序管理；保存时整个数组会被替换，数组内注释可能丢失。",
    `  "cardOrder": ${orderBlock(order)},`,
    "",
    '  // language: "auto", "en", or "zh-CN".',
    '  // language："auto"、"en" 或 "zh-CN"。',
    `  "language": ${JSON.stringify(values.language)},`,
    "",
    "  // providerIcons: map a provider (the last segment of its name) to a bundled icon name.",
    "  // Unknown names are silently ignored; the normal generated, file-name, or generic fallback still applies.",
    "  // providerIcons：把供应商（取名称末段）映射到面板内置的图标名；未知名称会被静默忽略，仍按既有的生成图标、文件名、通用图标顺序回退。",
    "  // At most 200 entries; each key and each value is at most 80 characters.",
    "  // 最多 200 项；每个键与值各不超过 80 个字符。",
    `  "providerIcons": ${JSON.stringify(values.providerIcons)},`,
    "",
    `  // lowQuotaThresholds: map a provider (the last segment of its name) to a low-quota warning threshold in percent (0 to 100).`,
    `  // Providers not listed here use the default ${DEFAULT_LOW_QUOTA_THRESHOLD}% threshold.`,
    `  // lowQuotaThresholds：按供应商（取名称末段）设置低配额预警阈值（剩余配额百分比，0 到 100）；未单独配置时使用默认 ${DEFAULT_LOW_QUOTA_THRESHOLD}%。`,
    '  // Example / 示例: "lowQuotaThresholds": { "claude": 15, "codex": 10 }',
    "  // At most 200 entries; each key is at most 80 characters.",
    "  // 最多 200 项；每个键不超过 80 个字符。",
    `  "lowQuotaThresholds": ${JSON.stringify(values.lowQuotaThresholds)}`,
    "}",
    ""
  ].join(`
`);
};
var MAX_COMMENT_REDACTION_DEPTH = 16;
var isTriviaWhitespace = (code) => code === 32 || code === 9 || code === 13 || code === 10 || code === 11 || code === 12 || code === 160 || code === 65279;
var hexDigitValue = (code) => {
  if (code >= 48 && code <= 57)
    return code - 48;
  if (code >= 65 && code <= 70)
    return code - 65 + 10;
  if (code >= 97 && code <= 102)
    return code - 97 + 10;
  return -1;
};
var scanStringLiteral = (text, start, quote) => {
  let i = start + 1;
  const len = text.length;
  while (i < len) {
    const ch = text[i];
    if (ch === "\\") {
      if (i + 1 < len && text[i + 1] !== "\r" && text[i + 1] !== `
`) {
        i += 2;
      } else {
        i += 1;
      }
      continue;
    }
    if (ch === quote) {
      return { end: i + 1, closed: true };
    }
    if (ch === "\r" || ch === `
`) {
      return { end: i, closed: false };
    }
    i += 1;
  }
  return { end: len, closed: false };
};
var decodeQuotedKey = (text, contentStart, contentEnd, quote) => {
  if (text.indexOf("\\", contentStart) === -1 || text.indexOf("\\", contentStart) >= contentEnd) {
    return text.slice(contentStart, contentEnd);
  }
  let result = "";
  let segmentStart = contentStart;
  let i = contentStart;
  while (i < contentEnd) {
    if (text[i] !== "\\") {
      i += 1;
      continue;
    }
    result += text.slice(segmentStart, i);
    i += 1;
    if (i >= contentEnd)
      return null;
    const esc = text[i];
    i += 1;
    switch (esc) {
      case '"':
        result += '"';
        break;
      case "\\":
        result += "\\";
        break;
      case "/":
        result += "/";
        break;
      case "b":
        result += "\b";
        break;
      case "f":
        result += "\f";
        break;
      case "n":
        result += `
`;
        break;
      case "r":
        result += "\r";
        break;
      case "t":
        result += "\t";
        break;
      case "'":
        if (quote !== "'")
          return null;
        result += "'";
        break;
      case "u": {
        if (i + 4 > contentEnd)
          return null;
        let codeUnit = 0;
        for (let d = 0;d < 4; d += 1) {
          const digit = hexDigitValue(text.charCodeAt(i + d));
          if (digit < 0)
            return null;
          codeUnit = codeUnit << 4 | digit;
        }
        result += String.fromCharCode(codeUnit);
        i += 4;
        break;
      }
      default:
        return null;
    }
    segmentStart = i;
  }
  result += text.slice(segmentStart, contentEnd);
  return result;
};
var skipTrivia = (text, start) => {
  let i = start;
  const len = text.length;
  while (i < len) {
    if (isTriviaWhitespace(text.charCodeAt(i))) {
      i += 1;
      continue;
    }
    if (text[i] === "/" && i + 1 < len) {
      const next = text[i + 1];
      if (next === "/") {
        i += 2;
        while (i < len && text[i] !== "\r" && text[i] !== `
`)
          i += 1;
        continue;
      }
      if (next === "*") {
        const close = text.indexOf("*/", i + 2);
        i = close === -1 ? len : close + 2;
        continue;
      }
    }
    break;
  }
  return i;
};
var redactText = (text, depth) => {
  const len = text.length;
  const parts = [];
  let pos = 0;
  let plainStart = 0;
  const flushPlain = (end) => {
    if (end > plainStart)
      parts.push(text.slice(plainStart, end));
  };
  while (pos < len) {
    const ch = text[pos];
    if (ch === "/" && pos + 1 < len) {
      const next = text[pos + 1];
      if (next === "/") {
        flushPlain(pos);
        let lineEnd = pos + 2;
        while (lineEnd < len && text[lineEnd] !== "\r" && text[lineEnd] !== `
`)
          lineEnd += 1;
        let bodyStart = pos + 2;
        while (bodyStart < lineEnd) {
          let probe = bodyStart;
          while (probe < lineEnd && (text[probe] === " " || text[probe] === "\t"))
            probe += 1;
          if (probe + 1 < lineEnd && text[probe] === "/" && text[probe + 1] === "/") {
            bodyStart = probe + 2;
          } else {
            break;
          }
        }
        parts.push(text.slice(pos, bodyStart));
        const body = text.slice(bodyStart, lineEnd);
        parts.push(depth < MAX_COMMENT_REDACTION_DEPTH ? redactText(body, depth + 1) : body);
        pos = lineEnd;
        plainStart = pos;
        continue;
      }
      if (next === "*") {
        flushPlain(pos);
        const close = text.indexOf("*/", pos + 2);
        const innerEnd = close === -1 ? len : close;
        const inner = text.slice(pos + 2, innerEnd);
        parts.push("/*");
        parts.push(depth < MAX_COMMENT_REDACTION_DEPTH ? redactText(inner, depth + 1) : inner);
        if (close !== -1) {
          parts.push("*/");
          pos = close + 2;
        } else {
          pos = len;
        }
        plainStart = pos;
        continue;
      }
    }
    if (ch === '"' || ch === "'") {
      const keyToken = scanStringLiteral(text, pos, ch);
      if (keyToken.closed) {
        const decodedKey = decodeQuotedKey(text, pos + 1, keyToken.end - 1, ch);
        if (decodedKey === "apiKey") {
          const colonPos = skipTrivia(text, keyToken.end);
          if (colonPos < len && text[colonPos] === ":") {
            const valueStart = skipTrivia(text, colonPos + 1);
            if (valueStart < len && (text[valueStart] === '"' || text[valueStart] === "'")) {
              const valueQuote = text[valueStart];
              const valueToken = scanStringLiteral(text, valueStart, valueQuote);
              flushPlain(keyToken.end);
              const gap = text.slice(keyToken.end, valueStart);
              parts.push(depth < MAX_COMMENT_REDACTION_DEPTH ? redactText(gap, depth + 1) : gap);
              parts.push(`${valueQuote}[REDACTED]${valueQuote}`);
              pos = valueToken.end;
              plainStart = pos;
              continue;
            }
          }
        }
      }
      pos = keyToken.end;
      continue;
    }
    pos += 1;
  }
  flushPlain(len);
  return parts.join("");
};
var redactApiKeysInText = (text) => redactText(text, 0);
var commentPreviousText = (text) => {
  const lines = text.split(/\r\n|\n|\r/);
  if (lines.length > 1 && lines[lines.length - 1] === "")
    lines.pop();
  return lines.map((line) => line === "" ? "//" : `// ${line}`).join(`
`);
};
var renderRebuiltConfig = (previousText, order, values, at) => {
  const active = renderConfigTemplate(order, values);
  const marker = [
    "// --- Previous config text, kept as comments (apiKey redacted) / 旧配置原文（保留为注释，apiKey 已脱敏）---",
    `// Rebuilt on ${at} after a syntax, duplicate-key, or root-shape error.`,
    `// 因语法、重复键或根结构错误，已于 ${at} 重建。`,
    "// The active settings above are the template defaults plus any field that could be",
    "// proved complete in the old text; everything else fell back to its default.",
    "// 上方生效值是模板默认值加上旧文中可证明完整的字段；其余字段已回退默认。",
    ""
  ].join(`
`);
  return `${active}
${marker}${commentPreviousText(redactApiKeysInText(previousText))}
`;
};
var recoveryReport = (at, recovered) => ({
  at,
  restored: recovered.restored,
  defaulted: recovered.defaulted,
  previousText: "appended-comments"
});

// src/service/config-write.ts
import { createHash, randomBytes } from "node:crypto";
import { chmod, link, mkdir, open, readFile as readFile2, rename, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
class ConfigWriteError extends Error {
  code;
  constructor(code, message) {
    super(message);
    this.name = "ConfigWriteError";
    this.code = code;
  }
}
var isCode = (error, code) => error.code === code;
var tempName = (path) => `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
var revisionOf = (text) => createHash("sha256").update(text, "utf8").digest("hex");
var writeAtomic = async (path, text, mode, options) => {
  await mkdir(dirname(path), { recursive: true });
  const temp = tempName(path);
  try {
    await writeFile(temp, text, { encoding: "utf8", mode });
    await chmod(temp, mode).catch(() => {
      return;
    });
    if (options.exclusive) {
      try {
        await link(temp, path);
      } catch (error) {
        if (isCode(error, "EEXIST"))
          throw error;
        let handle;
        let createdHere = false;
        try {
          handle = await open(path, "wx", mode);
          createdHere = true;
          await handle.writeFile(text, "utf8");
          await handle.sync();
        } catch (fallbackError) {
          if (createdHere)
            await unlink(path).catch(() => {
              return;
            });
          throw fallbackError;
        } finally {
          await handle?.close().catch(() => {
            return;
          });
        }
      }
      return;
    }
    if (options.expectedText !== undefined) {
      let current;
      try {
        current = await readFile2(path, "utf8");
      } catch (error) {
        if (isCode(error, "ENOENT")) {
          throw new ConfigWriteError("conflict", "The config file disappeared; retry.");
        }
        throw new ConfigWriteError("conflict", "The config file could not be re-read; retry.");
      }
      if (current !== options.expectedText) {
        throw new ConfigWriteError("conflict", "The config file changed on disk; retry.");
      }
    }
    await rename(temp, path);
  } catch (error) {
    if (error instanceof ConfigWriteError)
      throw error;
    if (isCode(error, "EEXIST")) {
      throw new ConfigWriteError("conflict", "The config file appeared while it was being created.");
    }
    throw new ConfigWriteError("write-failed", "The config file could not be written.");
  } finally {
    await unlink(temp).catch(() => {
      return;
    });
  }
};
var assertReadable = (file) => {
  if (file.kind === "ok" || file.kind === "missing")
    return file;
  if (file.kind === "not-regular") {
    throw new ConfigWriteError("not-regular", "The config path is not a regular file.");
  }
  throw new ConfigWriteError("unreadable", `The config file could not be read (${file.code ?? "unknown error"}).`);
};
var createOnce = async (path, order) => {
  const existing = assertReadable(await readConfigFile(path));
  if (existing.kind === "ok")
    return { created: false, present: true };
  try {
    await writeAtomic(path, renderConfigTemplate(order), 384, { exclusive: true });
    return { created: true, present: true };
  } catch (error) {
    if (!(error instanceof ConfigWriteError) || error.code !== "conflict")
      throw error;
    const appeared = assertReadable(await readConfigFile(path));
    if (appeared.kind === "ok")
      return { created: false, present: true };
    throw error;
  }
};
var saveOnce = async (path, order, hooks) => {
  let existing = assertReadable(await readConfigFile(path));
  if (existing.kind === "missing") {
    try {
      await writeAtomic(path, renderConfigTemplate(order), 384, { exclusive: true });
      return { order, recovery: null };
    } catch (error) {
      if (!(error instanceof ConfigWriteError) || error.code !== "conflict")
        throw error;
      existing = assertReadable(await readConfigFile(path));
      if (existing.kind === "missing")
        throw error;
    }
  }
  const inspection = inspectConfigDocument(existing.text);
  const mode = await modeOf(path);
  if (inspection.state === "ok") {
    const next = setCardOrderText(existing.text, order, inspection);
    if (next === null) {
      throw new ConfigWriteError("write-failed", "The config file could not be edited.");
    }
    await hooks?.beforePublish?.(path);
    await writeAtomic(path, next, mode, { exclusive: false, expectedText: existing.text });
    return { order, recovery: null };
  }
  const at = new Date().toISOString();
  const { body, bom } = splitLeadingBom(existing.text);
  const recovered = recoverConfigValues(body);
  const template = renderRebuiltConfig(body, order, recovered.values, at);
  const rebuilt = bom ? `\uFEFF${template}` : template;
  await hooks?.beforePublish?.(path);
  await writeAtomic(path, rebuilt, mode, { exclusive: false, expectedText: existing.text });
  return { order, recovery: recoveryReport(at, recovered) };
};
var queue = Promise.resolve();
var serialized = (work) => {
  const next = queue.then(work, work);
  queue = next.then(() => {
    return;
  }, () => {
    return;
  });
  return next;
};
var createConfigFile = (path, order) => serialized(() => createOnce(path, order));
var saveCardOrder = (path, order, hooks) => serialized(() => saveOnce(path, order, hooks));
var resolveSaveBaseline = (existing, options) => {
  const { expectedText, expectedRevision } = options ?? {};
  if (expectedText === null || expectedRevision === null) {
    if (existing.kind === "ok") {
      throw new ConfigWriteError("conflict", "The config file appeared on disk; retry.");
    }
    return existing;
  }
  if (typeof expectedText === "string" && (existing.kind === "missing" || existing.text !== expectedText)) {
    throw new ConfigWriteError("conflict", "The config file changed on disk; retry.");
  }
  if (typeof expectedRevision === "string" && (existing.kind === "missing" || revisionOf(existing.text) !== expectedRevision)) {
    throw new ConfigWriteError("conflict", "The config file changed on disk; retry.");
  }
  return existing;
};
var requiresMissing = (options) => options?.expectedText === null || options?.expectedRevision === null;
var saveFormOnce = async (path, values, options) => {
  let existing = resolveSaveBaseline(assertReadable(await readConfigFile(path)), options);
  if (existing.kind === "missing") {
    try {
      await writeAtomic(path, renderConfigTemplate(values.cardOrder, values), 384, { exclusive: true });
      return { recovery: null };
    } catch (error) {
      if (!(error instanceof ConfigWriteError) || error.code !== "conflict")
        throw error;
      if (requiresMissing(options))
        throw error;
      existing = assertReadable(await readConfigFile(path));
      if (existing.kind === "missing")
        throw error;
    }
  }
  const inspection = inspectConfigDocument(existing.text);
  const mode = await modeOf(path);
  if (inspection.state === "ok") {
    const next = setConfigValuesText(existing.text, values, inspection);
    if (next === null) {
      throw new ConfigWriteError("write-failed", "The config file could not be edited.");
    }
    await options?.hooks?.beforePublish?.(path);
    await writeAtomic(path, next, mode, { exclusive: false, expectedText: existing.text });
    return { recovery: null };
  }
  const at = new Date().toISOString();
  const { body, bom } = splitLeadingBom(existing.text);
  const recovered = recoverConfigValues(body);
  const template = renderRebuiltConfig(body, values.cardOrder, values, at);
  const rebuilt = bom ? `\uFEFF${template}` : template;
  await options?.hooks?.beforePublish?.(path);
  await writeAtomic(path, rebuilt, mode, { exclusive: false, expectedText: existing.text });
  return { recovery: recoveryReport(at, recovered) };
};
var saveRawOnce = async (path, text, options) => {
  const existing = resolveSaveBaseline(assertReadable(await readConfigFile(path)), options);
  if (existing.kind === "missing") {
    await writeAtomic(path, text, 384, { exclusive: true });
    return { recovery: null };
  }
  const mode = await modeOf(path);
  await options?.hooks?.beforePublish?.(path);
  await writeAtomic(path, text, mode, { exclusive: false, expectedText: existing.text });
  return { recovery: null };
};
var saveConfigForm = (path, values, options) => serialized(() => saveFormOnce(path, values, options));
var saveConfigRaw = (path, text, options) => serialized(() => saveRawOnce(path, text, options));

// src/service/upstream.ts
var DEFAULT_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
var MAX_RETRY_AFTER_SECONDS = 3600;
var MAX_REDIRECTS = 3;
var joinPath = (baseUrl, path) => `${baseUrl.replace(/\/+$/, "")}${path.startsWith("/") ? path : `/${path}`}`;
var isAbort = (error) => {
  if (typeof error !== "object" || error === null)
    return false;
  const name = error.name;
  return name === "TimeoutError" || name === "AbortError";
};
var failure = (kind, status, retryAfterSeconds) => ({
  kind,
  status,
  ...retryAfterSeconds === undefined ? {} : { retryAfterSeconds },
  message: describeServiceError(kind)
});
var parseRetryAfterSeconds = (header, nowMs = Date.now()) => {
  if (header === null)
    return;
  const trimmed = header.trim();
  if (trimmed === "")
    return;
  if (/^\d+$/.test(trimmed)) {
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed))
      return;
    return Math.min(MAX_RETRY_AFTER_SECONDS, Math.max(0, Math.floor(parsed)));
  }
  const timestamp = Date.parse(trimmed);
  if (!Number.isFinite(timestamp))
    return;
  const deltaSeconds = Math.ceil((timestamp - nowMs) / 1000);
  return Math.min(MAX_RETRY_AFTER_SECONDS, Math.max(0, deltaSeconds));
};
var cancelBody = async (response) => {
  await response.body?.cancel().catch(() => {
    return;
  });
};
var parseContentLength = (header) => {
  if (header === null)
    return null;
  const trimmed = header.trim();
  if (!/^\d+$/.test(trimmed))
    return null;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
};
var readBoundedText = async (response, maxBytes) => {
  if (response.body === null) {
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      return { ok: false, kind: "too-large" };
    }
    return { ok: true, text };
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let totalBytes = 0;
  let text = "";
  try {
    for (;; ) {
      const { done, value } = await reader.read();
      if (done)
        break;
      if (!value || value.byteLength === 0)
        continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {
          return;
        });
        return { ok: false, kind: "too-large" };
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    return { ok: true, text };
  } catch (error) {
    await reader.cancel().catch(() => {
      return;
    });
    throw error;
  } finally {
    reader.releaseLock();
  }
};
var requestUpstream = async (options) => {
  const {
    baseUrl,
    apiKey,
    path,
    query,
    timeoutMs,
    fetchImpl,
    maxResponseBytes = DEFAULT_MAX_RESPONSE_BYTES,
    now = Date.now
  } = options;
  let target;
  try {
    target = new URL(joinPath(baseUrl, path));
  } catch {
    return { ok: false, error: { kind: "upstream-network", message: "The configured endpoint is not a URL." } };
  }
  for (const [name, value] of Object.entries(query))
    target.searchParams.set(name, value);
  const origin = target.origin;
  let redirects = 0;
  for (;; ) {
    const headers = { accept: "application/json" };
    if (apiKey !== null && target.origin === origin)
      headers.authorization = `Bearer ${apiKey}`;
    let response;
    try {
      response = await fetchImpl(target, {
        method: "GET",
        headers,
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs)
      });
    } catch (error) {
      return { ok: false, error: isAbort(error) ? failure("upstream-timeout") : failure("upstream-network") };
    }
    if (response.status >= 300 && response.status < 400) {
      await cancelBody(response);
      const location = response.headers.get("location");
      if (!location) {
        return {
          ok: false,
          error: {
            kind: "upstream-status",
            status: response.status,
            message: `The gateway answered HTTP ${response.status} without a Location header.`
          }
        };
      }
      let next;
      try {
        next = new URL(location, target);
      } catch {
        return { ok: false, error: failure("upstream-status", response.status) };
      }
      if (next.origin !== origin)
        return { ok: false, error: failure("upstream-redirect", response.status) };
      if (next.protocol !== "http:" && next.protocol !== "https:") {
        return { ok: false, error: failure("upstream-redirect", response.status) };
      }
      if (redirects >= MAX_REDIRECTS) {
        return {
          ok: false,
          error: { kind: "upstream-redirect", status: response.status, message: "The gateway redirected too many times." }
        };
      }
      target = next;
      redirects += 1;
      continue;
    }
    if (!response.ok) {
      await cancelBody(response);
      if (response.status === 401)
        return { ok: false, error: failure("upstream-unauthorized", 401) };
      if (response.status === 403)
        return { ok: false, error: failure("upstream-forbidden", 403) };
      if (response.status === 429) {
        const retryAfterSeconds = parseRetryAfterSeconds(response.headers.get("retry-after"), now());
        return { ok: false, error: failure("upstream-rate-limited", 429, retryAfterSeconds) };
      }
      return { ok: false, error: failure("upstream-status", response.status) };
    }
    const contentLength = parseContentLength(response.headers.get("content-length"));
    if (contentLength !== null && contentLength > maxResponseBytes) {
      await cancelBody(response);
      return { ok: false, error: failure("upstream-too-large", response.status) };
    }
    let body;
    try {
      const read = await readBoundedText(response, maxResponseBytes);
      if (!read.ok) {
        return { ok: false, error: failure("upstream-too-large", response.status) };
      }
      body = read.text;
    } catch (error) {
      return {
        ok: false,
        error: isAbort(error) ? failure("upstream-timeout", response.status) : failure("upstream-network", response.status)
      };
    }
    try {
      return { ok: true, value: JSON.parse(body) };
    } catch {
      return { ok: false, error: failure("upstream-not-json", response.status) };
    }
  }
};

// src/shared/health.ts
var SERVICE_NAME = "magpie-usage";
var SERVICE_API_VERSION = 1;

// src/service/server.ts
var DEFAULT_UPSTREAM_TIMEOUT_MS = 15000;
var DEFAULT_REFRESH_MIN_INTERVAL_MS = 30000;
var MAX_ORDER_BODY_BYTES = 64 * 1024;
var MAX_SAVE_BODY_BYTES = 256 * 1024;
var writeJson = (response, status, body) => {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  response.end(JSON.stringify(body));
};
var statusFor = (kind) => {
  if (kind === "bad-request")
    return 400;
  if (kind === "config-conflict")
    return 409;
  if (kind === "internal")
    return 500;
  if (kind === "upstream-timeout")
    return 504;
  return 502;
};
var fail = (response, kind, extra = {}) => {
  const body = {
    error: {
      kind,
      message: extra.message ?? "The local service answered with an unknown error.",
      ...extra.status === undefined ? {} : { status: extra.status },
      ...extra.endpoint === undefined ? {} : { endpoint: extra.endpoint },
      ...extra.retryAfterSeconds === undefined ? {} : { retryAfterSeconds: extra.retryAfterSeconds }
    }
  };
  writeJson(response, statusFor(kind), body);
};
var isRecord3 = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
var readBody = (request, maxBytes = MAX_ORDER_BODY_BYTES) => new Promise((resolve, reject) => {
  const chunks = [];
  let size = 0;
  let tooLarge = false;
  request.on("data", (chunk) => {
    if (tooLarge)
      return;
    size += chunk.length;
    if (size > maxBytes) {
      tooLarge = true;
      chunks.length = 0;
      return;
    }
    chunks.push(chunk);
  });
  request.on("end", () => {
    resolve(tooLarge ? { ok: false } : { ok: true, text: Buffer.concat(chunks).toString("utf8") });
  });
  request.on("error", reject);
});
var parseOrderArray = (raw, allowEmpty) => {
  if (!Array.isArray(raw))
    return null;
  if (!allowEmpty && raw.length === 0)
    return null;
  if (raw.length > MAX_CARD_ORDER)
    return null;
  const order = [];
  for (const entry of raw) {
    if (typeof entry !== "string")
      return null;
    if (entry.length === 0 || entry.length > MAX_CARD_ORDER_KEY)
      return null;
    order.push(entry);
  }
  return order;
};
var parseOrderBody = (text) => {
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord3(value))
    return null;
  return parseOrderArray(value.order, false);
};
var parseCreateBody = (text) => {
  if (text.trim() === "")
    return [];
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord3(value))
    return null;
  if (value.order === undefined)
    return [];
  return parseOrderArray(value.order, true);
};
var digestAuthHeader = (value) => createHash2("sha256").update(value, "utf8").digest();
var quotaModeFor = (kept, refresh) => refresh ? "refresh" : kept ? "kept" : "plain";
var inFlightKeyFor = (baseUrl, apiKey, scope) => {
  const keyDigest = apiKey === null ? "none" : `key:${createHash2("sha256").update(apiKey, "utf8").digest("hex")}`;
  return JSON.stringify([scope, baseUrl, keyDigest]);
};
var createService = (options) => {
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
    env = process.env
  } = options;
  const expectedAuthDigest = digestAuthHeader(`Bearer ${token}`);
  const isAuthorized = (header) => {
    if (typeof header !== "string" || header.length === 0)
      return false;
    return timingSafeEqual(digestAuthHeader(header), expectedAuthDigest);
  };
  let server;
  let boundPort = port;
  let lastGoodCards = null;
  let lastGoodAt = null;
  let lastFreshAt = null;
  let quotaCacheGeneration = 0;
  const inFlightQuotas = new Map;
  const inFlightUsage = new Map;
  const invalidateQuotaCache = () => {
    quotaCacheGeneration += 1;
    inFlightQuotas.clear();
    inFlightUsage.clear();
    lastGoodCards = null;
    lastGoodAt = null;
    lastFreshAt = null;
  };
  let recoveryNotice = null;
  const loadConfig = async () => readConfig(configPath);
  const resolveKey = (config) => resolveEffectiveApiKey(config, env);
  const callUpstream = (baseUrl, apiKey, path, query) => requestUpstream({
    baseUrl,
    apiKey,
    path,
    query,
    timeoutMs: upstreamTimeoutMs,
    fetchImpl,
    now,
    ...maxUpstreamResponseBytes === undefined ? {} : { maxResponseBytes: maxUpstreamResponseBytes }
  });
  const upstreamError = (failure, endpoint) => ({
    kind: failure.kind,
    message: failure.message,
    ...failure.status === undefined ? {} : { status: failure.status },
    ...failure.retryAfterSeconds === undefined ? {} : { retryAfterSeconds: failure.retryAfterSeconds },
    endpoint
  });
  const buildConfigReport = (config, path) => {
    const resolved = resolveKey(config);
    return {
      configPath: path,
      baseUrl: config.baseUrl,
      host: config.host,
      loopback: config.loopback,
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
      issues: config.issues
    };
  };
  const fetchUsage = async (config, period) => {
    const resolved = resolveKey(config);
    const key = inFlightKeyFor(config.baseUrl, resolved.apiKey, period);
    let pending = inFlightUsage.get(key);
    if (!pending) {
      const runUsageFetch = async () => {
        const answer = await callUpstream(config.baseUrl, resolved.apiKey, "/v1/magpie/usage", { period });
        if (!answer.ok) {
          return { ok: false, error: upstreamError(answer.error, config.baseUrl) };
        }
        const decoded = decodeUsage(answer.value);
        if (!decoded.ok) {
          return {
            ok: false,
            error: { kind: "upstream-schema", endpoint: config.baseUrl, message: decoded.message }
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
            series: decoded.value.series
          }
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
  const fetchQuotas = async (config, opts) => {
    const { kept, refresh } = opts;
    const current = now();
    if (refresh && lastFreshAt !== null && lastGoodCards !== null && current - lastFreshAt < refreshMinIntervalMs) {
      const retryAfterSeconds = Math.max(1, Math.ceil((refreshMinIntervalMs - (current - lastFreshAt)) / 1000));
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
          cards: lastGoodCards
        }
      };
    }
    const mode = quotaModeFor(kept, refresh);
    const effectiveApiKey = resolveKey(config).apiKey;
    const key = inFlightKeyFor(config.baseUrl, effectiveApiKey, mode);
    let pending = inFlightQuotas.get(key);
    if (!pending) {
      const generation = quotaCacheGeneration;
      const runQuotaFetch = async () => {
        const answer = await callUpstream(config.baseUrl, effectiveApiKey, "/v1/magpie/quotas", kept && !refresh ? { kept: "1" } : {});
        if (!answer.ok) {
          return { ok: false, error: upstreamError(answer.error, config.baseUrl) };
        }
        const decoded = decodeQuotas(answer.value);
        if (!decoded.ok) {
          return {
            ok: false,
            error: { kind: "upstream-schema", endpoint: config.baseUrl, message: decoded.message }
          };
        }
        let cards = decoded.value;
        let stale = false;
        let asOf = current;
        let fromCache = kept && !refresh;
        if (kept && !refresh && cards.length === 0) {
          fromCache = false;
          if (generation === quotaCacheGeneration && lastGoodCards !== null) {
            cards = lastGoodCards;
            stale = true;
            asOf = lastGoodAt ?? current;
          } else {
            const full = await callUpstream(config.baseUrl, effectiveApiKey, "/v1/magpie/quotas", {});
            if (!full.ok) {
              return { ok: false, error: upstreamError(full.error, config.baseUrl) };
            }
            const fullDecoded = decodeQuotas(full.value);
            if (!fullDecoded.ok) {
              return {
                ok: false,
                error: { kind: "upstream-schema", endpoint: config.baseUrl, message: fullDecoded.message }
              };
            }
            cards = fullDecoded.value;
          }
        }
        if (generation === quotaCacheGeneration) {
          if (refresh)
            lastFreshAt = current;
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
            cards
          }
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
  const handle = async (requestUrl, response) => {
    const { pathname } = requestUrl;
    if (pathname === "/health") {
      writeJson(response, 200, { ok: true, name: SERVICE_NAME, apiVersion: SERVICE_API_VERSION });
      return;
    }
    if (pathname === "/config") {
      const { config, path } = await loadConfig();
      writeJson(response, 200, buildConfigReport(config, path));
      return;
    }
    if (pathname === "/config/raw") {
      const file = await readConfigFile(configPath);
      if (file.kind === "ok") {
        const config = parseConfigText(file.text).config;
        let values;
        if (config.issue === null) {
          values = {
            baseUrl: config.baseUrl,
            apiKey: config.apiKey,
            apiKeyEnv: config.apiKeyEnv,
            refreshSeconds: config.refreshSeconds,
            fontScale: config.fontScale,
            cardOrder: config.cardOrder,
            language: config.language,
            providerIcons: config.providerIcons,
            lowQuotaThresholds: config.lowQuotaThresholds
          };
        } else {
          values = {
            ...recoverConfigValues(file.text).values,
            cardOrder: readCardOrderLenient(file.text)
          };
        }
        const resolved = resolveKey(config);
        const report = {
          configPath,
          present: true,
          validity: config.validity,
          issue: config.issue,
          issues: config.issues,
          recovery: recoveryNotice,
          rawText: file.text,
          fromFile: true,
          revision: createHash2("sha256").update(file.text, "utf8").digest("hex"),
          apiKeySource: resolved.source,
          apiKeyEnvPresent: resolved.envPresent,
          values
        };
        writeJson(response, 200, report);
        return;
      }
      const defaults = { ...TEMPLATE_DEFAULTS, cardOrder: [] };
      if (file.kind === "missing") {
        const report = {
          configPath,
          present: false,
          validity: "missing",
          issue: null,
          issues: [],
          recovery: recoveryNotice,
          rawText: renderConfigTemplate([]),
          fromFile: false,
          revision: null,
          apiKeySource: "none",
          apiKeyEnvPresent: false,
          values: defaults
        };
        writeJson(response, 200, report);
        return;
      }
      const isNotRegular = file.kind === "not-regular";
      const errorCode = isNotRegular ? null : file.code;
      const issueCode = isNotRegular ? "config.fileNotRegular" : errorCode ? "config.fileUnreadableCode" : "config.fileUnreadable";
      const issueParams = errorCode ? { errorCode } : undefined;
      const message = isNotRegular ? "The config path is not a regular file." : `The config file could not be read (${errorCode ?? "unknown error"}).`;
      const report = {
        configPath,
        present: false,
        validity: "unreadable",
        issue: { kind: "unreadable", code: issueCode, ...issueParams ? { params: issueParams } : {}, message },
        issues: [
          {
            field: "document",
            kind: "unreadable",
            code: issueCode,
            ...issueParams ? { params: issueParams } : {},
            message
          }
        ],
        recovery: recoveryNotice,
        rawText: renderConfigTemplate([]),
        fromFile: false,
        revision: null,
        apiKeySource: "none",
        apiKeyEnvPresent: false,
        values: defaults
      };
      writeJson(response, 200, report);
      return;
    }
    if (pathname === "/v1/magpie/usage") {
      const raw = requestUrl.searchParams.get("period") ?? "today";
      if (!isPeriod(raw)) {
        fail(response, "bad-request", { message: "period must be one of today, 7d, 30d." });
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
    if (pathname === "/v1/magpie/quotas") {
      const kept = requestUrl.searchParams.get("kept") === "1";
      const refresh = requestUrl.searchParams.get("refresh") === "1";
      const { config } = await loadConfig();
      const result = await fetchQuotas(config, { kept, refresh });
      if (!result.ok) {
        fail(response, result.error.kind, result.error);
        return;
      }
      writeJson(response, 200, result.value);
      return;
    }
    if (pathname === "/v1/magpie/snapshot") {
      const raw = requestUrl.searchParams.get("period") ?? "today";
      if (!isPeriod(raw)) {
        fail(response, "bad-request", { message: "period must be one of today, 7d, 30d." });
        return;
      }
      const kept = requestUrl.searchParams.get("kept") === "1";
      const refresh = requestUrl.searchParams.get("refresh") === "1";
      const { config, path } = await loadConfig();
      const configReport = buildConfigReport(config, path);
      const [usage, quotas] = await Promise.all([
        fetchUsage(config, raw),
        fetchQuotas(config, { kept, refresh })
      ]);
      const report = { config: configReport, usage, quotas };
      writeJson(response, 200, report);
      return;
    }
    writeJson(response, 404, { error: "not-found" });
  };
  const failWrite = (response, error) => {
    if (error instanceof ConfigWriteError) {
      if (error.code === "conflict") {
        fail(response, "config-conflict", { message: error.message });
        return;
      }
      fail(response, "internal", { message: error.message });
      return;
    }
    fail(response, "internal", { message: "The config file could not be written." });
  };
  const handleConfigWrite = async (pathname, request, response) => {
    const maxBytes = pathname === "/config/save" ? MAX_SAVE_BODY_BYTES : MAX_ORDER_BODY_BYTES;
    const body = await readBody(request, maxBytes);
    if (!body.ok) {
      fail(response, "bad-request", { message: `The body must be JSON under ${maxBytes} bytes.` });
      return;
    }
    if (pathname === "/config/create") {
      const order = parseCreateBody(body.text);
      if (order === null) {
        fail(response, "bad-request", {
          message: `order, when present, must be an array of 0 to ${MAX_CARD_ORDER} strings, each 1 to ${MAX_CARD_ORDER_KEY} characters.`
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
    if (pathname === "/config/test") {
      let value = {};
      if (body.text.trim() !== "") {
        let parsed;
        try {
          parsed = JSON.parse(body.text);
        } catch {
          parsed = undefined;
        }
        if (!isRecord3(parsed)) {
          fail(response, "bad-request", { message: "The test body must be a JSON object." });
          return;
        }
        value = parsed;
      }
      const { config: current } = await loadConfig();
      let baseUrl = current.baseUrl;
      if (value.baseUrl !== undefined) {
        if (typeof value.baseUrl !== "string") {
          fail(response, "bad-request", { message: "baseUrl must be a string." });
          return;
        }
        const endpoint = normaliseBaseUrl(value.baseUrl);
        if (!endpoint.ok) {
          fail(response, "bad-request", { message: endpoint.message });
          return;
        }
        baseUrl = endpoint.baseUrl;
      }
      let apiKey = current.apiKey;
      if (value.apiKey !== undefined) {
        const parsedKey = parseApiKeyValue(value.apiKey);
        if (!parsedKey.ok) {
          fail(response, "bad-request", { message: parsedKey.message });
          return;
        }
        apiKey = parsedKey.value;
      }
      let apiKeyEnv = current.apiKeyEnv;
      if (value.apiKeyEnv !== undefined) {
        const parsedEnv = parseApiKeyEnvValue(value.apiKeyEnv);
        if (!parsedEnv.ok) {
          fail(response, "bad-request", { message: parsedEnv.message });
          return;
        }
        apiKeyEnv = parsedEnv.value;
      }
      const resolved = resolveKey({ apiKey, apiKeyEnv });
      if (resolved.envMissing && resolved.apiKey === null) {
        const report = {
          ok: false,
          status: "env-missing",
          endpoint: baseUrl,
          keySource: "none",
          apiKeyEnv: resolved.envName,
          envMissing: true,
          message: `Environment variable ${resolved.envName} is not set or is empty.`
        };
        writeJson(response, 200, report);
        return;
      }
      const answer = await callUpstream(baseUrl, resolved.apiKey, "/v1/magpie/usage", { period: "today" });
      if (!answer.ok) {
        const status = answer.error.kind === "upstream-unauthorized" || answer.error.kind === "upstream-forbidden" ? "auth-failed" : answer.error.kind === "upstream-timeout" ? "timeout" : answer.error.kind === "upstream-network" ? "unreachable" : "upstream-error";
        const report = {
          ok: false,
          status,
          endpoint: baseUrl,
          keySource: resolved.source,
          apiKeyEnv: resolved.envName,
          envMissing: resolved.envMissing,
          ...answer.error.status === undefined ? {} : { httpStatus: answer.error.status },
          errorKind: answer.error.kind,
          message: answer.error.message
        };
        writeJson(response, 200, report);
        return;
      }
      const decoded = decodeUsage(answer.value);
      if (!decoded.ok) {
        const report = {
          ok: false,
          status: "upstream-error",
          endpoint: baseUrl,
          keySource: resolved.source,
          apiKeyEnv: resolved.envName,
          envMissing: resolved.envMissing,
          errorKind: "upstream-schema",
          message: decoded.message
        };
        writeJson(response, 200, report);
        return;
      }
      const report = {
        ok: true,
        status: "ok",
        endpoint: baseUrl,
        keySource: resolved.source,
        apiKeyEnv: resolved.envName,
        envMissing: resolved.envMissing,
        message: "Connected to the gateway."
      };
      writeJson(response, 200, report);
      return;
    }
    if (pathname === "/config/save") {
      let value;
      try {
        value = JSON.parse(body.text);
      } catch {
        value = undefined;
      }
      if (!isRecord3(value)) {
        fail(response, "bad-request", { message: "The save body must be a JSON object." });
        return;
      }
      for (const key of ["expectedText", "expectedRevision"]) {
        const raw = value[key];
        if (raw !== undefined && raw !== null && typeof raw !== "string") {
          fail(response, "bad-request", { message: `${key}, when present, must be a string or null.` });
          return;
        }
      }
      const expectedText = value.expectedText;
      const expectedRevision = value.expectedRevision;
      const hooks = beforeConfigPublish === undefined ? undefined : { beforePublish: beforeConfigPublish };
      let saved;
      try {
        if (value.mode === "form") {
          const validated = validateConfigSettingsValues(value.values);
          if (!validated.ok) {
            fail(response, "bad-request", { message: validated.message });
            return;
          }
          const before = await loadConfig();
          saved = await saveConfigForm(configPath, validated.value, { expectedText, expectedRevision, hooks });
          if (validated.value.baseUrl !== before.config.baseUrl || validated.value.apiKey !== before.config.apiKey || (validated.value.apiKeyEnv ?? null) !== before.config.apiKeyEnv) {
            invalidateQuotaCache();
          }
        } else if (value.mode === "raw") {
          if (typeof value.text !== "string") {
            fail(response, "bad-request", { message: "text must be a string in raw mode." });
            return;
          }
          const validated = validateRawConfigText(value.text);
          if (!validated.ok) {
            fail(response, "bad-request", { message: validated.message });
            return;
          }
          const before = await loadConfig();
          saved = await saveConfigRaw(configPath, value.text, { expectedText, expectedRevision, hooks });
          if (validated.values.baseUrl !== before.config.baseUrl || validated.values.apiKey !== before.config.apiKey || (validated.values.apiKeyEnv ?? null) !== before.config.apiKeyEnv) {
            invalidateQuotaCache();
          }
        } else {
          fail(response, "bad-request", { message: 'mode must be "form" or "raw".' });
          return;
        }
      } catch (error) {
        failWrite(response, error);
        return;
      }
      if (saved.recovery)
        recoveryNotice = saved.recovery;
      writeJson(response, 200, { ok: true, recovery: saved.recovery ?? null });
      return;
    }
    const order = parseOrderBody(body.text);
    if (order === null) {
      fail(response, "bad-request", {
        message: `order must be an array of 1 to ${MAX_CARD_ORDER} strings, each 1 to ${MAX_CARD_ORDER_KEY} characters.`
      });
      return;
    }
    try {
      const saved = await saveCardOrder(configPath, order, beforeConfigPublish === undefined ? undefined : { beforePublish: beforeConfigPublish });
      if (saved.recovery)
        recoveryNotice = saved.recovery;
      writeJson(response, 200, { ok: true, order: saved.order, recovery: saved.recovery });
    } catch (error) {
      failWrite(response, error);
    }
  };
  return {
    get url() {
      return `http://127.0.0.1:${boundPort}`;
    },
    async start() {
      if (server)
        return;
      const next = createServer((request, response) => {
        if (!isAuthorized(request.headers.authorization)) {
          writeJson(response, 401, { error: "unauthorized" });
          return;
        }
        const method = request.method ?? "GET";
        let url;
        try {
          url = new URL(request.url ?? "/", "http://127.0.0.1");
        } catch {
          request.resume();
          fail(response, "bad-request", { message: "Invalid request URL." });
          return;
        }
        if (method === "GET") {
          handle(url, response).catch(() => {
            if (!response.headersSent)
              fail(response, "internal");
            else
              response.end();
          });
          return;
        }
        if (method === "POST" && (url.pathname === "/config/order" || url.pathname === "/config/create" || url.pathname === "/config/save" || url.pathname === "/config/test")) {
          handleConfigWrite(url.pathname, request, response).catch(() => {
            if (!response.headersSent)
              fail(response, "internal");
            else
              response.end();
          });
          return;
        }
        request.resume();
        response.setHeader("Allow", "GET, POST");
        writeJson(response, 405, { error: "method-not-allowed" });
      });
      await new Promise((resolve, reject) => {
        next.once("error", reject);
        next.listen(port, "127.0.0.1", () => {
          next.off("error", reject);
          resolve();
        });
      });
      const address = next.address();
      if (address && typeof address === "object")
        boundPort = address.port;
      server = next;
    },
    async stop() {
      const current = server;
      server = undefined;
      if (!current)
        return;
      await new Promise((resolve) => current.close(() => resolve()));
    }
  };
};

// src/service/main.ts
var port = Number(process.env.OPENCHAMBER_SERVICE_PORT);
var token = process.env.OPENCHAMBER_SERVICE_TOKEN ?? "";
if (!Number.isInteger(port) || port <= 0 || port > 65535 || token === "") {
  console.error("OPENCHAMBER_SERVICE_PORT and OPENCHAMBER_SERVICE_TOKEN are required");
  process.exit(1);
}
var service = createService({ port, token });
service.start().catch((error) => {
  console.error("Local service failed to start:", error);
  process.exit(1);
});
var shutdown = () => {
  service.stop().then(() => process.exit(0));
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
