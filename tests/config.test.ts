import { afterEach, describe, expect, test } from 'bun:test';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describeConfigFileFailure, readConfig, readConfigFile } from '../src/service/config.ts';

import {
  DEFAULT_BASE_URL,
  DEFAULT_FONT_SCALE,
  DEFAULT_LOW_QUOTA_THRESHOLD,
  DEFAULT_REFRESH_SECONDS,
  MAX_API_KEY_ENV_LENGTH,
  MAX_CARD_ORDER,
  MAX_FONT_SCALE,
  MIN_FONT_SCALE,
  MAX_CARD_ORDER_KEY,
  MAX_LOW_QUOTA_PROVIDER_LENGTH,
  MAX_LOW_QUOTA_THRESHOLDS,
  MAX_PROVIDER_ICON_LENGTH,
  MAX_PROVIDER_ICONS,
  applyCardOrder,
  cardOrderKey,
  cardOrderKeys,
  isLoopbackHostname,
  normaliseBaseUrl,
  parseApiKeyEnvValue,
  parseCardOrder,
  parseLowQuotaThresholds,
  parseProviderIcons,
  resolveEffectiveApiKey,
  validateConfigSettingsValues,
  type QuotaCard,
} from '../src/shared/magpie.ts';
import { parseConfigText } from '../src/shared/config-document.ts';
import { commandCodeCards } from './fixtures.ts';

const issueOf = (text: string): string | null => parseConfigText(text).config.issue?.message ?? null;

describe('config parsing', () => {
  test('a full file yields the endpoint, the key, and the interval', () => {
    const { config } = parseConfigText(
      JSON.stringify({ baseUrl: 'https://magpie.example.com/', apiKey: 'key-123', refreshSeconds: 120 }),
    );
    expect(config.issue).toBeNull();
    expect(config.baseUrl).toBe('https://magpie.example.com');
    expect(config.host).toBe('magpie.example.com');
    expect(config.loopback).toBe(false);
    expect(config.apiKey).toBe('key-123');
    expect(config.refreshSeconds).toBe(120);
    expect(config.source).toBe('file');
    expect(config.present).toBe(true);
  });

  test('an empty object keeps the documented defaults', () => {
    const { config } = parseConfigText('{}');
    expect(config.issue).toBeNull();
    expect(config.baseUrl).toBe(DEFAULT_BASE_URL);
    expect(config.apiKey).toBeNull();
    expect(config.refreshSeconds).toBe(DEFAULT_REFRESH_SECONDS);
  });

  test('unknown keys are ignored', () => {
    const { config } = parseConfigText(JSON.stringify({ baseUrl: 'http://127.0.0.1:4000', extra: true }));
    expect(config.issue).toBeNull();
    expect(config.baseUrl).toBe('http://127.0.0.1:4000');
  });

  test('fontScale defaults to 100 and accepts 50..200 integers', () => {
    expect(parseConfigText('{}').config.fontScale).toBe(DEFAULT_FONT_SCALE);
    expect(parseConfigText('{}').config.fontScaleInvalid).toBe(false);
    for (const value of [MIN_FONT_SCALE, 150, MAX_FONT_SCALE]) {
      const { config } = parseConfigText(JSON.stringify({ fontScale: value }));
      expect(config.fontScale).toBe(value);
      expect(config.fontScaleInvalid).toBe(false);
    }
  });

  test('an unusable fontScale falls back to 100 without degrading the endpoint', () => {
    for (const value of [MIN_FONT_SCALE - 1, MAX_FONT_SCALE + 1, 1.5, '150', null, true]) {
      const { config } = parseConfigText(
        JSON.stringify({ baseUrl: 'https://magpie.example.com', apiKey: 'key', fontScale: value }),
      );
      expect(config.fontScale).toBe(DEFAULT_FONT_SCALE);
      expect(config.fontScaleInvalid).toBe(true);
      expect(config.baseUrl).toBe('https://magpie.example.com');
      expect(config.apiKey).toBe('key');
      expect(config.issue).toBeNull();
    }
  });

  test('language defaults to auto and keeps an explicit value', () => {
    expect(parseConfigText('{}').config.language).toBe('auto');
    expect(parseConfigText('{}').config.languageInvalid).toBe(false);
    const { config } = parseConfigText(JSON.stringify({ language: 'zh-CN' }));
    expect(config.language).toBe('zh-CN');
    expect(config.languageInvalid).toBe(false);
  });

  test('an unusable language falls back to auto without degrading the endpoint', () => {
    for (const language of ['', 42, null, true]) {
      const { config } = parseConfigText(
        JSON.stringify({ baseUrl: 'https://magpie.example.com', apiKey: 'key-123', language }),
      );
      expect(config.issue).toBeNull();
      expect(config.baseUrl).toBe('https://magpie.example.com');
      expect(config.apiKey).toBe('key-123');
      expect(config.language).toBe('auto');
      expect(config.languageInvalid).toBe(true);
    }
  });

  test('an unknown language is kept for the panel to resolve', () => {
    const { config } = parseConfigText(JSON.stringify({ language: 'ja' }));
    expect(config.language).toBe('ja');
    expect(config.languageInvalid).toBe(false);
  });

  test('a path prefix on the endpoint is kept', () => {
    const { config } = parseConfigText(JSON.stringify({ baseUrl: 'https://example.com/magpie/' }));
    expect(config.baseUrl).toBe('https://example.com/magpie');
  });

  test('broken JSON falls back to the loopback default and reports why', () => {
    const { config } = parseConfigText('{ not json');
    expect(config.baseUrl).toBe(DEFAULT_BASE_URL);
    expect(config.present).toBe(true);
    expect(config.issue?.kind).toBe('invalid-json');
  });

  test('a JSON array is not a config object', () => {
    const { config } = parseConfigText('[1,2,3]');
    expect(config.issue?.kind).toBe('invalid');
    expect(config.baseUrl).toBe(DEFAULT_BASE_URL);
  });

  test('plain http is refused off loopback', () => {
    expect(issueOf(JSON.stringify({ baseUrl: 'http://magpie.example.com' }))).toContain('https');
  });

  test('https off loopback is accepted', () => {
    expect(parseConfigText(JSON.stringify({ baseUrl: 'https://magpie.example.com' })).config.issue).toBeNull();
  });

  test('loopback over http is accepted on every spelling', () => {
    for (const url of ['http://127.0.0.1:3425', 'http://localhost:3425', 'http://127.5.5.5:1', 'http://[::1]:3425']) {
      expect(parseConfigText(JSON.stringify({ baseUrl: url })).config.issue).toBeNull();
    }
  });

  test('a relative endpoint is refused', () => {
    expect(issueOf(JSON.stringify({ baseUrl: '/v1' }))).not.toBeNull();
  });

  test('a non-http scheme is refused', () => {
    expect(issueOf(JSON.stringify({ baseUrl: 'ftp://example.com' }))).toContain('http');
  });

  test('credentials in the endpoint are refused', () => {
    expect(issueOf(JSON.stringify({ baseUrl: 'https://user:pass@example.com' }))).toContain('credentials');
  });

  test('a query or fragment in the endpoint is refused', () => {
    expect(issueOf(JSON.stringify({ baseUrl: 'https://example.com/?a=1' }))).not.toBeNull();
    expect(issueOf(JSON.stringify({ baseUrl: 'https://example.com/#x' }))).not.toBeNull();
  });

  test('a non-string endpoint is refused', () => {
    expect(issueOf(JSON.stringify({ baseUrl: 42 }))).toContain('string');
  });

  test('an empty key is refused rather than treated as present', () => {
    expect(issueOf(JSON.stringify({ apiKey: '   ' }))).toContain('empty');
  });

  test('a key with whitespace or control characters is refused', () => {
    expect(issueOf(JSON.stringify({ apiKey: 'a b' }))).toContain('whitespace');
    expect(issueOf(JSON.stringify({ apiKey: 'a\nb' }))).toContain('whitespace');
  });

  test('a non-string key is refused', () => {
    expect(issueOf(JSON.stringify({ apiKey: 5 }))).toContain('string');
  });

  test('refreshSeconds must be an integer inside 5..3600', () => {
    expect(issueOf(JSON.stringify({ refreshSeconds: 4 }))).toContain('between');
    expect(issueOf(JSON.stringify({ refreshSeconds: 3601 }))).toContain('between');
    expect(issueOf(JSON.stringify({ refreshSeconds: 1.5 }))).toContain('integer');
    expect(issueOf(JSON.stringify({ refreshSeconds: '60' }))).toContain('integer');
    expect(parseConfigText(JSON.stringify({ refreshSeconds: 5 })).config.refreshSeconds).toBe(5);
    expect(parseConfigText(JSON.stringify({ refreshSeconds: 3600 })).config.refreshSeconds).toBe(3600);
  });

  test('an invalid file still leaves a usable endpoint', () => {
    const { config } = parseConfigText(JSON.stringify({ baseUrl: 'http://example.com' }));
    expect(config.issue).not.toBeNull();
    expect(config.baseUrl).toBe(DEFAULT_BASE_URL);
    expect(config.refreshSeconds).toBe(DEFAULT_REFRESH_SECONDS);
  });

  test('the issue never echoes the key', () => {
    const { config } = parseConfigText(JSON.stringify({ apiKey: 'secret-key-value', refreshSeconds: 0 }));
    const serialised = JSON.stringify(config);
    expect(serialised.includes('secret-key-value')).toBe(false);
  });
});

