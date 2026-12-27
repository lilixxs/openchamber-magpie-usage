// The panel against a fake OpenChamber host: the bridge's requests, errors,
// period and refresh behaviour, card order and expansion, repeated snapshots,
// and host/config language. No HTTP, no real host, no user config directory.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { Window } from 'happy-dom';
import { HostRequestError } from '@openchamber/sdk';
import type {
  GuestRequest,
  GuestRequestResult,
  HostClient,
  HostReadyContext,
  HostRequestErrorCode,
  HostThemeTokens,
  ServiceStatus,
} from '@openchamber/sdk';

import { effectiveRefreshSeconds, mountPanel, type PanelHandle } from '../src/panel/app.ts';
import ar from '../panel/locales/ar.json';
import {
  cardOrderKeys,
  type ConfigRawReport,
  type ConfigReport,
  type ConfigSettingsValues,
  type QuotaCard,
  type QuotaReport,
  type QuotaWindow,
  type SnapshotReport,
  type UsageReport,
} from '../src/shared/magpie.ts';

/* -------------------------------------------------------------------------- */
/* DOM                                                                        */
/* -------------------------------------------------------------------------- */

let dom: Window;
let root: HTMLElement;
let handle: PanelHandle | null = null;

const installGlobals = (window: Window): void => {
  const globals = globalThis as unknown as Record<string, unknown>;
  globals.window = window;
  globals.document = window.document;
  globals.HTMLElement = window.HTMLElement;
  globals.Element = window.Element;
  globals.Node = window.Node;
  globals.HTMLStyleElement = window.HTMLStyleElement;
  globals.HTMLButtonElement = window.HTMLButtonElement;
  globals.HTMLImageElement = window.HTMLImageElement;
};

beforeEach(() => {
  dom = new Window({ url: 'https://openchamber.test/' });
  // Mirrors panel/index.html so a fallback to English is observable.
  dom.document.documentElement.lang = 'en';
  installGlobals(dom);
  root = dom.document.createElement('div') as unknown as HTMLElement;
  root.id = 'root';
  (dom.document.body as unknown as HTMLElement).append(root);
});

afterEach(() => {
  handle?.dispose();
  handle = null;
  dom.close();
});

/** Lets every pending microtask settle; the fake host answers without I/O. */
const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/** Several ticks in a row, so a whole request cycle settles before asserting. */
const drain = async (): Promise<void> => {
  for (let index = 0; index < 10; index += 1) await tick();
};

/** The resolved icon name of every card's mark handle, in list order. */
const marks = (): string[] =>
  [...root.querySelectorAll<HTMLElement>('.quo-logo')].map((node) => node.dataset.logo ?? '');

const start = (host: FakeHost, context: Partial<HostReadyContext> = {}): PanelHandle => {
  const mounted = mountPanel({ host: host.client, root });
  handle = mounted;
  host.emitReady(context);
  return mounted;
};

const text = (node: Element | null): string => node?.textContent ?? '';

const banner = (): HTMLElement => root.querySelector('.banner') as HTMLElement;
const bannerText = (): HTMLElement => root.querySelector('.banner-text') as HTMLElement;

const badge = (): HTMLElement => root.querySelector('.badge-slot .oc-sdk-badge') as HTMLElement;

const periodButton = (period: string): HTMLButtonElement =>
  root.querySelector(`[data-period="${period}"]`) as HTMLButtonElement;

const cardKeys = (): string[] =>
  [...root.querySelectorAll<HTMLElement>('.quo-card[data-key]')].map((node) => node.dataset.key ?? '');

const pressKey = (index: number, key: string): void => {
  const logo = root.querySelectorAll<HTMLButtonElement>('.quo-logo')[index];
  if (!logo) throw new Error(`no logo at ${index}`);
  const event = new dom.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
  logo.dispatchEvent(event as unknown as Event);
};

const summary = (index: number): HTMLButtonElement =>
  root.querySelectorAll<HTMLButtonElement>('.quo-summary')[index] as HTMLButtonElement;

const usageOnly = (answer: Reply): Responder => (request) =>
  request.path === '/v1/magpie/usage' ? answer : respondOk(request);

/**
 * Serves `/config` and the matching `/config/raw` from one report, so the
 * Settings modal and the panel header always agree about the file. A function
 * is read on every call, so a test can flip the file state mid-flight.
 */
const servingConfig = (config: ConfigReport | (() => ConfigReport)): Responder => (request) => {
  const report = typeof config === 'function' ? config() : config;
  switch (request.path) {
    case '/config':
      return json(report);
    case '/config/raw':
      return json(rawReport(report));
    default:
      return respondOk(request);
  }
};

const withConfig = servingConfig;

/* -------------------------------------------------------------------------- */
/* Fake host                                                                  */
/* -------------------------------------------------------------------------- */

const THEME_TOKENS: HostThemeTokens = {
  background: '#101010',
  elevated: '#202020',
  foreground: '#f0f0f0',
  muted: '#a0a0a0',
  subtle: '#303030',
  border: '#404040',
  hover: '#505050',
  selection: '#606060',
  focus: '#707070',
  primary: '#808080',
  mutedSurface: '#909090',
  elevatedForeground: '#f0f0f0',
  active: '#a0a0a0',
  selectionForeground: '#ffffff',
  primaryForeground: '#000000',
  primaryText: '#ffffff',
  successText: '#00ff00',
  warningText: '#ffff00',
  errorText: '#ff0000',
  infoText: '#0000ff',
  success: '#00ff00',
  warning: '#ffff00',
  error: '#ff0000',
  info: '#0000ff',
  font: 'system-ui',
  mono: 'monospace',
  radius: '6px',
};

const readyContext = (overrides: Partial<HostReadyContext> = {}): HostReadyContext => ({
  theme: { mode: 'dark', tokens: THEME_TOKENS },
  locale: 'en',
  directory: null,
  session: null,
  surface: 'panel',
  connection: { connected: true, account: 'tester' },
  settings: {},
  item: null,
  ...overrides,
});

type Reply = { status?: number; body: string } | Error;
type Responder = (request: GuestRequest) => Reply | Promise<Reply>;

type StorageState = {
  values: Map<string, unknown>;
  getKeys: string[];
  getCalls: number;
  setCalls: number;
  getError: Error | null;
  setError: Error | null;
  /** When set, a `get` waits for it before answering; lets a test interleave a config read. */
  getGate: Promise<void> | null;
};

type HostState = {
  reply: Responder;
  status: ServiceStatus | Error;
  storage: StorageState;
  clipboard: string[];
  clipboardError: Error | null;
  /** Every URL handed to `host.openUrl`, in call order. */
  openedUrls: string[];
};

type FakeHost = {
  client: HostClient;
  requests: GuestRequest[];
  state: HostState;
  emitReady(overrides?: Partial<HostReadyContext>): void;
  readyListeners(): number;
};

const makeHost = (reply: Responder = respondSnapshot): FakeHost => {
  const state: HostState = {
    reply,
    status: 'ready',
    storage: {
      values: new Map<string, unknown>(),
      getKeys: [],
      getCalls: 0,
      setCalls: 0,
      getError: null,
      setError: null,
      getGate: null,
    },
    clipboard: [],
    clipboardError: null,
    openedUrls: [],
  };
  const requests: GuestRequest[] = [];
  const listeners = new Set<(context: HostReadyContext) => void>();

  const client = {
    serviceRequest: async (request: GuestRequest): Promise<GuestRequestResult> => {
      requests.push({ ...request, ...(request.query ? { query: { ...request.query } } : {}) });
      const answer = await state.reply(request);
      if (answer instanceof Error) throw answer;
      return { status: answer.status ?? 200, body: answer.body };
    },
    serviceStatus: async (): Promise<{ status: ServiceStatus }> => {
      if (state.status instanceof Error) throw state.status;
      return { status: state.status };
    },
    storage: {
      get: async (key: string): Promise<unknown> => {
        state.storage.getKeys.push(key);
        state.storage.getCalls += 1;
        if (state.storage.getError) throw state.storage.getError;
        if (state.storage.getGate) await state.storage.getGate;
        return state.storage.values.get(key);
      },
      set: async (key: string, value: unknown): Promise<void> => {
        state.storage.setCalls += 1;
        if (state.storage.setError) throw state.storage.setError;
        state.storage.values.set(key, value);
      },
      delete: async (key: string): Promise<void> => {
        state.storage.values.delete(key);
      },
      keys: async (): Promise<string[]> => [...state.storage.values.keys()].sort(),
    },
    writeClipboard: async (text: string): Promise<void> => {
      if (state.clipboardError) throw state.clipboardError;
      state.clipboard.push(text);
    },
    openUrl: async (url: string): Promise<void> => {
      state.openedUrls.push(url);
    },
    onReady: (listener: (context: HostReadyContext) => void): (() => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  } as unknown as HostClient;

  return {
    client,
    requests,
    state,
    emitReady: (overrides = {}) => {
      const context = readyContext(overrides);
      for (const listener of [...listeners]) listener(context);
    },
    readyListeners: () => listeners.size,
  };
};

/* -------------------------------------------------------------------------- */
/* Payloads                                                                   */
/* -------------------------------------------------------------------------- */

const json = (value: unknown, status = 200): Reply => ({ status, body: JSON.stringify(value) });

const configReport = (overrides: Partial<ConfigReport> = {}): ConfigReport => {
  const apiKeyEnv = overrides.apiKeyEnv ?? null;
  const apiKeyConfigured = overrides.apiKeyConfigured ?? true;
  const apiKeyEnvPresent = overrides.apiKeyEnvPresent ?? (apiKeyEnv !== null);
  const apiKeySource =
    overrides.apiKeySource ??
    (apiKeyEnv !== null && apiKeyEnvPresent ? 'env' : apiKeyConfigured ? 'config' : 'none');
  return {
    configPath: '/home/tester/.config/openchamber-magpie-usage/config.jsonc',
    baseUrl: 'https://magpie.test',
    host: 'magpie.test',
    loopback: false,
    apiKeyConfigured,
    apiKeyEnv,
    apiKeySource,
    apiKeyEnvPresent,
    refreshSeconds: 60,
    fontScale: 100,
    fontScaleInvalid: false,
    cardOrder: [],
    cardOrderInvalid: false,
    language: 'auto',
    languageInvalid: false,
    providerIcons: {},
    lowQuotaThresholds: {},
    recovery: null,
    source: 'file',
    present: true,
    validity: 'valid',
    issue: null,
    issues: [],
    ...overrides,
  };
};

/** The plaintext sample key the fake `/config/raw` carries; never a real secret. */
const SAMPLE_KEY = 'sk-test-sample';

/** SHA-256 hex digest, the same way the service computes a file's revision. */
const revisionOf = (rawText: string): string =>
  createHash('sha256').update(rawText, 'utf8').digest('hex');

/** A config.jsonc text matching a report: one comment, one unknown key, the values. */
const rawTextFor = (config: ConfigReport): string =>
  [
    '{',
    '  // fake host config used by the panel tests',
    `  "baseUrl": ${JSON.stringify(config.baseUrl)},`,
    `  "apiKey": ${JSON.stringify(config.apiKeyConfigured && config.apiKeySource !== 'env' ? SAMPLE_KEY : null)},`,
    `  "apiKeyEnv": ${JSON.stringify(config.apiKeyEnv ?? null)},`,
    '  "unknownKeep": { "note": "kept verbatim" },',
    `  "refreshSeconds": ${config.refreshSeconds ?? 60},`,
    `  "fontScale": ${config.fontScale ?? 100},`,
    `  "language": ${JSON.stringify(config.language ?? 'auto')},`,
    `  "providerIcons": ${JSON.stringify(config.providerIcons ?? {})},`,
    `  "lowQuotaThresholds": ${JSON.stringify(config.lowQuotaThresholds ?? {})},`,
    `  "cardOrder": ${JSON.stringify(config.cardOrder ?? [])}`,
    '}',
  ].join('\n');

/**
 * The `/config/raw` answer for a report, so the Settings modal and the panel
 * header always describe the same file. Lenient fields fall back the way the
 * service does when a report omits them. The revision is the digest of the
 * exact text served, and `null` when the file is not on disk.
 */
const rawReport = (config: ConfigReport): ConfigRawReport => {
  const rawText = rawTextFor(config);
  const rawApiKey = config.apiKeyConfigured && config.apiKeySource !== 'env' ? SAMPLE_KEY : null;
  return {
    configPath: config.configPath,
    present: config.present,
    validity: config.validity,
    issue: config.issue,
    issues: config.issues,
    recovery: config.recovery,
    rawText,
    fromFile: config.present,
    revision: config.present ? revisionOf(rawText) : null,
    apiKeySource: config.apiKeySource,
    apiKeyEnvPresent: config.apiKeyEnvPresent,
    values: {
      baseUrl: config.baseUrl,
      apiKey: rawApiKey,
      apiKeyEnv: config.apiKeyEnv ?? null,
      refreshSeconds: config.refreshSeconds ?? 60,
      fontScale: config.fontScale ?? 100,
      cardOrder: config.cardOrder ?? [],
      language: config.language ?? 'auto',
      providerIcons: config.providerIcons ?? {},
      lowQuotaThresholds: config.lowQuotaThresholds ?? {},
    },
  };
};

const usageReport = (period = 'today', overrides: Partial<UsageReport> = {}): UsageReport => ({
  endpoint: 'https://magpie.test',
  host: 'magpie.test',
  loopback: false,
  fetchedAt: '2026-11-01T00:00:00.000Z',
  period,
  since: '2026-11-01T00:00:00.000Z',
  totals: {
    calls: 10,
    errors: 2,
    retried: 1,
    loops: 0,
    input: 1000,
    output: 500,
    cacheRead: 2000,
    cacheWrite: 0,
    reasoning: 0,
    cost: 1.234,
    unpriced: 0,
    credits: 3.5,
    credited: 0,
  },
  series: [
    {
      label: 'today',
      time: '2026-11-01T00:00:00.000Z',
      calls: 10,
      input: 1000,
      output: 500,
      cacheRead: 2000,
      cacheWrite: 0,
      cost: 1.234,
    },
  ],
  ...overrides,
});

const quotaWindow = (overrides: Partial<QuotaWindow> = {}): QuotaWindow => ({
  name: null,
  used: null,
  remaining: null,
  amount: null,
  limit: null,
  unit: null,
  display: null,
  resetsAt: null,
  runsOutAt: null,
  runsOut: null,
  pool: null,
  unlimited: false,
  ...overrides,
});

const quotaCards = (): QuotaCard[] => [
  {
    provider: 'r-magpie/deepseek',
    name: 'DeepSeek',
    kind: 'balance',
    plan: null,
    user: null,
    balance: '¥21.08',
    error: null,
    readAt: null,
    from: null,
    windows: [],
  },
  {
    provider: 'r-magpie/openrouter',
    name: 'OpenRouter',
    kind: 'balance',
    plan: null,
    user: null,
    balance: '$5.00',
    error: null,
    readAt: null,
    from: null,
    windows: [],
  },
  {
    provider: 'r-magpie/opencode-go',
    name: 'OpenCode Go',
    kind: 'plan',
    plan: 'Go',
    user: null,
    balance: null,
    error: null,
    readAt: null,
    from: null,
    windows: [quotaWindow({ name: '5 hours', used: 0, remaining: 100 })],
  },
];

const quotaReport = (overrides: Partial<QuotaReport> = {}): QuotaReport => ({
  endpoint: 'https://magpie.test',
  host: 'magpie.test',
  loopback: false,
  fetchedAt: '2026-11-01T00:00:00.000Z',
  kept: true,
  throttled: false,
  stale: false,
  asOf: '2026-11-01T00:00:00.000Z',
  cards: quotaCards(),
  ...overrides,
});

const snapshotReport = (overrides: Partial<SnapshotReport> = {}): SnapshotReport => ({
  config: configReport(),
  usage: { ok: true, value: usageReport('today') },
  quotas: { ok: true, value: quotaReport({ kept: true }) },
  ...overrides,
});

const respondSnapshot: Responder = (request) => {
  if (request.path === '/v1/magpie/snapshot') {
    const refresh = request.query?.refresh === '1';
    return json(
      snapshotReport({
        usage: { ok: true, value: usageReport(request.query?.period ?? 'today') },
        quotas: {
          ok: true,
          value: quotaReport(
            refresh ? { kept: false, throttled: true, stale: true } : { kept: true },
          ),
        },
      }),
    );
  }
  return respondOk(request);
};

const respondOk: Responder = (request) => {
  switch (request.path) {
    case '/config':
      return json(configReport());
    case '/v1/magpie/usage':
      return json(usageReport(request.query?.period ?? 'today'));
    case '/v1/magpie/quotas':
      return json(quotaReport(request.query?.refresh === '1'
        ? { kept: false, throttled: true, stale: true }
        : { kept: true }));
    case '/config/order': {
      const body = request.body ? (JSON.parse(request.body) as { order?: string[] }) : {};
      return json({ ok: true, order: body.order ?? [], recovery: null });
    }
    case '/config/create':
      return json({ ok: true, created: true, present: true });
    case '/config/raw':
      return json(rawReport(configReport()));
    case '/config/save':
      return json({ ok: true, recovery: null });
    default:
      return json({}, 404);
  }
};

/* -------------------------------------------------------------------------- */
/* Smoke                                                                      */
/* -------------------------------------------------------------------------- */

describe('panel first paint', () => {
  test('asks the host for a combined snapshot, then renders config, usage and quotas', async () => {
    const host = makeHost();
    start(host);
    await drain();

    expect(host.requests.map((request) => [request.method, request.path, request.query])).toEqual([
      ['GET', '/v1/magpie/snapshot', { period: 'today', kept: '1' }],
    ]);

    const values = [...root.querySelectorAll('.kpi .kpi-value')].map((node) => node.textContent);
    // The token tile counts cache read and written by default: 1000 + 2000 + 500.
    expect(values).toEqual(['3.5k', '66.7%', '10', '≈$1.23', '3.5']);
    expect([...root.querySelectorAll('.quo-card .quo-name')].map((node) => node.textContent)).toEqual([
      'DeepSeek',
      'OpenRouter',
      'OpenCode Go',
    ]);
  });
});

/* -------------------------------------------------------------------------- */
/* Provider icons                                                             */
/* -------------------------------------------------------------------------- */

describe('provider icons', () => {
  const cardNames = (): string[] =>
    [...root.querySelectorAll('.quo-card .quo-name')].map((node) => node.textContent);

  test('a delayed /config with overrides re-skins the open cards in place', async () => {
    const host = makeHost();
    start(host);
    await drain();

    const nativeOpenRouter = marks()[1];
    expect(nativeOpenRouter).not.toBe('');
    const openBefore = [...root.querySelectorAll<HTMLElement>('.quo-card')].map((node) => node.dataset.open);
    expect(openBefore.slice(0, 2)).toEqual(['true', 'true']);

    // The next cycle's /config answer is delayed while the cards stay on screen.
    let releaseConfig!: () => void;
    const configGate = new Promise<void>((resolve) => {
      releaseConfig = resolve;
    });
    host.state.reply = (request) => {
      if (request.path === '/config') {
        return configGate.then(() => json(configReport({ providerIcons: { openrouter: 'kimi' } })));
      }
      return respondOk(request);
    };
    (root.querySelector('.refresh-slot button') as HTMLButtonElement).click();
    // A few settlement rounds: the request is issued, nothing has applied yet.
    await tick();
    await tick();

    // The cards keep their current render; the override is not applied early.
    expect(marks()[1]).toBe(nativeOpenRouter);
    expect(cardNames()).toEqual(['DeepSeek', 'OpenRouter', 'OpenCode Go']);

    releaseConfig();
    await drain();

    // The existing card's mark resolved through the override, in place.
    expect(marks()[1]).toBe('kimi');
    expect(cardNames()).toEqual(['DeepSeek', 'OpenRouter', 'OpenCode Go']);
    // Order and open state survived the swap.
    expect([...root.querySelectorAll<HTMLElement>('.quo-card')].map((node) => node.dataset.open)).toEqual(
      openBefore,
    );
  });

  test('a removed or invalid override falls back to the normal chain', async () => {
    const host = makeHost();
    start(host);
    await drain();
    const nativeOpenRouter = marks()[1];
    expect(nativeOpenRouter).not.toBe('');

    host.state.reply = withConfig(configReport({ providerIcons: { openrouter: 'kimi' } }));
    (root.querySelector('.refresh-slot button') as HTMLButtonElement).click();
    await drain();
    expect(marks()[1]).toBe('kimi');

    host.state.reply = withConfig(configReport({ providerIcons: {} }));
    (root.querySelector('.refresh-slot button') as HTMLButtonElement).click();
    await drain();
    expect(marks()[1]).toBe(nativeOpenRouter);

    host.state.reply = withConfig(configReport({ providerIcons: { openrouter: '__missing-icon__' } }));
    (root.querySelector('.refresh-slot button') as HTMLButtonElement).click();
    await drain();
    expect(marks()[1]).toBe(nativeOpenRouter);
  });

  test('a card the bundle has no mark for keeps the generic glyph', async () => {
    const host = makeHost((request) => {
      if (request.path === '/v1/magpie/quotas') {
        return json(
          quotaReport({
            cards: [
              quotaCards()[0]!,
              {
                provider: 'r-magpie/our-free-model',
                name: 'Mystery',
                kind: 'plan',
                plan: null,
                user: null,
                balance: null,
                error: null,
                readAt: null,
                from: null,
                windows: [],
              },
            ],
          }),
        );
      }
      return respondOk(request);
    });
    start(host);
    await drain();
    expect(marks()[1]).toBe('generic');

    // The mark itself still rendered something, not a broken image.
    expect(root.querySelectorAll('.quo-logo')[1]?.firstElementChild).not.toBeNull();
  });

  test("the gateway's own icon labels a custom channel", async () => {
    // A relay the generated mapping does not know, but the gateway names its
    // mark: the card must show what magpie's own panel shows.
    const relayCard: QuotaCard = {
      ...quotaCards()[1]!,
      provider: 'r-magpie/my-relay',
      name: 'My Relay',
      icon: 'deepseek-color',
    };
    const host = makeHost((request) =>
      request.path === '/v1/magpie/quotas' ? json(quotaReport({ cards: [relayCard] })) : respondOk(request),
    );
    start(host);
    await drain();

    expect(marks()).toEqual(['deepseek-color']);
    const logo = root.querySelector<HTMLElement>('.quo-logo');
    expect(logo?.dataset.provider).toBe('r-magpie/my-relay');
    expect(logo?.dataset.icon).toBe('deepseek-color');
  });

  test('a /config override re-skins a card that carries a gateway icon', async () => {
    const relayCard: QuotaCard = {
      ...quotaCards()[1]!,
      provider: 'r-magpie/my-relay',
      name: 'My Relay',
      icon: 'deepseek-color',
    };
    let overrides: Record<string, string> = {};
    const host = makeHost((request) => {
      if (request.path === '/config') return json(configReport({ providerIcons: overrides }));
      if (request.path === '/config/raw') {
        return json(rawReport(configReport({ providerIcons: overrides })));
      }
      if (request.path === '/v1/magpie/quotas') return json(quotaReport({ cards: [relayCard] }));
      return respondOk(request);
    });
    start(host);
    await drain();
    expect(marks()).toEqual(['deepseek-color']);

    overrides = { 'my-relay': 'kimi' };
    (root.querySelector('.refresh-slot button') as HTMLButtonElement).click();
    await drain();
    expect(marks()).toEqual(['kimi']);

    // The gateway's own name stays on the handle, so removing the override
    // restores it instead of collapsing to the generic glyph.
    expect(root.querySelector<HTMLElement>('.quo-logo')?.dataset.icon).toBe('deepseek-color');
    overrides = {};
    (root.querySelector('.refresh-slot button') as HTMLButtonElement).click();
    await drain();
    expect(marks()).toEqual(['deepseek-color']);
  });

  test('prototype-named providers resolve from own override properties safely', async () => {
    const overrides = JSON.parse(
      '{"__proto__":"kimi","constructor":"commandcode"}',
    ) as Record<string, string>;
    const prototypeCard = (provider: string, name: string): QuotaCard => ({
      provider,
      name,
      kind: 'plan',
      plan: null,
      user: null,
      balance: null,
      error: null,
      readAt: null,
      from: null,
      windows: [],
    });
    const host = makeHost((request) => {
      if (request.path === '/config') return json(configReport({ providerIcons: overrides }));
      if (request.path === '/v1/magpie/quotas') {
        return json(
          quotaReport({
            cards: [
              prototypeCard('r-magpie/__proto__', 'Proto'),
              prototypeCard('r-magpie/constructor', 'Ctor'),
              prototypeCard('r-magpie/plain-unmapped', 'Plain'),
            ],
          }),
        );
      }
      return respondOk(request);
    });
    start(host);
    await drain();

    const marksOnScreen = marks();
    expect(marksOnScreen[0]).toBe('kimi');
    expect(marksOnScreen[1]).toBe('commandcode');
    expect(marksOnScreen[2]).toBe('generic');
    // The panel did not mutate anything through the prototype chain.
    expect(Object.getPrototypeOf({})).toBe(Object.prototype);
    expect('kimi' in ({} as Record<string, unknown>)).toBe(false);
  });

  test('markNode renders colour icons as img.quo-mark and generic as span.quo-mask', async () => {
    const relayCard: QuotaCard = {
      ...quotaCards()[1]!,
      provider: 'r-magpie/custom-color',
      name: 'Custom Color',
      icon: 'deepseek-color',
    };
    const genericCard: QuotaCard = {
      ...quotaCards()[1]!,
      provider: 'r-magpie/plain-unknown',
      name: 'Plain Unknown',
      icon: null,
    };
    const host = makeHost((request) =>
      request.path === '/v1/magpie/quotas'
        ? json(quotaReport({ cards: [relayCard, genericCard] }))
        : respondOk(request),
    );
    start(host);
    await drain();

    const logos = [...root.querySelectorAll<HTMLElement>('.quo-logo')];
    expect(logos[0]?.querySelector('img.quo-mark')?.getAttribute('src')).toMatch(
      /^data:image\/svg\+xml;/,
    );
    expect(logos[0]?.querySelector('span.quo-mask')).toBeNull();
    expect(logos[1]?.querySelector('span.quo-mask')).not.toBeNull();
    expect(logos[1]?.querySelector('img.quo-mark')).toBeNull();
  });
});

describe('panel toneCheck canvas downgrade and caching', () => {
  const solidRgba = (r: number, g: number, b: number, a = 255): Uint8ClampedArray => {
    const data = new Uint8ClampedArray(24 * 24 * 4);
    for (let i = 0; i < data.length; i += 4) {
      data[i] = r;
      data[i + 1] = g;
      data[i + 2] = b;
      data[i + 3] = a;
    }
    return data;
  };

  const twoColorRgba = (): Uint8ClampedArray => {
    const data = solidRgba(10, 10, 10, 255);
    data[0] = 180;
    data[1] = 30;
    data[2] = 30;
    return data;
  };

  const installCanvasMock = (
    handler: (() => {
      drawImage?: (img: HTMLImageElement) => void;
      pixels: Uint8ClampedArray;
    }) | null,
  ): { drawCalls: number; imageDataCalls: number; restore: () => void } => {
    const proto = (
      dom.window as unknown as { HTMLCanvasElement: { prototype: { getContext: unknown } } }
    ).HTMLCanvasElement.prototype;
    const original = proto.getContext;
    const tracker = {
      drawCalls: 0,
      imageDataCalls: 0,
      restore: () => {
        proto.getContext = original;
      },
    };
    proto.getContext = function (type: string) {
      if (type !== '2d' || handler === null) return null;
      return {
        drawImage: (img: HTMLImageElement) => {
          tracker.drawCalls += 1;
          handler().drawImage?.(img);
        },
        getImageData: () => {
          tracker.imageDataCalls += 1;
          return { data: handler().pixels };
        },
      };
    };
    return tracker;
  };

  const fireLoads = (): void => {
    for (const img of root.querySelectorAll('.quo-logo img.quo-mark')) {
      img.dispatchEvent(new dom.window.Event('load') as unknown as Event);
    }
  };

  test('replaces near-black and near-white flat color icons with a mask, keeps mid-grey/multicolor/transparent', async () => {
    const cards: QuotaCard[] = [
      { ...quotaCards()[0]!, provider: 'r-magpie/dark', name: 'Dark', icon: 'deepseek-color' },
      { ...quotaCards()[1]!, provider: 'r-magpie/light', name: 'Light', icon: 'claude-color' },
      { ...quotaCards()[1]!, provider: 'r-magpie/mid', name: 'Mid', icon: 'alibaba-color' },
      { ...quotaCards()[1]!, provider: 'r-magpie/multi', name: 'Multi', icon: 'azure-color' },
      { ...quotaCards()[1]!, provider: 'r-magpie/clear', name: 'Clear', icon: 'cloudflare-color' },
    ];
    const pixelsBySrc = new Map<string, Uint8ClampedArray>([
      ['deepseek', solidRgba(12, 14, 18, 255)],
      ['claude', solidRgba(240, 242, 245, 255)],
      ['alibaba', solidRgba(128, 128, 128, 255)],
      ['azure', twoColorRgba()],
      ['cloudflare', solidRgba(0, 0, 0, 0)],
    ]);
    const proto = (
      dom.window as unknown as { HTMLCanvasElement: { prototype: { getContext: unknown } } }
    ).HTMLCanvasElement.prototype;
    const original = proto.getContext;
    let currentKey = 'deepseek';
    let imageDataCalls = 0;
    proto.getContext = () => ({
      drawImage: (img: HTMLImageElement) => {
        const src = decodeURIComponent(img.src);
        currentKey =
          [...pixelsBySrc.keys()].find((key) => src.toLowerCase().includes(key)) ?? 'deepseek';
      },
      getImageData: () => {
        imageDataCalls += 1;
        return { data: pixelsBySrc.get(currentKey) ?? solidRgba(128, 128, 128, 255) };
      },
    });
    try {
      const host = makeHost((request) =>
        request.path === '/v1/magpie/quotas'
          ? json(quotaReport({ cards }))
          : respondOk(request),
      );
      start(host);
      await drain();
      fireLoads();

      const logos = [...root.querySelectorAll<HTMLElement>('.quo-logo')];
      expect(logos).toHaveLength(5);
      // Near-black and near-white become span.quo-mask with an inline data-URI mask.
      expect(
        logos[0]?.querySelector<HTMLElement>('span.quo-mask')?.style.getPropertyValue('mask'),
      ).toContain('data:image/svg+xml');
      expect(logos[0]?.querySelector('img.quo-mark')).toBeNull();
      expect(logos[1]?.querySelector('span.quo-mask')).not.toBeNull();
      expect(logos[1]?.querySelector('img.quo-mark')).toBeNull();
      // Mid-grey, multi-color, and all-transparent stay img.quo-mark.
      expect(logos[2]?.querySelector('img.quo-mark')).not.toBeNull();
      expect(logos[3]?.querySelector('img.quo-mark')).not.toBeNull();
      expect(logos[4]?.querySelector('img.quo-mark')).not.toBeNull();
      expect(imageDataCalls).toBe(5);
    } finally {
      proto.getContext = original;
    }
  });

  test('oneTone caches flat detection across duplicate cards and subsequent renders skip canvas', async () => {
    const cards: QuotaCard[] = [
      { ...quotaCards()[0]!, provider: 'r-magpie/first', name: 'First', icon: 'deepseek-color' },
      { ...quotaCards()[1]!, provider: 'r-magpie/second', name: 'Second', icon: 'deepseek-color' },
    ];
    const mock = installCanvasMock(() => ({ pixels: solidRgba(10, 10, 10, 255) }));
    try {
      const host = makeHost((request) =>
        request.path === '/v1/magpie/quotas'
          ? json(quotaReport({ cards }))
          : respondOk(request),
      );
      start(host);
      await drain();
      fireLoads();

      expect(mock.imageDataCalls).toBe(1);
      for (const logo of root.querySelectorAll<HTMLElement>('.quo-logo')) {
        expect(logo.querySelector('span.quo-mask')).not.toBeNull();
        expect(logo.querySelector('img.quo-mark')).toBeNull();
      }

      // Refresh forces re-evaluation: the cache short-circuits markNode before creating an img.
      (root.querySelector('.refresh-slot button') as HTMLButtonElement).click();
      await drain();
      expect(mock.drawCalls).toBe(1);
      expect(mock.imageDataCalls).toBe(1);
      expect(root.querySelectorAll('.quo-logo span.quo-mask')).toHaveLength(2);
    } finally {
      mock.restore();
    }
  });

  test('canvas errors, null 2d context, and detached image loads degrade safely without crashing', async () => {
    const card: QuotaCard = {
      ...quotaCards()[0]!,
      provider: 'r-magpie/safe',
      name: 'Safe',
      icon: 'deepseek-color',
    };
    const throwing = installCanvasMock(() => ({
      drawImage: () => {
        throw new Error('tainted canvas');
      },
      pixels: solidRgba(10, 10, 10, 255),
    }));
    try {
      const host = makeHost((request) =>
        request.path === '/v1/magpie/quotas'
          ? json(quotaReport({ cards: [card] }))
          : respondOk(request),
      );
      start(host);
      await drain();
      const img = root.querySelector<HTMLImageElement>('.quo-logo img.quo-mark');
      expect(img).not.toBeNull();
      fireLoads();
      // Kept the color image on drawImage failure.
      expect(root.querySelector('.quo-logo img.quo-mark')).not.toBeNull();
    } finally {
      throwing.restore();
    }

    // Null 2d context keeps the color image.
    dom.close();
    dom = new Window({ url: 'https://openchamber.test/' });
    dom.document.documentElement.lang = 'en';
    installGlobals(dom);
    root = dom.document.createElement('div') as unknown as HTMLElement;
    root.id = 'root';
    (dom.document.body as unknown as HTMLElement).append(root);
    const nullCtx = installCanvasMock(null);
    try {
      const host = makeHost((request) =>
        request.path === '/v1/magpie/quotas'
          ? json(quotaReport({ cards: [card] }))
          : respondOk(request),
      );
      start(host);
      await drain();
      fireLoads();
      expect(root.querySelector('.quo-logo img.quo-mark')).not.toBeNull();
    } finally {
      nullCtx.restore();
    }

    // Detached image load populates cache cleanly without throwing and applies on re-render.
    dom.close();
    dom = new Window({ url: 'https://openchamber.test/' });
    dom.document.documentElement.lang = 'en';
    installGlobals(dom);
    root = dom.document.createElement('div') as unknown as HTMLElement;
    root.id = 'root';
    (dom.document.body as unknown as HTMLElement).append(root);
    let sawDetached = false;
    const detachedMock = installCanvasMock(() => ({
      drawImage: (img) => {
        img.remove();
        sawDetached = img.parentNode === null;
      },
      pixels: solidRgba(5, 5, 5, 255),
    }));
    try {
      const host = makeHost((request) =>
        request.path === '/v1/magpie/quotas'
          ? json(quotaReport({ cards: [card] }))
          : respondOk(request),
      );
      start(host);
      await drain();
      fireLoads();
      expect(sawDetached).toBe(true);
      expect(detachedMock.imageDataCalls).toBe(1);
      (root.querySelector('.refresh-slot button') as HTMLButtonElement).click();
      await drain();
      expect(detachedMock.imageDataCalls).toBe(1);
      expect(root.querySelector('.quo-logo span.quo-mask')).not.toBeNull();
    } finally {
      detachedMock.restore();
    }
  });
});

/* -------------------------------------------------------------------------- */
/* Error mapping                                                              */
/* -------------------------------------------------------------------------- */

const NO_SERVICE = 'The local service is not approved. Open Settings → Extensions and allow it, then retry.';
const SERVICE_FAILED = 'The local service stopped. It restarts on the next request.';
const REQUEST_FAILED = 'The local service did not answer in time.';
const RESPONSE_TOO_LARGE = 'The local service answered with too much data.';
const DISABLED = 'The extension is paused in Settings → Extensions.';

const hostErrorCase = (code: HostRequestErrorCode): string => {
  switch (code) {
    case 'NO_SERVICE':
    case 'NOT_GRANTED':
      return NO_SERVICE;
    case 'DISABLED':
      return DISABLED;
    case 'SERVICE_FAILED':
      return SERVICE_FAILED;
    case 'REQUEST_FAILED':
      return REQUEST_FAILED;
    case 'RESPONSE_TOO_LARGE':
      return RESPONSE_TOO_LARGE;
    default:
      return `Service request failed: ${code}.`;
  }
};

const HOST_ERROR_CODES: HostRequestErrorCode[] = [
  'HOST_UNAVAILABLE',
  'HOST_TIMEOUT',
  'HOST_REJECTED',
  'DISCONNECTED',
  'DISABLED',
  'BAD_PATH',
  'NO_INTEGRATION',
  'NO_SERVICE',
  'SERVICE_FAILED',
  'REQUEST_FAILED',
  'RESPONSE_TOO_LARGE',
  'NO_SESSION',
  'SESSION_BUSY',
  'NOT_GRANTED',
  'NO_DIRECTORY',
  'NOT_FOUND',
  'FILE_TOO_LARGE',
  'DENIED',
  'NO_MODEL',
  'MODEL_FAILED',
  'UNSUPPORTED',
];

describe('host request errors', () => {
  for (const code of HOST_ERROR_CODES) {
    test(`maps ${code} without showing the host message`, async () => {
      const host = makeHost(usageOnly(new HostRequestError(code, 'UPSTREAM_TEXT_SECRET')));
      start(host);
      await tick();

      expect(banner().hidden).toBe(false);
      expect(text(bannerText())).toBe(hostErrorCase(code));
      expect(text(root)).not.toContain('UPSTREAM_TEXT_SECRET');
    });
  }
});

type ServiceErrorCase = {
  kind: string;
  expected: string;
  upstreamStatus?: number;
};

const SERVICE_ERRORS: ServiceErrorCase[] = [
  { kind: 'bad-request', expected: 'The panel asked for something the service does not serve.' },
  {
    kind: 'config-conflict',
    expected: 'The config file changed on disk. Nothing was overwritten; retry.',
  },
  { kind: 'internal', expected: 'The local service failed to build an answer.' },
  {
    kind: 'upstream-unauthorized',
    expected: 'The gateway rejected the API key (HTTP 401). Check your API key in Settings.',
    upstreamStatus: 401,
  },
  {
    kind: 'upstream-forbidden',
    expected: 'The gateway refused this key (HTTP 403). It is limited to other models or accounts.',
    upstreamStatus: 403,
  },
  {
    kind: 'upstream-rate-limited',
    expected: 'The gateway is rate limiting requests (HTTP 429). Auto-refresh is temporarily paused.',
    upstreamStatus: 429,
  },
  { kind: 'upstream-status', expected: 'The gateway answered with an unexpected status.' },
  { kind: 'upstream-timeout', expected: 'The gateway did not answer in time.' },
  { kind: 'upstream-network', expected: 'The gateway could not be reached.' },
  { kind: 'upstream-not-json', expected: 'The gateway answered, but not with JSON.' },
  {
    kind: 'upstream-schema',
    expected: 'The gateway answered with JSON, but not with magpie usage data.',
  },
  {
    kind: 'upstream-redirect',
    expected:
      'The gateway redirected to another origin. The redirect was not followed, so the key never leaves its origin.',
  },
  { kind: 'upstream-too-large', expected: 'The gateway response was too large.' },
  { kind: 'not-a-kind', expected: 'The local service answered with an unknown error.' },
];

describe('service error vocabulary', () => {
  for (const item of SERVICE_ERRORS) {
    test(`maps ${item.kind}`, async () => {
      const host = makeHost(
        usageOnly(
          json(
            {
              error: {
                kind: item.kind,
                message: 'UPSTREAM_TEXT_SECRET',
                ...(item.upstreamStatus === undefined ? {} : { status: item.upstreamStatus }),
              },
            },
            502,
          ),
        ),
      );
      start(host);
      await tick();

      const suffix =
        item.upstreamStatus === undefined || item.expected.includes(`HTTP ${item.upstreamStatus}`)
          ? ''
          : ` (HTTP ${item.upstreamStatus})`;
      expect(banner().hidden).toBe(false);
      expect(text(bannerText())).toBe(`${item.expected}${suffix}`);
      expect(text(root)).not.toContain('UPSTREAM_TEXT_SECRET');
    });
  }
});

describe('malformed answers', () => {
  test('a non-JSON body is reported by status, not echoed', async () => {
    const host = makeHost(usageOnly({ status: 502, body: '<html>UPSTREAM_TEXT_SECRET</html>' }));
    start(host);
    await tick();

    expect(banner().hidden).toBe(false);
    expect(text(bannerText())).toBe('The local service answered HTTP 502 with something that is not JSON.');
    expect(text(root)).not.toContain('UPSTREAM_TEXT_SECRET');
  });

  test('a non-JSON body on HTTP 200 is reported too', async () => {
    const host = makeHost(usageOnly({ status: 200, body: 'not json' }));
    start(host);
    await tick();

    expect(text(bannerText())).toBe('The local service answered HTTP 200 with something that is not JSON.');
  });

  test('a usage answer without totals is a shape error', async () => {
    const host = makeHost(usageOnly(json({ calls: 1 })));
    start(host);
    await tick();

    expect(banner().hidden).toBe(false);
    expect(text(bannerText())).toBe('The local service returned usage data in an unexpected format.');
  });

  test('a quota answer without a cards array is a shape error', async () => {
    const host = makeHost((request) =>
      request.path === '/v1/magpie/quotas' ? json({ cards: {} }) : respondOk(request),
    );
    start(host);
    await tick();

    expect(text(root.querySelector('.quo-error .quota-err'))).toBe(
      'The local service returned quota data in an unexpected format.',
    );
  });

  test('a config answer without strings is a shape error', async () => {
    let releaseUsage!: () => void;
    const usageGate = new Promise<void>((resolve) => {
      releaseUsage = resolve;
    });
    const host = makeHost((request) => {
      if (request.path === '/config') return json({ configPath: 42 });
      if (request.path === '/v1/magpie/usage') return usageGate.then(() => json(usageReport()));
      return respondOk(request);
    });
    start(host);
    await tick();

    expect(banner().hidden).toBe(false);
    expect(text(bannerText())).toBe('The local service returned configuration data in an unexpected format.');
    releaseUsage();
    await tick();
  });
});

/* -------------------------------------------------------------------------- */
/* Period, refresh, stamps                                                    */
/* -------------------------------------------------------------------------- */

describe('period and refresh', () => {
  test('a period switch re-reads usage only', async () => {
    const host = makeHost();
    start(host);
    await tick();

    host.requests.length = 0;
    periodButton('7d').click();
    await tick();

    expect(host.requests.map((request) => [request.method, request.path, request.query])).toEqual([
      ['GET', '/v1/magpie/usage', { period: '7d' }],
    ]);
    expect(periodButton('7d').getAttribute('aria-pressed')).toBe('true');
    expect(periodButton('today').getAttribute('aria-pressed')).toBe('false');
  });

  test('a manual refresh re-reads the combined snapshot with refresh=1', async () => {
    const host = makeHost();
    start(host);
    await tick();

    host.requests.length = 0;
    (root.querySelector('.refresh-slot button') as HTMLButtonElement).click();
    await tick();

    expect(host.requests.map((request) => [request.method, request.path, request.query])).toEqual([
      ['GET', '/v1/magpie/snapshot', { period: 'today', refresh: '1' }],
    ]);
  });

  test('kept, stale and throttled answers carry the right stamp text', async () => {
    const host = makeHost();
    host.state.reply = (request) => {
      if (request.path !== '/v1/magpie/quotas') return respondOk(request);
      return json(
        quotaReport(
          request.query?.refresh === '1'
            ? {
                kept: false,
                throttled: true,
                stale: true,
                asOf: new Date(Date.now() - 5 * 60_000).toISOString(),
              }
            : { kept: true },
        ),
      );
    };
    start(host);
    await tick();

    const stamp = (): string => text(root.querySelector('.stamp-slot .stamp:last-child'));
    expect(stamp()).toContain('cached');
    expect(stamp()).not.toContain('throttled');

    (root.querySelector('.refresh-slot button') as HTMLButtonElement).click();
    await tick();

    expect(stamp()).toContain('last read');
    expect(stamp()).toContain('throttled');
    expect(stamp()).not.toContain('fresh');
  });

  test('a fresh answer is labelled fresh', async () => {
    const host = makeHost((request) =>
      request.path === '/v1/magpie/quotas'
        ? json(quotaReport({ kept: false, throttled: false, stale: false }))
        : respondOk(request),
    );
    start(host);
    await tick();

    expect(text(root.querySelector('.stamp-slot .stamp:last-child'))).toContain('fresh');
  });
});

/* -------------------------------------------------------------------------- */
/* Token pick                                                                 */
/* -------------------------------------------------------------------------- */

const TOKENS_KEY = 'openchamber-magpie-usage:v1:tokens-with-cache';

const tokenTile = (): { pick: HTMLButtonElement; value: string; sub: string } => {
  const cell = root.querySelectorAll<HTMLElement>('.kpi')[0];
  if (!cell) throw new Error('no token tile');
  return {
    pick: cell.querySelector<HTMLButtonElement>('.kpi-pick') as HTMLButtonElement,
    value: text(cell.querySelector('.kpi-value')),
    sub: text(cell.querySelector('.kpi-sub')),
  };
};

describe('token pick', () => {
  const legendInEl = (): HTMLElement => root.querySelectorAll<HTMLElement>('.legend .legend-item')[0] as HTMLElement;
  const chartBars = (): HTMLElement[] => [...root.querySelectorAll<HTMLElement>('.chart .bar')];
  const barInHeights = (): string[] =>
    [...root.querySelectorAll<HTMLElement>('.chart .bar .bar-in')].map((el) => el.style.height);
  const barOutHeights = (): string[] =>
    [...root.querySelectorAll<HTMLElement>('.chart .bar .bar-out')].map((el) => el.style.height);
  const chartTooltipEl = (): HTMLElement => root.querySelector('.chart-tooltip') as HTMLElement;

  test('counts cache read and written by default, and the pick switches KPI, chart bars, legend, and tooltips', async () => {
    const series = [
      { label: '00', time: '2025-11-07T00:00:00Z', calls: 1, input: 1000, cacheRead: 2000, cacheWrite: 100, output: 500, cost: 0 },
      { label: '01', time: '2025-11-07T01:00:00Z', calls: 2, input: 0, cacheRead: 1800, cacheWrite: 200, output: 0, cost: 0 },
    ];
    const host = makeHost((request) =>
      request.path === '/v1/magpie/usage'
        ? json(usageReport('today', { totals: { ...usageReport().totals, cacheWrite: 100 }, series }))
        : respondOk(request),
    );
    start(host);
    await tick();

    // input 1000 + cache read 2000 + cache write 100 + output 500.
    expect(tokenTile().pick.getAttribute('aria-pressed')).toBe('true');
    expect(text(tokenTile().pick)).toBe('Tokens · with cache');
    expect(tokenTile().pick.getAttribute('aria-label')).toBeNull();
    expect(tokenTile().value).toBe('3.6k');
    expect(tokenTile().sub).toBe('in (with cache) 3.1k · out 500');
    expect(text(legendInEl())).toBe('in (incl. cache)');

    const withCacheInHeights = barInHeights();
    expect(parseFloat(withCacheInHeights[0] ?? '0')).toBeGreaterThan(0);
    expect(parseFloat(withCacheInHeights[1] ?? '0')).toBeGreaterThan(0);
    expect(chartBars()[0]?.getAttribute('aria-label')).toBe('00: in (with cache) 3.1k · out 500 · 1 call');
    expect(chartBars()[1]?.getAttribute('aria-label')).toBe('01: in (with cache) 2k · out 0 · 2 calls');

    chartBars()[0]!.dispatchEvent(new dom.MouseEvent('mouseenter', { bubbles: false }) as unknown as Event);
    expect(chartTooltipEl().hidden).toBe(false);
    expect(text(chartTooltipEl())).toBe('00: in (with cache) 3.1k · out 500 · 1 call');

    tokenTile().pick.click();
    await tick();

    expect(tokenTile().pick.getAttribute('aria-pressed')).toBe('false');
    expect(text(tokenTile().pick)).toBe('Tokens · with cache');
    expect(tokenTile().pick.getAttribute('aria-label')).toBeNull();
    expect(tokenTile().value).toBe('1.5k');
    expect(tokenTile().sub).toBe('in 1k · out 500');
    expect(text(legendInEl())).toBe('in');
    expect(host.state.storage.values.get(TOKENS_KEY)).toMatchObject({ version: 1, withCache: false });

    // Bucket 01 only had cached tokens, so its input bar must drop to 0px (no MIN_NONZERO_BAR_PX).
    const withoutCacheInHeights = barInHeights();
    expect(parseFloat(withoutCacheInHeights[0] ?? '0')).toBeGreaterThan(0);
    expect(withoutCacheInHeights[1]).toBe('0px');
    expect(parseFloat(withoutCacheInHeights[0] ?? '0')).not.toBe(parseFloat(withCacheInHeights[0] ?? '0'));
    expect(chartBars()[0]?.getAttribute('aria-label')).toBe('00: in 1k · out 500 · 1 call');
    expect(chartBars()[1]?.getAttribute('aria-label')).toBe('01: in 0 · out 0 · 2 calls');
    expect(text(chartTooltipEl())).toBe('00: in 1k · out 500 · 1 call');

    // Focusing the chart and navigating with keyboard also reflects the without-cache tooltip.
    chartBars()[0]!.dispatchEvent(new dom.MouseEvent('mouseleave', { bubbles: false }) as unknown as Event);
    const chart = root.querySelector('.chart') as HTMLElement;
    chart.focus();
    chart.dispatchEvent(new dom.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }) as unknown as Event);
    expect(text(chartTooltipEl())).toBe('01: in 0 · out 0 · 2 calls');
  });

  test('a saved pick of without cache updates legend before usage arrives and renders chart without cache', async () => {
    let releaseUsage!: () => void;
    const usageGate = new Promise<void>((resolve) => {
      releaseUsage = resolve;
    });
    const series = [
      { label: '00', time: '2025-11-07T00:00:00Z', calls: 1, input: 1000, cacheRead: 2000, cacheWrite: 0, output: 500, cost: 0 },
      { label: '01', time: '2025-11-07T01:00:00Z', calls: 1, input: 0, cacheRead: 1500, cacheWrite: 0, output: 0, cost: 0 },
    ];
    const host = makeHost(async (request) => {
      if (request.path === '/v1/magpie/usage') {
        await usageGate;
        return json(usageReport('today', { series }));
      }
      return respondOk(request);
    });
    host.state.storage.values.set(TOKENS_KEY, { version: 1, withCache: false });
    start(host);
    await tick();

    // Even before usage resolves, the legend and token button already reflect without-cache.
    expect(tokenTile().pick.getAttribute('aria-pressed')).toBe('false');
    expect(text(legendInEl())).toBe('in');

    releaseUsage?.();
    await drain();

    expect(tokenTile().value).toBe('1.5k');
    expect(text(legendInEl())).toBe('in');
    expect(barInHeights()[1]).toBe('0px');
    expect(chartBars()[0]?.getAttribute('aria-label')).toBe('00: in 1k · out 500 · 1 call');
    expect(chartBars()[1]?.getAttribute('aria-label')).toBe('01: in 0 · out 0 · 1 call');
  });

  test('avoids NaN bar heights when all buckets have zero non-cache tokens in without-cache mode', async () => {
    const cacheOnlySeries = [
      { label: '00', time: '2025-11-07T00:00:00Z', calls: 1, input: 0, cacheRead: 1200, cacheWrite: 300, output: 0, cost: 0 },
      { label: '01', time: '2025-11-07T01:00:00Z', calls: 2, input: 0, cacheRead: 400, cacheWrite: 0, output: 0, cost: 0 },
    ];
    const host = makeHost((request) =>
      request.path === '/v1/magpie/usage'
        ? json(usageReport('today', { series: cacheOnlySeries }))
        : respondOk(request),
    );
    start(host);
    await tick();

    expect(parseFloat(barInHeights()[0] ?? '0')).toBeGreaterThan(0);

    tokenTile().pick.click();
    await tick();

    expect(barInHeights()).toEqual(['0px', '0px']);
    expect(barOutHeights()).toEqual(['0px', '0px']);
    expect(chartBars()[0]?.getAttribute('aria-label')).toBe('00: in 0 · out 0 · 1 call');
  });

  test('keeps chart legend, bar aria-labels, and tooltip synchronized across locale switches', async () => {
    const series = [
      { label: '00', time: '2025-11-07T00:00:00Z', calls: 2, input: 1000, cacheRead: 2000, cacheWrite: 0, output: 500, cost: 0 },
    ];
    const host = makeHost((request) =>
      request.path === '/v1/magpie/usage'
        ? json(usageReport('today', { series }))
        : respondOk(request),
    );
    start(host);
    await tick();

    // Default with-cache in English -> switch to zh-CN.
    host.emitReady({ locale: 'zh-CN' });
    await drain();

    expect(text(legendInEl())).toBe('输入（含缓存）');
    expect(chartBars()[0]?.getAttribute('aria-label')).toBe('00：输入（含缓存）3k · 输出 500 · 2 次调用');
    chartBars()[0]!.dispatchEvent(new dom.MouseEvent('mouseenter', { bubbles: false }) as unknown as Event);
    expect(text(chartTooltipEl())).toBe('00：输入（含缓存）3k · 输出 500 · 2 次调用');

    // Toggle to without-cache in zh-CN.
    tokenTile().pick.click();
    await tick();

    expect(text(legendInEl())).toBe('输入');
    expect(chartBars()[0]?.getAttribute('aria-label')).toBe('00：输入 1k · 输出 500 · 2 次调用');
    expect(text(chartTooltipEl())).toBe('00：输入 1k · 输出 500 · 2 次调用');

    // Switch back to English while remaining in without-cache mode.
    host.emitReady({ locale: 'en' });
    await drain();

    expect(text(legendInEl())).toBe('in');
    expect(chartBars()[0]?.getAttribute('aria-label')).toBe('00: in 1k · out 500 · 2 calls');
    expect(text(chartTooltipEl())).toBe('00: in 1k · out 500 · 2 calls');
  });
});

/* -------------------------------------------------------------------------- */
/* Card order and expansion                                                   */
/* -------------------------------------------------------------------------- */

const DEEPSEEK_KEY = 'r-magpie%2Fdeepseek|balance|';
const OPENROUTER_KEY = 'r-magpie%2Fopenrouter|balance|';
const OPENCODE_KEY = 'r-magpie%2Fopencode-go|plan|';

describe('card order', () => {
  test('a keyboard move posts the new order to /config/order', async () => {
    const host = makeHost();
    start(host);
    await tick();

    host.requests.length = 0;
    pressKey(0, 'ArrowDown');
    await tick();

    expect(cardKeys()).toEqual([OPENROUTER_KEY, DEEPSEEK_KEY, OPENCODE_KEY]);
    expect(text(root.querySelector('.quota-live'))).toBe('DeepSeek moved to position 2 of 3');

    const writes = host.requests.filter((request) => request.path === '/config/order');
    expect(writes.length).toBe(1);
    expect(writes[0]?.method).toBe('POST');
    expect(JSON.parse(writes[0]?.body ?? '{}')).toEqual({
      order: [OPENROUTER_KEY, DEEPSEEK_KEY, OPENCODE_KEY],
    });
    expect((root.querySelector('.stamp-error') as HTMLElement).hidden).toBe(true);
  });

  test('a failed order write says order not saved but keeps the on-screen order', async () => {
    const host = makeHost((request) =>
      request.path === '/config/order'
        ? json({ error: { kind: 'internal', message: 'The config file could not be written.' } }, 500)
        : respondOk(request),
    );
    start(host);
    await tick();

    pressKey(0, 'ArrowDown');
    await tick();

    const note = root.querySelector('.stamp-error') as HTMLElement;
    expect(note.hidden).toBe(false);
    expect(note.closest('.stamp-slot')).toBeNull();
    expect(text(note)).toBe('Order not saved: The config file could not be written.');
    expect(note.title).toBe('');
    expect(note.getAttribute('aria-label')).toBeNull();
    expect(cardKeys()).toEqual([OPENROUTER_KEY, DEEPSEEK_KEY, OPENCODE_KEY]);

    // A later config read must not snap the failed order back to the file.
    (root.querySelector('.refresh-slot button') as HTMLButtonElement).click();
    await tick();
    expect(cardKeys()).toEqual([OPENROUTER_KEY, DEEPSEEK_KEY, OPENCODE_KEY]);
  });

  test('a save with a recovery notice reloads /config at once', async () => {
    const host = makeHost((request) => {
      if (request.path === '/config/order') {
        const body = request.body ? (JSON.parse(request.body) as { order?: string[] }) : {};
        return json({
          ok: true,
          order: body.order ?? [],
          recovery: {
            at: '2026-11-07T00:00:00.000Z',
            restored: ['baseUrl'],
            defaulted: ['apiKey'],
            previousText: 'appended-comments',
          },
        });
      }
      return respondOk(request);
    });
    start(host);
    await tick();
    host.requests.length = 0;

    pressKey(0, 'ArrowDown');
    await tick();

    expect(host.requests.map((request) => request.path)).toContain('/config');
  });

  test('Home and End move the focused card to the ends', async () => {
    const host = makeHost();
    start(host);
    await tick();

    pressKey(1, 'Home');
    await tick();
    expect(cardKeys()[0]).toBe(OPENROUTER_KEY);

    pressKey(0, 'End');
    await tick();
    expect(cardKeys()[2]).toBe(OPENROUTER_KEY);
  });

  test('consecutive keyboard moves keep focus on the moved card handle', async () => {
    const host = makeHost();
    start(host);
    await tick();

    const firstHandle = root.querySelectorAll<HTMLButtonElement>('.quo-logo')[0];
    if (!firstHandle) throw new Error('missing first handle');
    firstHandle.focus();
    expect(document.activeElement === firstHandle).toBe(true);

    let focusCalls = 0;
    const originalFocus = firstHandle.focus.bind(firstHandle);
    firstHandle.focus = (options?: FocusOptions) => {
      focusCalls += 1;
      originalFocus(options);
    };

    // Simulate Chromium dropping focus to body when insertBefore detaches a focused ancestor.
    const sendKey = (key: string): void => {
      const target = document.activeElement as HTMLElement;
      target.blur();
      const event = new dom.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
      target.dispatchEvent(event as unknown as Event);
    };

    sendKey('ArrowDown');
    await tick();
    expect(cardKeys()).toEqual([OPENROUTER_KEY, DEEPSEEK_KEY, OPENCODE_KEY]);
    expect(document.activeElement === firstHandle).toBe(true);
    expect(focusCalls).toBe(1);

    sendKey('ArrowDown');
    await tick();
    expect(cardKeys()).toEqual([OPENROUTER_KEY, OPENCODE_KEY, DEEPSEEK_KEY]);
    expect(document.activeElement === firstHandle).toBe(true);
    expect(focusCalls).toBe(2);

    sendKey('ArrowUp');
    await tick();
    expect(cardKeys()).toEqual([OPENROUTER_KEY, DEEPSEEK_KEY, OPENCODE_KEY]);
    expect(document.activeElement === firstHandle).toBe(true);
    expect(focusCalls).toBe(3);
  });

  test('refreshing quotas restores focus to the same card handle or summary', async () => {
    let autoRefresh: (() => void) | null = null;
    const originalSetInterval = window.setInterval;
    window.setInterval = ((fn: TimerHandler) => {
      if (typeof fn === 'function') autoRefresh = fn as () => void;
      return 1;
    }) as unknown as typeof window.setInterval;

    try {
      let cards = quotaCards();
      const host = makeHost((request) =>
        request.path === '/v1/magpie/quotas' ? json(quotaReport({ cards })) : respondOk(request),
      );
      start(host);
      await drain();
      expect(autoRefresh).not.toBeNull();

      const cardHandle = (key: string): HTMLButtonElement =>
        root.querySelector<HTMLButtonElement>(`.quo-card[data-key="${key}"] .quo-logo`)!;
      const cardSummary = (key: string): HTMLButtonElement =>
        root.querySelector<HTMLButtonElement>(`.quo-card[data-key="${key}"] .quo-summary`)!;

      // Trigger an auto-refresh cycle without moving focus.
      const triggerRefresh = async (): Promise<void> => {
        const before = host.requests.filter((r) => r.path === '/v1/magpie/quotas').length;
        autoRefresh?.();
        await drain();
        const after = host.requests.filter((r) => r.path === '/v1/magpie/quotas').length;
        expect(after).toBeGreaterThan(before);
      };

      // 1. Focus on .quo-logo survives a rebuild when card data changes.
      const openRouterLogoBefore = cardHandle(OPENROUTER_KEY);
      openRouterLogoBefore.focus();
      expect(document.activeElement === openRouterLogoBefore).toBe(true);

      cards = quotaCards().map((card) =>
        card.provider === 'r-magpie/openrouter' ? { ...card, balance: '$11.50' } : card,
      );
      await triggerRefresh();
      const openRouterLogoAfter = cardHandle(OPENROUTER_KEY);
      expect(openRouterLogoAfter === openRouterLogoBefore).toBe(false);
      expect(document.activeElement === openRouterLogoAfter).toBe(true);

      // 2. Focus on .quo-summary survives a rebuild when card data changes.
      const deepSeekSummaryBefore = cardSummary(DEEPSEEK_KEY);
      deepSeekSummaryBefore.focus();
      expect(document.activeElement === deepSeekSummaryBefore).toBe(true);

      cards = quotaCards().map((card) =>
        card.provider === 'r-magpie/deepseek' ? { ...card, balance: '¥20.00' } : card,
      );
      await triggerRefresh();
      const deepSeekSummaryAfter = cardSummary(DEEPSEEK_KEY);
      expect(deepSeekSummaryAfter === deepSeekSummaryBefore).toBe(false);
      expect(document.activeElement === deepSeekSummaryAfter).toBe(true);

      // 3. When the focused card becomes an error card (no .quo-summary), focus falls back to its .quo-logo.
      cards = quotaCards().map((card) =>
        card.provider === 'r-magpie/deepseek' ? { ...card, error: 'upstream failed' } : card,
      );
      await triggerRefresh();
      expect(root.querySelector(`.quo-card[data-key="${DEEPSEEK_KEY}"] .quo-summary`)).toBeNull();
      expect(document.activeElement === cardHandle(DEEPSEEK_KEY)).toBe(true);

      // 4. When the focused card is removed, focus falls back to the first remaining card's .quo-logo.
      cards = quotaCards().filter((card) => card.provider !== 'r-magpie/deepseek');
      await triggerRefresh();
      expect(cardKeys()).toEqual([OPENROUTER_KEY, OPENCODE_KEY]);
      expect(document.activeElement === cardHandle(OPENROUTER_KEY)).toBe(true);

      // 5. When focus is outside quotaList, refresh does not pull focus into quotaList.
      const periodBtn = periodButton('today');
      periodBtn.focus();
      expect(document.activeElement === periodBtn).toBe(true);
      await triggerRefresh();
      expect(document.activeElement === periodBtn).toBe(true);
    } finally {
      window.setInterval = originalSetInterval;
    }
  });
});

describe('card expansion', () => {
  test('the first two cards start open and summaries toggle their own body', async () => {
    const host = makeHost();
    start(host);
    await tick();

    const cards = [...root.querySelectorAll<HTMLElement>('.quo-card[data-key]')];
    expect(cards.length).toBe(3);
    const body = (index: number): HTMLElement =>
      cards[index]?.querySelector('.quo-body') as HTMLElement;

    expect(cards[0]?.dataset.open).toBe('true');
    expect(cards[1]?.dataset.open).toBe('true');
    expect(cards[2]?.dataset.open).toBe('false');
    expect(body(0).hidden).toBe(false);
    expect(body(1).hidden).toBe(false);
    expect(body(2).hidden).toBe(true);
    expect(summary(0).getAttribute('aria-expanded')).toBe('true');
    expect(summary(2).getAttribute('aria-expanded')).toBe('false');

    summary(2).click();
    expect(cards[2]?.dataset.open).toBe('true');
    expect(body(2).hidden).toBe(false);
    expect(summary(2).getAttribute('aria-expanded')).toBe('true');

    summary(2).click();
    expect(cards[2]?.dataset.open).toBe('false');
    expect(body(2).hidden).toBe(true);
    expect(summary(2).getAttribute('aria-expanded')).toBe('false');

    summary(0).click();
    expect(cards[0]?.dataset.open).toBe('false');
    expect(body(0).hidden).toBe(true);
  });
});

/* -------------------------------------------------------------------------- */
/* Host status and repeated snapshots                                         */
/* -------------------------------------------------------------------------- */

type StatusCase = {
  status: ServiceStatus | 'outside';
  label: string;
  tone: string | null;
};

const STATUS_CASES: StatusCase[] = [
  { status: 'starting', label: 'starting', tone: 'warning' },
  { status: 'failed', label: 'failed', tone: 'error' },
  { status: 'stopped', label: 'stopped', tone: null },
  { status: 'ready', label: 'ready', tone: 'success' },
  { status: 'outside', label: 'outside OpenChamber', tone: null },
];

describe('service status badge', () => {
  for (const item of STATUS_CASES) {
    test(`shows ${item.label}`, async () => {
      let releaseConfig!: () => void;
      const configGate = new Promise<void>((resolve) => {
        releaseConfig = resolve;
      });

      const host = makeHost();
      host.state.status =
        item.status === 'outside'
          ? new HostRequestError('HOST_UNAVAILABLE', 'no host')
          : item.status;
      host.state.reply = (request) =>
        request.path === '/config' ? configGate.then(() => json(configReport())) : respondOk(request);

      start(host);
      await tick();

      if (item.status === 'ready') {
        // `ready` is painted by a successful usage answer, not by serviceStatus.
        releaseConfig();
        await tick();
      }

      expect(text(badge())).toBe(item.label);
      expect(badge().getAttribute('data-tone')).toBe(item.tone);

      releaseConfig();
      await tick();
    });
  }

  test('an unknown status failure shows the unknown badge', async () => {
    let releaseConfig!: () => void;
    const configGate = new Promise<void>((resolve) => {
      releaseConfig = resolve;
    });
    const host = makeHost();
    host.state.status = new HostRequestError('HOST_TIMEOUT', 'no answer');
    host.state.reply = (request) =>
      request.path === '/config' ? configGate.then(() => json(configReport())) : respondOk(request);

    start(host);
    await tick();

    expect(text(badge())).toBe('unknown');
    expect(badge().getAttribute('data-tone')).toBeNull();

    releaseConfig();
    await tick();
  });
});

describe('repeated onReady', () => {
  test('does not mount a second button or badge, and does not start another cycle', async () => {
    const host = makeHost();
    start(host);
    await tick();

    const buttons = (): number => root.querySelectorAll('.refresh-slot button').length;
    const badges = (): number => root.querySelectorAll('.badge-slot .oc-sdk-badge').length;
    expect(buttons()).toBe(1);
    expect(badges()).toBe(1);
    expect(host.requests.length).toBe(1);
    expect(host.readyListeners()).toBe(1);

    host.emitReady({ locale: 'zh-CN' });
    await tick();

    expect(buttons()).toBe(1);
    expect(badges()).toBe(1);
    expect(host.requests.length).toBe(1);
    expect(host.readyListeners()).toBe(1);
    // The snapshot still reached the panel: it switched language in place.
    expect(periodButton('today').textContent).toBe('今天');

    handle?.dispose();
    handle = null;
    expect(host.readyListeners()).toBe(0);
  });
});

/* -------------------------------------------------------------------------- */
/* Language                                                                   */
/* -------------------------------------------------------------------------- */

/* -------------------------------------------------------------------------- */
/* Settings modal                                                             */
/* -------------------------------------------------------------------------- */

const INIT_KEY = 'openchamber-magpie-usage:v1:config-initialized';

const missingReport = (overrides: Partial<ConfigReport> = {}): ConfigReport =>
  configReport({
    present: false,
    source: 'default',
    validity: 'missing',
    baseUrl: 'http://127.0.0.1:3425',
    host: '127.0.0.1:3425',
    loopback: true,
    apiKeyConfigured: false,
    issue: null,
    issues: [],
    ...overrides,
  });

const settingsTrigger = (): HTMLButtonElement =>
  root.querySelector('.settings-trigger') as HTMLButtonElement;

const triggerDot = (): HTMLElement =>
  root.querySelector('.settings-trigger-dot') as HTMLElement;

/** The status inside the trigger's localized aria-label, in English tests. */
const triggerStatus = (): string => {
  const label = settingsTrigger().getAttribute('aria-label') ?? '';
  const prefix = 'Settings, config ';
  return label.startsWith(prefix) ? label.slice(prefix.length) : label;
};

const settingsLayer = (): HTMLElement => root.querySelector('.settings-layer') as HTMLElement;
const settingsModalEl = (): HTMLElement => root.querySelector('.settings-modal') as HTMLElement;
const modalStatus = (): string => text(root.querySelector('.settings-status'));

const openSettings = async (): Promise<void> => {
  settingsTrigger().click();
  await drain();
};

const closeViaCancel = async (): Promise<void> => {
  (root.querySelector('.settings-action-cancel') as HTMLButtonElement).click();
  await drain();
};

const settingsNoticesText = (): string => text(root.querySelector('.settings-notices'));

const noticeTexts = (): string[] =>
  [...root.querySelectorAll('.settings-notices .settings-notice')].map((node) => text(node));

const noticeButtons = (): HTMLButtonElement[] =>
  [...root.querySelectorAll<HTMLButtonElement>('.settings-notices .notice-actions button')];

const actionStatusText = (): string => text(root.querySelector('.action-status'));

const formInput = (selector: string): HTMLInputElement =>
  root.querySelector(selector) as HTMLInputElement;

const buttonWith = (label: string, scope: ParentNode = root): HTMLButtonElement | undefined =>
  [...scope.querySelectorAll('button')].find((button) => button.textContent === label);

/** Identity across happy-dom's oddly separated element typings. */
const same = (a: unknown, b: unknown): boolean => a === b;

const dirtyLabel = (): HTMLElement => root.querySelector('.dirty-label') as HTMLElement;

/** Sets a control's value and fires the event the panel listens for. */
const setAndFire = (
  node: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement,
  value: string,
  type = 'input',
): void => {
  node.value = value;
  node.dispatchEvent(new dom.Event(type, { bubbles: true, cancelable: true }) as unknown as Event);
};

const saveRequestBody = (host: FakeHost): Record<string, unknown> => {
  const writes = host.requests.filter((request) => request.path === '/config/save');
  return JSON.parse(writes[writes.length - 1]?.body ?? '{}') as Record<string, unknown>;
};

const orderGroup = (): HTMLElement =>
  root.querySelector('section[aria-labelledby="settings-card-order-label"]') as HTMLElement;

const orderCount = (): string => text(orderGroup().querySelector('.group-heading > .group-meta'));

const orderKeys = (): string[] =>
  [...root.querySelectorAll<HTMLElement>('.order-item')].map((item) => item.dataset.key ?? '');

const orderLive = (): string => text(orderGroup().querySelector('.settings-live'));

const orderAction = (kind: 'up' | 'down' | 'remove', index: number): HTMLButtonElement =>
  orderGroup().querySelectorAll(`.order-item [data-order-action="${kind}"]`)[index] as HTMLButtonElement;

/**
 * A host whose config file follows form saves, like the real service: the
 * saved values become the next `/config` and `/config/raw` answers.
 */
const liveConfigHost = (): { host: FakeHost; config: () => ConfigReport } => {
  let current = configReport();
  const host = makeHost((request) => {
    if (request.path === '/config') return json(current);
    if (request.path === '/config/raw') return json(rawReport(current));
    if (request.path === '/v1/magpie/snapshot') {
      const refresh = request.query?.refresh === '1';
      return json(
        snapshotReport({
          config: current,
          usage: { ok: true, value: usageReport(request.query?.period ?? 'today') },
          quotas: {
            ok: true,
            value: quotaReport(
              refresh ? { kept: false, throttled: false, stale: false } : { kept: true },
            ),
          },
        }),
      );
    }
    if (request.path === '/config/save') {
      const body = JSON.parse(request.body ?? '{}') as {
        mode?: string;
        values?: ConfigSettingsValues;
      };
      if (body.mode === 'form' && body.values) {
        current = configReport({
          baseUrl: body.values.baseUrl,
          apiKeyConfigured: body.values.apiKey !== null,
          refreshSeconds: body.values.refreshSeconds,
          fontScale: body.values.fontScale,
          cardOrder: body.values.cardOrder,
          language: body.values.language,
          providerIcons: body.values.providerIcons,
          lowQuotaThresholds: body.values.lowQuotaThresholds,
        });
      }
      return json({ ok: true, recovery: null });
    }
    return respondOk(request);
  });
  return { host, config: () => current };
};

/** Opens the modal and returns the notices block, for language/font assertions. */
const languageNotice = async (): Promise<string> => {
  await openSettings();
  return settingsNoticesText();
};

describe('language selection', () => {
  test('auto follows an exact host locale', async () => {
    const host = makeHost();
    start(host, { locale: 'zh-CN' });
    await tick();

    expect(dom.document.documentElement.lang).toBe('zh-CN');
    expect(periodButton('today').textContent).toBe('今天');
    expect(text(root.querySelectorAll('.kpi-label')[1] ?? null)).toBe('缓存命中');
    expect(await languageNotice()).toBe('');
  });

  test('an explicit supported language wins over the host locale', async () => {
    const host = makeHost(withConfig(configReport({ language: 'zh-CN' })));
    start(host, { locale: 'en' });
    await tick();

    expect(periodButton('today').textContent).toBe('今天');
    expect(dom.document.documentElement.lang).toBe('zh-CN');
  });

  test('an explicit English setting keeps English under a Chinese host', async () => {
    const host = makeHost(withConfig(configReport({ language: 'en' })));
    start(host, { locale: 'zh-CN' });
    await tick();

    expect(periodButton('today').textContent).toBe('Today');
    expect(dom.document.documentElement.lang).toBe('en');
  });

  test('a test-only locale is not offered; Arabic falls back to English', async () => {
    const host = makeHost(withConfig(configReport({ language: 'ar' })));
    start(host, { locale: 'ar' });
    await tick();

    expect(dom.document.documentElement.lang).toBe('en');
    expect(dom.document.documentElement.dir).toBe('ltr');
    expect(periodButton('today').textContent).toBe('Today');
  });

  test('auto falls back to English when the host locale is not bundled', async () => {
    const host = makeHost();
    start(host, { locale: 'de' });
    await tick();

    expect(periodButton('today').textContent).toBe('Today');
    expect(dom.document.documentElement.lang).toBe('en');
    expect(await languageNotice()).toBe('');
  });

  test('an unsupported explicit language falls back and explains itself', async () => {
    const config = configReport({ language: 'fr' });
    const host = makeHost(withConfig(config));
    start(host, { locale: 'en' });
    await tick();

    expect(periodButton('today').textContent).toBe('Today');
    expect(triggerStatus()).toBe('Invalid');
    expect(await languageNotice()).toBe(
      `Language "fr" from ${config.configPath} is unavailable; using the host language.`,
    );
  });

  test('languageInvalid is reported while the host language still applies', async () => {
    const config = configReport({
      language: 'auto',
      languageInvalid: true,
      issues: [{ field: 'language', kind: 'invalid', message: 'language must be a non-empty string.' }],
    });
    const host = makeHost(withConfig(config));
    start(host, { locale: 'zh-CN' });
    await tick();

    expect(periodButton('today').textContent).toBe('今天');
    expect(await languageNotice()).toBe(`${config.configPath} 中的语言设置无效；当前使用宿主语言。`);
  });
});

describe('font scale', () => {
  test('applies the configured scale to the root after every ready and fills the modal', async () => {
    const host = makeHost(withConfig(configReport({ fontScale: 150 })));
    start(host);
    await tick();

    expect(dom.document.documentElement.style.fontSize).toBe('131.25%');
    host.emitReady();
    await drain();
    expect(dom.document.documentElement.style.fontSize).toBe('131.25%');

    await openSettings();
    expect(formInput('#settings-font-number').value).toBe('150');
    expect((root.querySelector('.font-range') as HTMLInputElement).value).toBe('150');
  });

  test('an invalid scale falls back to 100 and explains why in the modal', async () => {
    const host = makeHost(
      withConfig(
        configReport({
          fontScale: 100,
          fontScaleInvalid: true,
          issues: [
            {
              field: 'fontScale',
              kind: 'invalid',
              message: 'fontScale must be an integer from 50 to 200.',
            },
          ],
        }),
      ),
    );
    start(host);
    await tick();

    expect(dom.document.documentElement.style.fontSize).toBe('87.5%');
    await openSettings();
    const notices = settingsNoticesText();
    expect(notices).toContain('must be an integer from 50 to 200');
    expect(notices).toContain('using 100%');
    // The localized notice replaces the service's English duplicate.
    expect(notices.includes('fontScale must be an integer from 50 to 200.')).toBe(false);
    expect(formInput('#settings-font-number').value).toBe('100');
  });

  test('a config without fontScale falls back to 100%', async () => {
    const config = configReport();
    delete (config as Partial<ConfigReport>).fontScale;
    const host = makeHost(withConfig(config));
    start(host);
    await tick();

    expect(dom.document.documentElement.style.fontSize).toBe('87.5%');
    await openSettings();
    expect(formInput('#settings-font-number').value).toBe('100');
  });

  test('200% fontScale applies 175% relative root size and stylesheet allows 320px reflow', async () => {
    const longHost = `https://${'very-long-gateway-hostname-segment'.repeat(3)}.example.test`;
    const longKey = `provider:${'unspaced-card-key-segment'.repeat(3)}`;
    const host = makeHost(
      withConfig(
        configReport({
          baseUrl: longHost,
          fontScale: 200,
          cardOrder: [longKey],
        }),
      ),
    );
    start(host);
    await tick();

    expect(dom.document.documentElement.style.fontSize).toBe('175%');
    host.emitReady();
    await drain();
    expect(dom.document.documentElement.style.fontSize).toBe('175%');

    const css = await Bun.file(new URL('../panel/styles.css', import.meta.url)).text();
    const rule = (selector: string): string => {
      const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const match = css.match(new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^}]*)\\}`));
      return match?.[1] ?? '';
    };

    expect(rule('html')).toContain('font-size: 87.5%;');
    expect(rule('html')).not.toMatch(/font-size:\s*\d+px/);
    expect(rule('.card-head')).toContain('flex-wrap: wrap;');
    expect(rule('.stamp')).toContain('white-space: normal;');
    expect(rule('.stamp')).toContain('overflow-wrap: anywhere;');
    expect(rule('.quo-name')).toContain('white-space: normal;');
    expect(rule('.quo-name')).toContain('overflow-wrap: anywhere;');
  });

  test('the font range and the number input stay in sync', async () => {
    const host = makeHost();
    start(host);
    await tick();
    await openSettings();

    const range = root.querySelector('.font-range') as HTMLInputElement;
    const number = formInput('#settings-font-number');

    setAndFire(range, '150');
    expect(number.value).toBe('150');

    setAndFire(number, '50');
    expect(range.value).toBe('50');
  });
});

describe('chart labels', () => {
  // Thirty daily buckets with real dates, in the gateway's +08:00 zone, as the service sends them.
  const thirtyDays = Array.from({ length: 30 }, (_, index) => {
    const day = new Date(Date.UTC(2026, 9, 9 + index));
    const mm = String(day.getUTCMonth() + 1).padStart(2, '0');
    const dd = String(day.getUTCDate()).padStart(2, '0');
    return {
      label: `${String(day.getUTCMonth() + 1).padStart(2, '0')}-${String(day.getUTCDate()).padStart(2, '0')}`,
      time: `2026-${mm}-${dd}T00:00:00+08:00`,
      calls: 1,
      input: 1000 + index,
      output: 100 + index,
      cacheRead: 0,
      cacheWrite: 0,
      cost: 0,
    };
  });

  const hours = Array.from({ length: 24 }, (_, index) => ({
    label: String(index).padStart(2, '0'),
    time: `2026-11-07T${String(index).padStart(2, '0')}:00:00+08:00`,
    calls: 1,
    input: 1000 + index,
    output: 100 + index,
    cacheRead: 0,
    cacheWrite: 0,
    cost: 0,
  }));

  const chartHost = (period: string, buckets: typeof thirtyDays, fontScale = 100): FakeHost =>
    makeHost((request) => {
      if (request.path === '/config') return json(configReport({ fontScale }));
      if (request.path === '/v1/magpie/usage') return json(usageReport(period, { series: buckets }));
      return respondOk(request);
    });

  // Each cell is one bar; the text is only in the picked cells.
  const shownLabels = (): string[] =>
    [...root.querySelectorAll('.bar-label')].map((node) => text(node));

  test('30 days shows seven MM-DD labels, first and last pinned to their bars', async () => {
    start(chartHost('30d', thirtyDays));
    await tick();
    expect(shownLabels()).toEqual(['10-09', '10-14', '10-19', '10-24', '10-28', '11-02', '11-07']);
    expect(root.querySelector('.bar-label-start')?.textContent).toBe('10-09');
    expect(root.querySelector('.bar-label-end')?.textContent).toBe('11-07');
  });

  test('24 hours shows six HH labels', async () => {
    start(chartHost('today', hours));
    await tick();
    expect(shownLabels()).toEqual(['00', '05', '09', '14', '18', '23']);
  });

  test('label count does not depend on font scale', async () => {
    start(chartHost('30d', thirtyDays, 150));
    await tick();
    expect(shownLabels()).toEqual(['10-09', '10-14', '10-19', '10-24', '10-28', '11-02', '11-07']);
  });

  test('each label sits in the cell of its own bar', async () => {
    start(chartHost('30d', thirtyDays));
    await tick();
    const cells = [...root.querySelectorAll('.bar-cell')];
    expect(cells).toHaveLength(30);
    const labelled = cells.map((cell, index) => (cell.querySelector('.bar-label') ? index : -1)).filter((index) => index >= 0);
    expect(labelled).toEqual([0, 5, 10, 15, 19, 24, 29]);
  });

  test('a later refresh replaces the labels rather than appending to them', async () => {
    start(chartHost('30d', thirtyDays));
    await tick();
    expect(shownLabels()).toHaveLength(7);
    const refresh = root.querySelector('.refresh-slot button') as HTMLButtonElement;
    refresh.click();
    await tick();
    expect(shownLabels()).toHaveLength(7);
    expect(root.querySelectorAll('.bar-label')).toHaveLength(7);
  });
});

describe('chart accessibility and tooltip', () => {
  const sampleBuckets = [
    { label: '00', time: '2025-11-07T00:00:00Z', calls: 1, input: 1000, cacheRead: 200, cacheWrite: 0, output: 300, cost: 0 },
    { label: '01', time: '2025-11-07T01:00:00Z', calls: 5, input: 2400, cacheRead: 0, cacheWrite: 100, output: 600, cost: 0 },
    { label: '02', time: '2025-11-07T02:00:00Z', calls: 12, input: 4000, cacheRead: 500, cacheWrite: 500, output: 1200, cost: 0 },
    { label: '03', time: '2025-11-07T03:00:00Z', calls: 3, input: 800, cacheRead: 0, cacheWrite: 0, output: 200, cost: 0 },
  ];

  const chartEl = (): HTMLElement => root.querySelector('.chart') as HTMLElement;
  const tooltipEl = (): HTMLElement => root.querySelector('.chart-tooltip') as HTMLElement;
  const barEls = (): HTMLElement[] => [...root.querySelectorAll<HTMLElement>('.chart .bar')];

  const chartKey = (key: string): void => {
    const event = new dom.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
    chartEl().dispatchEvent(event as unknown as Event);
  };

  test('exposes a single Tab stop on .chart with semantic role, localized label, and no bar title/tabindex', async () => {
    const host = makeHost((request) => {
      if (request.path === '/v1/magpie/usage') return json(usageReport('today', { series: sampleBuckets }));
      return respondOk(request);
    });
    start(host);
    await drain();

    const chart = chartEl();
    expect(chart.getAttribute('role')).toBe('listbox');
    expect(chart.getAttribute('aria-orientation')).toBe('horizontal');
    expect(chart.getAttribute('tabindex')).toBe('0');
    expect(chart.getAttribute('aria-label')).toContain('Today');
    expect(chart.getAttribute('aria-label')).toContain('4');
    expect(chart.querySelectorAll('[tabindex]')).toHaveLength(0);

    const bars = barEls();
    expect(bars).toHaveLength(4);
    bars.forEach((bar, index) => {
      expect(bar.id).toBe(`usage-chart-bar-${index}`);
      expect(bar.getAttribute('role')).toBe('option');
      expect(bar.getAttribute('tabindex')).toBeNull();
      expect(bar.getAttribute('title')).toBeNull();
      expect(bar.getAttribute('aria-label')).toContain(sampleBuckets[index]!.label);
    });
    expect(tooltipEl().hidden).toBe(true);
  });

  test('supports ArrowRight, ArrowLeft, Home, End navigation with aria-activedescendant and Escape dismissal', async () => {
    const host = makeHost((request) => {
      if (request.path === '/v1/magpie/usage') return json(usageReport('today', { series: sampleBuckets }));
      return respondOk(request);
    });
    start(host);
    await drain();

    const chart = chartEl();
    const tooltip = tooltipEl();

    chart.focus();
    expect(chart.getAttribute('aria-activedescendant')).toBe('usage-chart-bar-0');
    expect(chart.getAttribute('aria-describedby')).toBe('usage-chart-tooltip');
    expect(barEls()[0]?.getAttribute('aria-selected')).toBe('true');
    expect(barEls()[0]?.classList.contains('is-active')).toBe(true);
    expect(tooltip.hidden).toBe(false);
    expect(text(tooltip)).toBe('00: in (with cache) 1.2k · out 300 · 1 call');

    chartKey('ArrowRight');
    expect(chart.getAttribute('aria-activedescendant')).toBe('usage-chart-bar-1');
    expect(barEls()[1]?.getAttribute('aria-selected')).toBe('true');
    expect(text(tooltip)).toBe('01: in (with cache) 2.5k · out 600 · 5 calls');

    chartKey('End');
    expect(chart.getAttribute('aria-activedescendant')).toBe('usage-chart-bar-3');
    expect(text(tooltip)).toBe('03: in (with cache) 800 · out 200 · 3 calls');

    chartKey('ArrowLeft');
    expect(chart.getAttribute('aria-activedescendant')).toBe('usage-chart-bar-2');
    expect(text(tooltip)).toBe('02: in (with cache) 5k · out 1.2k · 12 calls');

    chartKey('Home');
    expect(chart.getAttribute('aria-activedescendant')).toBe('usage-chart-bar-0');
    expect(text(tooltip)).toBe('00: in (with cache) 1.2k · out 300 · 1 call');

    chartKey('Escape');
    expect(tooltip.hidden).toBe(true);
    expect(chart.getAttribute('aria-describedby')).toBeNull();
    expect(dom.document.activeElement).toBe(chart as unknown as typeof dom.document.activeElement);
  });

  test('shows tooltip on bar hover, keeps it open when pointer enters tooltip, and dismisses on Escape', async () => {
    const host = makeHost((request) => {
      if (request.path === '/v1/magpie/usage') return json(usageReport('today', { series: sampleBuckets }));
      return respondOk(request);
    });
    start(host);
    await drain();

    const bar = barEls()[2]!;
    const tooltip = tooltipEl();

    bar.dispatchEvent(new dom.MouseEvent('mouseenter', { bubbles: false }) as unknown as Event);
    expect(tooltip.hidden).toBe(false);
    expect(text(tooltip)).toBe('02: in (with cache) 5k · out 1.2k · 12 calls');

    // Moving from bar to tooltip keeps the tooltip open beyond the close grace delay.
    bar.dispatchEvent(new dom.MouseEvent('mouseleave', { bubbles: false }) as unknown as Event);
    tooltip.dispatchEvent(new dom.MouseEvent('mouseenter', { bubbles: false }) as unknown as Event);
    await new Promise((resolve) => setTimeout(resolve, 140));
    expect(tooltip.hidden).toBe(false);

    // Pressing Escape dismisses the hovered tooltip even when .chart is not focused.
    dom.document.dispatchEvent(
      new dom.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
    );
    expect(tooltip.hidden).toBe(true);
  });

  test('preserves active bucket index and aria-activedescendant across periodic refreshes while focused', async () => {
    let callsForBucket2 = 12;
    const host = makeHost((request) => {
      if (request.path === '/v1/magpie/usage') {
        const series = sampleBuckets.map((bucket, index) =>
          index === 2 ? { ...bucket, calls: callsForBucket2 } : bucket,
        );
        return json(usageReport('today', { series }));
      }
      return respondOk(request);
    });
    start(host);
    await drain();

    const chart = chartEl();
    chart.focus();
    chartKey('ArrowRight');
    chartKey('ArrowRight');
    expect(chart.getAttribute('aria-activedescendant')).toBe('usage-chart-bar-2');
    expect(text(tooltipEl())).toContain('12 calls');

    callsForBucket2 = 19;
    const refresh = root.querySelector('.refresh-slot button') as HTMLButtonElement;
    refresh.click();
    await drain();

    expect(chart.getAttribute('aria-activedescendant')).toBe('usage-chart-bar-2');
    expect(barEls()[2]?.getAttribute('aria-selected')).toBe('true');
    expect(tooltipEl().hidden).toBe(false);
    expect(text(tooltipEl())).toContain('19 calls');
  });

  test('renders empty data series cleanly without interactive listbox semantics or tooltip', async () => {
    const host = makeHost((request) => {
      if (request.path === '/v1/magpie/usage') return json(usageReport('today', { series: [] }));
      return respondOk(request);
    });
    start(host);
    await drain();

    const chart = chartEl();
    expect(chart.getAttribute('role')).toBe('region');
    expect(chart.getAttribute('tabindex')).toBeNull();
    expect(chart.getAttribute('aria-activedescendant')).toBeNull();
    expect(chart.getAttribute('aria-describedby')).toBeNull();
    expect(chart.getAttribute('aria-label')).toContain('Today');
    expect(text(chart)).toContain('The gateway reported no time buckets.');
    expect(tooltipEl().hidden).toBe(true);
  });
});

/* -------------------------------------------------------------------------- */
/* Settings trigger and modal shell                                           */
/* -------------------------------------------------------------------------- */

describe('settings trigger and modal shell', () => {
  test('the config card is gone; the trigger sits beside the badge and opens the modal', async () => {
    const host = makeHost();
    start(host);
    await drain();

    expect(root.querySelector('.card.config')).toBeNull();
    expect(root.querySelector('.config-head')).toBeNull();

    const actions = root.querySelector('.top-actions') as HTMLElement;
    const [slot, trigger] = [...actions.children];
    expect(slot?.className).toBe('badge-slot');
    expect(same(trigger, settingsTrigger())).toBe(true);
    expect(settingsTrigger().type).toBe('button');
    expect(settingsTrigger().getAttribute('aria-haspopup')).toBe('dialog');
    expect(settingsTrigger().getAttribute('aria-controls')).toBe('settings-layer');
    expect(triggerStatus()).toBe('Valid');
    expect(triggerDot().hidden).toBe(true);

    const modal = settingsModalEl();
    expect(modal.getAttribute('role')).toBe('dialog');
    expect(modal.getAttribute('aria-modal')).toBe('true');
    expect(modal.getAttribute('aria-labelledby')).toBe('settings-title');
    expect(settingsLayer().hidden).toBe(true);

    settingsTrigger().focus();
    settingsTrigger().click();
    await drain();
    expect(settingsLayer().hidden).toBe(false);
    expect(modalStatus()).toBe('Valid');
    expect(host.requests.some((request) => request.path === '/config/raw' && request.method === 'GET')).toBe(
      true,
    );

    // A manual refresh and a repeated snapshot never close the open modal.
    (root.querySelector('.refresh-slot button') as HTMLButtonElement).click();
    await tick();
    host.emitReady({ locale: 'zh-CN' });
    await tick();
    expect(settingsLayer().hidden).toBe(false);

    await closeViaCancel();
    expect(settingsLayer().hidden).toBe(true);
    expect(same(dom.document.activeElement, settingsTrigger())).toBe(true);
  });

  test('a remounted panel starts with the modal closed again', async () => {
    const host = makeHost();
    start(host);
    await drain();
    settingsTrigger().click();
    await drain();
    expect(settingsLayer().hidden).toBe(false);
    handle?.dispose();
    handle = null;

    const secondRoot = dom.document.createElement('div') as unknown as HTMLElement;
    (dom.document.body as unknown as HTMLElement).append(secondRoot);
    const secondHost = makeHost();
    const second = mountPanel({ host: secondHost.client, root: secondRoot });
    handle = second;
    secondHost.emitReady();
    await tick();
    expect((secondRoot.querySelector('.settings-layer') as HTMLElement).hidden).toBe(true);
  });

  test('the trigger and the modal header report every file validity', async () => {
    const gate = makeHost((request) =>
      request.path === '/config'
        ? new Promise((resolve) => {
            setTimeout(() => resolve(json(configReport())), 5);
          })
        : respondOk(request),
    );
    handle = start(gate);
    await tick();
    expect(triggerStatus()).toBe('Checking…');
    // Before any read the panel cannot vouch for the file.
    expect(triggerDot().hidden).toBe(false);
    expect(triggerDot().dataset.tone).toBe('neutral');
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(triggerStatus()).toBe('Valid');
    expect(triggerDot().hidden).toBe(true);

    const remountWith = (config: ConfigReport): void => {
      handle?.dispose();
      handle = null;
      root.replaceChildren();
      handle = start(makeHost(withConfig(config)));
    };

    remountWith(configReport({ validity: 'invalid', fontScaleInvalid: true }));
    await tick();
    expect(triggerStatus()).toBe('Invalid');
    expect(triggerDot().dataset.tone).toBe('error');
    await openSettings();
    expect(modalStatus()).toBe('Invalid');
    await closeViaCancel();

    remountWith(missingReport());
    await tick();
    expect(triggerStatus()).toBe('Not created');
    expect(triggerDot().dataset.tone).toBe('warning');
    await openSettings();
    expect(modalStatus()).toBe('Not created');
    await closeViaCancel();

    remountWith(
      missingReport({
        validity: 'unreadable',
        issue: { kind: 'unreadable', message: 'The config file could not be read.' },
        issues: [
          { field: 'document', kind: 'unreadable', message: 'The config file could not be read.' },
        ],
      }),
    );
    await tick();
    expect(triggerStatus()).toBe('Unreadable');
    expect(triggerDot().dataset.tone).toBe('error');
    await openSettings();
    expect(modalStatus()).toBe('Unreadable');
    // An unreadable file blocks every control that could write.
    expect((buttonWith('Save') as HTMLButtonElement).disabled).toBe(true);
    await closeViaCancel();

    remountWith(configReport({ language: 'fr' }));
    await tick();
    expect(triggerStatus()).toBe('Invalid');
    expect(triggerDot().dataset.tone).toBe('warning');
    await openSettings();
    expect(modalStatus()).toBe('Invalid');
    await closeViaCancel();
  });

  test('the full path is a copy button with success and failure feedback', async () => {
    const host = makeHost();
    start(host);
    await drain();
    await openSettings();

    const pathButton = root.querySelector('.settings-path') as HTMLButtonElement;
    expect(pathButton.tagName).toBe('BUTTON');
    expect(pathButton.type).toBe('button');
    expect(pathButton.tabIndex).toBe(0);
    expect(text(root.querySelector('.settings-path-text'))).toBe(
      '/home/tester/.config/openchamber-magpie-usage/config.jsonc',
    );
    // The dedicated hint paragraph under the path button was removed; the
    // button's own title and aria-label carry the affordance now.
    expect(root.querySelector('.path-copy-hint')).toBeNull();

    pathButton.click();
    await tick();
    expect(host.state.clipboard).toEqual([
      '/home/tester/.config/openchamber-magpie-usage/config.jsonc',
    ]);
    expect((root.querySelector('.settings-copy-status') as HTMLElement).hidden).toBe(false);
    expect(text(root.querySelector('.settings-copy-status'))).toBe('Path copied.');

    host.state.clipboardError = new Error('clipboard denied');
    pathButton.click();
    await tick();
    expect(text(root.querySelector('.settings-copy-status'))).toContain('clipboard denied');
  });

  test('the settings path button exposes the visible path as its accessible name and describes the copy action', async () => {
    const host = makeHost();
    start(host);
    await drain();
    await openSettings();

    const pathButton = root.querySelector('.settings-path') as HTMLButtonElement;
    expect(pathButton.hasAttribute('aria-label')).toBe(false);
    expect(text(pathButton)).toBe('/home/tester/.config/openchamber-magpie-usage/config.jsonc');
    expect(pathButton.title).toBe('Copy the full path');

    const describedById = pathButton.getAttribute('aria-describedby');
    expect(describedById).toBe('settings-path-hint');
    const hint = root.querySelector(`#${describedById}`) as HTMLElement | null;
    expect(hint).not.toBeNull();
    expect(pathButton.contains(hint)).toBe(false);
    expect(hint?.className).toBe('settings-path-hint');
    expect(text(hint)).toBe('Copy the full path');

    // Switching locale updates the accessible description and tooltip without re-adding aria-label.
    host.emitReady({ locale: 'zh-CN' });
    await tick();
    expect(pathButton.hasAttribute('aria-label')).toBe(false);
    expect(text(pathButton)).toBe('/home/tester/.config/openchamber-magpie-usage/config.jsonc');
    expect(pathButton.title).toBe('复制完整路径');
    expect(text(hint)).toBe('复制完整路径');

    // When no config path is available, the button is disabled with the dash placeholder and no aria-label.
    handle?.dispose();
    handle = null;
    root.replaceChildren();
    handle = start(
      makeHost((request) => {
        if (request.path === '/config' || request.path === '/config/raw') {
          return new HostRequestError('SERVICE_FAILED', 'unavailable');
        }
        return respondOk(request);
      }),
    );
    await drain();
    await openSettings();
    const emptyPathButton = root.querySelector('.settings-path') as HTMLButtonElement;
    expect(emptyPathButton.hasAttribute('aria-label')).toBe(false);
    expect(emptyPathButton.disabled).toBe(true);
    expect(text(emptyPathButton)).toBe('—');
  });

  test('recovery details live in the modal notices', async () => {
    const host = makeHost(
      withConfig(
        configReport({
          validity: 'invalid',
          issue: { kind: 'invalid-json', message: 'The config file is not valid JSONC.' },
          issues: [
            { field: 'document', kind: 'invalid-json', message: 'The config file is not valid JSONC.' },
          ],
          recovery: {
            at: '2026-11-07T00:00:00.000Z',
            restored: ['baseUrl'],
            defaulted: ['apiKey'],
            previousText: 'appended-comments',
          },
        }),
      ),
    );
    start(host);
    await drain();
    await openSettings();

    const notices = settingsNoticesText();
    expect(notices).toContain('Restored: baseUrl');
    expect(notices).toContain('Defaults used: apiKey');
    expect(notices).toContain('previous text is kept as comments');
    expect(modalStatus()).toBe('Invalid');
  });
});

describe('configuration creation', () => {
  test('a completed marker plus a missing file shows the button, never auto-creates', async () => {
    const host = makeHost(withConfig(missingReport()));
    host.state.storage.values.set(INIT_KEY, { version: 1 });
    start(host);
    await drain();

    expect(host.requests.filter((request) => request.path === '/config/create')).toEqual([]);
    await openSettings();
    expect(settingsNoticesText()).toContain('No config file yet');
    expect(settingsNoticesText()).toContain(missingReport().configPath);
    const create = noticeButtons().find((button) => button.textContent === 'Create config file');
    expect(create).toBeDefined();
    expect(create?.disabled).toBe(false);
  });

  test('first open with no marker and no file creates once, then remembers', async () => {
    let present = false;
    const config = (): ConfigReport => (present ? configReport() : missingReport());
    const host = makeHost((request) => {
      if (request.path === '/config') return json(config());
      if (request.path === '/config/raw') return json(rawReport(config()));
      if (request.path === '/config/create') {
        present = true;
        return json({ ok: true, created: true, present: true });
      }
      return respondOk(request);
    });
    start(host);
    await drain();

    const creates = host.requests.filter((request) => request.path === '/config/create');
    expect(creates.length).toBe(1);
    expect(JSON.parse(creates[0]?.body ?? '{}')).toEqual({ order: [] });
    expect(host.state.storage.values.get(INIT_KEY)).toMatchObject({ version: 1 });
    expect(triggerStatus()).toBe('Valid');

    host.emitReady();
    await tick();
    expect(host.requests.filter((request) => request.path === '/config/create').length).toBe(1);
  });

  test('an existing file is not overwritten; the marker is written instead', async () => {
    const host = makeHost();
    start(host);
    await tick();

    expect(host.requests.filter((request) => request.path === '/config/create')).toEqual([]);
    expect(host.state.storage.values.get(INIT_KEY)).toMatchObject({ version: 1 });
  });

  test('a storage read failure does not auto-create and leaves the manual button usable', async () => {
    const host = makeHost(withConfig(missingReport()));
    host.state.storage.getError = new Error('storage unavailable');
    start(host);
    await drain();

    expect(host.requests.filter((request) => request.path === '/config/create')).toEqual([]);
    await openSettings();
    const notices = settingsNoticesText();
    expect(notices).toContain('storage unavailable');
    expect(notices).toContain('Automatic creation is off');
    const create = noticeButtons().find((button) => button.textContent === 'Create config file');
    expect(create).toBeDefined();
    expect(create?.disabled).toBe(false);
  });

  test('the confirm/cancel flow posts only intent and order, then refreshes', async () => {
    let present = false;
    let release!: () => void;
    const createGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const config = (): ConfigReport => (present ? configReport() : missingReport());
    const host = makeHost((request) => {
      if (request.path === '/config') return json(config());
      if (request.path === '/config/raw') return json(rawReport(config()));
      if (request.path === '/config/create') {
        return createGate.then(() => {
          present = true;
          return json({ ok: true, created: true, present: true });
        });
      }
      return respondOk(request);
    });
    host.state.storage.values.set(INIT_KEY, { version: 1 });
    start(host);
    await drain();
    await openSettings();

    // The confirm step names the path and offers Create / Cancel.
    (noticeButtons().find((b) => b.textContent === 'Create config file') as HTMLButtonElement).click();
    await tick();
    expect(settingsNoticesText()).toContain(
      `Create ${missingReport().configPath} with the eight default settings?`,
    );
    const confirmButtons = noticeButtons().filter(
      (b) => b.textContent === 'Create' || b.textContent === 'Cancel',
    );
    expect(confirmButtons.map((b) => b.textContent)).toEqual(['Create', 'Cancel']);

    // Cancel returns to the plain create notice without posting anything.
    confirmButtons[1]?.click();
    await tick();
    expect(noticeButtons().some((b) => b.textContent === 'Create config file')).toBe(true);
    expect(host.requests.filter((request) => request.path === '/config/create')).toEqual([]);

    // Create again and wait through the in-flight state.
    (noticeButtons().find((b) => b.textContent === 'Create config file') as HTMLButtonElement).click();
    await tick();
    (noticeButtons().find((b) => b.textContent === 'Create') as HTMLButtonElement).click();
    await tick();
    expect((noticeButtons().find((b) => b.textContent === 'Create') as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect(actionStatusText()).toBe('Creating…');

    release();
    await drain();
    const creates = host.requests.filter((request) => request.path === '/config/create');
    expect(creates.length).toBe(1);
    expect(JSON.parse(creates[0]?.body ?? '{}')).toEqual({ order: [] });
    expect(host.requests.some((request) => request.path === '/config' && request.method === 'GET')).toBe(
      true,
    );
    expect(host.requests.some((request) => request.path === '/config/raw' && request.method === 'GET')).toBe(
      true,
    );
    expect(modalStatus()).toBe('Valid');
    expect(actionStatusText()).toBe('Config file created and reloaded.');
  });

  test('a failed create keeps the button usable for a retry', async () => {
    let attempts = 0;
    const host = makeHost((request) => {
      if (request.path === '/config') return json(missingReport());
      if (request.path === '/config/raw') return json(rawReport(missingReport()));
      if (request.path === '/config/create') {
        attempts += 1;
        return json({ error: { kind: 'internal', message: 'The config file could not be written.' } }, 500);
      }
      return respondOk(request);
    });
    host.state.storage.values.set(INIT_KEY, { version: 1 });
    start(host);
    await drain();
    await openSettings();

    (noticeButtons().find((b) => b.textContent === 'Create config file') as HTMLButtonElement).click();
    await tick();
    (noticeButtons().find((b) => b.textContent === 'Create') as HTMLButtonElement).click();
    await tick();
    expect(actionStatusText()).toContain('could not be written');
    const yes = noticeButtons().find((b) => b.textContent === 'Create') as HTMLButtonElement;
    expect(yes.disabled).toBe(false);

    yes.click();
    await tick();
    expect(attempts).toBe(2);
  });

  test('a marker write failure after creation does not roll the file back or claim success', async () => {
    let present = false;
    const config = (): ConfigReport => (present ? configReport() : missingReport());
    const host = makeHost((request) => {
      if (request.path === '/config') return json(config());
      if (request.path === '/config/raw') return json(rawReport(config()));
      if (request.path === '/config/create') {
        present = true;
        return json({ ok: true, created: true, present: true });
      }
      return respondOk(request);
    });
    host.state.storage.setError = new Error('marker write failed');
    start(host);
    await drain();

    expect(present).toBe(true);
    expect(host.state.storage.values.get(INIT_KEY)).toBeUndefined();
    expect(triggerStatus()).toBe('Valid');
    await openSettings();
    expect(settingsNoticesText()).toContain('marker write failed');
  });
});

describe('configuration check failures', () => {
  test('a failed first /config says Unable to check on the trigger and never initialises storage', async () => {
    const host = makeHost((request) =>
      request.path === '/config'
        ? new HostRequestError('SERVICE_FAILED', 'UPSTREAM_TEXT_SECRET')
        : respondOk(request),
    );
    start(host);
    await drain();

    expect(triggerStatus()).toBe('Unable to check');
    expect(triggerDot().hidden).toBe(false);
    expect(triggerDot().dataset.tone).toBe('warning');
    await openSettings();
    // The modal's own raw read answered; the panel warns about the failed /config.
    expect(modalStatus()).toBe('Valid');
    expect(noticeTexts()).toEqual([
      'The configuration could not be checked: The local service stopped. It restarts on the next request.',
    ]);
    expect(text(root)).not.toContain('UPSTREAM_TEXT_SECRET');
    // Usage and quotas still paint; only the /config state is unknown.
    expect(root.querySelectorAll('.quo-card[data-key]').length).toBe(3);
    expect(noticeButtons().some((button) => button.textContent === 'Create config file')).toBe(false);
    expect(host.requests.filter((request) => request.path === '/config/create')).toEqual([]);
    expect(host.state.storage.getKeys).not.toContain(INIT_KEY);
    expect(host.state.storage.setCalls).toBe(0);
  });

  test('a malformed /config is Unable to check, not Invalid', async () => {
    const host = makeHost((request) =>
      request.path === '/config' ? json({ configPath: 42 }) : respondOk(request),
    );
    start(host);
    await drain();

    expect(triggerStatus()).toBe('Unable to check');
    await openSettings();
    expect(
      noticeTexts().some(
        (entry) =>
          entry ===
          'The configuration could not be checked: The local service returned configuration data in an unexpected format.',
      ),
    ).toBe(true);
    expect(modalStatus()).not.toBe('Invalid');
  });

  test('a failed /config/raw shows Unable to check with a retry that restores the real validity', async () => {
    let rawFails = true;
    const host = makeHost((request) => {
      if (request.path === '/config/raw') {
        return rawFails
          ? new HostRequestError('SERVICE_FAILED', 'UPSTREAM_TEXT_SECRET')
          : json(rawReport(configReport()));
      }
      return respondOk(request);
    });
    start(host);
    await drain();
    settingsTrigger().click();
    await drain();

    expect(modalStatus()).toBe('Unable to check');
    expect((root.querySelector('.settings-status') as HTMLElement).dataset.tone).toBe('warning');
    expect(noticeTexts()[0]?.startsWith('The configuration could not be checked: The local service stopped. It restarts on the next request.')).toBe(
      true,
    );
    expect(noticeButtons().some((button) => button.textContent === 'Check again')).toBe(true);
    expect(text(root)).not.toContain('UPSTREAM_TEXT_SECRET');
    // Nothing that writes is enabled while the file state is unknown.
    expect((buttonWith('Save') as HTMLButtonElement).disabled).toBe(true);
    expect((root.querySelector('.raw-editor') as HTMLTextAreaElement).readOnly).toBe(true);

    rawFails = false;
    (noticeButtons().find((button) => button.textContent === 'Check again') as HTMLButtonElement).click();
    await drain();
    expect(modalStatus()).toBe('Valid');
    expect((root.querySelector('.settings-status') as HTMLElement).dataset.tone).toBe('success');
    expect((buttonWith('Save') as HTMLButtonElement).disabled).toBe(false);
  });

  test('a failed reload after Valid shows Unable to check, then the retry restores the real validity', async () => {
    let mode: 'ok' | 'fail' | 'invalid' = 'ok';
    const host = makeHost((request) => {
      if (request.path === '/config') {
        if (mode === 'fail') return new HostRequestError('SERVICE_FAILED', 'UPSTREAM_TEXT_SECRET');
        if (mode === 'invalid') return json(configReport({ validity: 'invalid' }));
        return json(configReport());
      }
      if (request.path === '/config/raw') {
        return json(
          rawReport(mode === 'invalid' ? configReport({ validity: 'invalid' }) : configReport()),
        );
      }
      return respondOk(request);
    });
    start(host);
    await drain();
    expect(triggerStatus()).toBe('Valid');

    mode = 'fail';
    (root.querySelector('.refresh-slot button') as HTMLButtonElement).click();
    await drain();
    expect(triggerStatus()).toBe('Unable to check');
    expect(text(root)).not.toContain('UPSTREAM_TEXT_SECRET');

    // The last known path stays available for copying in the modal.
    await openSettings();
    expect(settingsNoticesText()).toContain('The configuration could not be checked');
    (root.querySelector('.settings-path') as HTMLButtonElement).click();
    await tick();
    expect(host.state.clipboard).toEqual([configReport().configPath]);

    mode = 'invalid';
    (root.querySelector('.refresh-slot button') as HTMLButtonElement).click();
    await drain();
    expect(triggerStatus()).toBe('Invalid');
  });

  test('a stale Not created answer never authorises a create, and the open modal survives the failure', async () => {
    let failing = false;
    const host = makeHost((request) => {
      if (request.path === '/config') {
        return failing
          ? new HostRequestError('SERVICE_FAILED', 'UPSTREAM_TEXT_SECRET')
          : json(missingReport());
      }
      if (request.path === '/config/raw') return json(rawReport(missingReport()));
      return respondOk(request);
    });
    host.state.storage.values.set(INIT_KEY, { version: 1 });
    start(host);
    await drain();

    expect(triggerStatus()).toBe('Not created');
    settingsTrigger().click();
    await drain();
    expect(noticeButtons().some((button) => button.textContent === 'Create config file')).toBe(true);
    const markerReads = host.state.storage.getCalls;

    failing = true;
    (root.querySelector('.refresh-slot button') as HTMLButtonElement).click();
    await drain();

    expect(triggerStatus()).toBe('Unable to check');
    expect(settingsNoticesText()).toContain('The configuration could not be checked');
    expect(noticeButtons().some((button) => button.textContent === 'Create config file')).toBe(false);
    expect(host.requests.filter((request) => request.path === '/config/create')).toEqual([]);
    expect(host.state.storage.getCalls).toBe(markerReads);
    expect(host.state.storage.setCalls).toBe(0);
    expect(settingsLayer().hidden).toBe(false);
  });

  test('the failure status is localized from the host locale with no config read at all', async () => {
    const host = makeHost((request) =>
      request.path === '/config'
        ? new HostRequestError('SERVICE_FAILED', 'UPSTREAM_TEXT_SECRET')
        : respondOk(request),
    );
    start(host, { locale: 'zh-CN' });
    await drain();

    expect(dom.document.documentElement.lang).toBe('zh-CN');
    expect(settingsTrigger().getAttribute('aria-label')).toBe('设置，配置无法检查');
    await openSettings();
    expect(
      noticeTexts().some((entry) => entry === '无法检查配置文件：本地服务已停止。下次请求时会重新启动。'),
    ).toBe(true);
    expect(text(root)).not.toContain('UPSTREAM_TEXT_SECRET');

    host.emitReady({ locale: 'en' });
    await drain();
    expect(settingsTrigger().getAttribute('aria-label')).toBe('Settings, config Unable to check');
    // A repeated snapshot that changes the language never closes the modal.
    expect(settingsLayer().hidden).toBe(false);
  });

  test('usage or quota failures never turn a valid config into Unable to check', async () => {
    const host = makeHost((request) => {
      if (request.path === '/v1/magpie/usage' || request.path === '/v1/magpie/quotas') {
        return new HostRequestError('SERVICE_FAILED', 'UPSTREAM_TEXT_SECRET');
      }
      return respondOk(request);
    });
    start(host);
    await drain();

    expect(triggerStatus()).toBe('Valid');
    await openSettings();
    expect(noticeTexts()).toEqual([]);
    expect(modalStatus()).toBe('Valid');
  });

  test('a failed first check leaves first-open initialisation pending', async () => {
    let failing = true;
    let present = false;
    const config = (): ConfigReport => (present ? configReport() : missingReport());
    const host = makeHost((request) => {
      if (request.path === '/config') {
        if (failing) return new HostRequestError('SERVICE_FAILED', 'UPSTREAM_TEXT_SECRET');
        return json(config());
      }
      if (request.path === '/config/raw') return json(rawReport(config()));
      if (request.path === '/config/create') {
        present = true;
        return json({ ok: true, created: true, present: true });
      }
      return respondOk(request);
    });
    start(host);
    await drain();

    expect(host.state.storage.getKeys).not.toContain(INIT_KEY);
    expect(host.requests.filter((request) => request.path === '/config/create')).toEqual([]);

    failing = false;
    (root.querySelector('.refresh-slot button') as HTMLButtonElement).click();
    await drain();

    expect(triggerStatus()).toBe('Valid');
    expect(host.requests.filter((request) => request.path === '/config/create').length).toBe(1);
    expect(host.state.storage.values.get(INIT_KEY)).toMatchObject({ version: 1 });
  });

  test('a successful manual create clears the resolved automatic-create failure only', async () => {
    let present = false;
    let autoFails = true;
    const config = (): ConfigReport => (present ? configReport() : missingReport());
    const host = makeHost((request) => {
      if (request.path === '/config') return json(config());
      if (request.path === '/config/raw') return json(rawReport(config()));
      if (request.path === '/config/create') {
        if (!present && autoFails) {
          autoFails = false;
          return json(
            { error: { kind: 'internal', message: 'The config file could not be written.' } },
            500,
          );
        }
        present = true;
        return json({ ok: true, created: true, present: true });
      }
      return respondOk(request);
    });
    start(host);
    await drain();

    expect(triggerStatus()).toBe('Not created');
    await openSettings();
    expect(settingsNoticesText()).toContain('could not be created automatically');

    (noticeButtons().find((b) => b.textContent === 'Create config file') as HTMLButtonElement).click();
    await tick();
    (noticeButtons().find((b) => b.textContent === 'Create') as HTMLButtonElement).click();
    await drain();

    expect(triggerStatus()).toBe('Valid');
    // The create is resolved; that message must not outlive it.
    expect(settingsNoticesText()).not.toContain('could not be created automatically');
  });

  for (const filePresent of [false, true]) {
    const label = filePresent ? 'existing file' : 'missing file';

    test(`a config failure during the first-open storage read writes nothing (${label})`, async () => {
      let failing = true;
      let present = filePresent;
      const host = makeHost((request) => {
        if (request.path === '/config') {
          if (failing) return new HostRequestError('SERVICE_FAILED', 'UPSTREAM_TEXT_SECRET');
          return json(present ? configReport() : missingReport());
        }
        if (request.path === '/config/order') {
          return json({
            ok: true,
            order: [],
            recovery: { at: '2026-11-07T00:00:00.000Z', restored: [], defaulted: [], previousText: 'appended-comments' },
          });
        }
        if (request.path === '/config/create') {
          present = true;
          return json({ ok: true, created: true, present: true });
        }
        return respondOk(request);
      });
      start(host);
      await tick();
      // The failed first read leaves the first-open flow pending with cards painted.
      expect(triggerStatus()).toBe('Unable to check');
      expect(host.state.storage.getKeys).not.toContain(INIT_KEY);
      expect(root.querySelectorAll('.quo-card[data-key]').length).toBe(3);

      failing = false;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      host.state.storage.getGate = gate;
      (root.querySelector('.refresh-slot button') as HTMLButtonElement).click();
      await tick();
      expect(host.state.storage.getKeys.filter((key) => key === INIT_KEY)).toHaveLength(1);

      // A concurrent read fails while the storage read is still in flight.
      failing = true;
      pressKey(0, 'ArrowDown');
      await tick();
      expect(triggerStatus()).toBe('Unable to check');

      release();
      host.state.storage.getGate = null;
      await tick();
      await tick();

      expect(triggerStatus()).toBe('Unable to check');
      expect(host.state.storage.setCalls).toBe(0);
      expect(host.state.storage.values.get(INIT_KEY)).toBeUndefined();
      expect(host.requests.filter((request) => request.path === '/config/create')).toEqual([]);

      // A later successful read still finishes the first-open flow exactly once.
      failing = false;
      (root.querySelector('.refresh-slot button') as HTMLButtonElement).click();
      await tick();
      await tick();
      await tick();

      expect(triggerStatus()).toBe('Valid');
      expect(host.requests.filter((request) => request.path === '/config/create').length).toBe(
        filePresent ? 0 : 1,
      );
      expect(host.state.storage.setCalls).toBe(1);
      expect(host.state.storage.values.get(INIT_KEY)).toMatchObject({ version: 1 });
    });
  }

  test('a config failure during the automatic create never records first-open completion', async () => {
    let failing = true;
    let present = false;
    let createGate: Promise<void> = Promise.resolve();
    let releaseCreate!: () => void;
    const host = makeHost((request) => {
      if (request.path === '/config') {
        if (failing) return new HostRequestError('SERVICE_FAILED', 'UPSTREAM_TEXT_SECRET');
        return json(present ? configReport() : missingReport());
      }
      if (request.path === '/config/order') {
        return json({
          ok: true,
          order: [],
          recovery: { at: '2026-11-07T00:00:00.000Z', restored: [], defaulted: [], previousText: 'appended-comments' },
        });
      }
      if (request.path === '/config/create') {
        return createGate.then(() => {
          present = true;
          return json({ ok: true, created: true, present: true });
        });
      }
      return respondOk(request);
    });
    start(host);
    await tick();
    expect(triggerStatus()).toBe('Unable to check');

    failing = false;
    createGate = new Promise<void>((resolve) => {
      releaseCreate = resolve;
    });
    (root.querySelector('.refresh-slot button') as HTMLButtonElement).click();
    await tick();
    expect(host.requests.filter((request) => request.path === '/config/create').length).toBe(1);

    // The create answered is pending; a read fails before the marker is written.
    failing = true;
    pressKey(0, 'ArrowDown');
    await tick();
    expect(triggerStatus()).toBe('Unable to check');

    releaseCreate();
    await tick();
    await tick();

    // Unknown state is not a completed first open: nothing was recorded.
    expect(host.state.storage.setCalls).toBe(0);
    expect(host.state.storage.values.get(INIT_KEY)).toBeUndefined();
    expect(triggerStatus()).toBe('Unable to check');

    // The file now exists; the next successful read records the marker once.
    failing = false;
    createGate = Promise.resolve();
    (root.querySelector('.refresh-slot button') as HTMLButtonElement).click();
    await tick();
    await tick();
    await tick();

    expect(triggerStatus()).toBe('Valid');
    expect(host.state.storage.setCalls).toBe(1);
    expect(host.requests.filter((request) => request.path === '/config/create').length).toBe(1);
  });
});

/* -------------------------------------------------------------------------- */
/* Settings modal form                                                        */
/* -------------------------------------------------------------------------- */

describe('settings modal form', () => {
  test('opening fetches /config/raw and fills all seven settings in the Panel view', async () => {
    const config = configReport({
      providerIcons: { openrouter: 'kimi' },
      cardOrder: [DEEPSEEK_KEY, OPENROUTER_KEY, OPENCODE_KEY],
    });
    const host = makeHost(withConfig(config));
    start(host);
    await drain();
    host.requests.length = 0;

    settingsTrigger().click();
    // Focus lands in the dialog before the answer arrives.
    expect(same(dom.document.activeElement, root.querySelector('#settings-title'))).toBe(true);
    expect(dirtyLabel().hidden).toBe(true);
    await drain();

    expect(host.requests.map((request) => [request.method, request.path])).toEqual([
      ['GET', '/config/raw'],
    ]);
    expect((buttonWith('Panel') as HTMLButtonElement).getAttribute('aria-selected')).toBe('true');
    expect((buttonWith('Config code') as HTMLButtonElement).getAttribute('aria-selected')).toBe(
      'false',
    );
    expect((root.querySelector('#settings-raw-panel') as HTMLElement).hidden).toBe(true);

    // baseUrl with its endpoint hint.
    const baseUrl = formInput('#settings-base-url');
    expect(baseUrl.value).toBe('https://magpie.test');
    expect(baseUrl.getAttribute('aria-describedby')).toContain('settings-base-url-hint');
    expect(text(root.querySelector('#settings-base-url-hint'))).toBe('magpie.test · remote (https)');

    // apiKey arrives masked with a show/hide toggle and a clear button.
    const secret = root.querySelector('.secret-controls') as HTMLElement;
    const secretButtons = [...secret.querySelectorAll('button')] as HTMLButtonElement[];
    const toggle = secretButtons[0] as HTMLButtonElement;
    const clearButton = secretButtons[1] as HTMLButtonElement;
    const key = formInput('#settings-api-key');
    expect(key.type).toBe('password');
    expect(key.value).toBe(SAMPLE_KEY);
    expect(key.getAttribute('aria-describedby')).toContain('settings-api-key-error');
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    expect(toggle.textContent).toBe('Show');
    expect(clearButton.disabled).toBe(false);
    expect(text(root.querySelector('.configured-indicator'))).toBe('configured');

    // refreshSeconds: the standalone hint paragraph was removed; the error
    // element is the only described-by target left.
    expect(formInput('#settings-refresh').value).toBe('60');
    expect(root.querySelector('#settings-refresh-hint')).toBeNull();

    // fontScale: range and number agree; the hint paragraph was removed too.
    expect(formInput('#settings-font-number').value).toBe('100');
    expect((root.querySelector('.font-range') as HTMLInputElement).value).toBe('100');
    expect(root.querySelector('#settings-font-hint')).toBeNull();

    // language with auto, English and Chinese options.
    const language = formInput('#settings-language') as unknown as HTMLSelectElement;
    expect(language.value).toBe('auto');
    expect([...language.options].map((option) => option.value)).toEqual(['auto', 'en', 'zh-CN']);

    // providerIcons mapping from the file.
    const rows = [...root.querySelectorAll('.mapping-row')];
    expect(rows.length).toBe(1);
    const provider = rows[0]?.querySelector('.mapping-provider input') as HTMLInputElement;
    const icon = rows[0]?.querySelector('.mapping-icon input') as HTMLInputElement;
    expect(provider.value).toBe('openrouter');
    expect(icon.value).toBe('kimi');
    expect(
      (
        root.querySelector(
          'section[aria-labelledby="settings-provider-icons-label"] .empty-state',
        ) as HTMLElement
      ).hidden,
    ).toBe(true);

    // cardOrder from the file.
    expect(orderKeys()).toEqual([DEEPSEEK_KEY, OPENROUTER_KEY, OPENCODE_KEY]);
    expect(orderCount()).toBe('3 entries');
    expect((orderGroup().querySelector('.empty-state') as HTMLElement).hidden).toBe(true);
  });

  test('the key field toggles visibility and clears to an empty draft', async () => {
    const host = makeHost();
    start(host);
    await drain();
    await openSettings();

    const secret = root.querySelector('.secret-controls') as HTMLElement;
    const secretButtons = [...secret.querySelectorAll('button')] as HTMLButtonElement[];
    const toggle = secretButtons[0] as HTMLButtonElement;
    const clearButton = secretButtons[1] as HTMLButtonElement;
    const key = formInput('#settings-api-key');
    expect(key.type).toBe('password');

    toggle.click();
    expect(key.type).toBe('text');
    expect(toggle.getAttribute('aria-pressed')).toBe('true');
    expect(toggle.textContent).toBe('Hide');
    expect(key.value).toBe(SAMPLE_KEY);

    toggle.click();
    expect(key.type).toBe('password');
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    expect(toggle.textContent).toBe('Show');

    clearButton.click();
    expect(key.value).toBe('');
    expect(text(root.querySelector('.configured-indicator'))).toBe('not configured');
    expect(clearButton.disabled).toBe(true);
    // Clearing is an unsaved draft change, announced in the header.
    expect(dirtyLabel().hidden).toBe(false);
    expect(text(dirtyLabel())).toBe('Unsaved changes');
  });

  test('provider icon mappings add, edit and delete; prototype names stay own properties', async () => {
    const { host } = liveConfigHost();
    start(host);
    await drain();
    await openSettings();

    expect(
      (
        root.querySelector(
          'section[aria-labelledby="settings-provider-icons-label"] .empty-state',
        ) as HTMLElement
      ).hidden,
    ).toBe(false);

    (buttonWith('Add mapping') as HTMLButtonElement).click();
    await tick();
    let row = root.querySelector('.mapping-row') as HTMLElement;
    expect(row).toBeDefined();
    const provider = row.querySelector('.mapping-provider input') as HTMLInputElement;
    const icon = row.querySelector('.mapping-icon input') as HTMLInputElement;
    expect(provider.value).toBe('');
    expect(icon.value).toBe('generic');
    expect(row.querySelector('.icon-preview')?.firstElementChild).not.toBeNull();

    // A prototype-named provider is an ordinary mapping.
    setAndFire(provider, '__proto__');
    setAndFire(icon, 'kimi');
    (buttonWith('Save') as HTMLButtonElement).click();
    await drain();

    const body = saveRequestBody(host) as {
      mode: string;
      values: { providerIcons: Record<string, string> };
    };
    expect(body.mode).toBe('form');
    expect(Object.hasOwn(body.values.providerIcons, '__proto__')).toBe(true);
    expect(body.values.providerIcons.__proto__).toBe('kimi');
    expect(settingsLayer().hidden).toBe(true);

    // The saved mapping survives a reopen and can be deleted.
    await openSettings();
    row = root.querySelector('.mapping-row') as HTMLElement;
    expect((row.querySelector('.mapping-provider input') as HTMLInputElement).value).toBe('__proto__');
    expect((row.querySelector('.mapping-icon input') as HTMLInputElement).value).toBe('kimi');
    (row.querySelector('.delete-row') as HTMLButtonElement).click();
    await tick();
    expect(root.querySelector('.mapping-row')).toBeNull();
    expect(
      (
        root.querySelector(
          'section[aria-labelledby="settings-provider-icons-label"] .empty-state',
        ) as HTMLElement
      ).hidden,
    ).toBe(false);
    expect(dirtyLabel().hidden).toBe(false);
  });

  test('card order fills from the current cards and adjusts in place', async () => {
    const { host } = liveConfigHost();
    start(host);
    await drain();
    await openSettings();

    expect((orderGroup().querySelector('.empty-state') as HTMLElement).hidden).toBe(false);
    expect(orderCount()).toBe('0 entries');

    (buttonWith('Fill from current cards') as HTMLButtonElement).click();
    await tick();
    expect(orderKeys()).toEqual([DEEPSEEK_KEY, OPENROUTER_KEY, OPENCODE_KEY]);
    expect(orderCount()).toBe('3 entries');
    expect(orderLive()).toBe('Filled 3 current cards.');
    expect((orderGroup().querySelector('.empty-state') as HTMLElement).hidden).toBe(true);
    expect((orderAction('up', 0) as HTMLButtonElement).disabled).toBe(true);
    expect((orderAction('down', 2) as HTMLButtonElement).disabled).toBe(true);

    // Move the first card down.
    (orderAction('down', 0) as HTMLButtonElement).click();
    await tick();
    expect(orderKeys()).toEqual([OPENROUTER_KEY, DEEPSEEK_KEY, OPENCODE_KEY]);
    expect(orderLive()).toBe('DeepSeek moved to position 2 of 3');

    // Remove the middle card.
    (orderAction('remove', 1) as HTMLButtonElement).click();
    await tick();
    expect(orderKeys()).toEqual([OPENROUTER_KEY, OPENCODE_KEY]);
    expect(orderCount()).toBe('2 entries');
    expect(orderLive()).toBe('DeepSeek removed.');

    // Clear the rest.
    (buttonWith('Clear all') as HTMLButtonElement).click();
    await tick();
    expect(orderKeys()).toEqual([]);
    expect(orderCount()).toBe('0 entries');
    expect(orderLive()).toBe('Order cleared; unlisted cards follow gateway order.');
    expect((orderGroup().querySelector('.empty-state') as HTMLElement).hidden).toBe(false);
  });

  test('settings form groups fields into semantic sections without field-key pills and collapses advanced by default', async () => {
    const { host } = liveConfigHost();
    start(host);
    await drain();
    await openSettings();

    // Form view uses natural-language labels without internal JSON key badges.
    expect(root.querySelectorAll('.field-key').length).toBe(0);

    // Three progressive semantic groups in order.
    const connection = root.querySelector('#settings-section-connection') as HTMLElement;
    const display = root.querySelector('#settings-section-display') as HTMLElement;
    const advanced = root.querySelector('#settings-advanced') as HTMLDetailsElement;
    expect(connection).not.toBeNull();
    expect(display).not.toBeNull();
    expect(advanced).not.toBeNull();
    expect(text(connection.querySelector('.settings-section-title'))).toBe('Connection & Auth');
    expect(text(display.querySelector('.settings-section-title'))).toBe('Display & Refresh');
    expect(advanced.open).toBe(false);
    expect(text(advanced.querySelector('.settings-advanced-summary-title'))).toBe(
      'Advanced customization',
    );
    expect(text(advanced.querySelector('.settings-advanced-summary-count'))).toBe('0 custom items');

    // Connection & Auth contains baseUrl, apiKey, apiKeyEnv, and connection test.
    expect(connection.querySelector('#settings-base-url')).not.toBeNull();
    expect(connection.querySelector('#settings-api-key')).not.toBeNull();
    expect(connection.querySelector('#settings-api-key-env')).not.toBeNull();
    expect(connection.querySelector('#settings-test-connection')).not.toBeNull();

    // Display & Refresh contains refreshSeconds, fontScale, and language.
    expect(display.querySelector('#settings-refresh')).not.toBeNull();
    expect(display.querySelector('#settings-font-number')).not.toBeNull();
    expect(display.querySelector('#settings-language')).not.toBeNull();

    // Count notes are meta text and never wear the key pill class.
    const metas = [...root.querySelectorAll('.group-meta')].map((node) => text(node));
    expect(metas).toEqual([
      'At most 200 entries',
      'Default 10% · at most 200 entries',
      '0 entries',
    ]);
    for (const node of root.querySelectorAll('.group-meta')) {
      expect((node as HTMLElement).classList.contains('field-key')).toBe(false);
    }

    // Live count summary updates as cardOrder / dynamic rows are populated.
    (buttonWith('Fill from current cards') as HTMLButtonElement).click();
    await tick();
    expect(text(advanced.querySelector('.settings-advanced-summary-count'))).toBe('3 custom items');
  });

  test('matched cardOrder rows hide raw order-key codes and unmatched keys fall back to decoded text', async () => {
    const unmatchedKey = 'custom%20provider|quota|alice%40example.com';
    const initial = configReport({ cardOrder: [DEEPSEEK_KEY, unmatchedKey] });
    const host = makeHost((request) => {
      if (request.path === '/config') return json(initial);
      if (request.path === '/config/raw') return json(rawReport(initial));
      return respondOk(request);
    });
    start(host);
    await drain();
    await openSettings();

    const advanced = root.querySelector('#settings-advanced') as HTMLDetailsElement;
    advanced.open = true;
    expect(text(advanced.querySelector('.settings-advanced-summary-count'))).toBe('2 custom items');

    const items = [...root.querySelectorAll<HTMLElement>('.order-item')];
    expect(items.length).toBe(2);
    expect(root.querySelectorAll('.order-key').length).toBe(0);
    expect(text(items[0]?.querySelector('.order-name') ?? null)).toBe('DeepSeek');
    expect(text(items[1]?.querySelector('.order-name') ?? null)).toBe(
      'custom provider · quota · alice@example.com',
    );
    expect(text(orderGroup().querySelector('.field-hint'))).toContain('drag cards');
  });

  test('providerIcons and lowQuotaThresholds share active provider datalist and localized placeholders', async () => {
    const { host } = liveConfigHost();
    start(host);
    await drain();
    await openSettings();

    const datalist = root.querySelector('#settings-active-providers') as HTMLDataListElement;
    expect(datalist).not.toBeNull();
    const options = [...datalist.querySelectorAll('option')].map((o) => o.value);
    expect(options).toEqual(['deepseek', 'openrouter', 'opencode-go']);

    (buttonWith('Add mapping') as HTMLButtonElement).click();
    (buttonWith('Add threshold') as HTMLButtonElement).click();
    await tick();

    const mappingProvider = root.querySelector('.mapping-row .mapping-provider input') as HTMLInputElement;
    const mappingIcon = root.querySelector('.mapping-row .mapping-icon input') as HTMLInputElement;
    const thresholdProvider = root.querySelector('.threshold-row .mapping-provider input') as HTMLInputElement;

    expect(mappingProvider.getAttribute('list')).toBe('settings-active-providers');
    expect(thresholdProvider.getAttribute('list')).toBe('settings-active-providers');
    expect(mappingProvider.placeholder).toBe('e.g. claude, openai');
    expect(mappingIcon.placeholder).toBe('e.g. anthropic, generic');
    expect(thresholdProvider.placeholder).toBe('e.g. claude, openai');

    // Language switch updates placeholders on dynamic rows too.
    setAndFire(root.querySelector('#settings-language') as HTMLSelectElement, 'zh-CN', 'change');
    (buttonWith('Save') as HTMLButtonElement).click();
    await drain();
    await openSettings();
    (buttonWith('添加映射') as HTMLButtonElement).click();
    await tick();
    const zhMappingProvider = root.querySelector('.mapping-row .mapping-provider input') as HTMLInputElement;
    const zhMappingIcon = root.querySelector('.mapping-row .mapping-icon input') as HTMLInputElement;
    expect(zhMappingProvider.placeholder).toBe('例如 claude、openai');
    expect(zhMappingIcon.placeholder).toBe('例如 anthropic、generic');
  });

  test('blank default draft rows do not block save or raw tab switch, while modified blank-provider rows still block', async () => {
    const { host } = liveConfigHost();
    start(host);
    await drain();
    await openSettings();

    // Add both a mapping row (default icon='generic') and a threshold row (default threshold=10).
    (buttonWith('Add mapping') as HTMLButtonElement).click();
    (buttonWith('Add threshold') as HTMLButtonElement).click();
    await tick();

    // Blank default draft rows do not inflate the advanced summary count.
    expect(text(root.querySelector('.settings-advanced-summary-count'))).toBe('0 custom items');

    // Switching to Config code succeeds without validation errors and writes no empty keys.
    (root.querySelector('#settings-raw-tab') as HTMLButtonElement).click();
    await tick();
    expect((root.querySelector('#settings-raw-panel') as HTMLElement).hidden).toBe(false);
    const rawText = (root.querySelector('#settings-raw-editor') as HTMLTextAreaElement).value;
    expect(rawText).not.toContain('""');

    // Switch back to Panel tab and save with blank default draft rows present.
    (root.querySelector('#settings-form-tab') as HTMLButtonElement).click();
    await tick();
    (buttonWith('Add mapping') as HTMLButtonElement).click();
    (buttonWith('Add threshold') as HTMLButtonElement).click();
    await tick();
    (buttonWith('Save') as HTMLButtonElement).click();
    await drain();
    const saveWrites = () => host.requests.filter((request) => request.path === '/config/save');
    expect(saveWrites().length).toBe(1);
    const savedBody = saveRequestBody(host) as { values?: ConfigSettingsValues };
    expect(savedBody.values?.providerIcons).toEqual({});
    expect(savedBody.values?.lowQuotaThresholds).toEqual({});

    // Reopen and modify the icon value while keeping provider empty -> must block validation.
    await openSettings();
    (buttonWith('Add mapping') as HTMLButtonElement).click();
    await tick();
    const mappingIcon = root.querySelector('.mapping-row .mapping-icon input') as HTMLInputElement;
    setAndFire(mappingIcon, 'openai');
    (buttonWith('Save') as HTMLButtonElement).click();
    await tick();
    expect(saveWrites().length).toBe(1);
    const mappingProvider = root.querySelector('.mapping-row .mapping-provider input') as HTMLInputElement;
    expect(mappingProvider.getAttribute('aria-invalid')).toBe('true');
    expect((root.querySelector('#settings-provider-icons-error') as HTMLElement).hidden).toBe(false);
  });

  test('validation error inside collapsed advanced section auto-expands details, focuses input, and clears on edit or delete', async () => {
    const { host } = liveConfigHost();
    start(host);
    await drain();
    await openSettings();

    const advanced = root.querySelector('#settings-advanced') as HTMLDetailsElement;
    expect(advanced.open).toBe(false);

    // Add a threshold row with an out-of-range value while collapsed.
    (buttonWith('Add threshold') as HTMLButtonElement).click();
    await tick();
    const providerInput = root.querySelector('.threshold-row .mapping-provider input') as HTMLInputElement;
    const thresholdInput = root.querySelector('.threshold-row .number-input') as HTMLInputElement;
    setAndFire(providerInput, 'claude');
    setAndFire(thresholdInput, '150');
    expect(advanced.open).toBe(false);

    // Trigger validation -> details auto-expands and focuses the invalid threshold input.
    (buttonWith('Save') as HTMLButtonElement).click();
    await tick();
    expect(advanced.open).toBe(true);
    expect(thresholdInput.getAttribute('aria-invalid')).toBe('true');
    expect(same(dom.document.activeElement, thresholdInput)).toBe(true);
    const thresholdError = root.querySelector('#settings-low-quota-thresholds-error') as HTMLElement;
    expect(thresholdError.hidden).toBe(false);

    // Editing the offending input immediately clears the error and aria-invalid.
    setAndFire(thresholdInput, '20');
    await tick();
    expect(thresholdError.hidden).toBe(true);
    expect(thresholdInput.getAttribute('aria-invalid')).toBeNull();

    // Trigger another error and delete the row -> error clears immediately.
    setAndFire(thresholdInput, '250');
    (buttonWith('Save') as HTMLButtonElement).click();
    await tick();
    expect(thresholdError.hidden).toBe(false);
    expect(thresholdInput.getAttribute('aria-invalid')).toBe('true');
    (root.querySelector('.threshold-row .delete-row') as HTMLButtonElement).click();
    await tick();
    expect(thresholdError.hidden).toBe(true);

    // Base fields also clear errors immediately on input / clear click.
    const baseUrlInput = root.querySelector('#settings-base-url') as HTMLInputElement;
    const apiKeyEnvInput = root.querySelector('#settings-api-key-env') as HTMLInputElement;
    setAndFire(baseUrlInput, 'not-a-url');
    setAndFire(apiKeyEnvInput, '123INVALID');
    (buttonWith('Save') as HTMLButtonElement).click();
    await tick();
    expect(baseUrlInput.getAttribute('aria-invalid')).toBe('true');
    expect((root.querySelector('#settings-base-url-error') as HTMLElement).hidden).toBe(false);
    expect(apiKeyEnvInput.getAttribute('aria-invalid')).toBe('true');
    expect((root.querySelector('#settings-api-key-env-error') as HTMLElement).hidden).toBe(false);

    setAndFire(baseUrlInput, 'http://127.0.0.1:3425');
    await tick();
    expect(baseUrlInput.getAttribute('aria-invalid')).toBeNull();
    expect((root.querySelector('#settings-base-url-error') as HTMLElement).hidden).toBe(true);

    const apiKeyEnvClear = apiKeyEnvInput.parentElement?.querySelector('button') as HTMLButtonElement;
    apiKeyEnvClear.click();
    await tick();
    expect(apiKeyEnvInput.getAttribute('aria-invalid')).toBeNull();
    expect((root.querySelector('#settings-api-key-env-error') as HTMLElement).hidden).toBe(true);
  });

  test('order rows use icon-only buttons with accessible names that still work', async () => {
    const { host } = liveConfigHost();
    start(host);
    await drain();
    await openSettings();

    (buttonWith('Fill from current cards') as HTMLButtonElement).click();
    await tick();
    const row = root.querySelector('.order-item') as HTMLElement;
    expect(row).toBeDefined();

    const kinds: Array<'up' | 'down' | 'remove'> = ['up', 'down', 'remove'];
    const buttons = kinds.map(
      (kind) =>
        row.querySelector(`.order-icon-btn[data-order-action="${kind}"]`) as HTMLButtonElement,
    );
    for (const button of buttons) {
      expect(button).toBeDefined();
      // An icon instead of text; the accessible name comes from aria-label/title.
      expect(button.querySelector('svg')).not.toBeNull();
      expect(button.textContent.trim()).toBe('');
      expect(button.title).toBeTruthy();
      expect(button.getAttribute('aria-label')).toBe(button.title);
    }
    expect(buttons[0]?.getAttribute('aria-label')).toBe('Move DeepSeek up');
    expect(buttons[1]?.getAttribute('aria-label')).toBe('Move DeepSeek down');
    expect(buttons[2]?.getAttribute('aria-label')).toBe('Remove DeepSeek');
    // The first row cannot move up.
    expect(buttons[0]?.disabled).toBe(true);
    expect(buttons[1]?.disabled).toBe(false);
    expect(buttons[2]?.disabled).toBe(false);

    // The icons still drive the actions cleanly.
    buttons[1]?.click();
    await tick();
    expect(orderKeys()).toEqual([OPENROUTER_KEY, DEEPSEEK_KEY, OPENCODE_KEY]);
    orderAction('remove', 0).click();
    await tick();
    expect(orderKeys()).toEqual([DEEPSEEK_KEY, OPENCODE_KEY]);
    expect(orderLive()).toBe('OpenRouter removed.');
  });
});

/* -------------------------------------------------------------------------- */
/* Settings tabs and the raw editor                                           */
/* -------------------------------------------------------------------------- */

describe('settings tabs and raw editor', () => {
  test('Form to Raw keeps comments and unknown keys; Raw to Form parses valid JSONC', async () => {
    const host = makeHost();
    start(host);
    await drain();
    await openSettings();

    // An unsaved form edit reaches the raw text with comments intact.
    setAndFire(formInput('#settings-base-url'), 'https://other.test');
    (buttonWith('Config code') as HTMLButtonElement).click();
    await drain();

    const editor = root.querySelector('.raw-editor') as HTMLTextAreaElement;
    expect((root.querySelector('#settings-raw-panel') as HTMLElement).hidden).toBe(false);
    expect((root.querySelector('#settings-form-panel') as HTMLElement).hidden).toBe(true);
    expect((buttonWith('Config code') as HTMLButtonElement).getAttribute('aria-selected')).toBe(
      'true',
    );
    expect(editor.value).toContain('// fake host config used by the panel tests');
    expect(editor.value).toContain('"unknownKeep"');
    expect(editor.value).toContain('"baseUrl": "https://other.test"');
    expect(editor.value).toContain('"apiKey": "sk-test-sample"');

    // A raw edit flows back into the form fields.
    setAndFire(editor, editor.value.replace('"fontScale": 100', '"fontScale": 125'));
    (buttonWith('Panel') as HTMLButtonElement).click();
    await drain();
    expect(formInput('#settings-font-number').value).toBe('125');
    // The raw validation card is the only result surface; a valid switch hides it.
    const validation = root.querySelector('.raw-validation-card') as HTMLElement;
    expect(validation.hidden).toBe(true);
    expect(validation.hasAttribute('data-tone')).toBe(false);
  });

  test('invalid JSONC keeps the Raw tab active with the reason shown', async () => {
    const host = makeHost();
    start(host);
    await drain();
    await openSettings();
    (buttonWith('Config code') as HTMLButtonElement).click();
    await drain();
    const editor = root.querySelector('.raw-editor') as HTMLTextAreaElement;

    const cases: Array<[string, string]> = [
      ['{"baseUrl": "https://magpie.test",}', 'JSONC syntax error at line 1'], // trailing comma
      ['{"baseUrl": }', 'JSONC syntax error at line 1'], // syntax error
      ['{"baseUrl": "https://a.test", "baseUrl": "https://b.test"}', 'Duplicate top-level keys found: baseUrl.'],
      ['{"fontScale": 30}', 'Font size must be an integer from 50 to 200.'],
    ];
    for (const [bad, expected] of cases) {
      setAndFire(editor, bad);
      (buttonWith('Panel') as HTMLButtonElement).click();
      await drain();
      // The validation card at the bottom of the raw view carries the reason.
      const card = root.querySelector('.raw-validation-card') as HTMLElement;
      expect(card.hidden).toBe(false);
      expect(card.dataset.tone).toBe('error');
      expect(text(card.querySelector('.raw-validation-title'))).toBe('Validation failed');
      expect(text(card.querySelector('.raw-validation-body'))).toContain(expected);
      // The Raw tab stays active and the form is untouched.
      expect((root.querySelector('#settings-form-panel') as HTMLElement).hidden).toBe(true);
      expect((root.querySelector('#settings-raw-panel') as HTMLElement).hidden).toBe(false);
      expect((buttonWith('Config code') as HTMLButtonElement).getAttribute('aria-selected')).toBe(
        'true',
      );
      expect(actionStatusText()).toBe('Fix the JSONC validation errors before switching to Panel.');
      expect(same(dom.document.activeElement, editor)).toBe(true);
    }

    // Fixing the text unblocks the switch.
    setAndFire(editor, rawTextFor(configReport()));
    (buttonWith('Panel') as HTMLButtonElement).click();
    await drain();
    const validation = root.querySelector('.raw-validation-card') as HTMLElement;
    expect(validation.hidden).toBe(true);
    expect(formInput('#settings-base-url').value).toBe('https://magpie.test');
  });

  test('unedited invalid disk config switches freely from Config code back to Panel, while edited invalid JSONC blocks', async () => {
    const brokenRaw = '{"baseUrl": }';
    const invalidCfg: ConfigReport = {
      ...configReport(),
      validity: 'invalid',
      issue: { kind: 'invalid-json', message: 'The config file is not valid JSONC.' },
    };
    const host = makeHost((request) => {
      if (request.path === '/config') return json(invalidCfg);
      if (request.path === '/config/raw') {
        return json({
          ...rawReport(invalidCfg),
          rawText: brokenRaw,
          revision: revisionOf(brokenRaw),
        });
      }
      return respondOk(request);
    });
    start(host);
    await drain();
    await openSettings();

    // Switch Panel -> Config code without editing, then back to Panel without error.
    (buttonWith('Config code') as HTMLButtonElement).click();
    await drain();
    expect((root.querySelector('#settings-raw-panel') as HTMLElement).hidden).toBe(false);
    expect((buttonWith('Config code') as HTMLButtonElement).getAttribute('aria-selected')).toBe('true');

    (buttonWith('Panel') as HTMLButtonElement).click();
    await drain();
    expect((root.querySelector('#settings-form-panel') as HTMLElement).hidden).toBe(false);
    expect((buttonWith('Panel') as HTMLButtonElement).getAttribute('aria-selected')).toBe('true');
    expect((root.querySelector('.raw-validation-card') as HTMLElement).hidden).toBe(true);
    expect(actionStatusText()).toBe('');

    // Now switch to Config code, edit into invalid JSONC, and verify switching back is blocked with tab-switch copy.
    (buttonWith('Config code') as HTMLButtonElement).click();
    await drain();
    const editor = root.querySelector('.raw-editor') as HTMLTextAreaElement;
    setAndFire(editor, '{"baseUrl": ,}');
    (buttonWith('Panel') as HTMLButtonElement).click();
    await drain();
    expect((root.querySelector('#settings-raw-panel') as HTMLElement).hidden).toBe(false);
    expect((buttonWith('Config code') as HTMLButtonElement).getAttribute('aria-selected')).toBe('true');
    expect((root.querySelector('.raw-validation-card') as HTMLElement).hidden).toBe(false);
    expect(actionStatusText()).toBe('Fix the JSONC validation errors before switching to Panel.');
  });

  test('the footer offers only Cancel and Save; Export and Import are gone', async () => {
    const host = makeHost();
    start(host);
    await drain();
    await openSettings();

    const actionLabels = (): string[] =>
      [...root.querySelectorAll('.settings-actions button')].map((button) => button.textContent);
    expect(actionLabels()).toEqual(['Cancel', 'Save']);
    expect(
      actionLabels().some((label) => label === 'Export' || label === 'Import'),
    ).toBe(false);

    // Export and import became copy/paste guidance in the Config code view,
    // and the footer stays Cancel/Save on that tab too.
    (buttonWith('Config code') as HTMLButtonElement).click();
    await drain();
    expect(text(root.querySelector('.raw-guidance'))).toBe(
      'Copy or paste JSONC below to export or import settings.',
    );
    expect(actionLabels()).toEqual(['Cancel', 'Save']);
  });

  test('pasting into the Config code editor and saving posts the raw draft verbatim', async () => {
    const host = makeHost();
    start(host);
    await drain();
    await openSettings();

    (buttonWith('Config code') as HTMLButtonElement).click();
    await drain();
    const editor = root.querySelector('.raw-editor') as HTMLTextAreaElement;

    // The pasted document replaces the text and is saved verbatim.
    const pasted = [
      '{',
      '  // pasted by the test',
      '  "baseUrl": "https://pasted.test",',
      '  "apiKey": null,',
      '  "refreshSeconds": 45,',
      '  "fontScale": 125,',
      '  "language": "zh-CN",',
      '  "providerIcons": {},',
      '  "cardOrder": []',
      '}',
    ].join('\n');
    setAndFire(editor, pasted);
    (buttonWith('Save') as HTMLButtonElement).click();
    await drain();

    const body = saveRequestBody(host) as { mode: string; text: string; expectedRevision: string };
    expect(body.mode).toBe('raw');
    expect(body.text).toBe(pasted);
    expect(body.expectedRevision).toBe(revisionOf(rawTextFor(configReport())));
    expect(settingsLayer().hidden).toBe(true);
  });

  test('the Config code tab labels the view and offers the localized GitHub help link', async () => {
    const host = makeHost();
    start(host);
    await drain();
    await openSettings();

    const tab = buttonWith('Config code') as HTMLButtonElement;
    expect(tab.getAttribute('aria-selected')).toBe('false');
    tab.click();
    await drain();

    // The guidance tells the user to export and import by copy/paste.
    expect(text(root.querySelector('.raw-guidance'))).toBe(
      'Copy or paste JSONC below to export or import settings.',
    );

    // The help link is an icon plus a word, pointing at the English GitHub docs.
    const help = root.querySelector('.raw-help-link') as HTMLAnchorElement;
    expect(help.target).toBe('_blank');
    expect(help.getAttribute('rel')).toContain('noopener');
    expect(help.querySelector('svg')).not.toBeNull();
    expect(text(help)).toBe('Help');
    expect(help.getAttribute('href')).toBe(
      'https://github.com/lilixxs/openchamber-magpie-usage#configuration',
    );

    help.dispatchEvent(
      new dom.MouseEvent('click', { bubbles: true, cancelable: true }) as unknown as Event,
    );
    await tick();
    // The sandbox never navigates itself; the host bridge opens the URL.
    expect(host.state.openedUrls).toEqual([
      'https://github.com/lilixxs/openchamber-magpie-usage#configuration',
    ]);
  });

  test('the Config code view follows a zh-CN host locale, including the help URL', async () => {
    const host = makeHost();
    start(host, { locale: 'zh-CN' });
    await drain();
    await openSettings();

    (buttonWith('配置代码') as HTMLButtonElement).click();
    await drain();

    expect(text(root.querySelector('.raw-guidance'))).toBe('复制或粘贴下方 JSONC 可导出或导入配置。');
    const help = root.querySelector('.raw-help-link') as HTMLAnchorElement;
    expect(text(help)).toBe('帮助');
    expect(help.getAttribute('href')).toBe(
      'https://github.com/lilixxs/openchamber-magpie-usage/blob/main/README.zh-CN.md#%E9%85%8D%E7%BD%AE',
    );
    help.dispatchEvent(
      new dom.MouseEvent('click', { bubbles: true, cancelable: true }) as unknown as Event,
    );
    await tick();
    expect(host.state.openedUrls).toEqual([
      'https://github.com/lilixxs/openchamber-magpie-usage/blob/main/README.zh-CN.md#%E9%85%8D%E7%BD%AE',
    ]);
  });

  test('the Validate button reports success for a valid draft', async () => {
    const host = makeHost();
    start(host);
    await drain();
    await openSettings();
    (buttonWith('Config code') as HTMLButtonElement).click();
    await drain();

    const editor = root.querySelector('.raw-editor') as HTMLTextAreaElement;
    (root.querySelector('.raw-validate-btn') as HTMLButtonElement).click();
    await tick();

    const card = root.querySelector('.raw-validation-card') as HTMLElement;
    expect(card.hidden).toBe(false);
    expect(card.dataset.tone).toBe('success');
    expect(text(card.querySelector('.raw-validation-title'))).toBe('Validation passed');
    const body = card.querySelector('.raw-validation-body') as HTMLElement;
    expect(body.hidden).toBe(false);
    expect(text(body)).toBe('JSONC syntax and all settings are valid.');
    expect(editor.hasAttribute('aria-invalid')).toBe(false);
  });

  test('the Validate button reports the complete validator message for a broken draft', async () => {
    const host = makeHost();
    start(host);
    await drain();
    await openSettings();
    (buttonWith('Config code') as HTMLButtonElement).click();
    await drain();
    const editor = root.querySelector('.raw-editor') as HTMLTextAreaElement;

    // `exact` cases assert the full message; the syntax case asserts the
    // wording, because parser details may name the offending position.
    const cases: Array<[string, string, boolean]> = [
      ['{"baseUrl": "https://magpie.test",}', 'JSONC syntax error at line 1', false], // trailing comma
      ['{"baseUrl": "http://example.test"}', 'A remote Gateway URL must use https.', true], // bad endpoint
      [
        '{"baseUrl": "https://a.test", "baseUrl": "https://b.test"}',
        'Duplicate top-level keys found: baseUrl.',
        true, // duplicate key
      ],
    ];
    for (const [bad, expected, exact] of cases) {
      setAndFire(editor, bad);
      (root.querySelector('.raw-validate-btn') as HTMLButtonElement).click();
      await tick();

      const card = root.querySelector('.raw-validation-card') as HTMLElement;
      expect(card.hidden).toBe(false);
      expect(card.dataset.tone).toBe('error');
      expect(text(card.querySelector('.raw-validation-title'))).toBe('Validation failed');
      const body = card.querySelector('.raw-validation-body') as HTMLElement;
      expect(body.hidden).toBe(false);
      if (exact) expect(text(body)).toBe(expected);
      else expect(text(body)).toContain(expected);
      expect(editor.getAttribute('aria-invalid')).toBe('true');
    }
  });

  test('editing the draft hides the stale validation card', async () => {
    const host = makeHost();
    start(host);
    await drain();
    await openSettings();
    (buttonWith('Config code') as HTMLButtonElement).click();
    await drain();
    const editor = root.querySelector('.raw-editor') as HTMLTextAreaElement;

    setAndFire(editor, '{"baseUrl": "https://magpie.test",}');
    (root.querySelector('.raw-validate-btn') as HTMLButtonElement).click();
    await tick();
    expect((root.querySelector('.raw-validation-card') as HTMLElement).hidden).toBe(false);

    setAndFire(editor, rawTextFor(configReport()));
    await tick();
    const card = root.querySelector('.raw-validation-card') as HTMLElement;
    expect(card.hidden).toBe(true);
    expect(card.hasAttribute('data-tone')).toBe(false);
    expect(text(card.querySelector('.raw-validation-title'))).toBe('');
    expect((card.querySelector('.raw-validation-body') as HTMLElement).hidden).toBe(true);
    expect(editor.hasAttribute('aria-invalid')).toBe(false);
  });

  test('Tab and Shift+Tab reach the help link, validate button, editor, Cancel and Save in the Config code tab', async () => {
    const host = makeHost();
    start(host);
    await drain();
    await openSettings();
    (buttonWith('Config code') as HTMLButtonElement).click();
    await drain();

    const closeBtn = root.querySelector('.settings-close') as HTMLButtonElement;
    const pathBtn = root.querySelector('.settings-path') as HTMLButtonElement;
    const rawTabBtn = buttonWith('Config code') as HTMLButtonElement;
    const rawPanel = root.querySelector('#settings-raw-panel') as HTMLElement;
    const helpLink = root.querySelector('.raw-help-link') as HTMLAnchorElement;
    const validateBtn = root.querySelector('.raw-validate-btn') as HTMLButtonElement;
    const editor = root.querySelector('#settings-raw-editor') as HTMLTextAreaElement;
    const cancelBtn = root.querySelector('.settings-action-cancel') as HTMLButtonElement;
    const saveBtn = buttonWith('Save') as HTMLButtonElement;

    const tabOrder: HTMLElement[] = [
      closeBtn,
      pathBtn,
      rawTabBtn,
      rawPanel,
      helpLink,
      validateBtn,
      editor,
      cancelBtn,
      saveBtn,
    ];
    for (const node of tabOrder) expect(node).toBeTruthy();

    const stepTab = (shiftKey: boolean): KeyboardEvent => {
      const current = dom.document.activeElement as unknown as HTMLElement;
      const event = new dom.KeyboardEvent('keydown', {
        key: 'Tab',
        shiftKey,
        bubbles: true,
        cancelable: true,
      });
      current.dispatchEvent(event as unknown as Event);
      if (!event.defaultPrevented) {
        const index = tabOrder.findIndex((node) => same(node, current));
        expect(index).toBeGreaterThanOrEqual(0);
        const next = tabOrder[index + (shiftKey ? -1 : 1)];
        expect(next).toBeDefined();
        next?.focus();
      }
      return event as unknown as KeyboardEvent;
    };

    // Forward Tab traverses every Config code control and only wraps after Save.
    closeBtn.focus();
    const forwardVisited: HTMLElement[] = [closeBtn];
    for (let step = 0; step < tabOrder.length; step += 1) {
      const event = stepTab(false);
      const isLast = step === tabOrder.length - 1;
      expect(event.defaultPrevented).toBe(isLast);
      forwardVisited.push(dom.document.activeElement as unknown as HTMLElement);
    }
    expect(forwardVisited.map((node) => tabOrder.findIndex((item) => same(item, node)))).toEqual([
      0, 1, 2, 3, 4, 5, 6, 7, 8, 0,
    ]);
    expect(same(dom.document.activeElement, closeBtn)).toBe(true);

    // Backward Shift+Tab wraps from Close to Save and traverses every control in reverse.
    const backwardVisited: HTMLElement[] = [closeBtn];
    for (let step = 0; step < tabOrder.length; step += 1) {
      const event = stepTab(true);
      const isFirst = step === 0;
      expect(event.defaultPrevented).toBe(isFirst);
      backwardVisited.push(dom.document.activeElement as unknown as HTMLElement);
    }
    expect(backwardVisited.map((node) => tabOrder.findIndex((item) => same(item, node)))).toEqual([
      0, 8, 7, 6, 5, 4, 3, 2, 1, 0,
    ]);
    expect(same(dom.document.activeElement, closeBtn)).toBe(true);

    // Anchors with tabindex="-1" remain outside the focus trap.
    helpLink.tabIndex = -1;
    helpLink.focus();
    const excludedEvent = new dom.KeyboardEvent('keydown', {
      key: 'Tab',
      bubbles: true,
      cancelable: true,
    });
    helpLink.dispatchEvent(excludedEvent as unknown as Event);
    expect(excludedEvent.defaultPrevented).toBe(true);
    expect(same(dom.document.activeElement, closeBtn)).toBe(true);
    helpLink.removeAttribute('tabindex');

    // Switching back to the Form tab hides rawPanel so .raw-help-link is excluded again.
    (root.querySelector('#settings-form-tab') as HTMLButtonElement).click();
    await drain();
    expect(rawPanel.hidden).toBe(true);
    helpLink.focus();
    const hiddenEvent = new dom.KeyboardEvent('keydown', {
      key: 'Tab',
      bubbles: true,
      cancelable: true,
    });
    helpLink.dispatchEvent(hiddenEvent as unknown as Event);
    expect(hiddenEvent.defaultPrevented).toBe(true);
    expect(same(dom.document.activeElement, closeBtn)).toBe(true);
  });
});

/* -------------------------------------------------------------------------- */
/* Settings modal dismissal                                                   */
/* -------------------------------------------------------------------------- */

describe('settings modal dismissal', () => {
  test('clean state closes immediately on Close, Cancel, and Escape without discard confirmation', async () => {
    const host = makeHost();
    start(host);
    await drain();

    // Close button (×)
    await openSettings();
    (root.querySelector('.settings-close') as HTMLButtonElement).click();
    await drain();
    expect(settingsLayer().hidden).toBe(true);

    // Cancel button
    await openSettings();
    (buttonWith('Cancel') as HTMLButtonElement).click();
    await drain();
    expect(settingsLayer().hidden).toBe(true);

    // Escape key
    await openSettings();
    settingsLayer().dispatchEvent(
      new dom.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }) as unknown as Event,
    );
    await drain();
    expect(settingsLayer().hidden).toBe(true);
  });

  test('Cancel and Close require inline confirmation when dirty, preserve draft on Keep editing, and clear on Discard changes', async () => {
    const host = makeHost();
    start(host);
    await drain();

    settingsTrigger().focus();
    await openSettings();
    setAndFire(formInput('#settings-base-url'), 'https://other.test');
    const key = formInput('#settings-api-key');
    key.value = 'sk-new-draft';
    key.dispatchEvent(new dom.Event('input', { bubbles: true, cancelable: true }) as unknown as Event);
    expect(dirtyLabel().hidden).toBe(false);

    // Clicking Cancel while dirty keeps modal open and shows inline confirmation.
    (buttonWith('Cancel') as HTMLButtonElement).click();
    await drain();
    expect(settingsLayer().hidden).toBe(false);
    expect(settingsNoticesText()).toContain('You have unsaved changes. Discard them and close settings?');
    const keepEditing = noticeButtons().find((button) => button.textContent === 'Keep editing') as HTMLButtonElement;
    expect(keepEditing).toBeDefined();
    expect(same(dom.document.activeElement, keepEditing)).toBe(true);

    // Keep editing dismisses the confirmation bar and preserves all edits.
    keepEditing.click();
    await drain();
    expect(settingsLayer().hidden).toBe(false);
    expect(settingsNoticesText()).not.toContain('Discard them and close settings?');
    expect(formInput('#settings-base-url').value).toBe('https://other.test');
    expect(key.value).toBe('sk-new-draft');

    // Clicking Close (×) while dirty also shows the inline confirmation.
    (root.querySelector('.settings-close') as HTMLButtonElement).click();
    await drain();
    expect(settingsLayer().hidden).toBe(false);
    const discard = noticeButtons().find((button) => button.textContent === 'Discard changes') as HTMLButtonElement;
    expect(discard).toBeDefined();

    // Confirming Discard changes closes, clears plaintext key, and restores focus.
    discard.click();
    await drain();
    expect(settingsLayer().hidden).toBe(true);
    expect(key.value).toBe('');
    expect(same(dom.document.activeElement, settingsTrigger())).toBe(true);

    // Reopening shows the file's values again, not the discarded draft.
    await openSettings();
    expect(formInput('#settings-base-url').value).toBe('https://magpie.test');
    expect(key.value).toBe(SAMPLE_KEY);
    expect(dirtyLabel().hidden).toBe(true);
  });

  test('Escape prompts inline confirmation when dirty; Escape while saving is ignored; the backdrop never closes', async () => {
    let release!: () => void;
    const saveGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const host = makeHost((request) => {
      if (request.path === '/config/save') return saveGate.then(() => json({ ok: true, recovery: null }));
      return respondOk(request);
    });
    start(host);
    await drain();
    await openSettings();

    // Clicking the backdrop swallows the click; only the buttons close.
    settingsLayer().click();
    await tick();
    expect(settingsLayer().hidden).toBe(false);

    // Escape while saving is ignored.
    setAndFire(formInput('#settings-refresh'), '90');
    (buttonWith('Save') as HTMLButtonElement).click();
    await tick();
    const busySave = buttonWith('Saving…') as HTMLButtonElement;
    expect(busySave).toBeDefined();
    expect(busySave.disabled).toBe(true);
    settingsLayer().dispatchEvent(
      new dom.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }) as unknown as Event,
    );
    await tick();
    expect(settingsLayer().hidden).toBe(false);
    expect(actionStatusText()).toBe('Saving…');

    release();
    await drain();
    expect(settingsLayer().hidden).toBe(true);

    // Escape after reopening with unsaved edits prompts inline confirmation before closing.
    settingsTrigger().focus();
    await openSettings();
    setAndFire(formInput('#settings-base-url'), 'https://other.test');
    settingsLayer().dispatchEvent(
      new dom.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }) as unknown as Event,
    );
    await drain();
    expect(settingsLayer().hidden).toBe(false);
    expect(settingsNoticesText()).toContain('You have unsaved changes. Discard them and close settings?');
    const discard = noticeButtons().find((button) => button.textContent === 'Discard changes') as HTMLButtonElement;
    expect(discard).toBeDefined();
    discard.click();
    await drain();
    expect(settingsLayer().hidden).toBe(true);
    await openSettings();
    expect(formInput('#settings-base-url').value).toBe('https://magpie.test');
  });

  test('closing and reopening settings resets settingsCopyStatus to hidden and empty', async () => {
    const host = makeHost();
    start(host);
    await drain();
    await openSettings();

    const pathButton = root.querySelector('.settings-path') as HTMLButtonElement;
    const copyStatus = root.querySelector('.settings-copy-status') as HTMLElement;
    pathButton.click();
    await tick();
    expect(copyStatus.hidden).toBe(false);
    expect(text(copyStatus)).toBe('Path copied.');

    (buttonWith('Cancel') as HTMLButtonElement).click();
    await drain();
    expect(settingsLayer().hidden).toBe(true);
    expect(copyStatus.hidden).toBe(true);
    expect(text(copyStatus)).toBe('');

    await openSettings();
    expect(copyStatus.hidden).toBe(true);
    expect(text(copyStatus)).toBe('');
  });
});

/* -------------------------------------------------------------------------- */
/* Settings save                                                              */
/* -------------------------------------------------------------------------- */

describe('settings save', () => {
  test('a form save posts expectedRevision, closes, applies font, language and order and toasts', async () => {
    const { host } = liveConfigHost();
    start(host);
    await drain();
    await openSettings();

    setAndFire(formInput('#settings-base-url'), 'https://other.test');
    setAndFire(formInput('#settings-refresh'), '90');
    setAndFire(formInput('#settings-font-number'), '150');
    setAndFire(formInput('#settings-language') as unknown as HTMLSelectElement, 'zh-CN', 'change');
    (buttonWith('Add mapping') as HTMLButtonElement).click();
    await tick();
    const row = root.querySelector('.mapping-row') as HTMLElement;
    setAndFire(row.querySelector('.mapping-provider input') as HTMLInputElement, 'deepseek');
    setAndFire(row.querySelector('.mapping-icon input') as HTMLInputElement, 'kimi');
    (buttonWith('Fill from current cards') as HTMLButtonElement).click();
    await tick();

    (buttonWith('Save') as HTMLButtonElement).click();
    await drain();

    const body = saveRequestBody(host) as {
      mode: string;
      values: ConfigSettingsValues;
      expectedRevision: string;
    };
    expect(body.mode).toBe('form');
    expect(body.expectedRevision).toBe(revisionOf(rawTextFor(configReport())));
    expect(body.values.baseUrl).toBe('https://other.test');
    expect(body.values.refreshSeconds).toBe(90);
    expect(body.values.fontScale).toBe(150);
    expect(body.values.language).toBe('zh-CN');
    expect(body.values.apiKey).toBe(SAMPLE_KEY);
    expect(body.values.providerIcons).toEqual({ deepseek: 'kimi' });
    expect(body.values.cardOrder).toEqual([DEEPSEEK_KEY, OPENROUTER_KEY, OPENCODE_KEY]);

    // The modal closed and the panel applied everything at once.
    expect(settingsLayer().hidden).toBe(true);
    expect(dom.document.documentElement.style.fontSize).toBe('131.25%');
    expect(dom.document.documentElement.lang).toBe('zh-CN');
    expect(periodButton('today').textContent).toBe('今天');
    expect(settingsTrigger().getAttribute('aria-label')).toBe('设置，配置有效');
    const toast = root.querySelector('.panel-toast') as HTMLElement;
    expect(toast.hidden).toBe(false);
    expect(text(toast)).toBe('设置已保存 · 字号 150% · 每 90 秒刷新');

    // The saved report reloaded config, usage and a fresh quota read in one snapshot request.
    const paths = host.requests.slice(-1).map((request) => [request.path, request.query]);
    expect(paths).toEqual([['/v1/magpie/snapshot', { period: 'today', refresh: '1' }]]);
  });

  test('a save for a file that is not on disk sends expectedRevision null', async () => {
    const host = makeHost(withConfig(missingReport()));
    start(host);
    await drain();
    await openSettings();

    // The form starts from the service's template defaults.
    expect(formInput('#settings-base-url').value).toBe('http://127.0.0.1:3425');
    expect(formInput('#settings-api-key').value).toBe('');
    expect(text(root.querySelector('.configured-indicator'))).toBe('not configured');
    expect(modalStatus()).toBe('Not created');

    (buttonWith('Save') as HTMLButtonElement).click();
    await drain();

    const body = saveRequestBody(host) as { mode?: string; expectedRevision?: string | null };
    expect(body.mode).toBe('form');
    // `null` names "the file must still be missing": a file created behind the
    // panel's back comes back as a 409 instead of an overwrite.
    expect(body.expectedRevision).toBeNull();
    expect(settingsLayer().hidden).toBe(true);
  });

  test('a 409 conflict keeps the modal open with the draft and offers a reload', async () => {
    let saveCount = 0;
    const host = makeHost((request) => {
      if (request.path === '/config/save') {
        saveCount += 1;
        if (saveCount === 1) {
          return json(
            { error: { kind: 'config-conflict', message: 'The config file changed on disk; retry.' } },
            409,
          );
        }
        return json({ ok: true, recovery: null });
      }
      return respondOk(request);
    });
    start(host);
    await drain();
    await openSettings();

    const key = formInput('#settings-api-key');
    key.value = 'sk-new-draft';
    key.dispatchEvent(new dom.Event('input', { bubbles: true, cancelable: true }) as unknown as Event);
    setAndFire(formInput('#settings-refresh'), '90');

    (buttonWith('Save') as HTMLButtonElement).click();
    await drain();

    // Still open, draft intact, with honest conflict copy and a two-step reload action.
    expect(settingsLayer().hidden).toBe(false);
    expect(key.value).toBe('sk-new-draft');
    expect(dirtyLabel().hidden).toBe(false);
    expect(actionStatusText()).toBe('The config file changed on disk. Nothing was overwritten; retry.');
    expect(settingsNoticesText()).toContain('Reloading the latest file will overwrite your unsaved changes.');
    const reload = noticeButtons().find(
      (button) => button.textContent === 'Reload latest file',
    ) as HTMLButtonElement;
    expect(reload).toBeDefined();

    // First click opens inline confirmation without reloading yet.
    const rawCountBefore = host.requests.filter((request) => request.path === '/config/raw').length;
    reload.click();
    await drain();
    expect(host.requests.filter((request) => request.path === '/config/raw').length).toBe(rawCountBefore);
    expect(settingsNoticesText()).toContain(
      'Reload the latest file from disk and overwrite your unsaved changes?',
    );
    expect(key.value).toBe('sk-new-draft');

    // Cancelling confirmation preserves the draft and conflict notice.
    const keepDraft = noticeButtons().find((button) => button.textContent === 'Keep draft') as HTMLButtonElement;
    expect(keepDraft).toBeDefined();
    keepDraft.click();
    await drain();
    expect(key.value).toBe('sk-new-draft');
    expect(formInput('#settings-refresh').value).toBe('90');
    expect(settingsNoticesText()).toContain('Reloading the latest file will overwrite your unsaved changes.');

    // Confirming reload repopulates from the file and clears the conflict.
    const reloadAgain = noticeButtons().find(
      (button) => button.textContent === 'Reload latest file',
    ) as HTMLButtonElement;
    reloadAgain.click();
    await drain();
    const confirmReload = noticeButtons().find(
      (button) => button.textContent === 'Overwrite and reload',
    ) as HTMLButtonElement;
    expect(confirmReload).toBeDefined();
    confirmReload.click();
    await drain();
    expect(settingsNoticesText()).not.toContain('overwrite your unsaved changes');
    expect(formInput('#settings-refresh').value).toBe('60');
    expect(key.value).toBe(SAMPLE_KEY);
    expect(dirtyLabel().hidden).toBe(true);

    // A second save goes through and closes.
    setAndFire(formInput('#settings-refresh'), '90');
    (buttonWith('Save') as HTMLButtonElement).click();
    await drain();
    expect(settingsLayer().hidden).toBe(true);
    expect(saveCount).toBe(2);
  });
});

/* -------------------------------------------------------------------------- */
/* Settings review regressions                                                */
/* -------------------------------------------------------------------------- */

describe('settings review regressions', () => {
  test('Raw -> Panel -> Save without form edits posts the raw draft byte for byte', async () => {
    const host = makeHost();
    start(host);
    await drain();
    await openSettings();

    const pasted = [
      '\uFEFF{',
      '  // pasted by the test',
      '  "baseUrl": "https://pasted.test",',
      '  "apiKey": null,',
      '  "extraKeep": true,',
      '  "refreshSeconds": 60,',
      '  "fontScale": 100,',
      '  "language": "auto",',
      '  "providerIcons": {},',
      '  "cardOrder": []',
      '}',
      '',
    ].join('\n');
    (buttonWith('Config code') as HTMLButtonElement).click();
    await drain();
    const editor = root.querySelector('.raw-editor') as HTMLTextAreaElement;
    setAndFire(editor, pasted);

    // Switch to Panel without touching a field, then save: the raw draft is
    // the newer edit and must be sent verbatim.
    (buttonWith('Panel') as HTMLButtonElement).click();
    await drain();
    expect(formInput('#settings-base-url').value).toBe('https://pasted.test');

    (buttonWith('Save') as HTMLButtonElement).click();
    await drain();

    const body = saveRequestBody(host) as { mode: string; text: string; expectedRevision: string };
    expect(body.mode).toBe('raw');
    expect(body.text).toBe(pasted);
    expect(body.text.startsWith('\uFEFF')).toBe(true);
    expect(body.text).toContain('// pasted by the test');
    expect(body.text).toContain('"extraKeep": true');
    expect(body.expectedRevision).toBe(revisionOf(rawTextFor(configReport())));
    expect(settingsLayer().hidden).toBe(true);
  });

  test('Raw -> Panel -> Raw without form edits keeps the editor byte for byte', async () => {
    const host = makeHost();
    start(host);
    await drain();
    await openSettings();

    const pasted = [
      '{',
      '  // round trip draft',
      '  "baseUrl": "https://pasted.test",',
      '  "apiKey": null,',
      '  "extraKeep": true,',
      '  "refreshSeconds": 60,',
      '  "fontScale": 100,',
      '  "language": "auto",',
      '  "providerIcons": {},',
      '  "cardOrder": []',
      '}',
      '',
    ].join('\n');
    (buttonWith('Config code') as HTMLButtonElement).click();
    await drain();
    const editor = root.querySelector('.raw-editor') as HTMLTextAreaElement;
    setAndFire(editor, pasted);

    (buttonWith('Panel') as HTMLButtonElement).click();
    await drain();
    (buttonWith('Config code') as HTMLButtonElement).click();
    await drain();

    expect(editor.value).toBe(pasted);
    expect(dirtyLabel().hidden).toBe(false);
  });

  test('Raw -> Panel -> one field edit -> Save merges the field into the raw text', async () => {
    const host = makeHost();
    start(host);
    await drain();
    await openSettings();

    const pasted = [
      '{',
      '  // keep this comment',
      '  "baseUrl": "https://pasted.test",',
      '  "apiKey": null,',
      '  "extraKeep": true,',
      '  "refreshSeconds": 60,',
      '  "fontScale": 100,',
      '  "language": "auto",',
      '  "providerIcons": {},',
      '  "cardOrder": []',
      '}',
      '',
    ].join('\n');
    (buttonWith('Config code') as HTMLButtonElement).click();
    await drain();
    const editor = root.querySelector('.raw-editor') as HTMLTextAreaElement;
    setAndFire(editor, pasted);
    (buttonWith('Panel') as HTMLButtonElement).click();
    await drain();

    setAndFire(formInput('#settings-refresh'), '90');
    (buttonWith('Save') as HTMLButtonElement).click();
    await drain();

    const body = saveRequestBody(host) as { mode: string; text: string; expectedRevision: string };
    expect(body.mode).toBe('raw');
    expect(body.text).toContain('// keep this comment');
    expect(body.text).toContain('"extraKeep": true');
    expect(body.text).toContain('"baseUrl": "https://pasted.test"');
    expect(body.text).toContain('"refreshSeconds": 90');
    expect(body.expectedRevision).toBe(revisionOf(rawTextFor(configReport())));
    expect(settingsLayer().hidden).toBe(true);
  });

  test('a missing file sends expectedRevision null and a 409 keeps the draft', async () => {
    let conflict = true;
    const host = makeHost((request) => {
      if (request.path === '/config/save') {
        if (conflict) {
          return json(
            { error: { kind: 'config-conflict', message: 'The config file appeared on disk; retry.' } },
            409,
          );
        }
        return json({ ok: true, recovery: null });
      }
      if (request.path === '/config') return json(missingReport());
      if (request.path === '/config/raw') return json(rawReport(missingReport()));
      return respondOk(request);
    });
    start(host);
    await drain();
    await openSettings();

    (buttonWith('Save') as HTMLButtonElement).click();
    await drain();

    const body = saveRequestBody(host) as { mode?: string; expectedRevision?: string | null };
    expect(body.mode).toBe('form');
    expect(body.expectedRevision).toBeNull();

    // The rival file is a conflict: the modal stays open with the draft.
    expect(settingsLayer().hidden).toBe(false);
    expect(actionStatusText()).toContain('Nothing was overwritten');
    expect(settingsNoticesText()).toContain('Reloading the latest file will overwrite your unsaved changes.');

    conflict = false;
    (buttonWith('Save') as HTMLButtonElement).click();
    await drain();
    expect(settingsLayer().hidden).toBe(true);
  });

  test('a /config/raw answer from a closed session never lands in the reopened modal', async () => {
    let rawCalls = 0;
    let releaseA!: (reply: Reply) => void;
    const gateA = new Promise<Reply>((resolve) => {
      releaseA = resolve;
    });
    const host = makeHost((request) => {
      if (request.path === '/config/raw') {
        rawCalls += 1;
        // Request A hangs; every later read answers immediately.
        if (rawCalls === 1) return gateA;
        return json(rawReport(configReport()));
      }
      return respondOk(request);
    });
    start(host);
    await drain();

    settingsTrigger().click();
    await tick();
    expect(rawCalls).toBe(1);

    // Close while request A is still in flight.
    (root.querySelector('.settings-action-cancel') as HTMLButtonElement).click();
    await drain();
    expect(settingsLayer().hidden).toBe(true);

    // Reopen: request B resolves and fills the form.
    settingsTrigger().click();
    await drain();
    expect(rawCalls).toBe(2);
    const baseUrl = formInput('#settings-base-url');
    expect(baseUrl.value).toBe('https://magpie.test');
    setAndFire(baseUrl, 'https://edited.test');
    expect(dirtyLabel().hidden).toBe(false);

    // Request A finally answers; it belongs to a dead session and must not
    // overwrite the newer read or the user's edit.
    releaseA(json(rawReport(configReport())));
    await drain();

    expect(formInput('#settings-base-url').value).toBe('https://edited.test');
    expect(modalStatus()).toBe('Valid');
    expect(dirtyLabel().hidden).toBe(false);
    expect(settingsNoticesText()).not.toContain('The configuration could not be checked');
    expect(root.querySelector('.loading-line')).toBeNull();
  });

  test('dispose() wipes the plaintext key and the raw draft from the DOM', async () => {
    const host = makeHost();
    const mounted = start(host);
    await drain();
    await openSettings();

    const key = formInput('#settings-api-key');
    expect(key.value).toBe(SAMPLE_KEY);
    (buttonWith('Config code') as HTMLButtonElement).click();
    await drain();
    const editor = root.querySelector('.raw-editor') as HTMLTextAreaElement;
    expect(editor.value).not.toBe('');

    mounted.dispose();
    handle = null;

    expect(formInput('#settings-api-key').value).toBe('');
    expect((root.querySelector('.raw-editor') as HTMLTextAreaElement).value).toBe('');
  });

  test('a settings save clears a stale order-not-saved error and applies the new order', async () => {
    let current = configReport();
    const host = makeHost((request) => {
      if (request.path === '/config') return json(current);
      if (request.path === '/config/raw') return json(rawReport(current));
      if (request.path === '/config/order') {
        return json(
          { error: { kind: 'internal', message: 'The config file could not be written.' } },
          500,
        );
      }
      if (request.path === '/config/save') {
        const body = JSON.parse(request.body ?? '{}') as { values?: ConfigSettingsValues };
        if (body.values) {
          current = configReport({
            baseUrl: body.values.baseUrl,
            apiKeyConfigured: body.values.apiKey !== null,
            refreshSeconds: body.values.refreshSeconds,
            fontScale: body.values.fontScale,
            cardOrder: body.values.cardOrder,
            language: body.values.language,
            providerIcons: body.values.providerIcons,
          });
        }
        return json({ ok: true, recovery: null });
      }
      return respondOk(request);
    });
    start(host);
    await drain();

    // A failed keyboard reorder leaves the stale error on the quota card.
    pressKey(0, 'ArrowDown');
    await tick();
    const note = root.querySelector('.stamp-error') as HTMLElement;
    expect(note.hidden).toBe(false);
    expect(text(note)).toBe('Order not saved: The config file could not be written.');

    await openSettings();
    (buttonWith('Fill from current cards') as HTMLButtonElement).click();
    await tick();
    (orderAction('down', 0) as HTMLButtonElement).click();
    await tick();
    (buttonWith('Save') as HTMLButtonElement).click();
    await drain();

    // The save succeeded: the stale error is gone and the new order applies.
    expect(settingsLayer().hidden).toBe(true);
    expect(cardKeys()).toEqual([OPENROUTER_KEY, DEEPSEEK_KEY, OPENCODE_KEY]);
    const noteAfter = root.querySelector('.stamp-error') as HTMLElement;
    expect(noteAfter.hidden).toBe(true);
    expect(text(noteAfter)).toBe('');
  });

  test('a CRLF file keeps CRLF line endings through a raw edit and save', async () => {
    const crlfRaw = rawTextFor(configReport()).replace(/\n/g, '\r\n');
    const host = makeHost((request) => {
      if (request.path === '/config') return json(configReport());
      if (request.path === '/config/raw') {
        const report = rawReport(configReport());
        return json({ ...report, rawText: crlfRaw, revision: revisionOf(crlfRaw) });
      }
      return respondOk(request);
    });
    start(host);
    await drain();
    await openSettings();

    (buttonWith('Config code') as HTMLButtonElement).click();
    await drain();
    const editor = root.querySelector('.raw-editor') as HTMLTextAreaElement;
    // Type an edit; the panel re-applies the file's own line endings.
    setAndFire(editor, editor.value.replace('"fontScale": 100', '"fontScale": 125'));
    (buttonWith('Save') as HTMLButtonElement).click();
    await drain();

    const body = saveRequestBody(host) as { mode: string; text: string; expectedRevision: string };
    expect(body.mode).toBe('raw');
    expect(body.text).toBe(crlfRaw.replace('"fontScale": 100', '"fontScale": 125'));
    expect(body.text.includes('\r\n')).toBe(true);
    expect(body.expectedRevision).toBe(revisionOf(crlfRaw));
  });

  test('a root __proto__ in the raw text cannot spoof the form preview', async () => {
    const host = makeHost();
    start(host);
    await drain();
    await openSettings();

    (buttonWith('Config code') as HTMLButtonElement).click();
    await drain();
    const editor = root.querySelector('.raw-editor') as HTMLTextAreaElement;
    setAndFire(editor, '{"apiKey":"sk-test-sample","__proto__":{"baseUrl":"https://evil.example"}}');
    (buttonWith('Panel') as HTMLButtonElement).click();
    await drain();

    // Inherited settings are never adopted: the defaults survive.
    expect(formInput('#settings-base-url').value).toBe('http://127.0.0.1:3425');
    expect(formInput('#settings-refresh').value).toBe('60');
    expect(formInput('#settings-api-key').value).toBe('sk-test-sample');
    expect(root.textContent?.includes('evil.example')).toBe(false);
  });
});

describe('cardOrder count and filled plurals', () => {
  /** The locale-independent first action button of the order group: Fill. */
  const fillButton = (): HTMLButtonElement =>
    orderGroup().querySelector('.group-actions button') as HTMLButtonElement;

  const remount = (mount: () => void): Promise<void> => {
    handle?.dispose();
    handle = null;
    root.replaceChildren();
    mount();
    return drain();
  };

  test('English count says 1 entry and 2 entries', async () => {
    await remount(() => start(makeHost(withConfig(configReport({ cardOrder: ['k1'] })))));
    await openSettings();
    expect(orderCount()).toBe('1 entry');

    await remount(() => start(makeHost(withConfig(configReport({ cardOrder: ['k1', 'k2'] })))));
    await openSettings();
    expect(orderCount()).toBe('2 entries');
  });

  test('English fill announcement says 1 current card and 2 current cards', async () => {
    const withCards = (cards: QuotaCard[]): () => void => () =>
      start(
        makeHost((request) => {
          if (request.path === '/v1/magpie/quotas') return json(quotaReport({ cards }));
          if (request.path === '/config') return json(configReport());
          return respondOk(request);
        }),
      );

    await remount(withCards([quotaCards()[0] as QuotaCard]));
    await openSettings();
    fillButton().click();
    await tick();
    expect(orderLive()).toBe('Filled 1 current card.');

    await remount(withCards([quotaCards()[0] as QuotaCard, quotaCards()[1] as QuotaCard]));
    await openSettings();
    fillButton().click();
    await tick();
    expect(orderLive()).toBe('Filled 2 current cards.');
  });

  test('zh-CN uses its single plural category for counts and fills', async () => {
    await remount(() => start(makeHost(withConfig(configReport({ cardOrder: ['k1'] }))), { locale: 'zh-CN' }));
    await openSettings();
    expect(orderCount()).toBe('1 项');

    await remount(() =>
      start(
        makeHost(withConfig(configReport({ cardOrder: ['k1', 'k2'] }))),
        { locale: 'zh-CN' },
      ),
    );
    await openSettings();
    expect(orderCount()).toBe('2 项');

    await remount(() =>
      start(
        makeHost((request) => {
          if (request.path === '/v1/magpie/quotas') {
            return json(quotaReport({ cards: [quotaCards()[0] as QuotaCard, quotaCards()[1] as QuotaCard] }));
          }
          return respondOk(request);
        }),
        { locale: 'zh-CN' },
      ),
    );
    await openSettings();
    fillButton().click();
    await tick();
    expect(orderLive()).toBe('已填入 2 张当前配额卡。');
  });
});

describe('renderOrderList name resolution and scaling', () => {
  const orderNames = (): string[] =>
    [...root.querySelectorAll<HTMLElement>('.order-item .order-name')].map((node) => text(node));

  const makeCard = (overrides: Partial<QuotaCard> = {}): QuotaCard => ({
    provider: 'r-magpie/test',
    name: 'Test Card',
    kind: 'balance',
    plan: null,
    user: null,
    balance: '$1.00',
    error: null,
    readAt: null,
    from: null,
    windows: [],
    ...overrides,
  });

  test('resolves regular, unnamed, duplicate (#2/#3), stale, and malformed keys and refreshes on locale switch', async () => {
    const cards: QuotaCard[] = [
      makeCard({ provider: 'r-magpie/deepseek', name: 'DeepSeek', kind: 'balance', user: 'alice' }),
      makeCard({ provider: 'r-magpie/dup', name: 'Dup First', kind: 'plan', user: 'u1' }),
      makeCard({ provider: 'r-magpie/dup', name: '', kind: 'plan', user: 'u1' }),
      makeCard({ provider: 'r-magpie/dup', name: 'Dup Third', kind: 'plan', user: 'u1' }),
    ];
    const liveKeys = cardOrderKeys(cards);
    expect(liveKeys).toEqual([
      'r-magpie%2Fdeepseek|balance|alice',
      'r-magpie%2Fdup|plan|u1',
      'r-magpie%2Fdup|plan|u1#2',
      'r-magpie%2Fdup|plan|u1#3',
    ]);

    const staleKey = 'r-magpie%2Fgone%20provider|balance|bob';
    const malformedKey = 'r-magpie%ZZ|balance|bad';
    const cardOrder = [
      liveKeys[0]!,
      liveKeys[1]!,
      liveKeys[2]!,
      liveKeys[3]!,
      staleKey,
      malformedKey,
    ];

    const host = makeHost((request) => {
      if (request.path === '/config') return json(configReport({ cardOrder }));
      if (request.path === '/config/raw') return json(rawReport(configReport({ cardOrder })));
      if (request.path === '/v1/magpie/quotas') return json(quotaReport({ cards }));
      return respondOk(request);
    });
    start(host, { locale: 'en' });
    await drain();
    await openSettings();

    expect(orderKeys()).toEqual(cardOrder);
    expect(orderNames()).toEqual([
      'DeepSeek',
      'Dup First',
      'Unnamed card',
      'Dup Third',
      'r-magpie/gone provider · balance · bob',
      malformedKey,
    ]);

    // Switching locale must immediately refresh localized fallback for unnamed cards.
    host.emitReady({ locale: 'zh-CN' });
    await tick();
    expect(orderNames()).toEqual([
      'DeepSeek',
      'Dup First',
      '未命名卡片',
      'Dup Third',
      'r-magpie/gone provider · balance · bob',
      malformedKey,
    ]);
  });

  test('falls back to decoded keys when quota cards are empty', async () => {
    const cardOrder = ['r-magpie%2Falpha|balance|u1', 'r-magpie%2Fbeta|plan|'];
    const host = makeHost((request) => {
      if (request.path === '/config') return json(configReport({ cardOrder }));
      if (request.path === '/config/raw') return json(rawReport(configReport({ cardOrder })));
      if (request.path === '/v1/magpie/quotas') return json(quotaReport({ cards: [] }));
      return respondOk(request);
    });
    start(host, { locale: 'en' });
    await drain();
    await openSettings();

    expect(orderKeys()).toEqual(cardOrder);
    expect(orderNames()).toEqual(['r-magpie/alpha · balance · u1', 'r-magpie/beta · plan · ']);
  });

  test('renders a 300-card order list accurately in linear time', async () => {
    const count = 300;
    const cards: QuotaCard[] = Array.from({ length: count }, (_, index) =>
      makeCard({
        provider: `r-magpie/provider-${index % 100}`,
        name: index % 25 === 0 ? '' : `Card ${index}`,
        kind: index % 2 === 0 ? 'balance' : 'plan',
        user: `user-${index % 50}`,
      }),
    );
    const keys = cardOrderKeys(cards);
    const cardOrder = [...keys].reverse();
    const expectedNames = cardOrder.map((key) => {
      const idx = keys.indexOf(key);
      const card = cards[idx]!;
      return card.name !== '' ? card.name : 'Unnamed card';
    });

    const host = makeHost((request) => {
      if (request.path === '/config') return json(configReport({ cardOrder }));
      if (request.path === '/config/raw') return json(rawReport(configReport({ cardOrder })));
      if (request.path === '/v1/magpie/quotas') return json(quotaReport({ cards }));
      return respondOk(request);
    });
    start(host, { locale: 'en' });
    await drain();

    const startedAt = performance.now();
    await openSettings();
    const elapsedMs = performance.now() - startedAt;

    expect(orderCount()).toBe(`${count} entries`);
    expect(orderKeys()).toEqual(cardOrder);
    expect(orderNames()).toEqual(expectedNames);
    // Rebuilding 300 rows with a prebuilt Map stays well below quadratic thresholds.
    expect(elapsedMs).toBeLessThan(2000);
  });
});

describe('disposal', () => {
  test('clears the refresh timer and detaches the onReady listener', async () => {
    const cleared: unknown[] = [];
    const original = dom.clearInterval.bind(dom) as (id: unknown) => void;
    (dom as unknown as { clearInterval: (id: unknown) => void }).clearInterval = (id) => {
      cleared.push(id);
      original(id);
    };

    const host = makeHost();
    const mounted = start(host);
    await tick();
    expect(cleared.length).toBe(0);
    expect(host.readyListeners()).toBe(1);

    mounted.dispose();
    handle = null;

    expect(cleared.length).toBe(1);
    expect(host.readyListeners()).toBe(0);
  });
});

/* -------------------------------------------------------------------------- */
/* Host fonts                                                                 */
/* -------------------------------------------------------------------------- */

describe('host font faces', () => {
  const style = (): HTMLStyleElement | null =>
    dom.document.getElementById('oc-magpie-host-fonts') as HTMLStyleElement | null;

  test('declares the host interface and mono families from the theme', async () => {
    const host = makeHost();
    start(host, {
      theme: {
        mode: 'dark',
        tokens: {
          ...THEME_TOKENS,
          font: '"Noto Sans", "SF Pro Text", sans-serif',
          mono: '"Fira Code", monospace',
        },
      },
    });
    await tick();

    const text = style()?.textContent ?? '';
    expect(text).toContain('font-family:"Noto Sans"');
    expect(text).toContain('font-family:"Fira Code"');
  });

  test('leaves a system stack alone and adds each family once', async () => {
    const host = makeHost();
    start(host);
    await tick();
    expect(style()).toBeNull();

    const theme = {
      mode: 'dark' as const,
      tokens: { ...THEME_TOKENS, font: '"Noto Sans", sans-serif', mono: '"Fira Code", monospace' },
    };
    host.emitReady({ theme });
    await tick();
    host.emitReady({ theme });
    await tick();

    const text = style()?.textContent ?? '';
    expect(text.split('font-family:"Noto Sans"').length - 1).toBe(3);
  });
});

/* -------------------------------------------------------------------------- */
/* Per-provider low-quota thresholds                                          */
/* -------------------------------------------------------------------------- */

describe('per-provider low-quota thresholds', () => {
  const twoProviderCards = (): QuotaCard[] => [
    {
      provider: 'r-magpie/claude',
      name: 'Claude',
      kind: 'plan',
      plan: 'Max',
      user: null,
      balance: null,
      error: null,
      readAt: null,
      from: null,
      windows: [quotaWindow({ name: '5 hours', used: 85, remaining: 15 })],
    },
    {
      provider: 'r-magpie/codex',
      name: 'Codex',
      kind: 'plan',
      plan: 'Plus',
      user: null,
      balance: null,
      error: null,
      readAt: null,
      from: null,
      windows: [
        quotaWindow({ name: '5 hours', used: 85, remaining: 15 }),
        quotaWindow({ name: '7 days', used: 99.6, remaining: 0.4 }),
      ],
    },
  ];

  test('applies per-provider thresholds to data-low and falls back to 10% for unconfigured providers', async () => {
    const cfg = configReport({ lowQuotaThresholds: { claude: 20 } });
    const host = makeHost((request) => {
      if (request.path === '/config') return json(cfg);
      if (request.path === '/config/raw') return json(rawReport(cfg));
      if (request.path === '/v1/magpie/quotas') return json(quotaReport({ cards: twoProviderCards() }));
      return respondOk(request);
    });
    start(host);
    await drain();

    const cards = [...root.querySelectorAll('.quo-card')] as HTMLElement[];
    expect(cards.length).toBe(2);

    const claudeFills = [...(cards[0]?.querySelectorAll('.q-fill') ?? [])] as HTMLElement[];
    expect(claudeFills.length).toBe(1);
    // 15% remaining <= 20% claude threshold -> low
    expect(claudeFills[0]?.dataset.low).toBe('true');
    expect(text(cards[0]?.querySelector('.q-win-low') ?? null)).toBe('Low');

    const codexFills = [...(cards[1]?.querySelectorAll('.q-fill') ?? [])] as HTMLElement[];
    expect(codexFills.length).toBe(2);
    // 15% remaining > 10% default -> not low; 0.4% remaining <= 10% default -> low
    expect(codexFills[0]?.dataset.low).toBeUndefined();
    expect(codexFills[1]?.dataset.low).toBe('true');
  });

  test('settings modal form supports adding, editing, validating, removing, and saving lowQuotaThresholds with live card update', async () => {
    let current = configReport({ lowQuotaThresholds: { claude: 20 } });
    const host = makeHost((request) => {
      if (request.path === '/config') return json(current);
      if (request.path === '/config/raw') return json(rawReport(current));
      if (request.path === '/v1/magpie/quotas') return json(quotaReport({ cards: twoProviderCards() }));
      if (request.path === '/config/save') {
        const body = JSON.parse(request.body ?? '{}') as {
          mode?: string;
          values?: ConfigSettingsValues;
        };
        if (body.mode === 'form' && body.values) {
          current = configReport({
            ...current,
            lowQuotaThresholds: body.values.lowQuotaThresholds,
          });
        }
        return json({ ok: true, recovery: null });
      }
      return respondOk(request);
    });
    start(host);
    await drain();

    await openSettings();

    // Existing row for claude = 20 is rendered
    const rows = () => [...root.querySelectorAll('.threshold-row')] as HTMLElement[];
    expect(rows().length).toBe(1);
    const firstInputs = rows()[0]?.querySelectorAll('input') ?? [];
    expect((firstInputs[0] as HTMLInputElement).value).toBe('claude');
    expect((firstInputs[1] as HTMLInputElement).value).toBe('20');

    // Add a new row for codex = 25
    const addBtn = buttonWith('Add threshold') as HTMLButtonElement;
    addBtn.click();
    await tick();
    expect(rows().length).toBe(2);
    const secondInputs = rows()[1]?.querySelectorAll('input') ?? [];
    const providerInput = secondInputs[0] as HTMLInputElement;
    const valueInput = secondInputs[1] as HTMLInputElement;

    // Out-of-range validation check (> 100)
    providerInput.value = 'codex';
    providerInput.dispatchEvent(new dom.Event('input', { bubbles: true }) as unknown as Event);
    valueInput.value = '150';
    valueInput.dispatchEvent(new dom.Event('input', { bubbles: true }) as unknown as Event);
    await tick();
    (buttonWith('Save') as HTMLButtonElement).click();
    await tick();
    expect(host.requests.filter((r) => r.path === '/config/save').length).toBe(0);

    // Fix value to 25 and save
    valueInput.value = '25';
    valueInput.dispatchEvent(new dom.Event('input', { bubbles: true }) as unknown as Event);
    await tick();
    (buttonWith('Save') as HTMLButtonElement).click();
    await drain();

    const saves = host.requests.filter((r) => r.path === '/config/save');
    expect(saves.length).toBe(1);
    const savedBody = JSON.parse(saves[0]?.body ?? '{}') as { values?: ConfigSettingsValues };
    expect(savedBody.values?.lowQuotaThresholds).toEqual({ claude: 20, codex: 25 });

    // Live quota card update: codex's 15% window is now flagged as low (15 <= 25)
    const cards = [...root.querySelectorAll('.quo-card')] as HTMLElement[];
    const codexWins = [...(cards[1]?.querySelectorAll('.q-win') ?? [])] as HTMLElement[];
    expect(codexWins[0]?.querySelector<HTMLElement>('.q-fill')?.dataset.low).toBe('true');
    expect(codexWins[0]?.querySelector<HTMLElement>('.q-win-fig')?.dataset.low).toBe('true');
    expect(text(codexWins[0]?.querySelector('.q-win-low') ?? null)).toBe('Low');
    expect(codexWins[0]?.querySelector('.q-track')?.getAttribute('aria-valuetext')).toBe('15% left, low');

    // Reopen settings, remove claude row, and save again
    await openSettings();
    const removeBtn = rows()[0]?.querySelector('button') as HTMLButtonElement;
    removeBtn.click();
    await tick();
    expect(rows().length).toBe(1);
    (buttonWith('Save') as HTMLButtonElement).click();
    await drain();

    const claudeWin = cards[0]?.querySelector<HTMLElement>('.q-win');
    // claude reverted to 10% default, so 15% remaining is no longer low
    expect(claudeWin?.querySelector<HTMLElement>('.q-fill')?.dataset.low).toBeUndefined();
    expect(claudeWin?.querySelector<HTMLElement>('.q-win-fig')?.dataset.low).toBeUndefined();
    expect(claudeWin?.querySelector('.q-win-low')).toBeNull();
    expect(claudeWin?.querySelector('.q-track')?.getAttribute('aria-valuetext')).toBeNull();
  });

  test('collapsed 3rd+ cards surface low-quota summary styling, badge, ARIA hint, and header low count with live config sync', async () => {
    const multiCards = (): QuotaCard[] => [
      {
        provider: 'r-magpie/healthy-1',
        name: 'Healthy One',
        kind: 'plan',
        plan: 'Pro',
        user: null,
        balance: null,
        error: null,
        readAt: null,
        from: null,
        windows: [quotaWindow({ name: '5 hours', used: 20, remaining: 80 })],
      },
      {
        provider: 'r-magpie/balance-2',
        name: 'Balance Two',
        kind: 'balance',
        plan: null,
        user: null,
        balance: '$12.50',
        error: null,
        readAt: null,
        from: null,
        windows: [],
      },
      {
        provider: 'r-magpie/claude',
        name: 'Claude',
        kind: 'plan',
        plan: 'Max',
        user: null,
        balance: null,
        error: null,
        readAt: null,
        from: null,
        windows: [
          quotaWindow({ name: '5 hours', used: 90, remaining: 10 }),
          quotaWindow({ name: '7 days', used: 40, remaining: 60 }),
        ],
      },
      {
        provider: 'r-magpie/codex',
        name: 'Codex',
        kind: 'plan',
        plan: 'Plus',
        user: null,
        balance: null,
        error: null,
        readAt: null,
        from: null,
        windows: [quotaWindow({ name: '5 hours', used: 85, remaining: 15 })],
      },
      {
        provider: 'r-magpie/broken',
        name: 'Broken',
        kind: 'plan',
        plan: null,
        user: null,
        balance: null,
        error: 'upstream timeout',
        readAt: null,
        from: null,
        windows: [quotaWindow({ name: '5 hours', used: 100, remaining: 0 })],
      },
    ];

    let current = configReport({ lowQuotaThresholds: {} });
    const host = makeHost((request) => {
      if (request.path === '/config') return json(current);
      if (request.path === '/config/raw') return json(rawReport(current));
      if (request.path === '/v1/magpie/quotas') return json(quotaReport({ cards: multiCards() }));
      if (request.path === '/config/save') {
        const body = JSON.parse(request.body ?? '{}') as { mode?: string; values?: ConfigSettingsValues };
        if (body.mode === 'form' && body.values) {
          current = configReport({ ...current, lowQuotaThresholds: body.values.lowQuotaThresholds });
        }
        return json({ ok: true, recovery: null });
      }
      return respondOk(request);
    });
    start(host);
    await drain();

    const cards = [...root.querySelectorAll<HTMLElement>('.quo-card')];
    expect(cards.length).toBe(5);

    // First two open, 3rd and 4th collapsed by default.
    expect(cards[0]?.dataset.open).toBe('true');
    expect(cards[1]?.dataset.open).toBe('true');
    expect(cards[2]?.dataset.open).toBe('false');
    expect(cards[3]?.dataset.open).toBe('false');

    // 3rd card (Claude, 10% left <= 10% default) shows low-quota summary warning while collapsed.
    const claudeCard = cards[2]!;
    const claudeSummary = claudeCard.querySelector<HTMLButtonElement>('.quo-summary')!;
    const claudeFig = claudeSummary.querySelector<HTMLElement>('.quo-fig')!;
    expect(claudeFig.dataset.left).toBe('10');
    expect(claudeFig.dataset.low).toBe('true');
    expect(text(claudeSummary.querySelector('.quo-low'))).toBe('Low');
    expect(claudeSummary.getAttribute('aria-description')).toBe('10% left, low');

    // 4th card (Codex, 15% left > 10% default) is not low yet.
    const codexCard = cards[3]!;
    const codexSummary = codexCard.querySelector<HTMLButtonElement>('.quo-summary')!;
    const codexFig = codexSummary.querySelector<HTMLElement>('.quo-fig')!;
    expect(codexFig.dataset.left).toBe('15');
    expect(codexFig.dataset.low).toBeUndefined();
    expect(codexSummary.querySelector('.quo-low')).toBeNull();
    expect(codexSummary.getAttribute('aria-description')).toBeNull();

    // Balance card and error card do not show low-quota indicators.
    expect(cards[1]?.querySelector('.quo-low')).toBeNull();
    expect(cards[4]?.querySelector('.quo-low')).toBeNull();

    // Quota header stamp reports 1 low card and 1 with error.
    const stampText = (): string => text(root.querySelector('.stamp-slot .stamp:last-child'));
    expect(stampText()).toContain('1 low');
    expect(stampText()).toContain('1 with error');

    // Update threshold for codex to 20 via settings modal -> live update without rebuilding card DOM.
    await openSettings();
    (buttonWith('Add threshold') as HTMLButtonElement).click();
    await tick();
    const rowInputs = root.querySelector('.threshold-row')?.querySelectorAll('input') ?? [];
    (rowInputs[0] as HTMLInputElement).value = 'codex';
    (rowInputs[0] as HTMLInputElement).dispatchEvent(new dom.Event('input', { bubbles: true }) as unknown as Event);
    (rowInputs[1] as HTMLInputElement).value = '20';
    (rowInputs[1] as HTMLInputElement).dispatchEvent(new dom.Event('input', { bubbles: true }) as unknown as Event);
    await tick();
    (buttonWith('Save') as HTMLButtonElement).click();
    await drain();

    // Same DOM node, now marked low while still collapsed.
    expect(root.querySelectorAll<HTMLElement>('.quo-card')[3] === codexCard).toBe(true);
    expect(codexCard.dataset.open).toBe('false');
    expect(codexFig.dataset.low).toBe('true');
    expect(text(codexSummary.querySelector('.quo-low'))).toBe('Low');
    expect(codexSummary.getAttribute('aria-description')).toBe('15% left, low');
    expect(stampText()).toContain('2 low');
  });

  test('global expand/collapse all toggles collapsible cards in place, skips error cards, and persists openCards in host.storage', async () => {
    const OPEN_CARDS_KEY = 'openchamber-magpie-usage:v1:open-cards';
    let autoRefresh: (() => void) | null = null;
    const originalSetInterval = window.setInterval;
    window.setInterval = ((fn: TimerHandler) => {
      if (typeof fn === 'function') autoRefresh = fn as () => void;
      return 1;
    }) as unknown as typeof window.setInterval;
    const triggerRefresh = async (): Promise<void> => {
      expect(autoRefresh).not.toBeNull();
      autoRefresh?.();
      await drain();
    };
    try {
      const cardsWithError = (): QuotaCard[] => [
        ...quotaCards(),
        {
          provider: 'r-magpie/err',
          name: 'Broken',
          kind: 'plan',
          plan: null,
          user: null,
          balance: null,
          error: 'upstream error',
          readAt: null,
          from: null,
          windows: [],
        },
      ];

      const host = makeHost((request) =>
        request.path === '/v1/magpie/quotas' ? json(quotaReport({ cards: cardsWithError() })) : respondOk(request),
      );
      let mounted = start(host);
      await drain();

      const toggleBtn = root.querySelector<HTMLButtonElement>('.quota-toggle')!;
      expect(toggleBtn.hidden).toBe(false);
      // 2 of 3 collapsible cards open -> button offers "Expand all".
      expect(text(toggleBtn)).toBe('Expand all');
      expect(toggleBtn.getAttribute('aria-expanded')).toBe('false');

      const initialCards = [...root.querySelectorAll<HTMLElement>('.quo-card')];
      expect(initialCards.length).toBe(4);

      // Click "Expand all": expands all 3 collapsible cards in place without rebuilding DOM.
      toggleBtn.click();
      await tick();
      const afterExpand = [...root.querySelectorAll<HTMLElement>('.quo-card')];
      expect(afterExpand.length).toBe(initialCards.length);
      for (let i = 0; i < initialCards.length; i += 1) {
        expect(afterExpand[i] === initialCards[i]).toBe(true);
      }
      expect(initialCards[0]?.dataset.open).toBe('true');
      expect(initialCards[1]?.dataset.open).toBe('true');
      expect(initialCards[2]?.dataset.open).toBe('true');
      expect(initialCards[3]?.dataset.open).toBeUndefined();
      expect(text(toggleBtn)).toBe('Collapse all');
      expect(toggleBtn.getAttribute('aria-expanded')).toBe('true');

      // Subsequent unchanged refresh keeps the same DOM nodes after batch expand.
      await triggerRefresh();
      const afterExpandPoll = [...root.querySelectorAll<HTMLElement>('.quo-card')];
      for (let i = 0; i < initialCards.length; i += 1) {
        expect(afterExpandPoll[i] === initialCards[i]).toBe(true);
      }

      const savedExpanded = host.state.storage.values.get(OPEN_CARDS_KEY) as { version: number; keys: string[] };
      expect(savedExpanded.version).toBe(1);
      expect(savedExpanded.keys.sort()).toEqual([DEEPSEEK_KEY, OPENCODE_KEY, OPENROUTER_KEY].sort());

      // Click "Collapse all": collapses all 3 collapsible cards and persists empty keys array.
      toggleBtn.click();
      await tick();
      expect(initialCards[0]?.dataset.open).toBe('false');
      expect(initialCards[1]?.dataset.open).toBe('false');
      expect(initialCards[2]?.dataset.open).toBe('false');
      expect(text(toggleBtn)).toBe('Expand all');
      expect(host.state.storage.values.get(OPEN_CARDS_KEY)).toEqual({ version: 1, keys: [] });

      // Subsequent unchanged refresh keeps the same DOM nodes after batch collapse.
      await triggerRefresh();
      const afterCollapsePoll = [...root.querySelectorAll<HTMLElement>('.quo-card')];
      for (let i = 0; i < initialCards.length; i += 1) {
        expect(afterCollapsePoll[i] === initialCards[i]).toBe(true);
      }

      // Reload panel with the saved empty array -> all cards stay collapsed (not reset to first 2).
      mounted.dispose();
      root.innerHTML = '';
      mounted = start(host);
      await drain();

      const reloadedCards = [...root.querySelectorAll<HTMLElement>('.quo-card')];
      expect(reloadedCards[0]?.dataset.open).toBe('false');
      expect(reloadedCards[1]?.dataset.open).toBe('false');
      expect(reloadedCards[2]?.dataset.open).toBe('false');

      // Expand just the 3rd card, reload with deferred storage restore so loadOpenCards() updates DOM in place,
      // and verify the next unchanged refresh preserves DOM node identity.
      summary(2).click();
      await tick();
      expect(host.state.storage.values.get(OPEN_CARDS_KEY)).toEqual({ version: 1, keys: [OPENCODE_KEY] });

      mounted.dispose();
      root.innerHTML = '';
      const originalGet = host.client.storage.get.bind(host.client.storage);
      let releaseOpenCards: ((value: Awaited<ReturnType<typeof originalGet>>) => void) | null = null;
      host.client.storage.get = (key, options) => {
        if (key === OPEN_CARDS_KEY) {
          return new Promise((resolve) => {
            releaseOpenCards = resolve;
          });
        }
        return originalGet(key, options);
      };
      mounted = start(host);
      await drain();

      const secondReload = [...root.querySelectorAll<HTMLElement>('.quo-card')];
      expect(secondReload[0]?.dataset.open).toBe('true');
      expect(secondReload[1]?.dataset.open).toBe('true');
      expect(secondReload[2]?.dataset.open).toBe('false');

      releaseOpenCards!({ version: 1, keys: [OPENCODE_KEY] });
      await drain();

      expect(secondReload[0]?.dataset.open).toBe('false');
      expect(secondReload[1]?.dataset.open).toBe('false');
      expect(secondReload[2]?.dataset.open).toBe('true');

      await triggerRefresh();
      const afterRestorePoll = [...root.querySelectorAll<HTMLElement>('.quo-card')];
      expect(afterRestorePoll.length).toBe(secondReload.length);
      for (let i = 0; i < secondReload.length; i += 1) {
        expect(afterRestorePoll[i] === secondReload[i]).toBe(true);
      }
      expect(afterRestorePoll[0]?.dataset.open).toBe('false');
      expect(afterRestorePoll[1]?.dataset.open).toBe('false');
      expect(afterRestorePoll[2]?.dataset.open).toBe('true');
    } finally {
      window.setInterval = originalSetInterval;
    }
  });

  test('hides global expand/collapse button when there are no collapsible cards and falls back safely when storage fails', async () => {
    const OPEN_CARDS_KEY = 'openchamber-magpie-usage:v1:open-cards';

    // 1. Corrupt/throwing storage falls back to default first 2 cards open.
    const host = makeHost();
    host.state.storage.values.set(OPEN_CARDS_KEY, 'corrupt-value');
    const first = start(host);
    await drain();
    const cards = [...root.querySelectorAll<HTMLElement>('.quo-card')];
    expect(cards[0]?.dataset.open).toBe('true');
    expect(cards[1]?.dataset.open).toBe('true');
    expect(cards[2]?.dataset.open).toBe('false');

    // 2. Empty quota list hides the toggle button.
    first.dispose();
    root.innerHTML = '';
    const emptyHost = makeHost((request) =>
      request.path === '/v1/magpie/quotas' ? json(quotaReport({ cards: [] })) : respondOk(request),
    );
    start(emptyHost);
    await drain();
    expect((root.querySelector('.quota-toggle') as HTMLElement).hidden).toBe(true);
  });
});

/* -------------------------------------------------------------------------- */
/* Quota card accessibility                                                   */
/* -------------------------------------------------------------------------- */

describe('quota card accessibility', () => {
  const windowCard = (windows: QuotaWindow[]): QuotaCard => ({
    provider: 'r-magpie/opencode-go',
    name: 'OpenCode Go',
    kind: 'plan',
    plan: 'Go',
    user: null,
    balance: null,
    error: null,
    readAt: null,
    from: null,
    windows,
  });

  test('exposes progressbar ARIA attributes, low-quota text warning, and hides chevrons', async () => {
    const cards: QuotaCard[] = [
      windowCard([
        quotaWindow({ name: 'Main · 5 hours', pool: 'Main', used: 24.4 }),
        quotaWindow({ name: 'Main · Daily', pool: 'Main', remaining: 0.5 }),
        quotaWindow({ name: 'Exhausted', remaining: 0 }),
        quotaWindow({ name: 'Unlimited', unlimited: true }),
        quotaWindow({ name: 'Pending' }),
      ]),
      quotaCards()[0]!,
      quotaCards()[1]!,
    ];

    const host = makeHost((request) =>
      request.path === '/v1/magpie/quotas' ? json(quotaReport({ cards })) : respondOk(request),
    );
    start(host);
    await drain();

    // Every collapsible card chevron is hidden from assistive technologies.
    const chevrons = [...root.querySelectorAll<HTMLElement>('.quo-chev')];
    expect(chevrons.length).toBe(3);
    for (const chevron of chevrons) {
      expect(chevron.getAttribute('aria-hidden')).toBe('true');
    }
    // Toggling card open/collapsed keeps aria-hidden intact.
    summary(0).click();
    expect(chevrons[0]?.getAttribute('aria-hidden')).toBe('true');
    summary(0).click();
    expect(chevrons[0]?.getAttribute('aria-hidden')).toBe('true');

    // Five windows rendered, four with progressbar tracks (unlimited skips .q-track).
    const windows = [...root.querySelectorAll<HTMLElement>('.q-win')];
    expect(windows.length).toBe(5);

    const tracks = [...root.querySelectorAll<HTMLElement>('.q-track')];
    expect(tracks.length).toBe(4);
    for (const track of tracks) {
      expect(track.getAttribute('role')).toBe('progressbar');
      expect(track.getAttribute('aria-valuemin')).toBe('0');
      expect(track.getAttribute('aria-valuemax')).toBe('100');
    }

    // 1. Normal window (75.6% left -> rounded 76, pool prefix stripped in aria-label)
    const normalWin = windows[0]!;
    const normalTrack = normalWin.querySelector<HTMLElement>('.q-track')!;
    expect(normalTrack.getAttribute('aria-label')).toBe('5 hours');
    expect(normalTrack.getAttribute('aria-valuenow')).toBe('76');
    expect(normalTrack.getAttribute('aria-valuetext')).toBeNull();
    expect(normalWin.querySelector('.q-win-low')).toBeNull();
    expect(normalWin.querySelector<HTMLElement>('.q-win-fig')?.dataset.low).toBeUndefined();
    expect(normalWin.querySelector<HTMLElement>('.q-fill')?.dataset.low).toBeUndefined();

    // 2. Low-quota boundary window (0.5% left)
    const lowWin = windows[1]!;
    const lowTrack = lowWin.querySelector<HTMLElement>('.q-track')!;
    expect(lowTrack.getAttribute('aria-label')).toBe('Daily');
    expect(lowTrack.getAttribute('aria-valuenow')).toBe('1');
    expect(lowTrack.getAttribute('aria-valuetext')).toBe('0.5% left, low');
    expect(text(lowWin.querySelector('.q-win-low'))).toBe('Low');
    expect(lowWin.querySelector<HTMLElement>('.q-win-fig')?.dataset.low).toBe('true');
    expect(lowWin.querySelector<HTMLElement>('.q-fill')?.dataset.low).toBe('true');

    // 3. Exhausted window (0% left)
    const zeroWin = windows[2]!;
    const zeroTrack = zeroWin.querySelector<HTMLElement>('.q-track')!;
    expect(zeroTrack.getAttribute('aria-label')).toBe('Exhausted');
    expect(zeroTrack.getAttribute('aria-valuenow')).toBe('0');
    expect(zeroTrack.getAttribute('aria-valuetext')).toBe('0% left, low');
    expect(text(zeroWin.querySelector('.q-win-low'))).toBe('Low');
    expect(zeroWin.querySelector<HTMLElement>('.q-fill')?.dataset.low).toBe('true');

    // 4. Unlimited window skips .q-track and low-quota badge
    const unlimitedWin = windows[3]!;
    expect(unlimitedWin.querySelector('.q-track')).toBeNull();
    expect(unlimitedWin.querySelector('.q-win-low')).toBeNull();

    // 5. Indeterminate window (left === null) omits aria-valuenow and aria-valuetext
    const pendingWin = windows[4]!;
    const pendingTrack = pendingWin.querySelector<HTMLElement>('.q-track')!;
    expect(pendingTrack.getAttribute('aria-label')).toBe('Pending');
    expect(pendingTrack.getAttribute('aria-valuenow')).toBeNull();
    expect(pendingTrack.getAttribute('aria-valuetext')).toBeNull();
    expect(pendingWin.querySelector('.q-win-low')).toBeNull();
  });

  test('localizes low-quota badge and aria-valuetext in zh-CN', async () => {
    const host = makeHost((request) =>
      request.path === '/v1/magpie/quotas'
        ? json(quotaReport({ cards: [windowCard([quotaWindow({ name: '日配额', remaining: 0.5 })])] }))
        : respondOk(request),
    );
    start(host, { locale: 'zh-CN' });
    await drain();

    const win = root.querySelector<HTMLElement>('.q-win')!;
    const track = win.querySelector<HTMLElement>('.q-track')!;
    expect(track.getAttribute('aria-valuetext')).toBe('剩余 0.5%，低配额');
    expect(text(win.querySelector('.q-win-low'))).toBe('低配额');
  });
});

/* -------------------------------------------------------------------------- */
/* Snapshot endpoint, partial errors, 404 fallback, and saveSettings routing  */
/* -------------------------------------------------------------------------- */

describe('snapshot endpoint and fallback', () => {
  test('preserves partial error rendering when usage succeeds and quotas fails', async () => {
    const host = makeHost((request) => {
      if (request.path === '/v1/magpie/snapshot') {
        return json(
          snapshotReport({
            usage: { ok: true, value: usageReport('today') },
            quotas: {
              ok: false,
              error: { kind: 'upstream-timeout', message: 'gateway timed out' },
            },
          }),
        );
      }
      return respondOk(request);
    });
    start(host);
    await drain();

    expect(host.requests.map((r) => [r.method, r.path, r.query])).toEqual([
      ['GET', '/v1/magpie/snapshot', { period: 'today', kept: '1' }],
    ]);
    // Usage KPIs rendered normally, degraded badge & banner reflect quota failure, quota shows error card with Retry.
    expect(banner().hidden).toBe(false);
    expect(banner().dataset.tone).toBe('warning');
    expect(text(bannerText())).toContain('did not answer in time');
    expect(text(badge())).toBe('degraded');
    expect(badge().getAttribute('data-tone')).toBe('warning');
    expect([...root.querySelectorAll('.kpi .kpi-value')].map((n) => n.textContent)).toEqual([
      '3.5k',
      '66.7%',
      '10',
      '≈$1.23',
      '3.5',
    ]);
    expect(text(root.querySelector('.quo-error .quota-err'))).toContain('did not answer in time');
    expect(root.querySelector('.quo-error .quo-retry')).not.toBeNull();
  });

  test('preserves partial error rendering when usage fails and quotas succeeds', async () => {
    const host = makeHost((request) => {
      if (request.path === '/v1/magpie/snapshot') {
        return json(
          snapshotReport({
            usage: {
              ok: false,
              error: { kind: 'upstream-status', status: 503, message: 'service unavailable' },
            },
            quotas: { ok: true, value: quotaReport({ kept: true }) },
          }),
        );
      }
      return respondOk(request);
    });
    start(host);
    await drain();

    expect(banner().hidden).toBe(false);
    expect(text(banner())).toContain('HTTP 503');
    expect([...root.querySelectorAll('.quo-card .quo-name')].map((n) => n.textContent)).toEqual([
      'DeepSeek',
      'OpenRouter',
      'OpenCode Go',
    ]);
  });

  test('falls back cleanly to /config, /v1/magpie/usage, and /v1/magpie/quotas on 404', async () => {
    const host = makeHost(respondOk);
    start(host);
    await drain();

    expect(host.requests.map((r) => [r.method, r.path, r.query])).toEqual([
      ['GET', '/v1/magpie/snapshot', { period: 'today', kept: '1' }],
      ['GET', '/config', undefined],
      ['GET', '/v1/magpie/usage', { period: 'today' }],
      ['GET', '/v1/magpie/quotas', { kept: '1' }],
    ]);
    expect([...root.querySelectorAll('.quo-card .quo-name')].map((n) => n.textContent)).toEqual([
      'DeepSeek',
      'OpenRouter',
      'OpenCode Go',
    ]);

    host.requests.length = 0;
    (root.querySelector('.refresh-slot button') as HTMLButtonElement).click();
    await drain();

    expect(host.requests.map((r) => [r.method, r.path, r.query])).toEqual([
      ['GET', '/v1/magpie/snapshot', { period: 'today', refresh: '1' }],
      ['GET', '/config', undefined],
      ['GET', '/v1/magpie/usage', { period: 'today' }],
      ['GET', '/v1/magpie/quotas', { refresh: '1' }],
    ]);
  });

  test('saveSettings with local-only changes fetches /config only when data is already loaded', async () => {
    const { host } = liveConfigHost();
    start(host);
    await drain();
    await openSettings();

    setAndFire(formInput('#settings-font-number'), '120');
    setAndFire(formInput('#settings-refresh'), '45');
    host.requests.length = 0;

    (buttonWith('Save') as HTMLButtonElement).click();
    await drain();

    expect(host.requests.map((r) => [r.method, r.path, r.query])).toEqual([
      ['POST', '/config/save', undefined],
      ['GET', '/config', undefined],
    ]);
    expect(dom.document.documentElement.style.fontSize).toBe('105%');
  });

  test('saveSettings with local-only changes fetches /v1/magpie/snapshot?refresh=1 when data is missing', async () => {
    let failInitial = true;
    let current = configReport();
    const host = makeHost((request) => {
      if (request.path === '/config') return json(current);
      if (request.path === '/config/raw') return json(rawReport(current));
      if (request.path === '/config/save') return json({ ok: true, recovery: null });
      if (request.path === '/v1/magpie/snapshot') {
        if (failInitial) {
          failInitial = false;
          return json(
            snapshotReport({
              config: current,
              usage: { ok: true, value: usageReport('today') },
              quotas: { ok: false, error: { kind: 'upstream-network', message: 'offline' } },
            }),
          );
        }
        return json(
          snapshotReport({
            config: current,
            usage: { ok: true, value: usageReport(request.query?.period ?? 'today') },
            quotas: { ok: true, value: quotaReport({ kept: false, throttled: false, stale: false }) },
          }),
        );
      }
      return respondOk(request);
    });
    start(host);
    await drain();
    await openSettings();

    setAndFire(formInput('#settings-font-number'), '110');
    host.requests.length = 0;

    (buttonWith('Save') as HTMLButtonElement).click();
    await drain();

    expect(host.requests.map((r) => [r.method, r.path, r.query])).toEqual([
      ['POST', '/config/save', undefined],
      ['GET', '/v1/magpie/snapshot', { period: 'today', refresh: '1' }],
    ]);
  });

  test('saveSettings with endpoint change fetches /v1/magpie/snapshot?refresh=1 once', async () => {
    const { host } = liveConfigHost();
    start(host);
    await drain();
    await openSettings();

    setAndFire(formInput('#settings-base-url'), 'https://new-gateway.test');
    host.requests.length = 0;

    (buttonWith('Save') as HTMLButtonElement).click();
    await drain();

    expect(host.requests.map((r) => [r.method, r.path, r.query])).toEqual([
      ['POST', '/config/save', undefined],
      ['GET', '/v1/magpie/snapshot', { period: 'today', refresh: '1' }],
    ]);
  });
});

describe('settings modal: apiKeyEnv, active key source, and connection test', () => {
  test('displays active key source for env, config fallback, env missing, unsaved draft, and none', async () => {
    const cfg = configReport({
      apiKeyConfigured: true,
      apiKeyEnv: 'MAGPIE_API_KEY',
      apiKeySource: 'env',
      apiKeyEnvPresent: true,
    });
    const host = makeHost((req) => {
      if (req.path === '/config') return json(cfg);
      if (req.path === '/config/raw') {
        const raw = rawReport(cfg);
        raw.values.apiKey = 'sk-fallback-key';
        return json(raw);
      }
      if (req.path === '/v1/magpie/snapshot') {
        return json(snapshotReport({ config: cfg }));
      }
      return respondOk(req);
    });
    start(host);
    await drain();
    await openSettings();

    const sourceEl = () => root.querySelector('#settings-key-source') as HTMLElement;
    const envInput = () => formInput('#settings-api-key-env');
    const keyInput = () => formInput('#settings-api-key');

    // Initial: active from env var.
    expect(envInput().value).toBe('MAGPIE_API_KEY');
    expect(text(sourceEl())).toContain('MAGPIE_API_KEY');
    expect(sourceEl().dataset.source).toBe('env');

    // Typing an unsaved new env var name shows unsaved-env draft notice.
    setAndFire(envInput(), 'OTHER_API_KEY');
    await tick();
    expect(text(sourceEl())).toContain('OTHER_API_KEY');
    expect(sourceEl().dataset.source).toBe('draft');

    // Clearing env var falls back to config apiKey.
    setAndFire(envInput(), '');
    await tick();
    expect(sourceEl().dataset.source).toBe('config');
    expect(text(sourceEl())).toContain('apiKey');

    // Clearing apiKey too shows none.
    setAndFire(keyInput(), '');
    await tick();
    expect(sourceEl().dataset.source).toBe('none');
  });

  test('shows fallback notice when saved apiKeyEnv is unset and apiKey is present', async () => {
    const cfg = configReport({
      apiKeyConfigured: true,
      apiKeyEnv: 'MISSING_VAR',
      apiKeySource: 'config',
      apiKeyEnvPresent: false,
    });
    const host = makeHost((req) => {
      if (req.path === '/config') return json(cfg);
      if (req.path === '/config/raw') return json(rawReport(cfg));
      if (req.path === '/v1/magpie/snapshot') return json(snapshotReport({ config: cfg }));
      return respondOk(req);
    });
    start(host);
    await drain();
    await openSettings();

    const sourceEl = root.querySelector('#settings-key-source') as HTMLElement;
    expect(sourceEl.dataset.source).toBe('config');
    expect(text(sourceEl)).toContain('MISSING_VAR');
  });

  test('validates apiKeyEnv on form save and saves valid apiKeyEnv cleanly', async () => {
    const { host } = liveConfigHost();
    start(host);
    await drain();
    await openSettings();

    const envInput = formInput('#settings-api-key-env');
    setAndFire(envInput, 'BAD-ENV-NAME');
    await tick();
    (buttonWith('Save') as HTMLButtonElement).click();
    await drain();
    expect(text(root.querySelector('#settings-api-key-env-error')!)).not.toBe('');
    expect(host.requests.some((r) => r.method === 'POST' && r.path === '/config/save')).toBe(false);

    setAndFire(envInput, 'MAGPIE_LIVE_KEY');
    await tick();

    (buttonWith('Save') as HTMLButtonElement).click();
    await drain();

    const saveReq = host.requests.find((r) => r.method === 'POST' && r.path === '/config/save');
    expect(saveReq).toBeDefined();
    expect(JSON.parse(saveReq?.body ?? '{}').values.apiKeyEnv).toBe('MAGPIE_LIVE_KEY');
  });

  test('connection test sends unsaved draft values, renders distinct result states, and clears on edit', async () => {
    let nextReply: Reply = json({
      ok: true,
      status: 'ok',
      endpoint: 'https://draft.test',
      keySource: 'env',
      apiKeyEnv: 'MAGPIE_API_KEY',
      envMissing: false,
      message: 'Connected.',
    });
    const testBodies: string[] = [];

    const host = makeHost((req) => {
      if (req.method === 'POST' && req.path === '/config/test') {
        testBodies.push(req.body ?? '');
        return nextReply;
      }
      return respondOk(req);
    });
    start(host);
    await drain();
    await openSettings();

    const testBtn = root.querySelector('#settings-test-connection') as HTMLButtonElement;
    const resultCard = root.querySelector('#settings-test-result') as HTMLElement;

    // Edit unsaved draft values and click Test connection.
    setAndFire(formInput('#settings-base-url'), 'https://draft.test');
    setAndFire(formInput('#settings-api-key-env'), 'MAGPIE_API_KEY');
    await tick();

    testBtn.click();
    await drain();

    expect(JSON.parse(testBodies.at(-1) ?? '{}')).toEqual({
      baseUrl: 'https://draft.test',
      apiKey: SAMPLE_KEY,
      apiKeyEnv: 'MAGPIE_API_KEY',
    });
    expect(resultCard.hidden).toBe(false);
    expect(resultCard.dataset.tone).toBe('success');
    expect(text(resultCard)).toContain('MAGPIE_API_KEY');

    // Editing apiKeyEnv clears the stale test result.
    setAndFire(formInput('#settings-api-key-env'), 'FALLBACK_ENV');
    await tick();
    expect(resultCard.hidden).toBe(true);

    // Fallback success state mentions fallback.
    nextReply = json({
      ok: true,
      status: 'ok',
      endpoint: 'https://draft.test',
      keySource: 'config',
      apiKeyEnv: 'FALLBACK_ENV',
      envMissing: true,
      message: 'Connected via fallback.',
    });
    testBtn.click();
    await drain();
    expect(resultCard.dataset.tone).toBe('success');
    expect(text(resultCard)).toContain('FALLBACK_ENV');

    // Distinct error states: env-missing, auth-failed, unreachable, timeout.
    for (const [status, tone, extra] of [
      ['env-missing', 'warning', { keySource: 'none', apiKeyEnv: 'FALLBACK_ENV', envMissing: true, message: 'not set' }],
      ['auth-failed', 'error', { keySource: 'config', apiKeyEnv: null, envMissing: false, httpStatus: 401, message: '401' }],
      ['unreachable', 'error', { keySource: 'config', apiKeyEnv: null, envMissing: false, message: 'ECONNREFUSED' }],
      ['timeout', 'error', { keySource: 'config', apiKeyEnv: null, envMissing: false, message: 'timed out' }],
    ] as const) {
      nextReply = json({
        ok: false,
        status,
        endpoint: 'https://draft.test',
        ...extra,
      });
      testBtn.click();
      await drain();
      expect(resultCard.hidden).toBe(false);
      expect(resultCard.dataset.tone).toBe(tone);
    }
  });

  test('connection test clears result on apiKeyClear and on Config code -> Form tab sync', async () => {
    const host = makeHost((req) => {
      if (req.method === 'POST' && req.path === '/config/test') {
        return json({
          ok: true,
          status: 'ok',
          endpoint: 'https://magpie.example.com',
          keySource: 'config',
          apiKeyEnv: null,
          envMissing: false,
          message: 'Connected.',
        });
      }
      return respondOk(req);
    });
    start(host);
    await drain();
    await openSettings();

    const testBtn = root.querySelector('#settings-test-connection') as HTMLButtonElement;
    const resultCard = root.querySelector('#settings-test-result') as HTMLElement;
    const keyInput = formInput('#settings-api-key');
    const apiKeyClear = keyInput.parentElement?.querySelectorAll('button')[1] as HTMLButtonElement;
    expect(apiKeyClear).toBeDefined();

    // 1. Run test -> green card appears; clicking apiKeyClear immediately hides it.
    testBtn.click();
    await drain();
    expect(resultCard.hidden).toBe(false);
    expect(resultCard.dataset.tone).toBe('success');

    apiKeyClear.click();
    await tick();
    expect(keyInput.value).toBe('');
    expect(resultCard.hidden).toBe(true);

    // 2. Run test again -> switch to Config code tab, change baseUrl, switch back to Form -> card hides.
    testBtn.click();
    await drain();
    expect(resultCard.hidden).toBe(false);

    (root.querySelector('#settings-raw-tab') as HTMLButtonElement).click();
    await tick();
    const rawEditor = root.querySelector('#settings-raw-editor') as HTMLTextAreaElement;
    setAndFire(rawEditor, rawEditor.value.replace('https://magpie.test', 'https://other.example.com'));
    await tick();

    (root.querySelector('#settings-form-tab') as HTMLButtonElement).click();
    await tick();
    expect(formInput('#settings-base-url').value).toBe('https://other.example.com');
    expect(resultCard.hidden).toBe(true);
  });

  test('in-flight connection test aborts on credential edit/clear/close and never pollutes knownEnvPresence', async () => {
    let resolveTest: ((reply: Reply) => void) | null = null;
    const host = makeHost((req) => {
      if (req.method === 'POST' && req.path === '/config/test') {
        return new Promise<Reply>((resolve) => {
          resolveTest = resolve;
        });
      }
      return respondOk(req);
    });
    start(host);
    await drain();
    await openSettings();

    const testBtn = root.querySelector('#settings-test-connection') as HTMLButtonElement;
    const resultCard = root.querySelector('#settings-test-result') as HTMLElement;
    const envInput = formInput('#settings-api-key-env');
    const sourceEl = root.querySelector('#settings-key-source') as HTMLElement;

    // Set an unseen env var name and start a slow test.
    setAndFire(envInput, 'SLOW_ENV_KEY');
    await tick();
    expect(sourceEl.dataset.source).toBe('draft');

    testBtn.click();
    await tick();
    expect(testBtn.disabled).toBe(true);
    expect(text(testBtn)).toBe('Testing…');
    expect(resultCard.hidden).toBe(false);
    expect(resolveTest).not.toBeNull();

    // Edit credentials while the test is still in-flight: button unlocks immediately and card hides.
    setAndFire(envInput, 'NEW_ENV_KEY');
    await tick();
    expect(testBtn.disabled).toBe(false);
    expect(text(testBtn)).toBe('Test connection');
    expect(resultCard.hidden).toBe(true);

    // Resolve the stale in-flight test claiming SLOW_ENV_KEY is present.
    const staleResolve = resolveTest as unknown as (reply: Reply) => void;
    resolveTest = null;
    staleResolve(
      json({
        ok: true,
        status: 'ok',
        endpoint: 'https://magpie.example.com',
        keySource: 'env',
        apiKeyEnv: 'SLOW_ENV_KEY',
        envMissing: false,
        message: 'Connected.',
      }),
    );
    await drain();

    // Stale response must be ignored: result card remains hidden and SLOW_ENV_KEY is still unknown (draft).
    expect(resultCard.hidden).toBe(true);
    setAndFire(envInput, 'SLOW_ENV_KEY');
    await tick();
    expect(sourceEl.dataset.source).toBe('draft');

    // Start another in-flight test, then close the modal before it settles.
    testBtn.click();
    await tick();
    expect(testBtn.disabled).toBe(true);
    expect(resolveTest).not.toBeNull();

    (root.querySelector('.settings-close') as HTMLButtonElement).click();
    await tick();
    const discardBtn = noticeButtons().find(
      (button) => button.textContent === 'Discard changes',
    ) as HTMLButtonElement;
    expect(discardBtn).toBeDefined();
    discardBtn.click();
    await tick();
    const lateCloseResolve = resolveTest as unknown as (reply: Reply) => void;
    resolveTest = null;
    lateCloseResolve(
      json({
        ok: true,
        status: 'ok',
        endpoint: 'https://magpie.example.com',
        keySource: 'env',
        apiKeyEnv: 'SLOW_ENV_KEY',
        envMissing: false,
        message: 'Connected.',
      }),
    );
    await drain();
    expect(resultCard.hidden).toBe(true);
  });

  test('connection test validation error avoids save copy and clears when re-tested cleanly', async () => {
    const host = makeHost((req) => {
      if (req.method === 'POST' && req.path === '/config/test') {
        return json({
          ok: true,
          status: 'ok',
          endpoint: 'https://magpie.example.com',
          keySource: 'config',
          apiKeyEnv: null,
          envMissing: false,
          message: 'Connected.',
        });
      }
      return respondOk(req);
    });
    start(host);
    await drain();
    await openSettings();

    const testBtn = root.querySelector('#settings-test-connection') as HTMLButtonElement;
    const resultCard = root.querySelector('#settings-test-result') as HTMLElement;
    const baseUrlInput = formInput('#settings-base-url');

    // Invalid baseUrl -> footer shows test-specific validation copy, NOT "nothing was saved".
    setAndFire(baseUrlInput, 'http://remote.example.com');
    await tick();
    testBtn.click();
    await tick();
    expect(actionStatusText()).toContain('Fix the highlighted connection fields before testing.');
    expect(actionStatusText()).not.toContain('nothing was saved');
    expect(resultCard.hidden).toBe(true);

    // Fix baseUrl and re-test -> stale validation status clears and green success card renders.
    setAndFire(baseUrlInput, 'https://magpie.example.com');
    await tick();
    testBtn.click();
    await drain();
    expect(actionStatusText()).toBe('');
    expect(resultCard.hidden).toBe(false);
    expect(resultCard.dataset.tone).toBe('success');
  });

  test('connection test renders upstream HTTP status without duplication and dedicated 429 copy', async () => {
    let nextReply: Reply = json({
      ok: false,
      status: 'upstream-error',
      endpoint: 'https://magpie.example.com',
      keySource: 'config',
      apiKeyEnv: null,
      envMissing: false,
      httpStatus: 500,
      errorKind: 'upstream-status',
      message: 'Gateway returned HTTP 500.',
    });
    const host = makeHost((req) => {
      if (req.method === 'POST' && req.path === '/config/test') return nextReply;
      return respondOk(req);
    });
    start(host);
    await drain();
    await openSettings();

    const testBtn = root.querySelector('#settings-test-connection') as HTMLButtonElement;
    const resultCard = root.querySelector('#settings-test-result') as HTMLElement;

    // 1. Upstream HTTP 500 renders HTTP 500 once.
    testBtn.click();
    await drain();
    expect(resultCard.hidden).toBe(false);
    expect(resultCard.dataset.tone).toBe('error');
    const title500 = text(resultCard.querySelector('.connection-test-title'));
    expect(title500).toContain('HTTP 500');
    expect(title500.match(/HTTP 500/g)?.length).toBe(1);

    // 2. Upstream HTTP 429 renders manual-test rate-limit copy (no auto-refresh pause mention, single HTTP 429).
    nextReply = json({
      ok: false,
      status: 'upstream-error',
      endpoint: 'https://magpie.example.com',
      keySource: 'config',
      apiKeyEnv: null,
      envMissing: false,
      httpStatus: 429,
      errorKind: 'upstream-rate-limited',
      message: 'Rate limited.',
    });
    testBtn.click();
    await drain();
    const title429 = text(resultCard.querySelector('.connection-test-title'));
    expect(title429).toContain('HTTP 429');
    expect(title429.match(/HTTP 429/g)?.length).toBe(1);
    expect(title429.toLowerCase()).not.toContain('auto-refresh');
  });

  test('connection test in zh-CN renders dedicated 429 copy and HTTP 502 status without duplication', async () => {
    let nextReply: Reply = json({
      ok: false,
      status: 'upstream-error',
      endpoint: 'https://magpie.example.com',
      keySource: 'config',
      apiKeyEnv: null,
      envMissing: false,
      httpStatus: 429,
      errorKind: 'upstream-rate-limited',
      message: 'Rate limited.',
    });
    const host = makeHost((req) => {
      if (req.method === 'POST' && req.path === '/config/test') return nextReply;
      return respondOk(req);
    });
    start(host, { locale: 'zh-CN' });
    await drain();
    await openSettings();

    const zhTestBtn = root.querySelector('#settings-test-connection') as HTMLButtonElement;
    const zhResultCard = root.querySelector('#settings-test-result') as HTMLElement;

    zhTestBtn.click();
    await drain();
    const zhTitle429 = text(zhResultCard.querySelector('.connection-test-title'));
    expect(zhTitle429).toContain('HTTP 429');
    expect(zhTitle429).not.toContain('自动刷新');

    nextReply = json({
      ok: false,
      status: 'upstream-error',
      endpoint: 'https://magpie.example.com',
      keySource: 'config',
      apiKeyEnv: null,
      envMissing: false,
      httpStatus: 502,
      errorKind: 'upstream-status',
      message: 'Bad Gateway.',
    });
    zhTestBtn.click();
    await drain();
    const zhTitle502 = text(zhResultCard.querySelector('.connection-test-title'));
    expect(zhTitle502).toContain('HTTP 502');
    expect(zhTitle502.match(/HTTP 502/g)?.length).toBe(1);
  });

  test('zh-CN localizes unreadable file notices and unavailable host.storage', async () => {
    const unreadableConfig = configReport({
      present: false,
      validity: 'unreadable',
      issue: {
        kind: 'unreadable',
        code: 'config.fileNotRegular',
        message: 'The config path is not a regular file.',
      },
      issues: [
        {
          field: 'document',
          kind: 'unreadable',
          code: 'config.fileNotRegular',
          message: 'The config path is not a regular file.',
        },
      ],
    });
    const hostUnreadable = makeHost((request) => {
      if (request.path === '/config') return json(unreadableConfig);
      if (request.path === '/config/raw') return json(rawReport(unreadableConfig));
      return respondOk(request);
    });
    (hostUnreadable.client as { storage?: unknown }).storage = undefined;
    start(hostUnreadable, { locale: 'zh-CN' });
    await drain();
    await openSettings();

    const notices = noticeTexts().join('\n');
    expect(notices).toContain('配置路径不是普通文件。');
    expect(notices).not.toContain('The config path is not a regular file.');
    expect(notices).toContain('扩展存储不可用。');
    expect(notices).not.toContain('Extension storage is unavailable.');
  });

  test('zh-CN localizes raw config syntax with line/column, duplicate keys, non-object root, and field errors', async () => {
    const host = makeHost();
    start(host, { locale: 'zh-CN' });
    await drain();
    await openSettings();
    (buttonWith('配置代码') as HTMLButtonElement).click();
    await drain();
    const editor = root.querySelector('.raw-editor') as HTMLTextAreaElement;

    const zhCases: Array<[string, string[], string[]]> = [
      ['{\n  "baseUrl": "https://magpie.test"\n  "refreshSeconds": 60\n}', ['第 3 行第 3 列', '缺少逗号'], ['CommaExpected']],
      ['{"baseUrl": "https://magpie.test",}', ['第 1 行', '缺少属性名'], ['PropertyNameExpected']],
      ['{"baseUrl": "https://a.test", "baseUrl": "https://b.test"}', ['重复的顶层键', 'baseUrl'], ['repeats top-level']],
      ['[1, 2]', ['根节点必须为 JSON 对象'], ['JSON object']],
      ['{"providerIcons": {"claude": ""}}', ['厂商图标映射的值必须为 1 到 80 个字符的非空文本。'], ['providerIcons']],
      ['{"lowQuotaThresholds": {"claude": 150}}', ['低配额预警阈值必须为 0 到 100 之间的数字。'], ['lowQuotaThresholds']],
    ];
    for (const [draft, mustContain, mustNotContain] of zhCases) {
      setAndFire(editor, draft);
      (root.querySelector('.raw-validate-btn') as HTMLButtonElement).click();
      await tick();
      const body = text(root.querySelector('.raw-validation-body'));
      for (const expected of mustContain) expect(body).toContain(expected);
      for (const forbidden of mustNotContain) expect(body).not.toContain(forbidden);
    }
  });
});

describe('quota render signature skip and deferred config DOM refresh', () => {
  const captureAutoRefresh = (): {
    trigger: () => Promise<void>;
    restore: () => void;
  } => {
    let autoRefresh: (() => void) | null = null;
    const originalSetInterval = window.setInterval;
    window.setInterval = ((fn: TimerHandler) => {
      if (typeof fn === 'function') autoRefresh = fn as () => void;
      return 1;
    }) as unknown as typeof window.setInterval;
    return {
      trigger: async () => {
        expect(autoRefresh).not.toBeNull();
        autoRefresh?.();
        await drain();
      },
      restore: () => {
        window.setInterval = originalSetInterval;
      },
    };
  };

  test('skips DOM rebuild and pre-quota DOM traversal on identical kept=true snapshot polls while updating quota stamp', async () => {
    const timer = captureAutoRefresh();
    try {
      let currentConfig = configReport();
      let currentQuotas = quotaReport({ kept: true, throttled: false, stale: false });
      const host = makeHost((request) => {
        if (request.path === '/v1/magpie/snapshot') {
          return json(
            snapshotReport({
              config: currentConfig,
              usage: { ok: true, value: usageReport(request.query?.period ?? 'today') },
              quotas: { ok: true, value: currentQuotas },
            }),
          );
        }
        return respondOk(request);
      });

      start(host);
      await drain();

      const quotaListEl = root.querySelector<HTMLElement>('.quotas')!;
      const cardsBefore = [...quotaListEl.querySelectorAll<HTMLElement>('.quo-card')];
      expect(cardsBefore.length).toBeGreaterThan(0);

      // Spy on quotaList.querySelectorAll to confirm loadSnapshot does not
      // traverse .quo-logo / .quo-card / .q-win before applyQuotaReport().
      const originalQueryAll = quotaListEl.querySelectorAll.bind(quotaListEl);
      const queriedSelectors: string[] = [];
      quotaListEl.querySelectorAll = ((selector: string) => {
        queriedSelectors.push(selector);
        return originalQueryAll(selector);
      }) as typeof quotaListEl.querySelectorAll;

      // Update stamp-only metadata (throttled: true) while keeping cards & config identical.
      currentQuotas = quotaReport({ kept: true, throttled: true, stale: false });
      await timer.trigger();

      quotaListEl.querySelectorAll = originalQueryAll;

      const cardsAfter = [...quotaListEl.querySelectorAll<HTMLElement>('.quo-card')];
      expect(cardsAfter.length).toBe(cardsBefore.length);
      for (let index = 0; index < cardsBefore.length; index += 1) {
        expect(cardsAfter[index] === cardsBefore[index]).toBe(true);
      }
      expect(queriedSelectors).not.toContain('.quo-logo');
      expect(queriedSelectors).not.toContain('.quo-card');
      expect(queriedSelectors).not.toContain('.q-win');
      expect(text(quotaListEl.parentElement?.querySelector('.stamp:not(.stamp-error):not(.stamp-stale)') ?? null)).toContain('throttled');
    } finally {
      timer.restore();
    }
  });

  test('standalone loadConfig still refreshes logos and low-quota indicators in place', async () => {
    const cards: QuotaCard[] = [
      {
        name: 'Claude',
        provider: 'r-magpie/claude',
        icon: null,
        user: null,
        kind: 'plan',
        plan: 'Pro',
        balance: null,
        windows: [
          {
            name: '5 hours',
            used: 85,
            remaining: 15,
            amount: null,
            limit: null,
            unit: null,
            display: null,
            resetsAt: null,
            runsOutAt: null,
            runsOut: null,
            unlimited: false,
            pool: null,
          },
        ],
        readAt: null,
        from: null,
        error: null,
      },
      {
        name: 'DeepSeek',
        provider: 'r-magpie/deepseek',
        icon: null,
        user: null,
        kind: 'balance',
        plan: null,
        balance: '¥21.08',
        windows: [],
        readAt: null,
        from: null,
        error: null,
      },
    ];
    let currentConfig = configReport({ providerIcons: {}, lowQuotaThresholds: {} });
    const host = makeHost((request) => {
      if (request.path === '/v1/magpie/snapshot') {
        return json(
          snapshotReport({
            config: currentConfig,
            usage: { ok: true, value: usageReport('today') },
            quotas: { ok: true, value: quotaReport({ cards }) },
          }),
        );
      }
      if (request.path === '/config/order') {
        const body = JSON.parse(request.body ?? '{}') as { order?: string[] };
        currentConfig = configReport({
          cardOrder: body.order ?? [],
          providerIcons: { claude: 'kimi' },
          lowQuotaThresholds: { claude: 20 },
        });
        return json({
          order: body.order ?? [],
          recovery: {
            at: '2026-04-14T10:00:00Z',
            restored: [],
            defaulted: [],
            previousText: 'appended-comments',
          },
        });
      }
      if (request.path === '/config') return json(currentConfig);
      return respondOk(request);
    });

    start(host);
    await drain();

    const claudeCardBefore = root.querySelector<HTMLElement>('.quo-card[data-provider="r-magpie/claude"]')!;
    expect(marks()).toEqual(['claude-color', 'deepseek-color']);
    expect(claudeCardBefore.querySelector('.q-fill')?.getAttribute('data-low')).toBeNull();

    // Keyboard reorder triggers commitOrder(), whose recovery response triggers standalone loadConfig().
    pressKey(0, 'ArrowDown');
    await drain();

    expect(host.requests.some((request) => request.path === '/config')).toBe(true);
    const claudeCardAfter = root.querySelector<HTMLElement>('.quo-card[data-provider="r-magpie/claude"]')!;
    expect(claudeCardAfter === claudeCardBefore).toBe(true);
    expect(marks()).toEqual(['deepseek-color', 'kimi']);
    expect(claudeCardAfter.querySelector('.q-fill')?.getAttribute('data-low')).toBe('true');
    expect(claudeCardAfter.querySelector('.q-win-low')).not.toBeNull();
  });

  test('re-renders when providerIcons, lowQuotaThresholds, cardOrder, locale, relative time, or error recovery change', async () => {
    const timer = captureAutoRefresh();
    const originalNow = Date.now;
    let fakeNow = Date.parse('2026-04-14T10:00:00Z');
    Date.now = () => fakeNow;

    try {
      const baseCards = (): QuotaCard[] => [
        {
          name: 'OpenRouter',
          provider: 'r-magpie/openrouter',
          icon: null,
          user: null,
          kind: 'plan',
          plan: 'Pro',
          balance: null,
          windows: [
            {
              name: '5 hours',
              used: 85,
              remaining: 15,
              amount: null,
              limit: null,
              unit: null,
              display: null,
              resetsAt: '2026-04-14T10:10:00Z',
              runsOutAt: null,
              runsOut: null,
              unlimited: false,
              pool: null,
            },
          ],
          readAt: '2026-04-14T09:58:00Z',
          from: null,
          error: null,
        },
        {
          name: 'DeepSeek',
          provider: 'r-magpie/deepseek',
          icon: null,
          user: null,
          kind: 'balance',
          plan: null,
          balance: '¥21.08',
          windows: [],
          readAt: null,
          from: null,
          error: null,
        },
      ];

      let currentConfig = configReport();
      let failQuotas = false;
      const host = makeHost((request) => {
        if (request.path === '/v1/magpie/snapshot') {
          return json(
            snapshotReport({
              config: currentConfig,
              usage: { ok: true, value: usageReport('today') },
              quotas: failQuotas
                ? { ok: false, error: { kind: 'upstream-network', message: 'offline' } }
                : { ok: true, value: quotaReport({ cards: baseCards() }) },
            }),
          );
        }
        return respondOk(request);
      });

      start(host);
      await drain();

      const windowLines = (): string =>
        [...root.querySelectorAll('.q-line')].map((node) => text(node)).join(' | ');
      expect(marks()).toEqual(['openrouter', 'deepseek-color']);
      expect(root.querySelector('.q-fill')?.getAttribute('data-low')).toBeNull();
      expect(windowLines()).toContain('10m');

      // 1. providerIcons change
      currentConfig = configReport({ providerIcons: { openrouter: 'kimi' } });
      await timer.trigger();
      expect(marks()).toEqual(['kimi', 'deepseek-color']);

      // 2. lowQuotaThresholds change
      currentConfig = configReport({
        providerIcons: { openrouter: 'kimi' },
        lowQuotaThresholds: { openrouter: 20 },
      });
      await timer.trigger();
      expect(root.querySelector('.q-fill')?.getAttribute('data-low')).toBe('true');

      // 3. cardOrder change
      const [firstKey, secondKey] = cardOrderKeys(baseCards());
      currentConfig = configReport({
        providerIcons: { openrouter: 'kimi' },
        lowQuotaThresholds: { openrouter: 20 },
        cardOrder: [secondKey!, firstKey!],
      });
      await timer.trigger();
      expect(cardKeys()).toEqual([secondKey!, firstKey!]);

      // 4. Relative countdown advances across a minute boundary
      fakeNow = Date.parse('2026-04-14T10:02:00Z');
      await timer.trigger();
      expect(windowLines()).toContain('8m');

      // 5. Locale change
      currentConfig = configReport({
        providerIcons: { openrouter: 'kimi' },
        lowQuotaThresholds: { openrouter: 20 },
        cardOrder: [secondKey!, firstKey!],
        language: 'zh-CN',
      });
      await timer.trigger();
      expect(dom.document.documentElement.lang).toBe('zh-CN');
      expect(text(root.querySelector('.q-win-low'))).toBe('低配额');

      // 6. Error -> recovery preserves stale cards and clears stale indicator on recovery
      failQuotas = true;
      await timer.trigger();
      expect(root.querySelector<HTMLElement>('.quota-head-actions .stamp-stale')?.hidden).toBe(false);
      expect(cardKeys()).toEqual([secondKey!, firstKey!]);

      failQuotas = false;
      await timer.trigger();
      expect(root.querySelector<HTMLElement>('.quota-head-actions .stamp-stale')?.hidden).toBe(true);
      expect(cardKeys()).toEqual([secondKey!, firstKey!]);
    } finally {
      Date.now = originalNow;
      timer.restore();
    }
  });

  test('expand/collapse click and keyboard reorder stay in sync without rebuilding DOM on next unchanged poll', async () => {
    const timer = captureAutoRefresh();
    try {
      let committedOrder: string[] = [];
      const host = makeHost((request) => {
        if (request.path === '/v1/magpie/snapshot') {
          return json(
            snapshotReport({
              config: configReport({ cardOrder: committedOrder }),
              usage: { ok: true, value: usageReport('today') },
              quotas: { ok: true, value: quotaReport({ cards: quotaCards() }) },
            }),
          );
        }
        if (request.path === '/config/order') {
          const body = JSON.parse(request.body ?? '{}') as { order?: string[] };
          committedOrder = body.order ?? [];
          return json({ order: committedOrder, recovery: null });
        }
        return respondOk(request);
      });

      start(host);
      await drain();

      const cardsInitial = [...root.querySelectorAll<HTMLElement>('.quo-card')];
      expect(cardsInitial.length).toBe(3);
      expect(cardsInitial[0]?.dataset.open).toBe('true');

      // Collapse first card in place
      summary(0).click();
      expect(cardsInitial[0]?.dataset.open).toBe('false');

      // Unchanged poll keeps the exact same DOM nodes and collapsed state
      await timer.trigger();
      const cardsAfterFoldPoll = [...root.querySelectorAll<HTMLElement>('.quo-card')];
      expect(cardsAfterFoldPoll[0] === cardsInitial[0]).toBe(true);
      expect(cardsAfterFoldPoll[0]?.dataset.open).toBe('false');

      // Keyboard reorder moves card 0 down to index 1 in place
      const firstHandle = root.querySelectorAll<HTMLButtonElement>('.quo-logo')[0]!;
      firstHandle.focus();
      pressKey(0, 'ArrowDown');
      await drain();

      expect(cardKeys()).toEqual([OPENROUTER_KEY, DEEPSEEK_KEY, OPENCODE_KEY]);
      const cardsAfterMove = [...root.querySelectorAll<HTMLElement>('.quo-card')];
      expect(document.activeElement === firstHandle).toBe(true);

      // Next unchanged poll with the committed order keeps all DOM nodes and focus intact
      await timer.trigger();
      const cardsAfterMovePoll = [...root.querySelectorAll<HTMLElement>('.quo-card')];
      expect(cardsAfterMovePoll.length).toBe(3);
      for (let index = 0; index < cardsAfterMove.length; index += 1) {
        expect(cardsAfterMovePoll[index] === cardsAfterMove[index]).toBe(true);
      }
      expect(document.activeElement === firstHandle).toBe(true);
    } finally {
      timer.restore();
    }
  });
});

describe('semantic landmarks and heading hierarchy', () => {
  test('mounts header, main, and footer landmarks with h1-h3 outline and aria-labelledby', async () => {
    const cards: QuotaCard[] = [
      ...quotaCards(),
      {
        provider: 'r-magpie/broken',
        name: 'Broken Provider',
        kind: 'plan',
        plan: null,
        user: null,
        balance: null,
        error: 'quota fetch timed out',
        readAt: null,
        from: null,
        windows: [],
      },
    ];
    const host = makeHost((request) => {
      if (request.path === '/v1/magpie/snapshot') {
        return json(
          snapshotReport({
            quotas: { ok: true, value: quotaReport({ cards }) },
          }),
        );
      }
      return respondSnapshot(request);
    });
    start(host);
    await drain();

    const header = root.querySelector(':scope > header.top') as HTMLElement | null;
    const main = root.querySelector(':scope > main.main') as HTMLElement | null;
    const footer = root.querySelector(':scope > footer.footer') as HTMLElement | null;
    expect(header).not.toBeNull();
    expect(main).not.toBeNull();
    expect(footer).not.toBeNull();
    expect(root.querySelectorAll('main')).toHaveLength(1);
    expect(root.querySelectorAll(':scope > footer')).toHaveLength(1);
    expect(footer!.textContent).toContain('magpie.test');

    // Main wraps toolbar, banner, usageCard, and quotaCard.
    const mainChildren = [...main!.children];
    expect(mainChildren.map((node) => node.className)).toEqual([
      'toolbar',
      'banner',
      'card',
      'card',
    ]);

    // h1 in header.
    const h1 = header!.querySelector('h1.title');
    expect(h1?.textContent).toBe('Magpie Usage');

    // Usage and Quotas cards have h2.label headings wired via aria-labelledby.
    const [usageSection, quotaSection] = main!.querySelectorAll<HTMLElement>(':scope > section.card');
    expect(usageSection).toBeDefined();
    expect(quotaSection).toBeDefined();
    const usageHeadingId = usageSection!.getAttribute('aria-labelledby');
    const quotaHeadingId = quotaSection!.getAttribute('aria-labelledby');
    expect(usageHeadingId).toBeTruthy();
    expect(quotaHeadingId).toBeTruthy();
    const usageHeading = dom.document.getElementById(usageHeadingId!);
    const quotaHeading = dom.document.getElementById(quotaHeadingId!);
    expect(usageHeading?.tagName).toBe('H2');
    expect(usageHeading?.classList.contains('label')).toBe(true);
    expect(quotaHeading?.tagName).toBe('H2');
    expect(quotaHeading?.classList.contains('label')).toBe(true);

    // Every provider quota card exposes an h3 heading wired via aria-labelledby.
    const renderedCards = [...quotaSection!.querySelectorAll<HTMLElement>('section.quo-card')];
    expect(renderedCards).toHaveLength(4);
    for (const card of renderedCards) {
      const headingId = card.getAttribute('aria-labelledby');
      expect(headingId).toBeTruthy();
      const heading = dom.document.getElementById(headingId!);
      expect(heading?.tagName).toBe('H3');
      if (card.classList.contains('quo-error')) {
        expect(heading?.classList.contains('quo-name')).toBe(true);
        expect(heading?.textContent).toBe('Broken Provider');
      } else {
        expect(heading?.classList.contains('quo-heading')).toBe(true);
        const toggle = heading?.querySelector('button.quo-summary');
        expect(toggle).not.toBeNull();
        expect(toggle?.querySelector('h1, h2, h3, h4, h5, h6')).toBeNull();
      }
    }
  });

  test('renders h3 heading with aria-labelledby on quota load error card', async () => {
    const host = makeHost((request) => {
      if (request.path === '/v1/magpie/snapshot') {
        return json(
          snapshotReport({
            quotas: { ok: false, error: { kind: 'upstream-network', message: 'offline' } },
          }),
        );
      }
      return respondSnapshot(request);
    });
    start(host);
    await drain();

    const errorCard = root.querySelector<HTMLElement>('section.quo-card.quo-error');
    expect(errorCard).not.toBeNull();
    const headingId = errorCard!.getAttribute('aria-labelledby');
    expect(headingId).toBeTruthy();
    const heading = dom.document.getElementById(headingId!);
    expect(heading?.tagName).toBe('H3');
    expect(heading?.classList.contains('quo-name')).toBe(true);
  });

  test('toggles inert on header, main, and footer when opening and closing Settings', async () => {
    const host = makeHost();
    start(host);
    await drain();

    const header = root.querySelector(':scope > header.top') as HTMLElement;
    const main = root.querySelector(':scope > main.main') as HTMLElement;
    const footer = root.querySelector(':scope > footer.footer') as HTMLElement;

    for (const landmark of [header, main, footer]) {
      expect(landmark.hasAttribute('inert')).toBe(false);
    }

    await openSettings();
    for (const landmark of [header, main, footer]) {
      expect(landmark.hasAttribute('inert')).toBe(true);
    }

    (buttonWith('Cancel') as HTMLButtonElement).click();
    await tick();
    for (const landmark of [header, main, footer]) {
      expect(landmark.hasAttribute('inert')).toBe(false);
    }
  });

  test('renders Settings modal with strict h2 -> h3 -> h4 outline and wrappable advanced subtitle CSS', async () => {
    const host = makeHost();
    start(host);
    await drain();
    await openSettings();

    const modal = root.querySelector<HTMLElement>('.settings-modal');
    expect(modal).not.toBeNull();
    expect(modal!.getAttribute('aria-labelledby')).toBe('settings-title');

    const headings = [...modal!.querySelectorAll<HTMLElement>('h1, h2, h3, h4, h5, h6')];
    expect(
      headings.map((node) => ({
        tag: node.tagName,
        id: node.id,
        className: node.className,
        text: text(node),
      })),
    ).toEqual([
      { tag: 'H2', id: 'settings-title', className: 'settings-title', text: 'Settings' },
      {
        tag: 'H3',
        id: 'settings-section-connection-title',
        className: 'settings-section-title',
        text: 'Connection & Auth',
      },
      {
        tag: 'H3',
        id: 'settings-section-display-title',
        className: 'settings-section-title',
        text: 'Display & Refresh',
      },
      {
        tag: 'H3',
        id: '',
        className: 'settings-advanced-summary-title',
        text: 'Advanced customization',
      },
      {
        tag: 'H4',
        id: 'settings-provider-icons-label',
        className: 'group-label',
        text: 'Provider icons',
      },
      {
        tag: 'H4',
        id: 'settings-low-quota-thresholds-label',
        className: 'group-label',
        text: 'Low-quota alerts',
      },
      {
        tag: 'H4',
        id: 'settings-card-order-label',
        className: 'group-label',
        text: 'Quota card order',
      },
    ]);

    // Section aria-labelledby bindings stay intact.
    for (const [sectionSelector, expectedId, expectedTag] of [
      ['#settings-section-connection', 'settings-section-connection-title', 'H3'],
      ['#settings-section-display', 'settings-section-display-title', 'H3'],
      ['section.settings-group[aria-labelledby="settings-provider-icons-label"]', 'settings-provider-icons-label', 'H4'],
      [
        'section.settings-group[aria-labelledby="settings-low-quota-thresholds-label"]',
        'settings-low-quota-thresholds-label',
        'H4',
      ],
      ['section.settings-group[aria-labelledby="settings-card-order-label"]', 'settings-card-order-label', 'H4'],
    ] as const) {
      const section = modal!.querySelector<HTMLElement>(sectionSelector);
      expect(section).not.toBeNull();
      const labelledBy = section!.getAttribute('aria-labelledby');
      expect(labelledBy).toBe(expectedId);
      expect(dom.document.getElementById(labelledBy!)?.tagName).toBe(expectedTag);
    }

    // Advanced disclosure remains a collapsed <details> that can toggle open.
    const advanced = modal!.querySelector('#settings-advanced') as HTMLDetailsElement;
    expect(advanced).not.toBeNull();
    expect(advanced.tagName).toBe('DETAILS');
    expect(advanced.open).toBe(false);
    advanced.open = true;
    expect(advanced.open).toBe(true);

    // CSS allows multi-line reflow for .settings-advanced-summary-subtitle and resets heading margins.
    const css = await Bun.file(new URL('../panel/styles.css', import.meta.url)).text();
    const rule = (selector: string): string => {
      const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const match = css.match(new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^}]*)\\}`));
      return match?.[1] ?? '';
    };

    const subtitleRule = rule('.settings-advanced-summary-subtitle');
    expect(subtitleRule).not.toContain('white-space: nowrap');
    expect(subtitleRule).not.toContain('text-overflow: ellipsis');
    expect(subtitleRule).not.toContain('overflow: hidden');
    expect(subtitleRule).toContain('white-space: normal;');
    expect(subtitleRule).toContain('overflow-wrap: anywhere;');

    expect(rule('.settings-advanced-summary-title')).toContain('margin: 0;');
    expect(rule('.field-label,\n.group-label')).toContain('margin: 0;');
  });
});

/* -------------------------------------------------------------------------- */
/* Background visibility polling and deferred rendering                       */
/* -------------------------------------------------------------------------- */

describe('background visibility polling and deferred rendering', () => {
  type ScheduledTimer = { id: number; ms: number; fn: () => void };

  const installTimerSpy = () => {
    const scheduled: ScheduledTimer[] = [];
    const cleared: number[] = [];
    let nextId = 1;
    const originalSetInterval = window.setInterval;
    const originalClearInterval = window.clearInterval;

    window.setInterval = ((fn: TimerHandler, ms?: number) => {
      const id = nextId++;
      if (typeof fn === 'function') {
        scheduled.push({ id, ms: Number(ms ?? 0), fn: fn as () => void });
      }
      return id;
    }) as unknown as typeof window.setInterval;

    window.clearInterval = ((id?: number) => {
      if (typeof id === 'number') cleared.push(id);
    }) as unknown as typeof window.clearInterval;

    return {
      scheduled,
      cleared,
      latest: (): ScheduledTimer => {
        const last = scheduled[scheduled.length - 1];
        if (!last) throw new Error('expected at least one scheduled interval');
        return last;
      },
      restore: () => {
        window.setInterval = originalSetInterval;
        window.clearInterval = originalClearInterval;
      },
    };
  };

  const installVisibilityControl = (initialHidden = false) => {
    let hidden = initialHidden;
    Object.defineProperty(dom.document, 'hidden', {
      configurable: true,
      get: () => hidden,
    });
    return {
      setHidden: (next: boolean) => {
        hidden = next;
        dom.document.dispatchEvent(new dom.Event('visibilitychange'));
      },
    };
  };

  test('effectiveRefreshSeconds computes foreground and throttled hidden intervals', () => {
    expect(effectiveRefreshSeconds(5, false)).toBe(5);
    expect(effectiveRefreshSeconds(5, true)).toBe(300);
    expect(effectiveRefreshSeconds(30, false)).toBe(30);
    expect(effectiveRefreshSeconds(30, true)).toBe(300);
    expect(effectiveRefreshSeconds(60, false)).toBe(60);
    expect(effectiveRefreshSeconds(60, true)).toBe(300);
    expect(effectiveRefreshSeconds(120, false)).toBe(120);
    expect(effectiveRefreshSeconds(120, true)).toBe(600);
  });

  test('switches between foreground and throttled hidden polling intervals on visibilitychange', async () => {
    const timers = installTimerSpy();
    const visibility = installVisibilityControl(false);
    try {
      const host = makeHost((request) => {
        if (request.path === '/v1/magpie/snapshot') {
          return json(
            snapshotReport({
              config: configReport({ refreshSeconds: 30 }),
            }),
          );
        }
        return respondOk(request);
      });

      start(host);
      await drain();

      // Starts at default 60s on ready, then reschedules to configured 30s.
      expect(timers.latest().ms).toBe(30_000);

      // Hiding immediately reschedules to Math.max(30 * 5, 300) = 300s.
      visibility.setHidden(true);
      expect(timers.latest().ms).toBe(300_000);
      expect(timers.cleared.length).toBeGreaterThanOrEqual(2);

      // Returning to visible switches back to foreground 30s.
      visibility.setHidden(false);
      expect(timers.latest().ms).toBe(30_000);
    } finally {
      timers.restore();
    }
  });

  test('updates in-memory snapshot while hidden, defers DOM redraws, and renders cache on visible without overdue catch-up', async () => {
    const timers = installTimerSpy();
    const visibility = installVisibilityControl(false);
    const originalNow = Date.now;
    let now = 1_700_000_000_000;
    Date.now = () => now;

    try {
      let callsCount = 10;
      let cards: QuotaCard[] = quotaCards();
      const host = makeHost((request) => {
        if (request.path === '/v1/magpie/snapshot') {
          const usage = usageReport('today');
          usage.totals.calls = callsCount;
          return json(
            snapshotReport({
              config: configReport({ refreshSeconds: 60 }),
              usage: { ok: true, value: usage },
              quotas: { ok: true, value: quotaReport({ cards }) },
            }),
          );
        }
        return respondOk(request);
      });

      start(host);
      await drain();

      const firstCardBefore = root.querySelector('.quo-card');
      expect(firstCardBefore).not.toBeNull();
      expect([...root.querySelectorAll('.kpi .kpi-value')][2]?.textContent).toBe('10');
      expect(cardKeys()).toEqual([DEEPSEEK_KEY, OPENROUTER_KEY, OPENCODE_KEY]);

      // Hide the panel and prepare updated backend data.
      visibility.setHidden(true);
      expect(timers.latest().ms).toBe(300_000);

      callsCount = 42;
      cards = quotaCards().slice(0, 1);
      host.requests.length = 0;

      // Trigger the low-frequency background timer 20s later.
      now += 20_000;
      timers.latest().fn();
      await drain();

      // Background poll executed, but DOM was NOT redrawn while hidden.
      expect(host.requests.map((r) => r.path)).toEqual(['/v1/magpie/snapshot']);
      expect(root.querySelector('.quo-card')).toBe(firstCardBefore);
      expect([...root.querySelectorAll('.kpi .kpi-value')][2]?.textContent).toBe('10');
      expect(cardKeys()).toEqual([DEEPSEEK_KEY, OPENROUTER_KEY, OPENCODE_KEY]);

      // Return to visible 10s after the background refresh (<= 60s refreshSeconds).
      host.requests.length = 0;
      now += 10_000;
      visibility.setHidden(false);

      // Cached snapshot is painted synchronously without waiting for a new fetch.
      expect([...root.querySelectorAll('.kpi .kpi-value')][2]?.textContent).toBe('42');
      expect(cardKeys()).toEqual([DEEPSEEK_KEY]);
      // Timer switches back to foreground 60s, and no catch-up request is sent.
      expect(timers.latest().ms).toBe(60_000);
      await drain();
      expect(host.requests.length).toBe(0);
    } finally {
      Date.now = originalNow;
      timers.restore();
    }
  });

  test('renders cached snapshot immediately and triggers catch-up refresh when overdue on visible', async () => {
    const timers = installTimerSpy();
    const visibility = installVisibilityControl(false);
    const originalNow = Date.now;
    let now = 1_700_000_000_000;
    Date.now = () => now;

    try {
      let callsCount = 10;
      const catchUp: { release?: () => void } = {};
      const host = makeHost((request) => {
        if (request.path === '/v1/magpie/snapshot') {
          if (callsCount === 99) {
            return new Promise<Reply>((resolve) => {
              catchUp.release = () => {
                const usage = usageReport('today');
                usage.totals.calls = 99;
                resolve(
                  json(
                    snapshotReport({
                      config: configReport({ refreshSeconds: 60 }),
                      usage: { ok: true, value: usage },
                      quotas: { ok: true, value: quotaReport() },
                    }),
                  ),
                );
              };
            });
          }
          const usage = usageReport('today');
          usage.totals.calls = callsCount;
          return json(
            snapshotReport({
              config: configReport({ refreshSeconds: 60 }),
              usage: { ok: true, value: usage },
              quotas: { ok: true, value: quotaReport() },
            }),
          );
        }
        return respondOk(request);
      });

      start(host);
      await drain();
      expect([...root.querySelectorAll('.kpi .kpi-value')][2]?.textContent).toBe('10');

      // Hide and perform one background poll with callsCount = 25.
      visibility.setHidden(true);
      callsCount = 25;
      now += 30_000;
      timers.latest().fn();
      await drain();
      expect([...root.querySelectorAll('.kpi .kpi-value')][2]?.textContent).toBe('10');

      // Advance past refreshSeconds (> 60s since lastRefreshAt) and prepare gated catch-up response.
      callsCount = 99;
      host.requests.length = 0;
      now += 61_000;
      visibility.setHidden(false);

      // Even before the catch-up request resolves, the cached background snapshot (25) is painted.
      expect([...root.querySelectorAll('.kpi .kpi-value')][2]?.textContent).toBe('25');
      expect(timers.latest().ms).toBe(60_000);
      await tick();
      expect(host.requests.map((r) => [r.path, r.query])).toEqual([
        ['/v1/magpie/snapshot', { period: 'today', kept: '1' }],
      ]);

      // Resolve catch-up request and confirm fresh data (99) paints.
      catchUp.release?.();
      await drain();
      expect([...root.querySelectorAll('.kpi .kpi-value')][2]?.textContent).toBe('99');
    } finally {
      Date.now = originalNow;
      timers.restore();
    }
  });

  test('renderConfig respects document.hidden when rescheduling after config changes', async () => {
    const timers = installTimerSpy();
    const visibility = installVisibilityControl(false);
    try {
      let currentRefresh = 60;
      const host = makeHost((request) => {
        if (request.path === '/v1/magpie/snapshot') {
          return json(
            snapshotReport({
              config: configReport({ refreshSeconds: currentRefresh }),
            }),
          );
        }
        return respondOk(request);
      });

      start(host);
      await drain();
      expect(timers.latest().ms).toBe(60_000);

      // Hide panel: switches to 300s.
      visibility.setHidden(true);
      expect(timers.latest().ms).toBe(300_000);

      // Config changes to 120s while hidden: renderConfig must schedule 120 * 5 = 600s, not 120s.
      currentRefresh = 120;
      timers.latest().fn();
      await drain();
      expect(timers.latest().ms).toBe(600_000);

      // Return to visible: switches to the updated foreground interval 120s.
      visibility.setHidden(false);
      expect(timers.latest().ms).toBe(120_000);

      // Config changes to 45s while visible: renderConfig schedules foreground 45s.
      currentRefresh = 45;
      timers.latest().fn();
      await drain();
      expect(timers.latest().ms).toBe(45_000);
    } finally {
      timers.restore();
    }
  });

  test('dispose removes visibilitychange listener and clears the active timer', async () => {
    const timers = installTimerSpy();
    const visibility = installVisibilityControl(false);
    try {
      const host = makeHost();
      const mounted = start(host);
      await drain();

      const activeId = timers.latest().id;
      const scheduledBeforeDispose = timers.scheduled.length;
      host.requests.length = 0;

      mounted.dispose();
      handle = null;

      expect(timers.cleared).toContain(activeId);

      // Subsequent visibility transitions must neither reschedule timers nor fire requests.
      visibility.setHidden(true);
      visibility.setHidden(false);
      await drain();

      expect(timers.scheduled.length).toBe(scheduledBeforeDispose);
      expect(host.requests.length).toBe(0);
    } finally {
      timers.restore();
    }
  });
});

/* -------------------------------------------------------------------------- */
/* Settings row labels, validation bindings, and error live regions           */
/* -------------------------------------------------------------------------- */

describe('settings row labels, validation bindings, and error live regions', () => {
  test('cardOrder, providerIcons, and lowQuotaThresholds row buttons expose contextual localized labels', async () => {
    const cfg = configReport({
      providerIcons: { openrouter: 'kimi' },
      lowQuotaThresholds: { claude: 20 },
      cardOrder: [DEEPSEEK_KEY, OPENROUTER_KEY],
    });
    const host = makeHost((request) => {
      if (request.path === '/config') return json(cfg);
      if (request.path === '/config/raw') return json(rawReport(cfg));
      return respondOk(request);
    });
    start(host);
    await drain();
    await openSettings();

    // Order row buttons name their card and keep compact icon-only presentation.
    const orderRows = [...root.querySelectorAll('.order-item')] as HTMLElement[];
    expect(orderRows.length).toBe(2);
    expect(orderRows[0]?.querySelector('[data-order-action="up"]')?.getAttribute('aria-label')).toBe(
      'Move DeepSeek up',
    );
    expect(orderRows[0]?.querySelector('[data-order-action="down"]')?.getAttribute('aria-label')).toBe(
      'Move DeepSeek down',
    );
    expect(
      orderRows[0]?.querySelector('[data-order-action="remove"]')?.getAttribute('aria-label'),
    ).toBe('Remove DeepSeek');
    expect(orderRows[1]?.querySelector('[data-order-action="up"]')?.getAttribute('aria-label')).toBe(
      'Move OpenRouter up',
    );

    // Provider icon mapping delete button names the provider, or the 1-based row number when blank.
    const mappingDeleteBtns = () =>
      [...root.querySelectorAll<HTMLButtonElement>('.mapping-row .delete-row')];
    expect(mappingDeleteBtns()[0]?.getAttribute('aria-label')).toBe('Delete mapping for openrouter');

    (buttonWith('Add mapping') as HTMLButtonElement).click();
    await tick();
    (buttonWith('Add mapping') as HTMLButtonElement).click();
    await tick();
    expect(mappingDeleteBtns().map((btn) => btn.getAttribute('aria-label'))).toEqual([
      'Delete mapping for openrouter',
      'Delete mapping row 2',
      'Delete mapping row 3',
    ]);

    // Typing a provider updates that row's delete label immediately.
    const secondMappingProvider = root.querySelectorAll<HTMLInputElement>(
      '.mapping-row .mapping-provider input',
    )[1] as HTMLInputElement;
    setAndFire(secondMappingProvider, 'openai');
    await tick();
    expect(mappingDeleteBtns()[1]?.getAttribute('aria-label')).toBe('Delete mapping for openai');

    // Deleting row 1 re-indexes remaining blank rows.
    mappingDeleteBtns()[0]?.click();
    await tick();
    expect(mappingDeleteBtns().map((btn) => btn.getAttribute('aria-label'))).toEqual([
      'Delete mapping for openai',
      'Delete mapping row 2',
    ]);

    // Low-quota threshold delete buttons follow the same contextual pattern.
    const thresholdDeleteBtns = () =>
      [...root.querySelectorAll<HTMLButtonElement>('.threshold-row .delete-row')];
    expect(thresholdDeleteBtns()[0]?.getAttribute('aria-label')).toBe('Delete threshold for claude');
    (buttonWith('Add threshold') as HTMLButtonElement).click();
    await tick();
    expect(thresholdDeleteBtns()[1]?.getAttribute('aria-label')).toBe('Delete threshold row 2');

    // Switching host locale to zh-CN updates all contextual row labels.
    host.emitReady({ locale: 'zh-CN' });
    await drain();
    expect(
      root.querySelector('.order-item [data-order-action="up"]')?.getAttribute('aria-label'),
    ).toBe('上移 DeepSeek');
    expect(
      root.querySelector('.order-item [data-order-action="down"]')?.getAttribute('aria-label'),
    ).toBe('下移 DeepSeek');
    expect(
      root.querySelector('.order-item [data-order-action="remove"]')?.getAttribute('aria-label'),
    ).toBe('移除 DeepSeek');
    expect(mappingDeleteBtns().map((btn) => btn.getAttribute('aria-label'))).toEqual([
      '删除 openai 映射',
      '删除第 2 行映射',
    ]);
    expect(thresholdDeleteBtns().map((btn) => btn.getAttribute('aria-label'))).toEqual([
      '删除 claude 阈值',
      '删除第 2 行阈值',
    ]);
  });

  test('providerIcons, lowQuotaThresholds, and cardOrder validation errors link aria-invalid and aria-describedby and clear on reset', async () => {
    const cfg = configReport({
      providerIcons: { openrouter: 'kimi' },
      lowQuotaThresholds: { claude: 20 },
    });
    const host = makeHost((request) => {
      if (request.path === '/config') return json(cfg);
      if (request.path === '/config/raw') return json(rawReport(cfg));
      return respondOk(request);
    });
    start(host);
    await drain();
    await openSettings();

    const providerErr = root.querySelector('#settings-provider-icons-error') as HTMLElement;
    const thresholdErr = root.querySelector('#settings-low-quota-thresholds-error') as HTMLElement;
    const orderErr = root.querySelector('#settings-card-order-error') as HTMLElement;
    expect(providerErr).not.toBeNull();
    expect(thresholdErr).not.toBeNull();
    expect(orderErr).not.toBeNull();

    // Duplicate providerIcons entry flags the duplicate provider input and focuses it.
    (buttonWith('Add mapping') as HTMLButtonElement).click();
    await tick();
    const mappingRows = [...root.querySelectorAll('.mapping-row')];
    const dupProvider = mappingRows[1]?.querySelector('.mapping-provider input') as HTMLInputElement;
    const dupIcon = mappingRows[1]?.querySelector('.mapping-icon input') as HTMLInputElement;
    setAndFire(dupProvider, 'openrouter');
    setAndFire(dupIcon, 'deepseek');

    // Invalid lowQuotaThresholds value flags the threshold input.
    const thresholdInput = root.querySelector(
      '.threshold-row .mapping-threshold input',
    ) as HTMLInputElement;
    setAndFire(thresholdInput, '150');

    (buttonWith('Save') as HTMLButtonElement).click();
    await tick();

    expect(providerErr.hidden).toBe(false);
    expect(dupProvider.getAttribute('aria-invalid')).toBe('true');
    expect(dupProvider.getAttribute('aria-describedby')).toBe('settings-provider-icons-error');
    expect(same(dom.document.activeElement, dupProvider)).toBe(true);

    expect(thresholdErr.hidden).toBe(false);
    expect(thresholdInput.getAttribute('aria-invalid')).toBe('true');
    expect(thresholdInput.getAttribute('aria-describedby')).toBe(
      'settings-low-quota-thresholds-error',
    );

    const status = root.querySelector('.action-status') as HTMLElement;
    expect(status.getAttribute('role')).toBe('alert');
    expect(status.getAttribute('aria-live')).toBe('assertive');

    // Fix both errors and switch to Config code tab: clearFormErrors removes aria-invalid and aria-describedby.
    setAndFire(dupProvider, 'openai');
    setAndFire(thresholdInput, '25');
    (buttonWith('Config code') as HTMLButtonElement).click();
    await tick();

    expect(providerErr.hidden).toBe(true);
    expect(thresholdErr.hidden).toBe(true);
    expect(dupProvider.hasAttribute('aria-invalid')).toBe(false);
    expect(dupProvider.hasAttribute('aria-describedby')).toBe(false);
    expect(thresholdInput.hasAttribute('aria-invalid')).toBe(false);
    expect(thresholdInput.hasAttribute('aria-describedby')).toBe(false);

    expect(orderErr.hidden).toBe(true);
  });

  test('cardOrder validation error links populateOrderButton to #settings-card-order-error and clears on reset', async () => {
    const badOrderConfig = configReport({ cardOrder: [''] });
    const host = makeHost((request) => {
      if (request.path === '/config') return json(badOrderConfig);
      if (request.path === '/config/raw') return json(rawReport(badOrderConfig));
      return respondOk(request);
    });
    start(host);
    await drain();
    await openSettings();

    const orderErr = root.querySelector('#settings-card-order-error') as HTMLElement;
    const fillBtn = buttonWith('Fill from current cards') as HTMLButtonElement;
    (buttonWith('Save') as HTMLButtonElement).click();
    await tick();

    expect(orderErr.hidden).toBe(false);
    expect(fillBtn.getAttribute('aria-invalid')).toBe('true');
    expect(fillBtn.getAttribute('aria-describedby')).toBe('settings-card-order-error');
    expect(same(dom.document.activeElement, fillBtn)).toBe(true);

    // Clearing order and switching to Config code clears the cardOrder error attributes.
    (buttonWith('Clear all') as HTMLButtonElement).click();
    await tick();
    (buttonWith('Config code') as HTMLButtonElement).click();
    await tick();
    expect(orderErr.hidden).toBe(true);
    expect(fillBtn.hasAttribute('aria-invalid')).toBe(false);
    expect(fillBtn.hasAttribute('aria-describedby')).toBe(false);
  });

  test('banner, actionStatus, settingsNotices, and quotaOrderNote expose alert live regions on error', async () => {
    let failUsage = true;
    let failRaw = true;
    const host = makeHost((request) => {
      if (request.path === '/v1/magpie/usage' && failUsage) {
        return json({ error: { kind: 'upstream-network', message: 'gateway unreachable' } }, 502);
      }
      if (request.path === '/config/raw' && failRaw) {
        return json({ error: { kind: 'internal', message: 'disk read failed' } }, 500);
      }
      if (request.path === '/config/order') {
        return json({ error: { kind: 'internal', message: 'config is read-only' } }, 500);
      }
      return respondOk(request);
    });
    start(host);
    await drain();

    // Error banner switches to role="alert" / aria-live="assertive".
    const bannerEl = banner();
    expect(bannerEl.hidden).toBe(false);
    expect(bannerEl.getAttribute('role')).toBe('alert');
    expect(bannerEl.getAttribute('aria-live')).toBe('assertive');

    // Recovering usage clears the banner and restores role="status" / aria-live="polite".
    failUsage = false;
    (root.querySelector('.refresh-slot button') as HTMLButtonElement).click();
    await drain();
    expect(bannerEl.hidden).toBe(true);
    expect(bannerEl.getAttribute('role')).toBe('status');
    expect(bannerEl.getAttribute('aria-live')).toBe('polite');

    // Failed quota card reorder exposes role="alert" with full inline error detail without hover and announces in quotaLive.
    pressKey(0, 'ArrowDown');
    await tick();
    const orderNote = root.querySelector('.stamp-error') as HTMLElement;
    expect(orderNote.hidden).toBe(false);
    expect(orderNote.getAttribute('role')).toBe('alert');
    expect(orderNote.getAttribute('aria-live')).toBe('assertive');
    expect(orderNote.getAttribute('aria-atomic')).toBe('true');
    expect(text(orderNote)).toBe('Order not saved: config is read-only');
    expect(orderNote.title).toBe('');
    expect(orderNote.getAttribute('aria-label')).toBeNull();
    expect(text(root.querySelector('.quota-live'))).toBe('Order not saved: config is read-only');

    // Settings notices container has live-region attributes and error notices use role="alert".
    await openSettings();
    const notices = root.querySelector('.settings-notices') as HTMLElement;
    expect(notices.getAttribute('role')).toBe('status');
    expect(notices.getAttribute('aria-live')).toBe('polite');
    const errorNotice = notices.querySelector('.settings-notice[data-tone="error"]') as HTMLElement;
    expect(errorNotice).not.toBeNull();
    expect(errorNotice.getAttribute('role')).toBe('alert');

    // Action status defaults to role="status" when neutral/empty.
    const status = root.querySelector('.action-status') as HTMLElement;
    expect(status.getAttribute('role')).toBe('status');
    expect(status.getAttribute('aria-live')).toBe('polite');

    // Recover /config/raw and verify error notice disappears cleanly.
    failRaw = false;
    (buttonWith('Check again') as HTMLButtonElement).click();
    await drain();
    expect(notices.querySelector('.settings-notice[data-tone="error"]')).toBeNull();
  });
});

describe('stale-while-error, aggregated health, inline recovery, and rate-limit backoff', () => {
  test('retains KPIs, chart, and quota cards with stale markers on transient failure and recovers on Retry', async () => {
    let failSnapshot = false;
    const host = makeHost((request) => {
      if (request.path === '/v1/magpie/snapshot') {
        if (failSnapshot) {
          return json(
            snapshotReport({
              usage: {
                ok: false,
                error: { kind: 'upstream-timeout', message: 'timeout', endpoint: 'https://gw.example' },
              },
              quotas: {
                ok: false,
                error: { kind: 'upstream-timeout', message: 'timeout', endpoint: 'https://gw.example' },
              },
            }),
          );
        }
        return json(snapshotReport());
      }
      return respondOk(request);
    });

    start(host);
    await drain();

    const kpisBefore = [...root.querySelectorAll('.kpi .kpi-value')].map((n) => n.textContent);
    const barsBefore = root.querySelectorAll('.chart .bar').length;
    const cardsBefore = [...root.querySelectorAll('.quo-card .quo-name')].map((n) => n.textContent);
    expect(kpisBefore).toEqual(['3.5k', '66.7%', '10', '≈$1.23', '3.5']);
    expect(barsBefore).toBeGreaterThan(0);
    expect(cardsBefore).toEqual(['DeepSeek', 'OpenRouter', 'OpenCode Go']);
    expect(text(badge())).toBe('ready');

    // Trigger transient failure via manual refresh.
    failSnapshot = true;
    (root.querySelector('.refresh-slot button') as HTMLButtonElement).click();
    await drain();

    // All previously loaded data is preserved.
    expect([...root.querySelectorAll('.kpi .kpi-value')].map((n) => n.textContent)).toEqual(kpisBefore);
    expect(root.querySelectorAll('.chart .bar').length).toBe(barsBefore);
    expect([...root.querySelectorAll('.quo-card .quo-name')].map((n) => n.textContent)).toEqual(cardsBefore);

    // Stale markers, degraded badge, and warning banner with Retry are shown.
    const staleBadges = [...root.querySelectorAll<HTMLElement>('.stamp-stale')];
    expect(staleBadges.length).toBe(2);
    expect(staleBadges.every((node) => !node.hidden)).toBe(true);
    expect(text(badge())).toBe('degraded');
    expect(badge().getAttribute('data-tone')).toBe('warning');
    expect(banner().hidden).toBe(false);
    expect(banner().dataset.tone).toBe('warning');
    expect(text(bannerText())).toContain('https://gw.example');

    // Click inline Retry to recover.
    failSnapshot = false;
    (root.querySelector('.banner-retry') as HTMLButtonElement).click();
    await drain();

    expect(banner().hidden).toBe(true);
    expect(staleBadges.every((node) => node.hidden)).toBe(true);
    expect(text(badge())).toBe('ready');
    expect(badge().getAttribute('data-tone')).toBe('success');
  });

  test('clears old endpoint data when endpointChanged is true and new endpoint fails', async () => {
    let failNewEndpoint = false;
    const host = makeHost((request) => {
      if (request.path === '/v1/magpie/snapshot') {
        if (failNewEndpoint) {
          return json(
            snapshotReport({
              config: configReport({ baseUrl: 'https://new-gw.example', host: 'new-gw.example', loopback: false }),
              usage: {
                ok: false,
                error: { kind: 'upstream-unauthorized', status: 401, message: 'unauthorized', endpoint: 'https://new-gw.example' },
              },
              quotas: {
                ok: false,
                error: { kind: 'upstream-unauthorized', status: 401, message: 'unauthorized', endpoint: 'https://new-gw.example' },
              },
            }),
          );
        }
        return json(snapshotReport());
      }
      if (request.method === 'POST' && request.path === '/config/save') {
        failNewEndpoint = true;
        return json({ ok: true, revision: 'rev-2' });
      }
      return respondOk(request);
    });

    start(host);
    await drain();
    expect([...root.querySelectorAll('.kpi .kpi-value')][0]?.textContent).toBe('3.5k');
    expect(root.querySelectorAll('.quo-card .quo-name').length).toBe(3);

    await openSettings();
    setAndFire(formInput('#settings-base-url'), 'https://new-gw.example');
    await tick();
    (root.querySelector('.settings-action-primary') as HTMLButtonElement).click();
    await drain();

    // Old endpoint KPIs and quota cards must be cleared; first-load error card is shown.
    expect([...root.querySelectorAll('.kpi .kpi-value')].map((n) => n.textContent)).toEqual(['—', '—', '—', '—', '—']);
    expect(root.querySelectorAll('.quo-card.quo-error').length).toBe(1);
    expect(root.querySelector('.quo-error .quo-retry')).not.toBeNull();
    expect(root.querySelector('.quo-error .quo-open-settings')).not.toBeNull();
    expect(text(badge())).toBe('error');
    expect(text(root.querySelector('.panel-toast'))).toContain('refreshing data failed');
  });

  test('preserves config error banner and degraded badge when usage succeeds in snapshot', async () => {
    const host = makeHost((request) => {
      if (request.path === '/v1/magpie/snapshot') {
        return json({
          config: { invalidShape: true },
          usage: { ok: true, value: usageReport('today') },
          quotas: { ok: true, value: quotaReport({ kept: true }) },
        });
      }
      return respondOk(request);
    });

    start(host);
    await drain();

    expect([...root.querySelectorAll('.kpi .kpi-value')][0]?.textContent).toBe('3.5k');
    expect(banner().hidden).toBe(false);
    expect(text(bannerText())).toBe('The local service returned configuration data in an unexpected format.');
    expect(text(badge())).toBe('degraded');
    expect(badge().getAttribute('data-tone')).toBe('warning');
  });

  test('deduplicates HTTP 401/403 status codes, displays endpoint, and opens settings from banner', async () => {
    const host = makeHost((request) => {
      if (request.path === '/v1/magpie/snapshot') {
        return json(
          snapshotReport({
            usage: {
              ok: false,
              error: {
                kind: 'upstream-unauthorized',
                status: 401,
                message: 'unauthorized',
                endpoint: 'https://auth-gw.example',
              },
            },
            quotas: {
              ok: false,
              error: {
                kind: 'upstream-forbidden',
                status: 403,
                message: 'forbidden',
                endpoint: 'https://auth-gw.example',
              },
            },
          }),
        );
      }
      return respondOk(request);
    });

    start(host);
    await drain();

    const msg = text(bannerText());
    expect(msg.match(/HTTP 401/g)?.length).toBe(1);
    expect(msg.match(/HTTP 403/g)?.length).toBe(1);
    expect(msg).toContain('https://auth-gw.example');

    const openBtn = root.querySelector('.banner-settings') as HTMLButtonElement;
    expect(openBtn.hidden).toBe(false);
    openBtn.click();
    await drain();
    expect((root.querySelector('#settings-layer') as HTMLElement).hidden).toBe(false);
  });

  test('serializes saveSettings reload behind an in-flight cycle and shows failure toast when reload fails', async () => {
    let releaseFirstSnapshot!: () => void;
    const firstSnapshotGate = new Promise<void>((resolve) => {
      releaseFirstSnapshot = resolve;
    });
    let snapshotCalls = 0;
    let inFlight = 0;
    let maxConcurrent = 0;
    let failNextConfig = false;

    const host = makeHost(async (request) => {
      if (request.path === '/v1/magpie/snapshot') {
        snapshotCalls += 1;
        inFlight += 1;
        maxConcurrent = Math.max(maxConcurrent, inFlight);
        try {
          if (snapshotCalls === 2) {
            await firstSnapshotGate;
          }
          return json(snapshotReport());
        } finally {
          inFlight -= 1;
        }
      }
      if (request.path === '/config' && failNextConfig) {
        return json({ error: { kind: 'internal', message: 'boom' } }, 500);
      }
      if (request.method === 'POST' && request.path === '/config/save') {
        failNextConfig = true;
        return json({ ok: true, revision: 'rev-next' });
      }
      return respondOk(request);
    });

    start(host);
    await drain();
    expect(snapshotCalls).toBe(1);

    await openSettings();
    setAndFire(formInput('#settings-refresh'), '45');
    await tick();

    // Start a manual refresh that stays in flight while saveSettings runs.
    (root.querySelector('.refresh-slot button') as HTMLButtonElement).click();
    await tick();

    // Click Save; it saves immediately and then waits for the in-flight snapshot before reloading config.
    (root.querySelector('.settings-action-primary') as HTMLButtonElement).click();
    await tick();
    expect(maxConcurrent).toBe(1);

    releaseFirstSnapshot();
    await drain();

    expect(maxConcurrent).toBe(1);
    expect(text(root.querySelector('.panel-toast'))).toContain('refreshing data failed');
  });

  test('displays 429 wait hint, pauses auto-polling during Retry-After backoff, and still allows manual Retry', async () => {
    let intervalCallback: (() => void) | null = null;
    const origSetInterval = window.setInterval;
    const origClearInterval = window.clearInterval;
    window.setInterval = ((fn: () => void) => {
      intervalCallback = fn;
      return 12345 as unknown as ReturnType<typeof window.setInterval>;
    }) as typeof window.setInterval;
    window.clearInterval = (() => {}) as typeof window.clearInterval;

    try {
      let rateLimited = false;
      let snapshotCalls = 0;
      const host = makeHost((request) => {
        if (request.path === '/v1/magpie/snapshot') {
          snapshotCalls += 1;
          if (rateLimited) {
            return json(
              snapshotReport({
                usage: {
                  ok: false,
                  error: {
                    kind: 'upstream-rate-limited',
                    status: 429,
                    retryAfterSeconds: 120,
                    message: 'rate limited',
                    endpoint: 'https://gw.example',
                  },
                },
                quotas: {
                  ok: false,
                  error: {
                    kind: 'upstream-rate-limited',
                    status: 429,
                    retryAfterSeconds: 120,
                    message: 'rate limited',
                    endpoint: 'https://gw.example',
                  },
                },
              }),
            );
          }
          return json(snapshotReport());
        }
        return respondOk(request);
      });

      start(host);
      await drain();
      expect(snapshotCalls).toBe(1);
      expect(intervalCallback).not.toBeNull();

      // Next auto-poll hits HTTP 429 with Retry-After: 120s.
      rateLimited = true;
      intervalCallback!();
      await drain();
      expect(snapshotCalls).toBe(2);
      expect(banner().hidden).toBe(false);
      expect(text(bannerText())).toContain('HTTP 429');
      expect(text(bannerText())).toContain('2m');
      expect(text(bannerText())).toContain('https://gw.example');
      // Prior KPIs remain visible.
      expect([...root.querySelectorAll('.kpi .kpi-value')][0]?.textContent).toBe('3.5k');

      // Subsequent auto-poll inside the 120s backoff window is skipped!
      intervalCallback!();
      await drain();
      expect(snapshotCalls).toBe(2);

      // Manual Retry bypasses the auto-poll backoff and recovers.
      rateLimited = false;
      (root.querySelector('.banner-retry') as HTMLButtonElement).click();
      await drain();
      expect(snapshotCalls).toBe(3);
      expect(banner().hidden).toBe(true);
      expect(text(badge())).toBe('ready');
    } finally {
      window.setInterval = origSetInterval;
      window.clearInterval = origClearInterval;
    }
  });
});

/* -------------------------------------------------------------------------- */
/* Skeleton placeholders, affordances, chart polish, and throttle countdown   */
/* -------------------------------------------------------------------------- */

describe('panel skeletons, affordances, chart polish, and throttle countdown', () => {
  test('renders initial skeletons before first snapshot and clears them after load', async () => {
    let releaseSnapshot!: () => void;
    const snapshotGate = new Promise<void>((resolve) => {
      releaseSnapshot = resolve;
    });
    const host = makeHost(async (request) => {
      if (request.path === '/v1/magpie/snapshot') {
        await snapshotGate;
      }
      return respondOk(request);
    });

    start(host);
    // Before first snapshot resolves, KPIs, chart, and quota list show skeletons.
    expect(root.querySelectorAll('.kpi .skeleton-kpi-value')).toHaveLength(5);
    expect(root.querySelectorAll('.kpi .skeleton-kpi-sub')).toHaveLength(5);
    expect(root.querySelector('.chart .skeleton-bars')).not.toBeNull();
    expect(root.querySelectorAll('.quotas .quo-skeleton').length).toBeGreaterThan(0);

    releaseSnapshot();
    await drain();

    expect(root.querySelectorAll('.kpi .skeleton-kpi-value')).toHaveLength(0);
    expect(root.querySelectorAll('.kpi .skeleton-kpi-sub')).toHaveLength(0);
    expect(root.querySelector('.chart .skeleton-bars')).toBeNull();
    expect(root.querySelectorAll('.quotas .quo-skeleton')).toHaveLength(0);
  });

  test('sets loading state on usage card during period switch and clears on resolve and failure', async () => {
    let releaseUsage!: () => void;
    let failUsage = false;
    const host = makeHost(async (request) => {
      if (request.path === '/v1/magpie/usage' && request.query?.period !== 'today') {
        await new Promise<void>((resolve) => {
          releaseUsage = resolve;
        });
        if (failUsage) {
          return { status: 502, body: JSON.stringify({ error: { kind: 'upstream-network', message: 'down' } }) };
        }
        return json(usageReport((request.query?.period as 'today' | '7d' | '30d') ?? 'today'));
      }
      return respondOk(request);
    });

    start(host);
    await drain();

    const usageCard = root.querySelectorAll<HTMLElement>('section.card')[0]!;
    expect(usageCard.dataset.loading).toBeUndefined();

    const btn7d = root.querySelector<HTMLButtonElement>('button.segment[data-period="7d"]')!;
    btn7d.click();
    await tick();

    expect(usageCard.dataset.loading).toBe('true');
    expect(usageCard.getAttribute('aria-busy')).toBe('true');

    releaseUsage();
    await drain();

    expect(usageCard.dataset.loading).toBeUndefined();
    expect(usageCard.getAttribute('aria-busy')).toBe('false');

    // Also recovers cleanly on failure.
    failUsage = true;
    const btn30d = root.querySelector<HTMLButtonElement>('button.segment[data-period="30d"]')!;
    btn30d.click();
    await tick();
    expect(usageCard.dataset.loading).toBe('true');

    releaseUsage();
    await drain();
    expect(usageCard.dataset.loading).toBeUndefined();
    expect(usageCard.getAttribute('aria-busy')).toBe('false');
  });

  test('settings modal shows skeleton while /config/raw is pending and reveals form once loaded', async () => {
    let releaseRaw!: () => void;
    const rawGate = new Promise<void>((resolve) => {
      releaseRaw = resolve;
    });
    const host = makeHost(async (request) => {
      if (request.path === '/config/raw') {
        await rawGate;
        return json(
          rawReport(
            configReport({
              baseUrl: 'https://loaded.test',
              host: 'loaded.test',
              loopback: false,
              refreshSeconds: 45,
            }),
          ),
        );
      }
      return respondOk(request);
    });

    start(host);
    await drain();

    settingsTrigger().click();
    await tick();

    const skeleton = root.querySelector<HTMLElement>('.settings-skeleton')!;
    const formPanel = root.querySelector<HTMLElement>('#settings-form-panel')!;
    const rawPanel = root.querySelector<HTMLElement>('#settings-raw-panel')!;
    expect(skeleton.hidden).toBe(false);
    expect(formPanel.hidden).toBe(true);
    expect(rawPanel.hidden).toBe(true);

    releaseRaw();
    await drain();

    expect(skeleton.hidden).toBe(true);
    expect(formPanel.hidden).toBe(false);
    expect(formInput('#settings-base-url').value).toBe('https://loaded.test');
  });

  test('kpi-pick displays toggle icon and localized title, and quo-logo displays grip cue and title', async () => {
    const host = makeHost();
    start(host);
    await drain();

    const pick = root.querySelector<HTMLButtonElement>('.kpi-pick')!;
    expect(pick.querySelector('.kpi-pick-icon svg')).not.toBeNull();
    expect(pick.title).toContain('cached tokens');

    const handle = root.querySelector<HTMLButtonElement>('.quo-logo')!;
    expect(handle.querySelector('.quo-grip svg')).not.toBeNull();
    expect(handle.title).toBe(handle.getAttribute('aria-label') ?? '');
    expect(handle.title).toContain('drag to reorder');
  });

  test('bindDrag does not set data-dragging on pointerdown until pointer moves at least 3px', async () => {
    const host = makeHost();
    start(host);
    await drain();

    const card = root.querySelector<HTMLElement>('.quo-card[data-key]')!;
    const handle = card.querySelector<HTMLButtonElement>('.quo-logo')!;

    const firePointer = (target: EventTarget, type: string, clientY: number): void => {
      const ev = new dom.window.PointerEvent(type, {
        button: 0,
        pointerId: 1,
        clientY,
        bubbles: true,
      });
      target.dispatchEvent(ev as unknown as Event);
    };

    firePointer(handle, 'pointerdown', 100);
    expect(card.dataset.dragging).toBeUndefined();

    // Movement smaller than 3px should not activate dragging state.
    firePointer(dom.window as unknown as EventTarget, 'pointermove', 102);
    expect(card.dataset.dragging).toBeUndefined();

    // Movement >= 3px activates dragging state.
    firePointer(dom.window as unknown as EventTarget, 'pointermove', 104);
    expect(card.dataset.dragging).toBe('true');

    firePointer(dom.window as unknown as EventTarget, 'pointerup', 104);
    expect(card.dataset.dragging).toBeUndefined();
  });

  test('renderChart enforces minimum 2px height for tiny non-zero segments, 0px for zero, and <= 72px total', async () => {
    const host = makeHost((request) => {
      if (request.path === '/v1/magpie/usage') {
        return json(
          usageReport('today', {
            series: [
              { label: '00', time: null, calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
              { label: '01', time: null, calls: 1, input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0 },
              { label: '02', time: null, calls: 10, input: 1, output: 1_000_000, cacheRead: 0, cacheWrite: 0, cost: 1 },
            ],
          }),
        );
      }
      return respondOk(request);
    });

    start(host);
    await drain();

    const bars = [...root.querySelectorAll<HTMLElement>('.bars .bar')];
    expect(bars).toHaveLength(3);

    const heightsOf = (bar: HTMLElement): [number, number] => [
      Number.parseFloat(bar.querySelector<HTMLElement>('.bar-in')!.style.height),
      Number.parseFloat(bar.querySelector<HTMLElement>('.bar-out')!.style.height),
    ];

    // Zero bucket stays 0px.
    expect(heightsOf(bars[0]!)).toEqual([0, 0]);
    // Tiny non-zero bucket gets at least 2px for both input and output.
    const [tinyIn, tinyOut] = heightsOf(bars[1]!);
    expect(tinyIn).toBeGreaterThanOrEqual(2);
    expect(tinyOut).toBeGreaterThanOrEqual(2);
    expect(tinyIn + tinyOut).toBeLessThanOrEqual(72);

    // Extreme skew bucket keeps tiny segment >= 2px and total <= 72px.
    const [skewIn, skewOut] = heightsOf(bars[2]!);
    expect(skewIn).toBeGreaterThanOrEqual(2);
    expect(skewOut).toBeGreaterThanOrEqual(2);
    expect(skewIn + skewOut).toBeLessThanOrEqual(72);
  });

  for (const [label, locale, retryAfterSeconds, expectedSnippet] of [
    ['en with countdown', 'en', 18, 'throttled (18s)'],
    ['zh-CN with countdown', 'zh-CN', 18, '已限流 (18 秒)'],
    ['en fallback without retryAfterSeconds', 'en', undefined, 'throttled'],
  ] as const) {
    test(`renderQuotaStamp shows throttled state (${label})`, async () => {
      const host = makeHost((request) => {
        if (request.path === '/v1/magpie/quotas') {
          return json(
            quotaReport({
              kept: false,
              throttled: true,
              ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
              stale: true,
              asOf: new Date(Date.now() - 60_000).toISOString(),
            }),
          );
        }
        return respondOk(request);
      });
      start(host, { locale });
      await drain();
      const stamp = text(root.querySelector('.stamp-slot .stamp:last-child'));
      expect(stamp).toContain(expectedSnippet);
    });
  }
});

describe('live visibility-aware throttle and 429 backoff countdowns', () => {
  const installTimeoutSpy = () => {
    const originalSetTimeout = window.setTimeout;
    const originalClearTimeout = window.clearTimeout;
    let nextId = 500;
    const pending = new Map<number, { fn: () => void; ms: number }>();
    const cleared: number[] = [];

    window.setTimeout = ((fn: TimerHandler, ms?: number) => {
      const id = nextId++;
      if (typeof fn === 'function') {
        pending.set(id, { fn: fn as () => void, ms: typeof ms === 'number' ? ms : 0 });
      }
      return id;
    }) as unknown as typeof window.setTimeout;

    window.clearTimeout = ((id?: number) => {
      if (typeof id === 'number') {
        cleared.push(id);
        pending.delete(id);
      }
    }) as unknown as typeof window.clearTimeout;

    return {
      pending,
      cleared,
      countdownEntries: () => [...pending.entries()].filter(([, entry]) => entry.ms === 1000),
      fireNextCountdown: () => {
        const entry = [...pending.entries()].find(([, item]) => item.ms === 1000);
        if (!entry) throw new Error('expected an active 1000ms countdown timeout');
        const [id, item] = entry;
        pending.delete(id);
        item.fn();
      },
      restore: () => {
        window.setTimeout = originalSetTimeout;
        window.clearTimeout = originalClearTimeout;
      },
    };
  };

  const installVisibilityControl = (initialHidden = false) => {
    let hidden = initialHidden;
    Object.defineProperty(dom.document, 'hidden', {
      configurable: true,
      get: () => hidden,
    });
    return {
      setHidden: (next: boolean) => {
        hidden = next;
        dom.document.dispatchEvent(new dom.Event('visibilitychange'));
      },
    };
  };

  test('decrements quota throttle countdown each second and removes it on expiry', async () => {
    const timeouts = installTimeoutSpy();
    const originalNow = Date.now;
    let now = 1_700_000_000_000;
    Date.now = () => now;

    try {
      const host = makeHost((request) => {
        if (request.path === '/v1/magpie/quotas') {
          return json(
            quotaReport({
              kept: false,
              throttled: true,
              retryAfterSeconds: 3,
              stale: true,
              asOf: new Date(now - 60_000).toISOString(),
            }),
          );
        }
        return respondOk(request);
      });

      start(host, { locale: 'en' });
      await drain();

      const stampNode = (): Element | null => root.querySelector('.stamp-slot .stamp:last-child');
      expect(text(stampNode())).toContain('throttled (3s)');
      expect(timeouts.countdownEntries().length).toBe(1);

      now += 1000;
      timeouts.fireNextCountdown();
      expect(text(stampNode())).toContain('throttled (2s)');
      expect(timeouts.countdownEntries().length).toBe(1);

      now += 1000;
      timeouts.fireNextCountdown();
      expect(text(stampNode())).toContain('throttled (1s)');
      expect(timeouts.countdownEntries().length).toBe(1);

      now += 1000;
      timeouts.fireNextCountdown();
      expect(text(stampNode())).not.toContain('throttled');
      expect(timeouts.countdownEntries().length).toBe(0);
    } finally {
      Date.now = originalNow;
      timeouts.restore();
    }
  });

  test('keeps static throttled stamp without retryAfterSeconds and schedules no countdown timer', async () => {
    const timeouts = installTimeoutSpy();
    try {
      const host = makeHost((request) => {
        if (request.path === '/v1/magpie/quotas') {
          return json(
            quotaReport({
              kept: false,
              throttled: true,
              stale: true,
              asOf: new Date(Date.now() - 60_000).toISOString(),
            }),
          );
        }
        return respondOk(request);
      });

      start(host, { locale: 'en' });
      await drain();

      const stamp = text(root.querySelector('.stamp-slot .stamp:last-child'));
      expect(stamp).toContain('throttled');
      expect(stamp).not.toContain('throttled (');
      expect(timeouts.countdownEntries().length).toBe(0);
    } finally {
      timeouts.restore();
    }
  });

  test('counts down 429 backoff in banner and .quota-err, preserves retry focus and avoids assertive spam, then transitions on expiry', async () => {
    const timeouts = installTimeoutSpy();
    const originalNow = Date.now;
    let now = 1_700_000_000_000;
    Date.now = () => now;

    try {
      const rateLimitError = {
        kind: 'upstream-rate-limited' as const,
        status: 429,
        retryAfterSeconds: 3,
        message: 'rate limited',
        endpoint: 'https://gw.example',
      };
      const host = makeHost((request) => {
        if (request.path === '/v1/magpie/snapshot') {
          return json(
            snapshotReport({
              usage: { ok: false, error: rateLimitError },
              quotas: { ok: false, error: rateLimitError },
            }),
          );
        }
        return respondOk(request);
      });

      start(host, { locale: 'en' });
      await drain();

      const retryButton = root.querySelector('.quo-retry') as HTMLButtonElement;
      const quotaErrNode = root.querySelector('.quota-err') as HTMLElement;
      expect(retryButton).not.toBeNull();
      expect(quotaErrNode).not.toBeNull();
      retryButton.focus();
      expect(dom.document.activeElement as unknown as HTMLButtonElement).toBe(retryButton);

      expect(banner().hidden).toBe(false);
      expect(banner().getAttribute('role')).toBe('alert');
      expect(banner().getAttribute('aria-live')).toBe('assertive');
      expect(text(bannerText())).toContain('Auto-refresh is paused for 3s.');
      expect(text(quotaErrNode)).toContain('Auto-refresh is paused for 3s.');
      expect(timeouts.countdownEntries().length).toBe(1);

      // Tick 1: updates banner and .quota-err in place, switches banner aria-live to off, preserves retry button & focus.
      now += 1000;
      timeouts.fireNextCountdown();
      expect(text(bannerText())).toContain('Auto-refresh is paused for 2s.');
      expect(text(quotaErrNode)).toContain('Auto-refresh is paused for 2s.');
      expect(banner().getAttribute('aria-live')).toBe('off');
      expect(root.querySelector('.quo-retry')).toBe(retryButton);
      expect(dom.document.activeElement as unknown as HTMLButtonElement).toBe(retryButton);
      expect(timeouts.countdownEntries().length).toBe(1);

      // Tick 2: 1s left.
      now += 1000;
      timeouts.fireNextCountdown();
      expect(text(bannerText())).toContain('Auto-refresh is paused for 1s.');
      expect(text(quotaErrNode)).toContain('Auto-refresh is paused for 1s.');
      expect(timeouts.countdownEntries().length).toBe(1);

      // Tick 3: expired -> transitions to non-duration fallback and stops countdown timer.
      now += 1000;
      timeouts.fireNextCountdown();
      expect(text(bannerText())).toContain('Auto-refresh is temporarily paused.');
      expect(text(quotaErrNode)).toContain('Auto-refresh is temporarily paused.');
      expect(text(bannerText())).not.toContain('paused for');
      expect(timeouts.countdownEntries().length).toBe(0);
    } finally {
      Date.now = originalNow;
      timeouts.restore();
    }
  });

  test('pauses countdown when hidden and immediately resyncs remaining seconds on visibilitychange', async () => {
    const timeouts = installTimeoutSpy();
    const visibility = installVisibilityControl(false);
    const originalNow = Date.now;
    let now = 1_700_000_000_000;
    Date.now = () => now;

    try {
      const host = makeHost((request) => {
        if (request.path === '/v1/magpie/quotas') {
          return json(
            quotaReport({
              kept: false,
              throttled: true,
              retryAfterSeconds: 10,
              stale: true,
              asOf: new Date(now - 60_000).toISOString(),
            }),
          );
        }
        return respondOk(request);
      });

      start(host, { locale: 'en' });
      await drain();

      const stampNode = (): Element | null => root.querySelector('.stamp-slot .stamp:last-child');
      expect(text(stampNode())).toContain('throttled (10s)');
      expect(timeouts.countdownEntries().length).toBe(1);

      // Hiding cancels the active countdown timeout.
      visibility.setHidden(true);
      expect(timeouts.countdownEntries().length).toBe(0);

      // Advance clock by 6s while hidden, then restore visibility: immediately shows 4s and restarts 1s timer.
      now += 6000;
      visibility.setHidden(false);
      expect(text(stampNode())).toContain('throttled (4s)');
      expect(timeouts.countdownEntries().length).toBe(1);

      // Hide again, advance past expiry, and restore visibility: immediately clears throttled label with no timer.
      visibility.setHidden(true);
      expect(timeouts.countdownEntries().length).toBe(0);
      now += 5000;
      visibility.setHidden(false);
      expect(text(stampNode())).not.toContain('throttled');
      expect(timeouts.countdownEntries().length).toBe(0);
    } finally {
      Date.now = originalNow;
      timeouts.restore();
    }
  });

  test('dispose clears active countdown timeout cleanly', async () => {
    const timeouts = installTimeoutSpy();
    const originalNow = Date.now;
    const now = 1_700_000_000_000;
    Date.now = () => now;

    try {
      const host = makeHost((request) => {
        if (request.path === '/v1/magpie/quotas') {
          return json(
            quotaReport({
              kept: false,
              throttled: true,
              retryAfterSeconds: 15,
              stale: true,
              asOf: new Date(now - 60_000).toISOString(),
            }),
          );
        }
        return respondOk(request);
      });

      const mounted = start(host, { locale: 'en' });
      await drain();

      expect(timeouts.countdownEntries().length).toBe(1);
      const [activeId] = timeouts.countdownEntries()[0]!;

      mounted.dispose();
      handle = null;

      expect(timeouts.cleared).toContain(activeId);
      expect(timeouts.countdownEntries().length).toBe(0);
    } finally {
      Date.now = originalNow;
      timeouts.restore();
    }
  });
});

describe('panel shadows, focus rings, busy cursor, rem alignment, and RTL direction', () => {
  test('mirrors collapsed quota card chevron in RTL (ar) and updates on locale switch', async () => {
    const host = makeHost(servingConfig(configReport({ language: 'auto' })));
    const mounted = mountPanel({ host: host.client, root, extraLocales: { ar } });
    handle = mounted;
    host.emitReady({ locale: 'en' });
    await drain();

    // Default LTR: first two cards open ('▾'), third card collapsed ('▸').
    expect(dom.document.documentElement.dir).toBe('ltr');
    const chevrons = (): string[] =>
      [...root.querySelectorAll<HTMLElement>('.quo-chev')].map((node) => node.textContent ?? '');
    expect(chevrons()[0]).toBe('▾');
    expect(chevrons()[2]).toBe('▸');

    // Toggle first card closed in LTR -> '▸'.
    summary(0).click();
    expect(chevrons()[0]).toBe('▸');

    // Switch host locale to Arabic RTL -> collapsed cards mirror to '◂', expanded stays '▾'.
    host.emitReady({ locale: 'ar' });
    await drain();

    expect(dom.document.documentElement.lang).toBe('ar');
    expect(dom.document.documentElement.dir).toBe('rtl');
    expect(chevrons()[0]).toBe('◂');
    expect(chevrons()[1]).toBe('▾');
    expect(chevrons()[2]).toBe('◂');

    // Clicking a collapsed card in RTL opens to '▾' and clicking again closes to '◂'.
    summary(2).click();
    expect(chevrons()[2]).toBe('▾');
    summary(2).click();
    expect(chevrons()[2]).toBe('◂');

    // Batch expand/collapse via .quota-toggle in RTL uses '▾' for open and '◂' for collapsed.
    const toggleBtn = root.querySelector<HTMLButtonElement>('.quota-toggle')!;
    toggleBtn.click();
    expect(chevrons()).toEqual(['▾', '▾', '▾']);
    toggleBtn.click();
    expect(chevrons()).toEqual(['◂', '◂', '◂']);

    // Restoring persisted openCards via loadOpenCards() in RTL also writes '◂' for collapsed cards.
    const OPEN_CARDS_KEY = 'openchamber-magpie-usage:v1:open-cards';
    mounted.dispose();
    handle = null;
    root.innerHTML = '';

    const rtlHost = makeHost(servingConfig(configReport({ language: 'auto' })));
    const originalGet = rtlHost.client.storage.get.bind(rtlHost.client.storage);
    let releaseOpenCards: ((value: Awaited<ReturnType<typeof originalGet>>) => void) | null = null;
    rtlHost.client.storage.get = (key, options) => {
      if (key === OPEN_CARDS_KEY) {
        return new Promise((resolve) => {
          releaseOpenCards = resolve;
        });
      }
      return originalGet(key, options);
    };
    const restoredMounted = mountPanel({ host: rtlHost.client, root, extraLocales: { ar } });
    handle = restoredMounted;
    rtlHost.emitReady({ locale: 'ar' });
    await drain();
    expect(chevrons()).toEqual(['▾', '▾', '◂']);

    releaseOpenCards!({ version: 1, keys: [OPENCODE_KEY] });
    await drain();
    expect(chevrons()).toEqual(['◂', '◂', '▾']);
  });

  test('blocked disabled states omit data-busy while save and create operations set data-busy', async () => {
    const resetRoot = (mounted: PanelHandle): void => {
      mounted.dispose();
      handle = null;
      root.innerHTML = '';
    };

    // 1. Unreadable config: save is disabled (blocked), not busy.
    const unreadableHost = makeHost(
      servingConfig(
        configReport({
          validity: 'unreadable',
          issue: { kind: 'unreadable', message: 'EACCES: permission denied' },
        }),
      ),
    );
    const unreadablePanel = start(unreadableHost);
    await drain();
    await openSettings();

    const modal = (): HTMLElement => root.querySelector('.settings-modal') as HTMLElement;
    const saveBtn = (): HTMLButtonElement => root.querySelector('.settings-action-primary') as HTMLButtonElement;
    const cancelBtn = (): HTMLButtonElement => root.querySelector('.settings-action-cancel') as HTMLButtonElement;
    const closeBtn = (): HTMLButtonElement => root.querySelector('.settings-close') as HTMLButtonElement;

    expect(saveBtn().disabled).toBe(true);
    expect(saveBtn().dataset.busy).toBeUndefined();
    expect(modal().dataset.busy).toBeUndefined();
    expect(closeBtn().disabled).toBe(false);
    expect(closeBtn().dataset.busy).toBeUndefined();

    resetRoot(unreadablePanel);

    // 2. Load failure (/config/raw fails): save is disabled (blocked), not busy.
    const loadFailHost = makeHost((request) => {
      if (request.path === '/config/raw') {
        return { status: 500, body: JSON.stringify({ error: { kind: 'internal', message: 'boom' } }) };
      }
      return respondOk(request);
    });
    const loadFailPanel = start(loadFailHost);
    await drain();
    await openSettings();

    expect(saveBtn().disabled).toBe(true);
    expect(saveBtn().dataset.busy).toBeUndefined();
    expect(modal().dataset.busy).toBeUndefined();

    resetRoot(loadFailPanel);

    // 3. In-flight save sets data-busy="true" on modal, save, cancel, and close; clears when done.
    let releaseSave: (() => void) | null = null;
    const saveGate = new Promise<void>((resolve) => {
      releaseSave = resolve;
    });
    const saveHost = makeHost(async (request) => {
      if (request.method === 'POST' && request.path === '/config/save') {
        await saveGate;
        return json(rawReport(configReport()));
      }
      return respondOk(request);
    });
    const savePanel = start(saveHost);
    await drain();
    await openSettings();

    setAndFire(formInput('#settings-base-url'), 'http://127.0.0.1:4567');
    await tick();
    saveBtn().click();
    await tick();

    expect(saveBtn().disabled).toBe(true);
    expect(cancelBtn().disabled).toBe(true);
    expect(closeBtn().disabled).toBe(true);
    expect(modal().dataset.busy).toBe('true');
    expect(saveBtn().dataset.busy).toBe('true');
    expect(cancelBtn().dataset.busy).toBe('true');
    expect(closeBtn().dataset.busy).toBe('true');

    releaseSave!();
    await drain();
    expect(modal().dataset.busy).toBeUndefined();
    expect(saveBtn().dataset.busy).toBeUndefined();

    resetRoot(savePanel);

    // 4. In-flight config creation (/config/create) sets data-busy="true"; clears when done.
    let releaseCreate: (() => void) | null = null;
    const createGate = new Promise<void>((resolve) => {
      releaseCreate = resolve;
    });
    const missing = configReport({ validity: 'missing' });
    const createHost = makeHost(async (request) => {
      if (request.path === '/config') return json(missing);
      if (request.path === '/config/raw') return json(rawReport(missing));
      if (request.method === 'POST' && request.path === '/config/create') {
        await createGate;
        return json({ created: true, path: missing.configPath });
      }
      return respondOk(request);
    });
    // Mark first-open init as already done so manual Create button is shown in the modal.
    createHost.state.storage.values.set('openchamber-magpie-usage:init:v1', true);
    start(createHost);
    await drain();
    await openSettings();

    const createBtn = buttonWith('Create config file');
    expect(createBtn).toBeDefined();
    createBtn!.click();
    await tick();
    const confirmBtn = buttonWith('Create');
    expect(confirmBtn).toBeDefined();
    confirmBtn!.click();
    await tick();

    expect(saveBtn().disabled).toBe(true);
    expect(cancelBtn().disabled).toBe(true);
    expect(closeBtn().disabled).toBe(true);
    expect(modal().dataset.busy).toBe('true');
    expect(saveBtn().dataset.busy).toBe('true');
    expect(cancelBtn().dataset.busy).toBe('true');
    expect(closeBtn().dataset.busy).toBe('true');

    releaseCreate!();
    await drain();
    expect(modal().dataset.busy).toBeUndefined();
    expect(saveBtn().dataset.busy).toBeUndefined();
    expect(closeBtn().dataset.busy).toBeUndefined();
  });

  test('panel/styles.css defines dark shadows/scrim, focus-visible rings, busy cursors, rem alignment, and RTL logical properties', async () => {
    const css = await Bun.file(new URL('../panel/styles.css', import.meta.url)).text();
    const rule = (selector: string): string => {
      const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const match = css.match(new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^}]*)\\}`));
      return match?.[1] ?? '';
    };

    // Dark shadows & scrim: no var(--oc-fg) shadows, no var(--oc-bg) backdrop scrim.
    const rootVars = rule(':root');
    expect(rootVars).toContain('--oc-panel-scrim: color-mix(in srgb, black');
    expect(rootVars).toContain('--oc-panel-shadow-drag:');
    expect(rootVars).toContain('--oc-panel-shadow-modal:');
    expect(rootVars).toContain('--oc-panel-shadow-segment:');
    expect(rootVars).toContain('--oc-panel-shadow-toast:');
    expect(rootVars).toContain('--oc-panel-shadow-tooltip:');
    expect(rule('.settings-layer')).toContain('background: var(--oc-panel-scrim);');
    expect(rule('.settings-layer')).not.toContain('var(--oc-bg)');
    expect(rule(".quo-card[data-dragging='true']")).toContain('box-shadow: var(--oc-panel-shadow-drag);');
    expect(rule('.settings-modal')).toContain('box-shadow: var(--oc-panel-shadow-modal);');
    expect(rule(".segment[aria-selected='true']")).toContain('box-shadow: var(--oc-panel-shadow-segment);');
    expect(rule('.panel-toast')).toContain('box-shadow: var(--oc-panel-shadow-toast);');
    expect(rule('.chart-tooltip')).toContain('box-shadow: var(--oc-panel-shadow-tooltip);');
    expect(css).not.toMatch(/box-shadow\s*:[^;]*var\(--oc-fg\)/);

    // Focus-visible rings on SDK buttons, form controls, range, raw editor, and settings close.
    for (const selector of [
      'body .oc-sdk-btn:focus-visible',
      '.settings-close:focus-visible',
      '.text-input:focus-visible,\n.number-input:focus-visible,\n.select-input:focus-visible,\n.mapping-input:focus-visible',
      '.font-range:focus-visible',
      '.raw-editor:focus-visible',
    ]) {
      const body = rule(selector);
      expect(body).toContain('outline: 2px solid var(--oc-focus);');
      expect(body).toContain('outline-offset: 1px;');
    }

    // Disabled vs busy cursors.
    expect(rule('.settings-close:disabled')).toContain('cursor: not-allowed;');
    expect(rule(".settings-close:disabled[data-busy='true']")).toContain('cursor: progress;');
    expect(rule('.settings-action:disabled')).toContain('cursor: not-allowed;');
    expect(rule(".settings-action:disabled[data-busy='true']")).toContain('cursor: progress;');

    // Square rem icon preview and rem input min-height.
    const inputs = rule('.text-input,\n.number-input,\n.select-input,\n.mapping-input');
    expect(inputs).toContain('min-height: 2.2857rem;');
    expect(inputs).not.toContain('min-height: 32px');
    const preview = rule('.icon-preview');
    expect(preview).toContain('width: 2.2857rem;');
    expect(preview).toContain('height: 2.2857rem;');

    // RTL logical directional properties.
    expect(rule('.kpi-pick')).toContain('text-align: start;');
    expect(rule('.kpi-pick')).not.toContain('text-align: left;');
    expect(rule('.bar-label-start')).toContain('inset-inline-start: 0;');
    expect(rule('.bar-label-start')).not.toContain('left: 0;');
    expect(rule('.bar-label-end')).toContain('inset-inline-end: 0;');
    expect(rule('.bar-label-end')).not.toContain('right: 0;');
    expect(rule('.settings-close')).toContain('margin-block: -4px 0;');
    expect(rule('.settings-close')).toContain('margin-inline: 0 -4px;');
    expect(rule('.settings-close')).not.toContain('margin: -4px -4px 0 0;');

    // Semantic surface, badge, primary hover, and chart contrast tokens.
    for (const token of [
      '--oc-panel-pill-bg:',
      '--oc-panel-pill-border:',
      '--oc-panel-pill-fg:',
      '--oc-panel-warning-pill-bg:',
      '--oc-panel-warning-pill-border:',
      '--oc-panel-warning-pill-fg:',
      '--oc-panel-primary-hover-bg:',
      '--oc-panel-bar-in-bg:',
      '--oc-panel-bar-in-border:',
      '--oc-panel-bar-in-hover-bg:',
    ]) {
      expect(rootVars).toContain(token);
    }
    expect(rootVars).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);

    const quoPlan = rule('.quo-plan');
    expect(quoPlan).toContain('border: 1px solid var(--oc-panel-pill-border);');
    expect(quoPlan).toContain('background: var(--oc-panel-pill-bg);');
    expect(quoPlan).toContain('color: var(--oc-panel-pill-fg);');
    expect(quoPlan).not.toContain('color-mix(');
    expect(quoPlan).not.toContain('color: var(--oc-muted);');

    for (const selector of ['.q-win-low,\n.quo-low', '.stamp-stale']) {
      const body = rule(selector);
      expect(body).toContain('border: 1px solid var(--oc-panel-warning-pill-border);');
      expect(body).toContain('background: var(--oc-panel-warning-pill-bg);');
      expect(body).toContain('color: var(--oc-panel-warning-pill-fg);');
      expect(body).not.toContain('color-mix(');
      expect(body).not.toContain('color: var(--oc-warning-text);');
    }

    const primaryHover = rule('.settings-action-primary:hover');
    expect(primaryHover).toContain('background: var(--oc-panel-primary-hover-bg);');
    expect(primaryHover).not.toContain('var(--oc-fg)');

    const barIn = rule('.bar-in');
    expect(barIn).toContain('background: var(--oc-panel-bar-in-bg);');
    expect(barIn).toContain('box-shadow: inset 0 0 0 1px var(--oc-panel-bar-in-border);');
    expect(barIn).not.toContain('42%');

    const barInHover = rule('.bar:hover .bar-in');
    expect(barInHover).toContain('background: var(--oc-panel-bar-in-hover-bg);');
    expect(barInHover).not.toContain('64%');

    const legendIn = rule('.legend-item::before');
    expect(legendIn).toContain('background: var(--oc-panel-bar-in-bg);');
    expect(legendIn).toContain('box-shadow: inset 0 0 0 1px var(--oc-panel-bar-in-border);');
    expect(legendIn).not.toContain('42%');

    expect(css).toContain('@media (forced-colors: active)');
  });
});

describe('panel period state machine, endpoint skeletons, usage error card, and live error re-translation', () => {
  test('period switch failure keeps committed today selection, retains data with stale marker, and retries only 7d usage', async () => {
    let release7d!: () => void;
    let fail7d = true;
    const host = makeHost(async (request) => {
      if (request.path === '/v1/magpie/usage' && request.query?.period === '7d') {
        await new Promise<void>((resolve) => {
          release7d = resolve;
        });
        if (fail7d) {
          return {
            status: 504,
            body: JSON.stringify({
              error: { kind: 'upstream-timeout', status: 504, message: 'timed out' },
            }),
          };
        }
        return json(usageReport('7d'));
      }
      return respondOk(request);
    });

    start(host);
    await drain();

    expect(periodButton('today').getAttribute('aria-pressed')).toBe('true');
    expect(periodButton('7d').getAttribute('aria-pressed')).toBe('false');
    expect([...root.querySelectorAll('.kpi .kpi-value')][0]?.textContent).toBe('3.5k');

    host.requests.length = 0;
    periodButton('7d').click();
    await tick();

    // While 7d request is in flight: committed selection stays on today, 7d shows pending feedback.
    const usageCard = root.querySelectorAll<HTMLElement>('section.card')[0]!;
    expect(periodButton('today').getAttribute('aria-pressed')).toBe('true');
    expect(periodButton('7d').getAttribute('aria-pressed')).toBe('false');
    expect(periodButton('7d').dataset.pending).toBe('true');
    expect(usageCard.dataset.loading).toBe('true');
    expect(usageCard.getAttribute('aria-busy')).toBe('true');

    // Request fails: selection stays on today, data & stale badge & error banner are shown.
    release7d();
    await drain();

    expect(periodButton('today').getAttribute('aria-pressed')).toBe('true');
    expect(periodButton('7d').getAttribute('aria-pressed')).toBe('false');
    expect(periodButton('7d').dataset.pending).toBeUndefined();
    expect(usageCard.dataset.loading).toBeUndefined();
    expect([...root.querySelectorAll('.kpi .kpi-value')][0]?.textContent).toBe('3.5k');
    expect((root.querySelector('.usage-stamp-slot .stamp-stale') as HTMLElement).hidden).toBe(false);
    expect(banner().hidden).toBe(false);
    expect(text(bannerText())).toContain('did not answer in time');
    expect(host.requests.map((r) => [r.method, r.path, r.query])).toEqual([
      ['GET', '/v1/magpie/usage', { period: '7d' }],
    ]);

    // Clicking banner Retry only retries 7d usage — never /v1/magpie/quotas or /v1/magpie/snapshot.
    host.requests.length = 0;
    fail7d = false;
    (root.querySelector('.banner-retry') as HTMLButtonElement).click();
    await tick();
    expect(periodButton('7d').dataset.pending).toBe('true');
    expect(periodButton('today').getAttribute('aria-pressed')).toBe('true');

    release7d();
    await drain();

    expect(host.requests.map((r) => [r.method, r.path, r.query])).toEqual([
      ['GET', '/v1/magpie/usage', { period: '7d' }],
    ]);
    expect(periodButton('7d').getAttribute('aria-pressed')).toBe('true');
    expect(periodButton('today').getAttribute('aria-pressed')).toBe('false');
    expect(periodButton('7d').dataset.pending).toBeUndefined();
    expect(banner().hidden).toBe(true);
    expect((root.querySelector('.usage-stamp-slot .stamp-stale') as HTMLElement).hidden).toBe(true);
  });

  test('saving changed endpoint immediately renders KPI, chart, and quota skeletons with loading state before snapshot returns', async () => {
    let holdNextSnapshot = false;
    let releaseSnapshot!: () => void;
    const host = makeHost(async (request) => {
      if (request.path === '/v1/magpie/snapshot') {
        if (holdNextSnapshot) {
          await new Promise<void>((resolve) => {
            releaseSnapshot = resolve;
          });
          return json(
            snapshotReport({
              config: configReport({ baseUrl: 'https://next-gw.example', host: 'next-gw.example', loopback: false }),
            }),
          );
        }
        return json(snapshotReport());
      }
      if (request.method === 'POST' && request.path === '/config/save') {
        holdNextSnapshot = true;
        return json({ ok: true, revision: 'rev-next' });
      }
      return respondOk(request);
    });

    start(host);
    await drain();

    expect([...root.querySelectorAll('.kpi .kpi-value')][0]?.textContent).toBe('3.5k');
    expect(root.querySelectorAll('.quo-card .quo-name').length).toBe(3);

    await openSettings();
    setAndFire(formInput('#settings-base-url'), 'https://next-gw.example');
    await tick();
    (root.querySelector('.settings-action-primary') as HTMLButtonElement).click();
    await tick();
    await tick();

    // Before the new snapshot resolves: skeletons & loading flags are active, old numbers/stamps cleared.
    const [usageCard, quotaCard] = [...root.querySelectorAll<HTMLElement>('section.card')];
    expect(usageCard!.dataset.loading).toBe('true');
    expect(usageCard!.getAttribute('aria-busy')).toBe('true');
    expect(quotaCard!.dataset.loading).toBe('true');
    expect(quotaCard!.getAttribute('aria-busy')).toBe('true');
    expect(root.querySelectorAll('.kpi .skeleton-kpi-value')).toHaveLength(5);
    expect(root.querySelectorAll('.kpi .skeleton-kpi-sub')).toHaveLength(5);
    expect(root.querySelector('.chart .skeleton-bars')).not.toBeNull();
    expect(root.querySelectorAll('.quotas .quo-skeleton')).toHaveLength(2);
    expect(text(root.querySelector('.usage-stamp-slot .stamp:not(.stamp-stale)'))).toBe('—');
    expect(text(root.querySelector('.quota-head-actions .stamp-slot .stamp:last-child'))).toBe('');
    expect(root.textContent).not.toContain('3.5k');

    releaseSnapshot();
    await drain();

    expect(usageCard!.dataset.loading).toBeUndefined();
    expect(usageCard!.getAttribute('aria-busy')).toBe('false');
    expect(quotaCard!.dataset.loading).toBeUndefined();
    expect(quotaCard!.getAttribute('aria-busy')).toBe('false');
    expect(root.querySelectorAll('.kpi .skeleton-kpi-value')).toHaveLength(0);
    expect(root.querySelectorAll('.quotas .quo-skeleton')).toHaveLength(0);
    expect([...root.querySelectorAll('.kpi .kpi-value')][0]?.textContent).toBe('3.5k');
  });

  test('first-load usage failure renders inline usage error card with heading, reason, retry, and conditional settings button', async () => {
    let failUsage = true;
    const host = makeHost((request) => {
      if (request.path === '/v1/magpie/snapshot') {
        return json(
          snapshotReport({
            usage: failUsage
              ? {
                  ok: false,
                  error: {
                    kind: 'upstream-unauthorized',
                    status: 401,
                    message: 'bad token',
                    endpoint: 'https://gw.example',
                  },
                }
              : { ok: true, value: usageReport('today') },
            quotas: { ok: true, value: quotaReport({ kept: true }) },
          }),
        );
      }
      return respondOk(request);
    });

    start(host);
    await drain();

    const usageError = root.querySelector<HTMLElement>('.usage-error');
    expect(usageError).not.toBeNull();
    expect(usageError!.getAttribute('aria-labelledby')).toBe('usage-error-heading');
    expect(text(root.querySelector('#usage-error-heading'))).toBe('Usage unavailable');
    expect(text(root.querySelector('.usage-error .usage-err'))).toContain('HTTP 401');
    expect(text(root.querySelector('.usage-error .usage-err'))).toContain('https://gw.example');
    expect(root.querySelector('.usage-error .usage-retry')).not.toBeNull();
    expect(root.querySelector('.usage-error .usage-open-settings')).not.toBeNull();
    expect(root.textContent).not.toContain('No usage data.');
    expect((root.querySelector('.since') as HTMLElement).hidden).toBe(true);

    // Clicking Open settings inside usage error card opens Settings modal.
    (root.querySelector('.usage-error .usage-open-settings') as HTMLButtonElement).click();
    await drain();
    expect((root.querySelector('#settings-layer') as HTMLElement).hidden).toBe(false);
    (root.querySelector('.settings-close') as HTMLButtonElement).click();
    await tick();

    // Clicking inline Retry recovers usage and hides the usage error card.
    failUsage = false;
    (root.querySelector('.usage-error .usage-retry') as HTMLButtonElement).click();
    await drain();

    expect(root.querySelector('.usage-error')).toBeNull();
    expect((root.querySelector('.usage-error-slot') as HTMLElement).hidden).toBe(true);
    expect((root.querySelector('.since') as HTMLElement).hidden).toBe(false);
    expect([...root.querySelectorAll('.kpi .kpi-value')][0]?.textContent).toBe('3.5k');
  });

  test('switching locale dynamically re-translates banner, usage error card, quota error card, order error, and settings errors', async () => {
    // Part 1: Banner, usage error card, and quota error card re-translate on host locale change.
    const hostA = makeHost((request) => {
      if (request.path === '/v1/magpie/snapshot') {
        return json(
          snapshotReport({
            usage: {
              ok: false,
              error: { kind: 'upstream-timeout', status: 504, message: 'timeout' },
            },
            quotas: {
              ok: false,
              error: { kind: 'upstream-network', message: 'conn refused' },
            },
          }),
        );
      }
      return respondOk(request);
    });

    start(hostA, { locale: 'en' });
    await drain();

    expect(text(root.querySelector('#usage-error-heading'))).toBe('Usage unavailable');
    expect(text(root.querySelector('.usage-error .usage-err'))).toContain('did not answer in time');
    expect(text(root.querySelector('#quotas-error-heading'))).toBe('Quotas unavailable');
    expect(text(root.querySelector('.quo-error .quota-err'))).toContain('could not be reached');
    expect(text(bannerText())).toContain('did not answer in time');
    expect(text(bannerText())).toContain('could not be reached');

    // Switch host locale to zh-CN while errors are active.
    hostA.emitReady({ locale: 'zh-CN' });
    await drain();

    expect(text(root.querySelector('#usage-error-heading'))).toBe('用量不可用');
    expect(text(root.querySelector('.usage-error .usage-err'))).toContain('网关未及时响应');
    expect(text(root.querySelector('#quotas-error-heading'))).toBe('配额不可用');
    expect(text(root.querySelector('.quo-error .quota-err'))).toContain('无法连接网关');
    expect(text(bannerText())).toContain('网关未及时响应');
    expect(text(bannerText())).toContain('无法连接网关');

    // Switch back to en.
    hostA.emitReady({ locale: 'en' });
    await drain();

    expect(text(root.querySelector('#usage-error-heading'))).toBe('Usage unavailable');
    expect(text(root.querySelector('.usage-error .usage-err'))).toContain('did not answer in time');
    expect(text(root.querySelector('.quo-error .quota-err'))).toContain('could not be reached');

    handle?.dispose();
    handle = null;
    root.innerHTML = '';

    // Part 2: Quota order-not-saved error, settings load error, and connection-test error re-translate.
    let failRaw = false;
    const hostB = makeHost((request) => {
      if (request.method === 'POST' && request.path === '/config/order') {
        return {
          status: 502,
          body: JSON.stringify({ error: { kind: 'upstream-timeout', message: 'order timeout' } }),
        };
      }
      if (request.path === '/config/raw' && failRaw) {
        return {
          status: 503,
          body: JSON.stringify({ error: { kind: 'upstream-network', message: 'raw down' } }),
        };
      }
      if (request.method === 'POST' && request.path === '/config/test') {
        return {
          status: 502,
          body: JSON.stringify({ error: { kind: 'upstream-timeout', message: 'test timeout' } }),
        };
      }
      return respondOk(request);
    });

    start(hostB, { locale: 'en' });
    await drain();

    // Trigger quota card reorder failure.
    pressKey(0, 'ArrowDown');
    await drain();
    const orderNote = root.querySelector<HTMLElement>('.stamp-error')!;
    expect(orderNote.hidden).toBe(false);
    expect(orderNote.textContent).toContain('Order not saved:');
    expect(orderNote.textContent).toContain('did not answer in time');
    expect(orderNote.title).toBe('');
    expect(orderNote.getAttribute('aria-label')).toBeNull();

    // Open settings and trigger connection test request failure.
    await openSettings();
    (root.querySelector('#settings-test-connection') as HTMLButtonElement).click();
    await drain();
    expect(text(root.querySelector('.connection-test-title'))).toContain('did not answer in time');

    // Switch host locale to zh-CN while order error & test request error are visible.
    hostB.emitReady({ locale: 'zh-CN' });
    await drain();
    expect(orderNote.textContent).toContain('顺序未保存');
    expect(orderNote.textContent).toContain('网关未及时响应');
    expect(orderNote.title).toBe('');
    expect(orderNote.getAttribute('aria-label')).toBeNull();
    expect(text(root.querySelector('.connection-test-title'))).toContain('网关未及时响应');

    // Now trigger settings raw load error in zh-CN, then switch back to en.
    (root.querySelector('.settings-close') as HTMLButtonElement).click();
    await tick();
    failRaw = true;
    await openSettings();
    expect(text(root.querySelector('.settings-notices'))).toContain('无法连接网关');

    hostB.emitReady({ locale: 'en' });
    await drain();
    expect(text(root.querySelector('.settings-notices'))).toContain('could not be reached');
    expect(orderNote.textContent).toContain('Order not saved:');
    expect(orderNote.textContent).toContain('did not answer in time');
    expect(orderNote.title).toBe('');
    expect(orderNote.getAttribute('aria-label')).toBeNull();
  });
});

describe('shared requestJson GET and POST error handling', () => {
  test('GET reports non-200 unstructured JSON by HTTP status without leaking body text', async () => {
    const host = makeHost(usageOnly(json({ detail: 'UPSTREAM_TEXT_SECRET' }, 503)));
    start(host);
    await drain();

    expect(banner().hidden).toBe(false);
    expect(text(bannerText())).toBe('The local service answered HTTP 503.');
    expect(text(root)).not.toContain('UPSTREAM_TEXT_SECRET');
  });

  test('POST /config/save maps host errors, non-JSON, unstructured HTTP errors, and whitelisted service errors', async () => {
    let nextSaveReply: Reply = new HostRequestError('REQUEST_FAILED', 'UPSTREAM_TEXT_SECRET');
    const host = makeHost((request) => {
      if (request.method === 'POST' && request.path === '/config/save') return nextSaveReply;
      return respondOk(request);
    });
    start(host);
    await drain();
    await openSettings();

    // Mark the form dirty so Save submits /config/save.
    setAndFire(formInput('#settings-refresh'), '45');
    await tick();

    const saveButton = (): HTMLButtonElement => buttonWith('Save') as HTMLButtonElement;

    // Host exception
    saveButton().click();
    await drain();
    expect(actionStatusText()).toBe(REQUEST_FAILED);
    expect(text(root)).not.toContain('UPSTREAM_TEXT_SECRET');

    // Non-JSON response
    nextSaveReply = { status: 502, body: '<html>UPSTREAM_TEXT_SECRET</html>' };
    saveButton().click();
    await drain();
    expect(actionStatusText()).toBe('The local service answered HTTP 502 with something that is not JSON.');
    expect(text(root)).not.toContain('UPSTREAM_TEXT_SECRET');

    // Non-200 unstructured JSON body
    nextSaveReply = json({ detail: 'UPSTREAM_TEXT_SECRET' }, 503);
    saveButton().click();
    await drain();
    expect(actionStatusText()).toBe('The local service answered HTTP 503.');
    expect(text(root)).not.toContain('UPSTREAM_TEXT_SECRET');

    // Whitelisted bad-request message is surfaced verbatim
    nextSaveReply = json(
      { error: { kind: 'bad-request', message: 'Field refreshSeconds must be between 15 and 3600.' } },
      400,
    );
    saveButton().click();
    await drain();
    expect(actionStatusText()).toBe('Field refreshSeconds must be between 15 and 3600.');

    // Whitelisted internal message is surfaced verbatim
    nextSaveReply = json(
      { error: { kind: 'internal', message: 'The config file could not be written.' } },
      500,
    );
    saveButton().click();
    await drain();
    expect(actionStatusText()).toBe('The config file could not be written.');

    // Non-whitelisted service error kind never leaks upstream text
    nextSaveReply = json(
      { error: { kind: 'upstream-status', message: 'UPSTREAM_TEXT_SECRET' } },
      502,
    );
    saveButton().click();
    await drain();
    expect(actionStatusText()).toBe('The gateway answered with an unexpected status.');
    expect(text(root)).not.toContain('UPSTREAM_TEXT_SECRET');
  });

  test('POST /config/test maps host errors, non-JSON, unstructured HTTP errors, and whitelisted service errors', async () => {
    let nextTestReply: Reply = new HostRequestError('SERVICE_FAILED', 'UPSTREAM_TEXT_SECRET');
    const host = makeHost((request) => {
      if (request.method === 'POST' && request.path === '/config/test') return nextTestReply;
      return respondOk(request);
    });
    start(host);
    await drain();
    await openSettings();

    const testBtn = root.querySelector('#settings-test-connection') as HTMLButtonElement;
    const resultCard = root.querySelector('#settings-test-result') as HTMLElement;

    // Host exception
    testBtn.click();
    await drain();
    expect(resultCard.hidden).toBe(false);
    expect(resultCard.dataset.tone).toBe('error');
    expect(text(resultCard)).toContain(SERVICE_FAILED);
    expect(text(root)).not.toContain('UPSTREAM_TEXT_SECRET');

    // Non-JSON response
    nextTestReply = { status: 502, body: '<html>UPSTREAM_TEXT_SECRET</html>' };
    testBtn.click();
    await drain();
    expect(text(resultCard)).toContain('The local service answered HTTP 502 with something that is not JSON.');
    expect(text(root)).not.toContain('UPSTREAM_TEXT_SECRET');

    // Non-200 unstructured JSON body
    nextTestReply = json({ detail: 'UPSTREAM_TEXT_SECRET' }, 503);
    testBtn.click();
    await drain();
    expect(text(resultCard)).toContain('The local service answered HTTP 503.');
    expect(text(root)).not.toContain('UPSTREAM_TEXT_SECRET');

    // Whitelisted bad-request message is surfaced verbatim
    nextTestReply = json(
      { error: { kind: 'bad-request', message: 'Invalid baseUrl draft.' } },
      400,
    );
    testBtn.click();
    await drain();
    expect(text(resultCard)).toContain('Invalid baseUrl draft.');

    // Whitelisted internal message is surfaced verbatim
    nextTestReply = json(
      { error: { kind: 'internal', message: 'Connection test runner failed.' } },
      500,
    );
    testBtn.click();
    await drain();
    expect(text(resultCard)).toContain('Connection test runner failed.');

    // Non-whitelisted service error kind never leaks upstream text
    nextTestReply = json(
      { error: { kind: 'upstream-status', message: 'UPSTREAM_TEXT_SECRET' } },
      502,
    );
    testBtn.click();
    await drain();
    expect(text(resultCard)).toContain('The gateway answered with an unexpected status.');
    expect(text(root)).not.toContain('UPSTREAM_TEXT_SECRET');
  });

  test('POST /config/order does not surface bad-request messages verbatim', async () => {
    const host = makeHost((request) =>
      request.path === '/config/order'
        ? json({ error: { kind: 'bad-request', message: 'UPSTREAM_TEXT_SECRET' } }, 400)
        : respondOk(request),
    );
    start(host);
    await drain();

    pressKey(0, 'ArrowDown');
    await drain();

    const note = root.querySelector('.stamp-error') as HTMLElement;
    expect(note.hidden).toBe(false);
    expect(text(note)).toBe('Order not saved: The panel asked for something the service does not serve.');
    expect(text(note)).not.toContain('UPSTREAM_TEXT_SECRET');
    expect(note.title).toBe('');
  });
});