describe('cardOrder in the config file', () => {
  test('a valid order is kept', () => {
    const order = ['r-magpie%2Fworkbuddy|subscription|Lilixxs', 'r-magpie%2Fdeepseek|balance|'];
    const { config } = parseConfigText(JSON.stringify({ cardOrder: order }));
    expect(config.cardOrder).toEqual(order);
    expect(config.issue).toBeNull();
  });

  test('a missing order is an empty list', () => {
    expect(parseConfigText('{}').config.cardOrder).toEqual([]);
    expect(parseConfigText('{ not json').config.cardOrder).toEqual([]);
  });

  test('a bad order never degrades the endpoint', () => {
    for (const cardOrder of ['nope', 42, { a: 1 }, null, [1, null, true], [['x']], ['']]) {
      const { config } = parseConfigText(
        JSON.stringify({ baseUrl: 'https://magpie.example.com', apiKey: 'key-123', cardOrder }),
      );
      expect(config.issue).toBeNull();
      expect(config.baseUrl).toBe('https://magpie.example.com');
      expect(config.apiKey).toBe('key-123');
      expect(config.cardOrder).toEqual([]);
    }
  });

  test('bad entries are dropped, good ones kept', () => {
    expect(parseCardOrder(['a', 7, '', 'b', null, 'c'])).toEqual(['a', 'b', 'c']);
    const atLimit = 'x'.repeat(MAX_CARD_ORDER_KEY);
    expect(parseCardOrder([atLimit, 'y'.repeat(MAX_CARD_ORDER_KEY + 1)])).toEqual([atLimit]);
  });

  test('a runaway list is truncated', () => {
    const long = Array.from({ length: MAX_CARD_ORDER + 20 }, (_, index) => `key-${index}`);
    const order = parseCardOrder(long);
    expect(order.length).toBe(MAX_CARD_ORDER);
    expect(order[MAX_CARD_ORDER - 1]).toBe(`key-${MAX_CARD_ORDER - 1}`);
  });

  test('a bad order does not stop the rest of the file from applying', () => {
    const { config } = parseConfigText(JSON.stringify({ refreshSeconds: 15, cardOrder: 'nope' }));
    expect(config.refreshSeconds).toBe(15);
    expect(config.cardOrder).toEqual([]);
  });
});

describe('providerIcons in the config file', () => {
  test('a missing providerIcons stays empty; no template default is implied', () => {
    expect(parseConfigText('{}').config.providerIcons).toEqual({});
    const oldFile = JSON.stringify({
      baseUrl: 'https://magpie.example.com',
      apiKey: 'key-legacy',
      refreshSeconds: 60,
      fontScale: 100,
      language: 'auto',
    });
    expect(parseConfigText(oldFile).config.providerIcons).toEqual({});
  });

  test('a valid mapping is kept and never marks the file invalid', () => {
    const { config } = parseConfigText(
      JSON.stringify({
        baseUrl: 'https://magpie.example.com',
        apiKey: 'key-123',
        providerIcons: { openai: 'claude', '~keys': 'magpie' },
      }),
    );
    expect(config.providerIcons).toEqual({ openai: 'claude', '~keys': 'magpie' });
    expect(config.issue).toBeNull();
    expect(config.issues).toEqual([]);
    expect(config.validity).toBe('valid');
    expect(config.baseUrl).toBe('https://magpie.example.com');
    expect(config.apiKey).toBe('key-123');
  });

  test('a non-object falls back to {} without an issue and keeps the endpoint', () => {
    for (const providerIcons of ['nope', 42, [], null, true]) {
      const { config } = parseConfigText(
        JSON.stringify({ baseUrl: 'https://magpie.example.com', apiKey: 'key-123', providerIcons }),
      );
      expect({ providerIcons, issue: config.issue, icons: config.providerIcons }).toEqual({
        providerIcons,
        issue: null,
        icons: {},
      });
      expect(config.baseUrl).toBe('https://magpie.example.com');
      expect(config.apiKey).toBe('key-123');
    }
  });

  test('bad entries are dropped entry by entry; good ones stay', () => {
    const icons = parseProviderIcons({
      good: 'claude',
      emptyValue: '',
      notString: 7,
      nullValue: null,
      '': 'claude',
      other: 'codex',
    });
    expect(icons).toEqual({ good: 'claude', other: 'codex' });
  });

  test('a key and a value may be at most 80 characters, inclusive', () => {
    const atLimit = 'p'.repeat(MAX_PROVIDER_ICON_LENGTH);
    const over = `${atLimit}!`;
    const icons = parseProviderIcons({
      [atLimit]: 'claude',
      [over]: 'claude',
      valueAtLimit: atLimit,
      valueOver: over,
    });
    expect(icons).toEqual({ [atLimit]: 'claude', valueAtLimit: atLimit });
  });

  test('at most 200 entries are read, in file order', () => {
    const entries: Record<string, string> = {};
    for (let index = 0; index < MAX_PROVIDER_ICONS + 5; index += 1) {
      entries[`provider-${String(index).padStart(3, '0')}`] = 'claude';
    }
    const icons = parseProviderIcons(entries);
    expect(Object.keys(icons).length).toBe(MAX_PROVIDER_ICONS);
    expect(icons['provider-000']).toBe('claude');
    expect(icons['provider-199']).toBe('claude');
    expect(icons['provider-200']).toBeUndefined();
  });

  test('__proto__, constructor, and prototype stay safe own properties, never dropped', () => {
    const raw = JSON.parse(
      '{"__proto__":"claude","constructor":"magpie","prototype":"codex","plain":"generic"}',
    ) as Record<string, unknown>;
    const icons = parseProviderIcons(raw);

    for (const key of ['__proto__', 'constructor', 'prototype', 'plain']) {
      expect({ key, own: Object.hasOwn(icons, key) }).toEqual({ key, own: true });
    }
    expect((icons as Record<string, unknown>)['__proto__']).toBe('claude');
    expect(Object.getPrototypeOf(icons)).toBe(Object.prototype);

    // The mapping survives a serialisation round trip without pollution.
    const stored = JSON.parse(JSON.stringify(icons)) as Record<string, string>;
    expect(Object.keys(stored).sort()).toEqual(['__proto__', 'constructor', 'plain', 'prototype'].sort());
    expect(stored['__proto__']).toBe('claude');
  });

  test('a real JSONC file with comments keeps prototype keys as own properties', () => {
    // Regression: jsonc-parser's plain parse used to lose own `__proto__`,
    // `constructor`, and `prototype` (they went through the property setter);
    // the file surfaces them again as plain string entries.
    const text = [
      '{',
      '  // icon overrides; keys may collide with the object model',
      '  "providerIcons": {',
      '    // the provider literally named `__proto__`',
      '    "__proto__": "claude",',
      '    "constructor": "magpie", /* and through a block comment */',
      '    "prototype": "codex",',
      '    "plain": "generic"',
      '  },',
      '  "baseUrl": "https://magpie.example.com"',
      '}',
    ].join('\n');
    const { config } = parseConfigText(text);
    for (const key of ['__proto__', 'constructor', 'prototype', 'plain']) {
      expect({ key, own: Object.hasOwn(config.providerIcons, key) }).toEqual({ key, own: true });
    }
    expect(config.providerIcons['__proto__']).toBe('claude');
    expect(config.providerIcons['constructor']).toBe('magpie');
    expect(config.providerIcons['prototype']).toBe('codex');
    // The panel's view of the same mapping round-trips through JSON unchanged.
    const stored = JSON.parse(JSON.stringify(config.providerIcons)) as Record<string, string>;
    expect(stored['__proto__']).toBe('claude');
    expect(stored['constructor']).toBe('magpie');
    expect(Object.getPrototypeOf({})).toBe(Object.prototype);
    expect(config.issue).toBeNull();
    expect(config.baseUrl).toBe('https://magpie.example.com');
  });

  test('unknown icon names are kept for the panel to filter; the service does not judge', () => {
    const { config } = parseConfigText(
      JSON.stringify({ providerIcons: { 'our-card': 'not-a-real-icon' } }),
    );
    expect(config.providerIcons).toEqual({ 'our-card': 'not-a-real-icon' });
    expect(config.issue).toBeNull();
  });
});

describe('card order keys', () => {
  const card = (overrides: Partial<QuotaCard>): QuotaCard => ({
    provider: 'r-magpie/x',
    name: 'X',
    kind: null,
    plan: null,
    user: null,
    balance: null,
    error: null,
    readAt: null,
    from: null,
    windows: [],
    ...overrides,
  });

  test('the key joins the encoded provider, kind, and user', () => {
    expect(cardOrderKey(card({ provider: 'r-magpie/workbuddy', kind: 'subscription', user: 'Lilixxs' }))).toBe(
      'r-magpie%2Fworkbuddy|subscription|Lilixxs',
    );
    expect(cardOrderKey(card({ provider: 'a|b', kind: null, user: null }))).toBe('a%7Cb||');
  });

  test('two cards that differ only by kind stay distinct', () => {
    const [plan, balance] = commandCodeCards.map((entry) => card(entry as Partial<QuotaCard>));
    expect(plan && balance ? cardOrderKey(plan) !== cardOrderKey(balance) : false).toBe(true);
  });

  test('an identical triple gets #2 and #3 in gateway order', () => {
    const cards = [card({ kind: 'plan' }), card({ kind: 'plan' }), card({ kind: 'plan' })];
    expect(cardOrderKeys(cards)).toEqual(['r-magpie%2Fx|plan|', 'r-magpie%2Fx|plan|#2', 'r-magpie%2Fx|plan|#3']);
  });
});

describe('applying a stored order', () => {
  const card = (kind: string): QuotaCard => ({
    provider: 'r-magpie/x',
    name: kind,
    kind,
    plan: null,
    user: null,
    balance: null,
    error: null,
    readAt: null,
    from: null,
    windows: [],
  });

  test('known cards follow the order and unknown ones keep gateway order after', () => {
    const cards = [card('a'), card('b'), card('c')];
    const keys = cardOrderKeys(cards);
    const ordered = applyCardOrder(cards, [keys[2]!, keys[0]!]);
    expect(ordered.map((entry) => entry.card.kind)).toEqual(['c', 'a', 'b']);
    expect(ordered.map((entry) => entry.key)).toEqual([keys[2]!, keys[0]!, keys[1]!]);
  });

  test('stale keys are ignored', () => {
    const cards = [card('a'), card('b')];
    const ordered = applyCardOrder(cards, ['r-magpie%2Fgone|plan|', ...cardOrderKeys(cards)]);
    expect(ordered.map((entry) => entry.card.kind)).toEqual(['a', 'b']);
  });

  test('an empty order leaves gateway order', () => {
    const cards = [card('a'), card('b')];
    expect(applyCardOrder(cards, []).map((entry) => entry.card.kind)).toEqual(['a', 'b']);
  });

  test('a suffixed key round-trips through the same list', () => {
    const cards = [card('plan'), card('plan'), card('balance')];
    const keys = cardOrderKeys(cards);
    const ordered = applyCardOrder(cards, [keys[1]!, keys[0]!, keys[2]!]);
    expect(ordered.map((entry) => entry.card.kind)).toEqual(['plan', 'plan', 'balance']);
    expect(ordered.map((entry) => entry.key)).toEqual([keys[1]!, keys[0]!, keys[2]!]);
  });
});

describe('normaliseBaseUrl', () => {
  test('loopback host detection', () => {
    expect(isLoopbackHostname('127.0.0.1')).toBe(true);
    expect(isLoopbackHostname('localhost')).toBe(true);
    expect(isLoopbackHostname('::1')).toBe(true);
    expect(isLoopbackHostname('[::1]')).toBe(true);
    expect(isLoopbackHostname('127.0.0.1.example.com')).toBe(false);
    expect(isLoopbackHostname('magpie.example.com')).toBe(false);
  });

  test('reports the host with its non-default port', () => {
    const parsed = normaliseBaseUrl('http://127.0.0.1:3425');
    expect(parsed).toEqual({ ok: true, baseUrl: 'http://127.0.0.1:3425', host: '127.0.0.1:3425', loopback: true });
  });
});

describe('validateConfigSettingsValues', () => {
  const base = {
    baseUrl: 'https://magpie.example.com',
    apiKey: null,
    refreshSeconds: 60,
    fontScale: 100,
    language: 'auto',
  };

  const rejects = (values: unknown, needle?: string): void => {
    const result = validateConfigSettingsValues(values);
    expect(result.ok).toBe(false);
    if (!result.ok && needle !== undefined) expect(result.message).toContain(needle);
  };

  test('accepts a valid eight-field object and normalises baseUrl and apiKey', () => {
    const result = validateConfigSettingsValues({
      baseUrl: 'https://magpie.example.com/',
      apiKey: '  sk-live-key  ',
      refreshSeconds: 90,
      fontScale: 150,
      cardOrder: ['a|b|', 'c|d|'],
      language: 'zh-CN',
      providerIcons: { '~keys': 'magpie', openai: 'claude' },
      lowQuotaThresholds: { claude: 20, openai: 10.5 },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value).toEqual({
      baseUrl: 'https://magpie.example.com',
      apiKey: 'sk-live-key',
      apiKeyEnv: null,
      refreshSeconds: 90,
      fontScale: 150,
      cardOrder: ['a|b|', 'c|d|'],
      language: 'zh-CN',
      providerIcons: { '~keys': 'magpie', openai: 'claude' },
      lowQuotaThresholds: { claude: 20, openai: 10.5 },
    });
  });

  test('keeps a path prefix and accepts a loopback http endpoint', () => {
    const prefix = validateConfigSettingsValues({ ...base, baseUrl: 'https://example.com/magpie/' });
    expect(prefix.ok === true ? prefix.value.baseUrl : null).toBe('https://example.com/magpie');

    const loopback = validateConfigSettingsValues({ ...base, baseUrl: 'http://127.0.0.1:3425' });
    expect(loopback.ok === true ? loopback.value.baseUrl : null).toBe('http://127.0.0.1:3425');
  });

  test('accepts null and undefined apiKey as null; cardOrder, providerIcons, and lowQuotaThresholds may be absent', () => {
    for (const apiKey of [null, undefined]) {
      const result = validateConfigSettingsValues({ ...base, apiKey });
      expect({ apiKey, ok: result.ok }).toEqual({ apiKey, ok: true });
      if (result.ok) expect(result.value.apiKey).toBeNull();
    }
    const bare = validateConfigSettingsValues(base);
    expect(bare.ok).toBe(true);
    if (bare.ok) {
      expect(bare.value.cardOrder).toEqual([]);
      expect(bare.value.providerIcons).toEqual({});
      expect(bare.value.lowQuotaThresholds).toEqual({});
    }
  });

  test('rejects an unusable baseUrl', () => {
    rejects({ ...base, baseUrl: 'ftp://example.com' }, 'http');
    rejects({ ...base, baseUrl: 'http://magpie.example.com' }, 'https');
    rejects({ ...base, baseUrl: 'https://user:pass@example.com' }, 'credentials');
    rejects({ ...base, baseUrl: 'https://example.com/?a=1' });
    rejects({ ...base, baseUrl: 'https://example.com/#x' });
    rejects({ ...base, baseUrl: '/v1' });
    rejects({ ...base, baseUrl: '' });
    rejects({ ...base, baseUrl: 42 }, 'string');
  });

  test('rejects an unusable apiKey', () => {
    rejects({ ...base, apiKey: '' }, 'empty');
    rejects({ ...base, apiKey: '   ' }, 'empty');
    rejects({ ...base, apiKey: 'a b' }, 'whitespace');
    rejects({ ...base, apiKey: 'a\nb' }, 'whitespace');
    rejects({ ...base, apiKey: 'a\u0007b' }, 'control');
    rejects({ ...base, apiKey: 'a'.repeat(4097) }, '4096');
    rejects({ ...base, apiKey: 7 }, 'string');
  });

  test('accepts an apiKey at the 4096-character limit', () => {
    const result = validateConfigSettingsValues({ ...base, apiKey: 'a'.repeat(4096) });
    expect(result.ok).toBe(true);
  });

  test('rejects refreshSeconds outside 5..3600 and non-integers', () => {
    rejects({ ...base, refreshSeconds: 4 }, 'between');
    rejects({ ...base, refreshSeconds: 3601 }, 'between');
    rejects({ ...base, refreshSeconds: 1.5 }, 'integer');
    rejects({ ...base, refreshSeconds: '60' }, 'integer');
    rejects({ ...base, refreshSeconds: true });
  });

  test('rejects fontScale outside 50..200 and non-integers', () => {
    rejects({ ...base, fontScale: 49 }, '50');
    rejects({ ...base, fontScale: 201 }, '200');
    rejects({ ...base, fontScale: 1.5 });
    rejects({ ...base, fontScale: '100' });
    rejects({ ...base, fontScale: null });
  });

  test('rejects an empty or non-string language, including a missing one', () => {
    rejects({ ...base, language: '' }, 'non-empty');
    rejects({ ...base, language: 42 }, 'string');
    rejects({ ...base, language: null });
    const { language: _omitted, ...withoutLanguage } = base;
    rejects(withoutLanguage, 'language');
  });

  test('rejects a non-array or invalid cardOrder', () => {
    rejects({ ...base, cardOrder: 'nope' }, 'array');
    rejects({ ...base, cardOrder: 42 });
    rejects({ ...base, cardOrder: [7] });
    rejects({ ...base, cardOrder: [''] });
    rejects({ ...base, cardOrder: ['x'.repeat(MAX_CARD_ORDER_KEY + 1)] });
    rejects({
      ...base,
      cardOrder: Array.from({ length: MAX_CARD_ORDER + 1 }, (_, index) => `k${index}`),
    });
  });

  test('rejects a non-object or invalid providerIcons', () => {
    rejects({ ...base, providerIcons: 'nope' }, 'object');
    rejects({ ...base, providerIcons: 42 });
    rejects({ ...base, providerIcons: [] });
    rejects({ ...base, providerIcons: null });
    rejects({ ...base, providerIcons: { good: 'claude', bad: 7 } }, 'values');
    rejects({ ...base, providerIcons: { good: '' } }, 'values');
    rejects({ ...base, providerIcons: { '': 'claude' } }, 'keys');
    rejects(
      { ...base, providerIcons: { ['k'.repeat(MAX_PROVIDER_ICON_LENGTH + 1)]: 'claude' } },
      'keys',
    );
    rejects(
      { ...base, providerIcons: { long: 'v'.repeat(MAX_PROVIDER_ICON_LENGTH + 1) } },
      'values',
    );
    rejects(
      {
        ...base,
        providerIcons: Object.fromEntries(
          Array.from({ length: MAX_PROVIDER_ICONS + 1 }, (_, index) => [`p${index}`, 'claude']),
        ),
      },
      '200',
    );
  });

  test('rejects values that are not JSON objects, and missing mandatory fields', () => {
    for (const raw of ['nope', 42, null, [], true]) rejects(raw);
    rejects({}, 'baseUrl');
  });

  test('__proto__, constructor, and prototype stay own data properties without polluting Object.prototype', () => {
    const raw = JSON.parse(
      '{"baseUrl":"http://127.0.0.1:3425","apiKey":null,"refreshSeconds":60,"fontScale":100,"language":"auto","providerIcons":{"__proto__":"claude","constructor":"magpie","prototype":"codex","plain":"generic"}}',
    ) as Record<string, unknown>;
    const result = validateConfigSettingsValues(raw);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const icons = result.value.providerIcons as Record<string, unknown>;
    for (const key of ['__proto__', 'constructor', 'prototype', 'plain']) {
      expect({ key, own: Object.hasOwn(icons, key) }).toEqual({ key, own: true });
    }
    expect(icons['__proto__']).toBe('claude');
    expect(icons['constructor']).toBe('magpie');
    expect(icons['prototype']).toBe('codex');
    expect(Object.getPrototypeOf(icons)).toBe(Object.prototype);
    // No prototype pollution happened anywhere.
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect((Object.prototype as Record<string, unknown>).polluted).toBeUndefined();

    // The mapping survives a serialisation round trip unchanged.
    const stored = JSON.parse(JSON.stringify(icons)) as Record<string, string>;
    expect(Object.keys(stored).sort()).toEqual(['__proto__', 'constructor', 'plain', 'prototype'].sort());
    expect(stored['__proto__']).toBe('claude');
  });

  test('rejects a non-object or invalid lowQuotaThresholds', () => {
    rejects({ ...base, lowQuotaThresholds: 'nope' }, 'object');
    rejects({ ...base, lowQuotaThresholds: 42 });
    rejects({ ...base, lowQuotaThresholds: [] });
    rejects({ ...base, lowQuotaThresholds: null });
    rejects({ ...base, lowQuotaThresholds: { '': 10 } }, 'keys');
    rejects(
      { ...base, lowQuotaThresholds: { ['k'.repeat(MAX_LOW_QUOTA_PROVIDER_LENGTH + 1)]: 10 } },
      'keys',
    );
    rejects({ ...base, lowQuotaThresholds: { claude: -0.1 } }, '0');
    rejects({ ...base, lowQuotaThresholds: { claude: 100.1 } }, '100');
    rejects({ ...base, lowQuotaThresholds: { claude: Number.NaN } }, '0');
    rejects({ ...base, lowQuotaThresholds: { claude: '20' } }, '0');
    rejects(
      {
        ...base,
        lowQuotaThresholds: Object.fromEntries(
          Array.from({ length: MAX_LOW_QUOTA_THRESHOLDS + 1 }, (_, index) => [`p${index}`, 10]),
        ),
      },
      '200',
    );
  });

  test('accepts boundary values 0 and 100 and keeps __proto__ as a safe own property in lowQuotaThresholds', () => {
    const raw = JSON.parse(
      '{"baseUrl":"http://127.0.0.1:3425","apiKey":null,"refreshSeconds":60,"fontScale":100,"language":"auto","lowQuotaThresholds":{"__proto__":0,"constructor":100,"claude":12.5}}',
    ) as Record<string, unknown>;
    const result = validateConfigSettingsValues(raw);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const thresholds = result.value.lowQuotaThresholds as Record<string, unknown>;
    for (const key of ['__proto__', 'constructor', 'claude']) {
      expect({ key, own: Object.hasOwn(thresholds, key) }).toEqual({ key, own: true });
    }
    expect(thresholds['__proto__']).toBe(0);
    expect(thresholds['constructor']).toBe(100);
    expect(thresholds['claude']).toBe(12.5);
    expect(Object.getPrototypeOf(thresholds)).toBe(Object.prototype);
    expect((Object.prototype as Record<string, unknown>).polluted).toBeUndefined();
  });
});

describe('parseLowQuotaThresholds', () => {
  test('keeps valid 0..100 percentages and silently drops invalid entries', () => {
    expect(DEFAULT_LOW_QUOTA_THRESHOLD).toBe(10);
    const parsed = parseLowQuotaThresholds({
      claude: 15,
      codex: 0,
      gemini: 100,
      decimal: 0.25,
      negative: -1,
      tooHigh: 101,
      nan: Number.NaN,
      inf: Number.POSITIVE_INFINITY,
      str: '20',
      '': 10,
      ['x'.repeat(MAX_LOW_QUOTA_PROVIDER_LENGTH + 1)]: 10,
    });
    expect(parsed).toEqual({ claude: 15, codex: 0, gemini: 100, decimal: 0.25 });
  });

  test('non-objects fall back to an empty map and entries are capped at 200', () => {
    expect(parseLowQuotaThresholds(null)).toEqual({});
    expect(parseLowQuotaThresholds([])).toEqual({});
    expect(parseLowQuotaThresholds('10')).toEqual({});
    const huge = Object.fromEntries(
      Array.from({ length: MAX_LOW_QUOTA_THRESHOLDS + 25 }, (_, i) => [`p${i}`, 10]),
    );
    expect(Object.keys(parseLowQuotaThresholds(huge)).length).toBe(MAX_LOW_QUOTA_THRESHOLDS);
  });

  test('lenient parsing keeps __proto__ and constructor as safe own properties', () => {
    const raw = JSON.parse('{"__proto__":25,"constructor":5,"plain":10}') as Record<string, unknown>;
    const parsed = parseLowQuotaThresholds(raw);
    expect(Object.hasOwn(parsed, '__proto__')).toBe(true);
    expect(Object.hasOwn(parsed, 'constructor')).toBe(true);
    expect(parsed['__proto__']).toBe(25);
    expect(parsed['constructor']).toBe(5);
    expect(parsed['plain']).toBe(10);
    expect(Object.getPrototypeOf(parsed)).toBe(Object.prototype);
  });
});

describe('readConfig stat cache', () => {
  const dirs: string[] = [];
  const makeDir = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'magpie-config-cache-'));
    dirs.push(dir);
    return dir;
  };

  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  test('reuses the cached ServiceConfig when file stat metadata is unchanged', async () => {
    const dir = makeDir();
    const path = join(dir, 'config.jsonc');
    const text = JSON.stringify({ baseUrl: 'https://magpie.example.com', refreshSeconds: 90 });
    writeFileSync(path, text, 'utf8');

    const first = await readConfig(path);
    const second = await readConfig(path);

    expect(second.config).toBe(first.config);
    expect(second.config.baseUrl).toBe('https://magpie.example.com');
    expect(second.config.refreshSeconds).toBe(90);

    // readConfigFile remains uncached and always reads raw bytes.
    const raw = await readConfigFile(path);
    expect(raw).toEqual({ kind: 'ok', text });
  });

  test('reloads immediately after an in-place edit or atomic rename', async () => {
    const dir = makeDir();
    const path = join(dir, 'config.jsonc');
    writeFileSync(path, JSON.stringify({ baseUrl: 'https://aaa.example.com', refreshSeconds: 30 }), 'utf8');

    const first = await readConfig(path);
    expect(first.config.baseUrl).toBe('https://aaa.example.com');

    // In-place edit (different size and mtime).
    writeFileSync(
      path,
      JSON.stringify({ baseUrl: 'https://edited.example.com', refreshSeconds: 45, fontScale: 120 }),
      'utf8',
    );
    const afterInPlace = await readConfig(path);
    expect(afterInPlace.config).not.toBe(first.config);
    expect(afterInPlace.config.baseUrl).toBe('https://edited.example.com');
    expect(afterInPlace.config.refreshSeconds).toBe(45);

    // Atomic rename with the exact same byte length (new inode invalidates the cache).
    const sameLength = JSON.stringify({
      baseUrl: 'https://rename.example.com',
      refreshSeconds: 55,
      fontScale: 120,
    });
    const temp = join(dir, 'config.jsonc.tmp');
    writeFileSync(temp, sameLength, 'utf8');
    renameSync(temp, path);

    const afterRename = await readConfig(path);
    expect(afterRename.config).not.toBe(afterInPlace.config);
    expect(afterRename.config.baseUrl).toBe('https://rename.example.com');
    expect(afterRename.config.refreshSeconds).toBe(55);
  });

  test('bypasses the cache and evicts prior entries for missing, symlink, directory, and unreadable paths', async () => {
    const dir = makeDir();
    const path = join(dir, 'config.jsonc');

    // Warm the cache with a regular file.
    writeFileSync(path, JSON.stringify({ baseUrl: 'https://cached.example.com' }), 'utf8');
    const cached = await readConfig(path);
    expect(cached.config.baseUrl).toBe('https://cached.example.com');

    // Missing file (ENOENT) evicts the cached entry.
    rmSync(path);
    const missing = await readConfig(path);
    expect(missing.config.validity).toBe('missing');
    expect(missing.config.present).toBe(false);

    // Re-creating the file reparses instead of returning the evicted entry.
    writeFileSync(path, JSON.stringify({ baseUrl: 'https://cached.example.com' }), 'utf8');
    const recreated = await readConfig(path);
    expect(recreated.config).not.toBe(cached.config);

    // Symlink bypasses cache and evicts the prior entry.
    if (process.platform !== 'win32') {
      const target = join(dir, 'target.jsonc');
      writeFileSync(target, JSON.stringify({ baseUrl: 'https://target.example.com' }), 'utf8');
      rmSync(path);
      symlinkSync(target, path);
      const fromLink = await readConfig(path);
      expect(fromLink.config.validity).toBe('unreadable');
      expect(fromLink.config.issue?.message).toContain('not a regular file');
      rmSync(path);
    }

    // Directory bypasses cache and evicts the prior entry.
    writeFileSync(path, JSON.stringify({ baseUrl: 'https://before-dir.example.com' }), 'utf8');
    const beforeDir = await readConfig(path);
    rmSync(path);
    mkdirSync(path);
    const fromDir = await readConfig(path);
    expect(fromDir.config.validity).toBe('unreadable');
    expect(fromDir.config.issue?.message).toContain('not a regular file');
    rmSync(path, { recursive: true, force: true });

    writeFileSync(path, JSON.stringify({ baseUrl: 'https://before-dir.example.com' }), 'utf8');
    const afterDir = await readConfig(path);
    expect(afterDir.config).not.toBe(beforeDir.config);

    // Unreadable regular file bypasses cache and evicts the prior entry.
    if (process.platform !== 'win32' && process.getuid?.() !== 0) {
      chmodSync(path, 0o000);
      try {
        const unreadableRead = await readConfig(path);
        expect(unreadableRead.config.validity).toBe('unreadable');
        expect(unreadableRead.config.issue?.kind).toBe('unreadable');
      } finally {
        chmodSync(path, 0o600);
      }
      const restored = await readConfig(path);
      expect(restored.config).not.toBe(afterDir.config);
      expect(restored.config.baseUrl).toBe('https://before-dir.example.com');
    }
  });

  test('evicts the oldest entries once the cache exceeds its capacity cap', async () => {
    const dir = makeDir();
    const paths = Array.from({ length: 65 }, (_, index) => {
      const file = join(dir, `config-${index}.jsonc`);
      writeFileSync(file, JSON.stringify({ baseUrl: `https://host-${index}.example.com` }), 'utf8');
      return file;
    });

    const first0 = await readConfig(paths[0]!);
    let last64 = first0;
    for (let index = 1; index < paths.length; index += 1) {
      last64 = await readConfig(paths[index]!);
    }

    // Entry 64 is still warm; entry 0 was evicted by the 64-path cap.
    const hit64 = await readConfig(paths[64]!);
    expect(hit64.config).toBe(last64.config);

    const miss0 = await readConfig(paths[0]!);
    expect(miss0.config).not.toBe(first0.config);
    expect(miss0.config).toEqual(first0.config);
  });
});

describe('apiKeyEnv parsing, validation, and fallback resolution', () => {
  test('parseApiKeyEnvValue accepts null, undefined, and valid POSIX env names', () => {
    expect(parseApiKeyEnvValue(null)).toEqual({ ok: true, value: null });
    expect(parseApiKeyEnvValue(undefined)).toEqual({ ok: true, value: null });
    expect(parseApiKeyEnvValue('MAGPIE_API_KEY')).toEqual({ ok: true, value: 'MAGPIE_API_KEY' });
    expect(parseApiKeyEnvValue('  _MAGPIE_KEY_2  ')).toEqual({ ok: true, value: '_MAGPIE_KEY_2' });
    const atLimit = 'A' + 'B'.repeat(MAX_API_KEY_ENV_LENGTH - 1);
    expect(parseApiKeyEnvValue(atLimit)).toEqual({ ok: true, value: atLimit });
  });

  test('parseApiKeyEnvValue rejects empty, non-string, oversized, or non-POSIX names', () => {
    for (const bad of ['', '   ', '1STARTS_WITH_DIGIT', 'HAS-DASH', '$MAGPIE', 'A=B', 'A B', 'A\nB', 42, true, {}]) {
      expect(parseApiKeyEnvValue(bad).ok).toBe(false);
    }
    expect(parseApiKeyEnvValue('A'.repeat(MAX_API_KEY_ENV_LENGTH + 1)).ok).toBe(false);
  });

  test('parseConfigText and validateConfigSettingsValues accept valid apiKeyEnv and reject invalid ones', () => {
    const valid = parseConfigText(JSON.stringify({ baseUrl: 'https://magpie.example.com', apiKeyEnv: 'MAGPIE_API_KEY' }));
    expect(valid.config.issue).toBeNull();
    expect(valid.config.apiKeyEnv).toBe('MAGPIE_API_KEY');

    const invalid = parseConfigText(JSON.stringify({ baseUrl: 'https://magpie.example.com', apiKeyEnv: 'BAD-NAME' }));
    expect(invalid.config.issue?.kind).toBe('invalid');
    expect(invalid.config.issues.some((i) => i.field === 'apiKeyEnv')).toBe(true);
    expect(invalid.config.apiKeyEnv).toBeNull();

    const settingsOk = validateConfigSettingsValues({
      baseUrl: 'https://magpie.example.com',
      apiKey: null,
      apiKeyEnv: '  MAGPIE_TOKEN  ',
      refreshSeconds: 60,
      fontScale: 100,
      language: 'auto',
    });
    expect(settingsOk.ok).toBe(true);
    if (settingsOk.ok) expect(settingsOk.value.apiKeyEnv).toBe('MAGPIE_TOKEN');

    const settingsBad = validateConfigSettingsValues({
      baseUrl: 'https://magpie.example.com',
      apiKey: null,
      apiKeyEnv: '123_BAD',
      refreshSeconds: 60,
      fontScale: 100,
      language: 'auto',
    });
    expect(settingsBad.ok).toBe(false);
  });

  test('resolveEffectiveApiKey prioritises apiKeyEnv over apiKey and falls back when unset or empty', () => {
    // 1. Both set and env present -> env wins, trimmed.
    expect(
      resolveEffectiveApiKey(
        { apiKey: 'config-key', apiKeyEnv: 'MAGPIE_API_KEY' },
        { MAGPIE_API_KEY: '  env-key-123  ' },
      ),
    ).toEqual({
      apiKey: 'env-key-123',
      source: 'env',
      envName: 'MAGPIE_API_KEY',
      envPresent: true,
      envMissing: false,
    });

    // 2. apiKeyEnv unset, apiKey present -> falls back to config.
    expect(
      resolveEffectiveApiKey({ apiKey: 'config-key', apiKeyEnv: 'MAGPIE_API_KEY' }, {}),
    ).toEqual({
      apiKey: 'config-key',
      source: 'config',
      envName: 'MAGPIE_API_KEY',
      envPresent: false,
      envMissing: true,
    });

    // 3. apiKeyEnv empty/whitespace-only, apiKey present -> falls back to config.
    expect(
      resolveEffectiveApiKey({ apiKey: 'config-key', apiKeyEnv: 'MAGPIE_API_KEY' }, { MAGPIE_API_KEY: '   \t ' }),
    ).toEqual({
      apiKey: 'config-key',
      source: 'config',
      envName: 'MAGPIE_API_KEY',
      envPresent: false,
      envMissing: true,
    });

    // 4. apiKeyEnv contains internal whitespace/control chars -> unusable, falls back to config.
    expect(
      resolveEffectiveApiKey({ apiKey: 'config-key', apiKeyEnv: 'MAGPIE_API_KEY' }, { MAGPIE_API_KEY: 'bad\nkey' }),
    ).toEqual({
      apiKey: 'config-key',
      source: 'config',
      envName: 'MAGPIE_API_KEY',
      envPresent: false,
      envMissing: true,
    });

    // 5. apiKeyEnv unset and apiKey null -> none.
    expect(
      resolveEffectiveApiKey({ apiKey: null, apiKeyEnv: 'MAGPIE_API_KEY' }, {}),
    ).toEqual({
      apiKey: null,
      source: 'none',
      envName: 'MAGPIE_API_KEY',
      envPresent: false,
      envMissing: true,
    });

    // 6. Only apiKey set -> config without fallback flag.
    expect(
      resolveEffectiveApiKey({ apiKey: 'config-key', apiKeyEnv: null }, { MAGPIE_API_KEY: 'unused' }),
    ).toEqual({
      apiKey: 'config-key',
      source: 'config',
      envName: null,
      envPresent: false,
      envMissing: false,
    });

    // 7. Neither set -> none.
    expect(resolveEffectiveApiKey({ apiKey: null, apiKeyEnv: null }, {})).toEqual({
      apiKey: null,
      source: 'none',
      envName: null,
      envPresent: false,
      envMissing: false,
    });
  });

  test('readConfig attaches structured error codes for non-regular and unreadable paths', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'magpie-config-code-'));
    try {
      const folderPath = join(dir, 'as-dir');
      mkdirSync(folderPath);
      const dirResult = await readConfig(folderPath);
      expect(dirResult.config.validity).toBe('unreadable');
      expect(dirResult.config.issue?.code).toBe('config.fileNotRegular');
      expect(dirResult.config.issues[0]?.code).toBe('config.fileNotRegular');

      const targetPath = join(dir, 'target.jsonc');
      writeFileSync(targetPath, '{}', 'utf8');
      const linkPath = join(dir, 'link.jsonc');
      let symlinkCreated = false;
      try {
        symlinkSync(targetPath, linkPath);
        symlinkCreated = true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'EPERM') throw err;
      }
      if (symlinkCreated) {
        const linkResult = await readConfig(linkPath);
        expect(linkResult.config.validity).toBe('unreadable');
        expect(linkResult.config.issue?.code).toBe('config.fileNotRegular');
        expect(linkResult.config.issues[0]?.code).toBe('config.fileNotRegular');
      }

      if (process.getuid && process.getuid() !== 0) {
        const lockedPath = join(dir, 'locked.jsonc');
        writeFileSync(lockedPath, '{}', 'utf8');
        chmodSync(lockedPath, 0o000);
        try {
          const lockedResult = await readConfig(lockedPath);
          expect(lockedResult.config.validity).toBe('unreadable');
          expect(lockedResult.config.issue?.code).toBe('config.fileUnreadableCode');
          expect(lockedResult.config.issue?.params?.errorCode).toBe('EACCES');
        } finally {
          chmodSync(lockedPath, 0o600);
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('describeConfigFileFailure maps not-regular and unreadable failures consistently', () => {
    const notRegular = describeConfigFileFailure({ kind: 'not-regular' });
    expect(notRegular).toEqual({
      message: 'The config path is not a regular file.',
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
    expect('params' in notRegular.issue).toBe(false);
    expect('params' in notRegular.issues[0]!).toBe(false);

    const withCode = describeConfigFileFailure({ kind: 'unreadable', code: 'EACCES' });
    expect(withCode).toEqual({
      message: 'The config file could not be read (EACCES).',
      issue: {
        kind: 'unreadable',
        code: 'config.fileUnreadableCode',
        params: { errorCode: 'EACCES' },
        message: 'The config file could not be read (EACCES).',
      },
      issues: [
        {
          field: 'document',
          kind: 'unreadable',
          code: 'config.fileUnreadableCode',
          params: { errorCode: 'EACCES' },
          message: 'The config file could not be read (EACCES).',
        },
      ],
    });

    const withoutCode = describeConfigFileFailure({ kind: 'unreadable', code: null });
    expect(withoutCode).toEqual({
      message: 'The config file could not be read (unknown error).',
      issue: {
        kind: 'unreadable',
        code: 'config.fileUnreadable',
        message: 'The config file could not be read (unknown error).',
      },
      issues: [
        {
          field: 'document',
          kind: 'unreadable',
          code: 'config.fileUnreadable',
          message: 'The config file could not be read (unknown error).',
        },
      ],
    });
    expect('params' in withoutCode.issue).toBe(false);
    expect('params' in withoutCode.issues[0]!).toBe(false);
  });
});
