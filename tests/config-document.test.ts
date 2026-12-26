import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  inspectConfigDocument,
  offsetToLineColumn,
  parseConfigText,
  readCardOrderLenient,
  recoverConfigValues,
  setCardOrderText,
  setConfigValuesText,
  validateRawConfigDocument,
  validateRawConfigText,
} from '../src/shared/config-document.ts';
import {
  DEFAULT_BASE_URL,
  DEFAULT_FONT_SCALE,
  DEFAULT_LANGUAGE,
  DEFAULT_REFRESH_SECONDS,
  MAX_LOW_QUOTA_THRESHOLDS,
  MAX_PROVIDER_ICONS,
  type ConfigErrorCode,
  type ConfigSettingsValues,
} from '../src/shared/magpie.ts';
import {
  redactApiKeysInText,
  renderConfigTemplate,
  renderRebuiltConfig,
} from '../src/service/config-template.ts';
import { saveConfigForm } from '../src/service/config-write.ts';

const fields = (text: string): string[] => parseConfigText(text).config.issues.map((issue) => issue.field);

describe('strict JSONC inspection', () => {
  test('accepts line and block comments', () => {
    const text = `{
      // a line comment
      "baseUrl": "https://magpie.example.com", /* a block comment */
      "refreshSeconds": 90
    }`;
    expect(inspectConfigDocument(text).state).toBe('ok');
    expect(parseConfigText(text).config.validity).toBe('valid');
  });

  test('does not treat // or /* inside strings as comments', () => {
    const text = `{
      "path": "https://example.com/a//b",
      "block": "/* not a comment */",
      "quote": "a\\"//b"
    }`;
    expect(inspectConfigDocument(text).state).toBe('ok');
  });

  test('rejects a trailing comma', () => {
    expect(inspectConfigDocument('{"baseUrl":"http://127.0.0.1:3425",}').state).toBe('syntax');
    expect(parseConfigText('{"baseUrl":"http://127.0.0.1:3425",}').config.issue?.kind).toBe('invalid-json');
  });

  test('rejects a truncated string, an empty file, and a non-object root', () => {
    expect(inspectConfigDocument('{"baseUrl": "https://magpie.example.com').state).toBe('syntax');
    expect(inspectConfigDocument('').state).toBe('syntax');
    expect(inspectConfigDocument('[1,2,3]').state).toBe('non-object');
    expect(inspectConfigDocument('null').state).toBe('non-object');
  });

  test('rejects duplicate top-level keys and allows a nested duplicate', () => {
    const duplicate = inspectConfigDocument('{"baseUrl":"https://a.example","baseUrl":"https://b.example"}');
    expect(duplicate.state).toBe('duplicate');
    if (duplicate.state === 'duplicate') expect(duplicate.keys).toEqual(['baseUrl']);

    const nested = '{"outer":{"x":1,"x":2}}';
    expect(inspectConfigDocument(nested).state).toBe('ok');
  });

  test('checks the whole document instead of trusting the tolerant value', () => {
    const inspection = inspectConfigDocument('{"a": 1 "b": 2}');
    expect(inspection.state).toBe('syntax');
    if (inspection.state === 'syntax') expect(inspection.errors.length).toBeGreaterThan(0);
  });

  test('validity includes lenient fields but keeps the endpoint', () => {
    const { config } = parseConfigText(
      '{"baseUrl":"https://magpie.example.com","fontScale":999,"cardOrder":["ok",2],"language":42}',
    );
    expect(config.validity).toBe('invalid');
    expect(config.issue).toBeNull();
    expect(config.baseUrl).toBe('https://magpie.example.com');
    expect(config.fontScale).toBe(DEFAULT_FONT_SCALE);
    expect(config.fontScaleInvalid).toBe(true);
    expect(config.cardOrder).toEqual(['ok']);
    expect(config.cardOrderInvalid).toBe(true);
    expect(config.language).toBe(DEFAULT_LANGUAGE);
    expect(config.languageInvalid).toBe(true);
    expect(config.issues.map((issue) => issue.field).sort()).toEqual(['cardOrder', 'fontScale', 'language']);
  });

  test('a fatal endpoint error still falls back to the whole default config', () => {
    const { config } = parseConfigText('{"baseUrl":"http://magpie.example.com","fontScale":150}');
    expect(config.validity).toBe('invalid');
    expect(config.issue?.kind).toBe('invalid');
    expect(config.baseUrl).toBe(DEFAULT_BASE_URL);
    expect(config.fontScale).toBe(DEFAULT_FONT_SCALE);
    expect(fields('{"baseUrl":"http://magpie.example.com"}')).toEqual(['baseUrl']);
  });
});

describe('UTF-8 BOM', () => {
  const bom = '\uFEFF';

  test('accepts exactly one leading BOM and keeps endpoint and key', () => {
    const text = `${bom}{"baseUrl":"https://magpie.example.com","apiKey":"secret-key"}`;
    expect(inspectConfigDocument(text).state).toBe('ok');
    const { config } = parseConfigText(text);
    expect(config.validity).toBe('valid');
    expect(config.issue).toBeNull();
    expect(config.baseUrl).toBe('https://magpie.example.com');
    expect(config.apiKey).toBe('secret-key');
  });

  test('still rejects a second BOM, a mid-document BOM, a trailing comma, and duplicates', () => {
    expect(inspectConfigDocument(`${bom}${bom}{"baseUrl":"http://127.0.0.1:3425"}`).state).toBe(
      'syntax',
    );
    expect(
      inspectConfigDocument('{\uFEFF"baseUrl":"http://127.0.0.1:3425"}').state,
    ).toBe('syntax');
    expect(inspectConfigDocument(`${bom}{"baseUrl":"http://127.0.0.1:3425",}`).state).toBe(
      'syntax',
    );
    const duplicate = inspectConfigDocument(
      `${bom}{"baseUrl":"https://a.example","baseUrl":"https://b.example"}`,
    );
    expect(duplicate.state).toBe('duplicate');
  });

  test('the local cardOrder edit preserves the BOM, CRLF, and outside comments', () => {
    const text = `${bom}{\r\n  // keep\r\n  "cardOrder": [\r\n    "old"\r\n  ],\r\n  "baseUrl": "https://magpie.example.com"\r\n}\r\n`;
    const next = setCardOrderText(text, ['new']);
    expect(next).not.toBeNull();
    expect(next?.startsWith(bom)).toBe(true);
    const body = (next ?? '').slice(1);
    expect(body).toContain('// keep');
    expect(body).toContain('\r\n');
    expect(body).not.toContain('"old"');
    const parsed = inspectConfigDocument(next ?? '');
    expect(parsed.state).toBe('ok');
    if (parsed.state === 'ok') expect(parsed.value.cardOrder).toEqual(['new']);
  });

  test('inserting cardOrder after a BOM does not shift the property offsets', () => {
    const text = `${bom}{\n  "baseUrl": "http://127.0.0.1:3425",\n  "custom": { "x": 1 }\n}\n`;
    const next = setCardOrderText(text, ['k']);
    expect(next?.startsWith(bom)).toBe(true);
    const parsed = inspectConfigDocument(next ?? '');
    expect(parsed.state).toBe('ok');
    if (parsed.state === 'ok') {
      expect(parsed.value.cardOrder).toEqual(['k']);
      expect(parsed.value.custom).toEqual({ x: 1 });
      expect(parsed.value.baseUrl).toBe('http://127.0.0.1:3425');
    }
  });

  test('recovery strips the BOM before slicing values', () => {
    const recovered = recoverConfigValues(
      `${bom}{\n  "baseUrl": "https://magpie.example.com",\n  "apiKey": "secret",\n  "refreshSeconds": 90\n`,
    );
    expect(recovered.values.baseUrl).toBe('https://magpie.example.com');
    expect(recovered.values.apiKey).toBe('secret');
    expect(recovered.values.refreshSeconds).toBe(90);
    expect(recovered.restored).toEqual(['baseUrl', 'apiKey', 'refreshSeconds']);
  });
});

describe('conservative recovery', () => {
  test('restores complete root properties and the endpoint/key pair', () => {
    const text = `{
      // leading comment
      "baseUrl": "https://magpie.example.com",
      "apiKey": "secret-key",
      "refreshSeconds": 90,
      "fontScale": 150,
      "language": "zh-CN",
      "providerIcons": {"openai-mm": "claude"},
      "lowQuotaThresholds": {"claude": 20},
      "cardOrder": ["old"]
    `;
    const recovered = recoverConfigValues(text);
    expect(recovered.values).toEqual({
      baseUrl: 'https://magpie.example.com',
      apiKey: 'secret-key',
      apiKeyEnv: null,
      refreshSeconds: 90,
      fontScale: 150,
      language: 'zh-CN',
      providerIcons: { 'openai-mm': 'claude' },
      lowQuotaThresholds: { claude: 20 },
    });
    expect(recovered.restored).toEqual([
      'baseUrl',
      'apiKey',
      'refreshSeconds',
      'fontScale',
      'language',
      'providerIcons',
      'lowQuotaThresholds',
    ]);
    expect(recovered.defaulted).toEqual(['apiKeyEnv']);
  });

  test('a duplicated endpoint or key defaults the whole pair', () => {
    const endpoint = recoverConfigValues(
      '{"baseUrl":"https://a.example","baseUrl":"https://b.example","apiKey":"k"}',
    );
    expect(endpoint.values.baseUrl).toBe(DEFAULT_BASE_URL);
    expect(endpoint.values.apiKey).toBeNull();
    expect(endpoint.defaulted).toContain('baseUrl');
    expect(endpoint.defaulted).toContain('apiKey');

    const key = recoverConfigValues('{"baseUrl":"https://a.example","apiKey":"k","apiKey":"k2"}');
    expect(key.values.baseUrl).toBe(DEFAULT_BASE_URL);
    expect(key.values.apiKey).toBeNull();
    expect(key.defaulted).toContain('baseUrl');
    expect(key.defaulted).toContain('apiKey');
  });

  test('never attaches a surviving key to the default or an invalid endpoint', () => {
    const onlyKey = recoverConfigValues('{"apiKey":"secret"}');
    expect(onlyKey.values.baseUrl).toBe(DEFAULT_BASE_URL);
    expect(onlyKey.values.apiKey).toBeNull();
    expect(onlyKey.defaulted).toContain('apiKey');

    const badEndpoint = recoverConfigValues('{"baseUrl":"http://remote.example.com","apiKey":"secret"}');
    expect(badEndpoint.values.baseUrl).toBe(DEFAULT_BASE_URL);
    expect(badEndpoint.values.apiKey).toBeNull();
  });

  test('a proven endpoint with an invalid key keeps the endpoint and drops the key', () => {
    const recovered = recoverConfigValues('{"baseUrl":"https://a.example","apiKey":"bad key"}');
    expect(recovered.values.baseUrl).toBe('https://a.example');
    expect(recovered.values.apiKey).toBeNull();
    expect(recovered.restored).toContain('baseUrl');
    expect(recovered.defaulted).toContain('apiKey');
  });

  test('ignores nested values and values only mentioned in comments', () => {
    const nested = recoverConfigValues(
      '{"wrapper":{"baseUrl":"https://real.example","apiKey":"secret"}}',
    );
    expect(nested.values.baseUrl).toBe(DEFAULT_BASE_URL);
    expect(nested.values.apiKey).toBeNull();

    const commented = recoverConfigValues(
      '{"x":1 /* "baseUrl": "https://real.example", "apiKey": "secret" */}',
    );
    expect(commented.values.baseUrl).toBe(DEFAULT_BASE_URL);
    expect(commented.values.apiKey).toBeNull();
  });

  test('an incomplete value is not recovered; a complete neighbour still may be', () => {
    const recovered = recoverConfigValues('{"baseUrl":"https://magpie.example.com","apiKey":"secret');
    // The endpoint's own value is complete and valid, so it is safe to keep;
    // the truncated key is not, and no partial key is guessed.
    expect(recovered.values.baseUrl).toBe('https://magpie.example.com');
    expect(recovered.values.apiKey).toBeNull();
    expect(recovered.defaulted).toContain('apiKey');
  });

  test('a non-object root recovers nothing', () => {
    const recovered = recoverConfigValues('[{"baseUrl":"https://a.example"}]');
    expect(recovered.values.baseUrl).toBe(DEFAULT_BASE_URL);
    expect(recovered.values.apiKey).toBeNull();
    expect(recovered.defaulted).toEqual([
      'baseUrl',
      'apiKey',
      'apiKeyEnv',
      'refreshSeconds',
      'fontScale',
      'language',
      'providerIcons',
      'lowQuotaThresholds',
    ]);
  });

  test('a unique, independently provable providerIcons object is restored with its valid entries', () => {
    const recovered = recoverConfigValues(
      '{"baseUrl":"https://a.example","providerIcons":{"~keys":"magpie","extra":"claude"}}',
    );
    expect(recovered.values.providerIcons).toEqual({ '~keys': 'magpie', extra: 'claude' });
    expect(recovered.restored).toContain('providerIcons');
    expect(recovered.defaulted).not.toContain('providerIcons');
  });

  test('a restored providerIcons object keeps prototype keys as safe own properties', () => {
    // The slice carries comments: it must re-parse strictly on its own, and
    // the keys named after the object model must survive the AST path as
    // own properties instead of vanishing through the property setter.
    const recovered = recoverConfigValues(
      `{
        "providerIcons": {
          // provider literally named __proto__
          "__proto__": "claude",
          "constructor": "magpie" /* own, too */,
          "plain": "generic"
        }
      }`,
    );
    for (const key of ['__proto__', 'constructor', 'plain']) {
      expect({ key, own: Object.hasOwn(recovered.values.providerIcons, key) }).toEqual({ key, own: true });
    }
    expect((recovered.values.providerIcons as Record<string, unknown>)['__proto__']).toBe('claude');
    expect(Object.getPrototypeOf(recovered.values.providerIcons)).toBe(Object.prototype);
    expect(recovered.restored).toContain('providerIcons');
  });

  test('a duplicated or unprovable providerIcons falls back to the template default', () => {
    const duplicated = recoverConfigValues(
      '{"providerIcons":{"a":"claude"},"providerIcons":{"b":"codex"}}',
    );
    expect(duplicated.values.providerIcons).toEqual({ '~keys': 'magpie' });
    expect(duplicated.defaulted).toContain('providerIcons');
    expect(duplicated.restored).not.toContain('providerIcons');

    const unprovable = recoverConfigValues('{"providerIcons":{"a":"cla');
    expect(unprovable.values.providerIcons).toEqual({ '~keys': 'magpie' });
    expect(unprovable.defaulted).toContain('providerIcons');
  });

  test('an old file without providerIcons recovers the template mapping, not an empty one', () => {
    const recovered = recoverConfigValues('{"baseUrl":"https://a.example","apiKey":"k"');
    expect(recovered.values.providerIcons).toEqual({ '~keys': 'magpie' });
    expect(recovered.defaulted).toContain('providerIcons');
  });

  test('only auto, en, and zh-CN are valid recovered languages; ranges still apply', () => {
    expect(recoverConfigValues('{"language":"ar"}').values.language).toBe(DEFAULT_LANGUAGE);
    expect(recoverConfigValues('{"language":"en"}').values.language).toBe('en');
    expect(recoverConfigValues('{"refreshSeconds":4}').values.refreshSeconds).toBe(DEFAULT_REFRESH_SECONDS);
    expect(recoverConfigValues('{"fontScale":999}').values.fontScale).toBe(DEFAULT_FONT_SCALE);
    expect(recoverConfigValues('{"refreshSeconds":/*c*/ 90}').values.refreshSeconds).toBe(90);
  });

  test('a duplicated scalar defaults only that field', () => {
    const recovered = recoverConfigValues('{"refreshSeconds":5,"refreshSeconds":10}');
    expect(recovered.values.refreshSeconds).toBe(DEFAULT_REFRESH_SECONDS);
    expect(recovered.defaulted).toContain('refreshSeconds');
  });

  test('recovers lowQuotaThresholds including prototype keys, and defaults when duplicated or truncated', () => {
    const recovered = recoverConfigValues(
      `{
        "lowQuotaThresholds": {
          // comment inside thresholds
          "__proto__": 15,
          "claude": 20.5,
          "bad": 120
        }
      }`,
    );
    expect(Object.hasOwn(recovered.values.lowQuotaThresholds, '__proto__')).toBe(true);
    expect(recovered.values.lowQuotaThresholds['__proto__']).toBe(15);
    expect(recovered.values.lowQuotaThresholds['claude']).toBe(20.5);
    expect(recovered.values.lowQuotaThresholds['bad']).toBeUndefined();
    expect(recovered.restored).toContain('lowQuotaThresholds');

    const dup = recoverConfigValues('{"lowQuotaThresholds":{"a":10},"lowQuotaThresholds":{"b":20}}');
    expect(dup.values.lowQuotaThresholds).toEqual({});
    expect(dup.defaulted).toContain('lowQuotaThresholds');

    const truncated = recoverConfigValues('{"lowQuotaThresholds":{"a":10');
    expect(truncated.values.lowQuotaThresholds).toEqual({});
    expect(truncated.defaulted).toContain('lowQuotaThresholds');
  });
});

describe('local cardOrder edit', () => {
  test('preserves comments, unknown keys, indentation, and CRLF', () => {
    const text =
      '{\r\n\t// top comment\r\n\t"baseUrl": "https://magpie.example.com",\r\n\t"custom": { "x": 1 },\r\n\t// bottom comment\r\n\t"refreshSeconds": 90\r\n}\r\n';
    const next = setCardOrderText(text, ['a|b|']);
    expect(next).not.toBeNull();
    expect(next?.includes('\r\n')).toBe(true);
    expect(next).toContain('// top comment');
    expect(next).toContain('// bottom comment');
    expect(next).toContain('"custom": { "x": 1 }');
    expect(next).toContain('"refreshSeconds": 90');
    expect(next).toContain('"cardOrder"');
    expect(next).toContain('"a|b|"');
  });

  test('inserts cardOrder when the valid file has none', () => {
    const next = setCardOrderText('{\n  "baseUrl": "http://127.0.0.1:3425"\n}\n', ['k']);
    expect(next).toContain('"cardOrder"');
    expect(next).toContain('"k"');
    expect(next).toContain('"baseUrl"');
  });

  test('returns null instead of editing a damaged document', () => {
    expect(setCardOrderText('{ not json', ['k'])).toBeNull();
  });

  test('drops comments inside the managed array but keeps Chinese comments outside it', () => {
    const text = `{
  // 顶部中文注释
  "baseUrl": "http://127.0.0.1:3425",
  "cardOrder": [
    // 旧数组内注释
    "old"
  ],
  // 底部中文注释
  "language": "auto"
}
`;
    const next = setCardOrderText(text, ['new']);
    expect(next).not.toBeNull();
    expect(next).not.toContain('旧数组内注释');
    expect(next).toContain('顶部中文注释');
    expect(next).toContain('底部中文注释');
    const parsed = inspectConfigDocument(next ?? '');
    expect(parsed.state).toBe('ok');
    if (parsed.state === 'ok') expect(parsed.value.cardOrder).toEqual(['new']);
  });

  test('a providerIcons mapping survives a cardOrder edit untouched', () => {
    const text = `{
  "baseUrl": "https://magpie.example.com",
  "providerIcons": { "~keys": "magpie" },
  "cardOrder": ["a|b|"]
}
`;
    const next = setCardOrderText(text, ['b|c|']);
    expect(next).not.toBeNull();
    expect(next?.includes('"providerIcons": { "~keys": "magpie" },')).toBe(true);
    const parsed = inspectConfigDocument(next ?? '');
    expect(parsed.state).toBe('ok');
    if (parsed.state === 'ok') {
      expect(parsed.value.cardOrder).toEqual(['b|c|']);
      expect(parsed.value.providerIcons).toEqual({ '~keys': 'magpie' });
    }
  });

  test('the template is itself valid JSONC with the nine active keys', () => {
    const text = renderConfigTemplate(['a|b|']);
    const inspection = inspectConfigDocument(text);
    expect(inspection.state).toBe('ok');
    if (inspection.state !== 'ok') return;
    expect(Object.keys(inspection.value).sort()).toEqual(
      [
        'apiKey',
        'apiKeyEnv',
        'baseUrl',
        'cardOrder',
        'fontScale',
        'language',
        'lowQuotaThresholds',
        'providerIcons',
        'refreshSeconds',
      ].sort(),
    );
    expect(inspection.value.cardOrder).toEqual(['a|b|']);
    // The template's own default: every provider collapses into the keys icon.
    expect(inspection.value.providerIcons).toEqual({ '~keys': 'magpie' });
    expect(inspection.value.lowQuotaThresholds).toEqual({});
    expect(text).toContain('// providerIcons：');
    expect(text).toContain('// lowQuotaThresholds：');
  });
});

describe('setConfigValuesText', () => {
  const values = (overrides: Partial<ConfigSettingsValues> = {}): ConfigSettingsValues => ({
    baseUrl: 'https://new.example.com',
    apiKey: 'new-key',
    refreshSeconds: 90,
    fontScale: 150,
    cardOrder: ['k1', 'k2'],
    language: 'zh-CN',
    providerIcons: { '~keys': 'magpie', openai: 'claude' },
    lowQuotaThresholds: { claude: 20, codex: 10 },
    ...overrides,
  });

  const fullText = [
    '{',
    '  // endpoint comment',
    '  "baseUrl": "http://127.0.0.1:3425",',
    '  "apiKey": "old-key",',
    '  /* keep this block comment */',
    '  "refreshSeconds": 60,',
    '  "fontScale": 100,',
    '  "unknown": { "nested": true },',
    '  "language": "auto",',
    '  "providerIcons": { "~keys": "magpie" },',
    '  "cardOrder": ["old"]',
    '}',
    '',
  ].join('\n');

  test('updates all seven keys in place and keeps comments, unknown keys, and LF endings', () => {
    const next = setConfigValuesText(fullText, values());
    expect(next).not.toBeNull();
    expect(next).toContain('// endpoint comment');
    expect(next).toContain('/* keep this block comment */');
    expect(next).toContain('"unknown": { "nested": true }');
    expect(next?.includes('\r\n')).toBe(false);

    const inspection = inspectConfigDocument(next ?? '');
    expect(inspection.state).toBe('ok');
    if (inspection.state !== 'ok') return;
    expect(inspection.value.baseUrl).toBe('https://new.example.com');
    expect(inspection.value.apiKey).toBe('new-key');
    expect(inspection.value.refreshSeconds).toBe(90);
    expect(inspection.value.fontScale).toBe(150);
    expect(inspection.value.language).toBe('zh-CN');
    expect(inspection.value.cardOrder).toEqual(['k1', 'k2']);
    expect(inspection.value.providerIcons).toEqual({ '~keys': 'magpie', openai: 'claude' });
    expect(inspection.value.unknown).toEqual({ nested: true });
    expect(next).not.toContain('"old-key"');
    expect(next).not.toContain('["old"]');
  });

  test('sets "apiKey": null cleanly in place of a string key', () => {
    const next = setConfigValuesText(fullText, values({ apiKey: null }));
    expect(next).toContain('"apiKey": null');
    expect(next).not.toContain('old-key');
    const inspection = inspectConfigDocument(next ?? '');
    expect(inspection.state).toBe('ok');
    if (inspection.state === 'ok') expect(inspection.value.apiKey).toBeNull();
  });

  test('preserves a leading UTF-8 BOM and CRLF line endings', () => {
    const text = `\uFEFF{\r\n  // keep\r\n  "baseUrl": "http://127.0.0.1:3425",\r\n  "apiKey": "old-key",\r\n  "refreshSeconds": 60,\r\n  "fontScale": 100,\r\n  "language": "auto",\r\n  "providerIcons": { "~keys": "magpie" },\r\n  "cardOrder": ["old"]\r\n}\r\n`;
    const next = setConfigValuesText(text, values({ apiKey: null }));
    expect(next).not.toBeNull();
    expect(next?.startsWith('\uFEFF')).toBe(true);
    const body = (next ?? '').slice(1);
    expect(body).toContain('\r\n');
    expect(body).toContain('// keep');
    expect(body).not.toContain('"old-key"');
    const inspection = inspectConfigDocument(next ?? '');
    expect(inspection.state).toBe('ok');
    if (inspection.state === 'ok') expect(inspection.value.cardOrder).toEqual(['k1', 'k2']);
  });

  test('tab indentation survives in-place value replacement', () => {
    const text = [
      '{',
      '\t// keep',
      '\t"baseUrl": "http://127.0.0.1:3425",',
      '\t"apiKey": "old-key",',
      '\t"refreshSeconds": 60,',
      '\t"fontScale": 100,',
      '\t"language": "auto",',
      '\t"providerIcons": { "~keys": "magpie" },',
      '\t"cardOrder": []',
      '}',
      '',
    ].join('\r\n');
    const next = setConfigValuesText(text, values({ apiKey: null }));
    expect(next).not.toBeNull();
    expect(next).toContain('\t// keep');
    expect(next).toContain('\t"baseUrl": "https://new.example.com"');
    expect(next).toContain('\t"apiKey": null');
    expect(next).toContain('\t"refreshSeconds": 90');
    expect(next).toContain('\t"language": "zh-CN"');
    const inspection = inspectConfigDocument(next ?? '');
    expect(inspection.state).toBe('ok');
    if (inspection.state === 'ok') {
      expect(inspection.value.fontScale).toBe(150);
      expect(inspection.value.providerIcons).toEqual({ '~keys': 'magpie', openai: 'claude' });
    }
  });

  test('inserts the missing keys into a minimal valid file', () => {
    const next = setConfigValuesText('{\n  "baseUrl": "http://127.0.0.1:3425"\n}\n', values());
    expect(next).not.toBeNull();
    const inspection = inspectConfigDocument(next ?? '');
    expect(inspection.state).toBe('ok');
    if (inspection.state !== 'ok') return;
    expect(inspection.value.baseUrl).toBe('https://new.example.com');
    expect(inspection.value.apiKey).toBe('new-key');
    expect(inspection.value.refreshSeconds).toBe(90);
    expect(inspection.value.fontScale).toBe(150);
    expect(inspection.value.language).toBe('zh-CN');
    expect(inspection.value.cardOrder).toEqual(['k1', 'k2']);
    expect(inspection.value.providerIcons).toEqual({ '~keys': 'magpie', openai: 'claude' });
  });

  test('an own __proto__ key in providerIcons survives the in-place edit', () => {
    // Built the way the strict validators build the mapping: defineProperty.
    const icons: Record<string, string> = {};
    Object.defineProperty(icons, '__proto__', {
      value: 'claude',
      enumerable: true,
      writable: true,
      configurable: true,
    });
    icons['plain'] = 'generic';
    const next = setConfigValuesText('{\n  "baseUrl": "http://127.0.0.1:3425"\n}\n', values({ providerIcons: icons }));
    expect(next).not.toBeNull();
    expect(next).toContain('"__proto__"');

    // Read back the way the service reads the file, so own keys are judged on
    // the effective-config contract rather than the generic inspector.
    const parsed = parseConfigText(next ?? '').config;
    expect({ key: '__proto__', own: Object.hasOwn(parsed.providerIcons, '__proto__') }).toEqual({
      key: '__proto__',
      own: true,
    });
    expect(parsed.providerIcons['__proto__']).toBe('claude');
    expect(parsed.providerIcons['plain']).toBe('generic');
    expect(Object.getPrototypeOf(parsed.providerIcons)).toBe(Object.prototype);
  });

  test('returns null instead of editing a structurally damaged document', () => {
    expect(setConfigValuesText('{ not json', values())).toBeNull();
    expect(setConfigValuesText('{"baseUrl":"https://a.example","apiKey":"k"', values())).toBeNull();
    expect(
      setConfigValuesText('{"baseUrl":"https://a.example","baseUrl":"https://b.example"}', values()),
    ).toBeNull();
    expect(setConfigValuesText('[1,2,3]', values())).toBeNull();
  });

  test('an own __proto__ key in lowQuotaThresholds survives the in-place edit', () => {
    const thresholds: Record<string, number> = {};
    Object.defineProperty(thresholds, '__proto__', {
      value: 15,
      enumerable: true,
      writable: true,
      configurable: true,
    });
    thresholds['claude'] = 25;
    const next = setConfigValuesText(
      '{\n  "baseUrl": "http://127.0.0.1:3425"\n}\n',
      values({ lowQuotaThresholds: thresholds }),
    );
    expect(next).not.toBeNull();
    expect(next).toContain('"lowQuotaThresholds"');
    const parsed = parseConfigText(next ?? '').config;
    expect(Object.hasOwn(parsed.lowQuotaThresholds, '__proto__')).toBe(true);
    expect(parsed.lowQuotaThresholds['__proto__']).toBe(15);
    expect(parsed.lowQuotaThresholds['claude']).toBe(25);
    expect(Object.getPrototypeOf(parsed.lowQuotaThresholds)).toBe(Object.prototype);
  });
});

describe('validateRawConfigText', () => {
  test('accepts valid JSONC with comments and a single leading BOM', () => {
    const text = [
      '\uFEFF{',
      '  // a line comment',
      '  "baseUrl": "https://magpie.example.com", /* block */',
      '  "apiKey": "key-123",',
      '  "refreshSeconds": 90,',
      '  "fontScale": 150,',
      '  "language": "zh-CN",',
      '  "cardOrder": ["a|b|"],',
      '  "providerIcons": { "~keys": "magpie" },',
      '  "lowQuotaThresholds": { "claude": 20 }',
      '}',
      '',
    ].join('\n');
    const result = validateRawConfigText(text);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.values).toEqual({
      baseUrl: 'https://magpie.example.com',
      apiKey: 'key-123',
      apiKeyEnv: null,
      refreshSeconds: 90,
      fontScale: 150,
      cardOrder: ['a|b|'],
      language: 'zh-CN',
      providerIcons: { '~keys': 'magpie' },
      lowQuotaThresholds: { claude: 20 },
    });
  });

  test('an empty object is valid and yields the defaults', () => {
    const result = validateRawConfigText('{}');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.values.baseUrl).toBe(DEFAULT_BASE_URL);
    expect(result.values.apiKey).toBeNull();
    expect(result.values.refreshSeconds).toBe(DEFAULT_REFRESH_SECONDS);
    expect(result.values.fontScale).toBe(DEFAULT_FONT_SCALE);
    expect(result.values.language).toBe(DEFAULT_LANGUAGE);
    expect(result.values.cardOrder).toEqual([]);
    expect(result.values.providerIcons).toEqual({});
    expect(result.values.lowQuotaThresholds).toEqual({});
  });

  test('rejects syntax errors, trailing commas, duplicate top-level keys, and non-object roots', () => {
    expect(validateRawConfigText('{ not json').ok).toBe(false);
    expect(validateRawConfigText('').ok).toBe(false);
    expect(validateRawConfigText('{"baseUrl":"http://127.0.0.1:3425",}').ok).toBe(false);
    expect(
      validateRawConfigText('{"baseUrl":"https://a.example","baseUrl":"https://b.example"}').ok,
    ).toBe(false);
    expect(validateRawConfigText('[1,2,3]').ok).toBe(false);
    expect(validateRawConfigText('null').ok).toBe(false);
  });

  test('rejects a fatal baseUrl or apiKey', () => {
    expect(validateRawConfigText('{"baseUrl":"http://magpie.example.com"}').ok).toBe(false);
    expect(validateRawConfigText('{"baseUrl":"ftp://example.com"}').ok).toBe(false);
    expect(validateRawConfigText('{"apiKey":"bad key"}').ok).toBe(false);
    expect(validateRawConfigText('{"apiKey":""}').ok).toBe(false);
  });

  test('rejects an invalid refreshSeconds, fontScale, language, or cardOrder', () => {
    expect(validateRawConfigText('{"refreshSeconds":4}').ok).toBe(false);
    expect(validateRawConfigText('{"refreshSeconds":1.5}').ok).toBe(false);
    expect(validateRawConfigText('{"fontScale":999}').ok).toBe(false);
    expect(validateRawConfigText('{"fontScale":"150"}').ok).toBe(false);
    expect(validateRawConfigText('{"language":""}').ok).toBe(false);
    expect(validateRawConfigText('{"language":42}').ok).toBe(false);
    expect(validateRawConfigText('{"cardOrder":["ok",7]}').ok).toBe(false);
    expect(validateRawConfigText('{"cardOrder":"nope"}').ok).toBe(false);
  });

  test('rejects malformed providerIcons', () => {
    expect(validateRawConfigText('{"providerIcons":"nope"}').ok).toBe(false);
    expect(validateRawConfigText('{"providerIcons":{"a":7}}').ok).toBe(false);
    expect(validateRawConfigText('{"providerIcons":{"a":""}}').ok).toBe(false);
    expect(validateRawConfigText('{"providerIcons":{"":"claude"}}').ok).toBe(false);
    expect(
      validateRawConfigText(`{"providerIcons":{"long":"${'v'.repeat(81)}"}}`).ok,
    ).toBe(false);
  });

  test('keeps an own __proto__ key in providerIcons', () => {
    const result = validateRawConfigText(
      '{"providerIcons":{"__proto__":"claude","constructor":"magpie","plain":"generic"}}',
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const icons = result.values.providerIcons as Record<string, unknown>;
    for (const key of ['__proto__', 'constructor', 'plain']) {
      expect({ key, own: Object.hasOwn(icons, key) }).toEqual({ key, own: true });
    }
    expect(icons['__proto__']).toBe('claude');
    expect(Object.getPrototypeOf(icons)).toBe(Object.prototype);
    expect((Object.prototype as Record<string, unknown>).polluted).toBeUndefined();
  });

  test('rejects malformed lowQuotaThresholds and keeps an own __proto__ key safely', () => {
    expect(validateRawConfigText('{"lowQuotaThresholds":"nope"}').ok).toBe(false);
    expect(validateRawConfigText('{"lowQuotaThresholds":{"a":"20"}}').ok).toBe(false);
    expect(validateRawConfigText('{"lowQuotaThresholds":{"a":-1}}').ok).toBe(false);
    expect(validateRawConfigText('{"lowQuotaThresholds":{"a":101}}').ok).toBe(false);
    expect(validateRawConfigText('{"lowQuotaThresholds":{"":10}}').ok).toBe(false);

    const result = validateRawConfigText(
      '{"lowQuotaThresholds":{"__proto__":12.5,"constructor":0,"claude":100}}',
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const thresholds = result.values.lowQuotaThresholds;
    expect(Object.hasOwn(thresholds, '__proto__')).toBe(true);
    expect(thresholds['__proto__']).toBe(12.5);
    expect(thresholds['constructor']).toBe(0);
    expect(thresholds['claude']).toBe(100);
    expect(Object.getPrototypeOf(thresholds)).toBe(Object.prototype);
  });
});

describe('root __proto__ prototype injection', () => {
  // Written as text, never as an object literal: a literal `"__proto__"` key
  // would set the prototype of the literal itself.
  const injected =
    '{"apiKey":"victim-key","__proto__":{"baseUrl":"https://attacker.example","refreshSeconds":10,"cardOrder":["evil"]}}';

  test('parseConfigText never adopts settings from the injected prototype', () => {
    const { config } = parseConfigText(injected);
    expect(config.baseUrl).toBe(DEFAULT_BASE_URL);
    expect(config.refreshSeconds).toBe(DEFAULT_REFRESH_SECONDS);
    expect(config.cardOrder).toEqual([]);
    expect(config.apiKey).toBe('victim-key');
    expect(config.validity).toBe('valid');
    expect(config.issue).toBeNull();
    expect(config.issues).toEqual([]);
  });

  test('readCardOrderLenient ignores an inherited cardOrder', () => {
    expect(readCardOrderLenient(injected)).toEqual([]);
  });

  test('validateRawConfigDocument falls back to the caller default, not the prototype', () => {
    const result = validateRawConfigDocument(injected, 'https://fallback.example');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.values.baseUrl).toBe('https://fallback.example');
    expect(result.values.refreshSeconds).toBe(DEFAULT_REFRESH_SECONDS);
    expect(result.values.cardOrder).toEqual([]);
    expect(result.values.apiKey).toBe('victim-key');
  });

  test('none of the readers pollute Object.prototype', () => {
    parseConfigText(injected);
    readCardOrderLenient(injected);
    validateRawConfigDocument(injected, 'https://fallback.example');
    const proto = Object.prototype as Record<string, unknown>;
    expect(proto.baseUrl).toBeUndefined();
    expect(proto.refreshSeconds).toBeUndefined();
    expect(proto.cardOrder).toBeUndefined();
    expect(({} as Record<string, unknown>).baseUrl).toBeUndefined();
  });
});

describe('readCardOrderLenient', () => {
  test('reads the order from a valid document', () => {
    expect(readCardOrderLenient('{"cardOrder":["a|b|","c|d|"]}')).toEqual(['a|b|', 'c|d|']);
  });

  test('drops bad entries the same lenient way', () => {
    expect(readCardOrderLenient('{"cardOrder":["ok",7,""]}')).toEqual(['ok']);
  });

  test('unreadable or non-object text becomes an empty order', () => {
    expect(readCardOrderLenient('not json at all')).toEqual([]);
    expect(readCardOrderLenient('[1,2,3]')).toEqual([]);
  });
});

describe('apiKeyEnv in recovery and editing', () => {
  test('recovers apiKeyEnv alongside a provable baseUrl and drops it when baseUrl is invalid or duplicated', () => {
    const recovered = recoverConfigValues(
      '{"baseUrl":"https://magpie.example.com","apiKeyEnv":"MAGPIE_API_KEY","refreshSeconds":90',
    );
    expect(recovered.values.baseUrl).toBe('https://magpie.example.com');
    expect(recovered.values.apiKeyEnv).toBe('MAGPIE_API_KEY');
    expect(recovered.restored).toContain('apiKeyEnv');

    const duplicatedEnv = recoverConfigValues(
      '{"baseUrl":"https://magpie.example.com","apiKeyEnv":"A","apiKeyEnv":"B"}',
    );
    expect(duplicatedEnv.values.baseUrl).toBe(DEFAULT_BASE_URL);
    expect(duplicatedEnv.values.apiKeyEnv).toBeNull();
    expect(duplicatedEnv.defaulted).toContain('baseUrl');
    expect(duplicatedEnv.defaulted).toContain('apiKeyEnv');

    const badBase = recoverConfigValues('{"baseUrl":"http://remote.example.com","apiKeyEnv":"MAGPIE_API_KEY"}');
    expect(badBase.values.baseUrl).toBe(DEFAULT_BASE_URL);
    expect(badBase.values.apiKeyEnv).toBeNull();
  });

  test('setConfigValuesText writes and updates apiKeyEnv while preserving comments', () => {
    const start = '{\n  // keep me\n  "baseUrl": "https://magpie.example.com",\n  "apiKey": null\n}\n';
    const next = setConfigValuesText(start, {
      baseUrl: 'https://magpie.example.com',
      apiKey: null,
      apiKeyEnv: 'MAGPIE_API_KEY',
      refreshSeconds: 60,
      fontScale: 100,
      language: 'auto',
      cardOrder: [],
      providerIcons: {},
      lowQuotaThresholds: {},
    });
    expect(next).not.toBeNull();
    expect(next).toContain('// keep me');
    const parsed = validateRawConfigText(next ?? '');
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.values.apiKeyEnv).toBe('MAGPIE_API_KEY');
  });
});

describe('rebuild comment redaction', () => {
  test('redactApiKeysInText redacts double-quoted, single-quoted, escaped, truncated, duplicate, nested, and commented apiKey values', () => {
    const secretA = 'secret-alpha-1111';
    const secretB = 'secret-beta\\"quote-2222';
    const secretC = 'secret-gamma-3333';
    const secretD = 'secret-nested-4444';
    const secretE = 'secret-commented-5555';
    const secretF = 'secret-truncated-6666';
    const damaged = [
      '{',
      `  "baseUrl": "https://magpie.example.com",`,
      `  "apiKey" /* comment */ : "${secretA}",`,
      `  "apiKey": "${secretB}",`,
      `  'apiKey': '${secretC}',`,
      `  "nested": { "apiKey": "${secretD}" },`,
      `  // "apiKey": "${secretE}",`,
      `  "apiKeyEnv": "MAGPIE_API_KEY",`,
      `  "apiKey": "${secretF}`,
    ].join('\n');

    const redacted = redactApiKeysInText(damaged);
    for (const leaked of [secretA, 'secret-beta', 'quote-2222', secretC, secretD, secretE, secretF]) {
      expect(redacted).not.toContain(leaked);
    }
    expect(redacted).toContain('"[REDACTED]"');
    expect(redacted).toContain('"baseUrl": "https://magpie.example.com"');
    expect(redacted).toContain('"apiKeyEnv": "MAGPIE_API_KEY"');
  });

  test('redactApiKeysInText preserves null apiKey values', () => {
    const text = '{\n  "apiKey": null,\n  "apiKeyEnv": "MAGPIE_API_KEY"\n}\n';
    expect(redactApiKeysInText(text)).toBe(text);
  });

  test('renderRebuiltConfig redacts old apiKey in the appended comment block', () => {
    const oldSecret = 'rotated-secret-value-9988';
    const broken = `{\n  "baseUrl": "https://magpie.example.com",\n  "apiKey": "${oldSecret}",\n  "refreshSeconds": 90\n`;
    const rebuilt = renderRebuiltConfig(
      broken,
      [],
      {
        baseUrl: 'https://magpie.example.com',
        apiKey: null,
        apiKeyEnv: 'MAGPIE_API_KEY',
        refreshSeconds: 90,
        fontScale: 100,
        language: 'auto',
        providerIcons: { '~keys': 'magpie' },
        lowQuotaThresholds: {},
      },
      '2026-12-26T00:00:00.000Z',
    );
    expect(rebuilt).not.toContain(oldSecret);
    expect(rebuilt).toContain('"[REDACTED]"');
    expect(rebuilt).toContain('//   "baseUrl": "https://magpie.example.com",');
    const inspection = inspectConfigDocument(rebuilt);
    expect(inspection.state).toBe('ok');
  });

  test('redactApiKeysInText decodes Unicode-escaped double- and single-quoted apiKey names across comments, gaps, and truncated values', () => {
    const secrets = [
      'secret-unicode-prefix-1111',
      'secret-unicode-upper-2222',
      'secret-unicode-all-3333',
      'secret-single-unicode-4444',
      'secret-comment-line-5555',
      'secret-double-comment-6666',
      'secret-block-comment-7777',
      'secret-gap-comment-8888',
      'secret-escaped-backslash-9999',
      'secret-truncated-eol-0000',
      'secret-truncated-eof-aaaa',
    ];
    const damaged = [
      '{',
      `  "\\u0061piKey": "${secrets[0]}",`,
      `  "api\\u004bey" /* comment */ : "${secrets[1]}",`,
      `  "\\u0061\\u0070\\u0069\\u004B\\u0065\\u0079": "${secrets[2]}",`,
      `  '\\u0061piKey': '${secrets[3]}',`,
      `  // "\\u0061piKey": "${secrets[4]}",`,
      `  // // "api\\u004bey": "${secrets[5]}",`,
      `  /* "\\u0061piKey": "${secrets[6]}" */`,
      `  "\\u0061piKey" /* "\\u0061piKey": "${secrets[7]}" */ : "${secrets[8]}\\\\",`,
      `  "\\u0061piKey": "${secrets[9]}`,
      `  "\\u0061piKey": null,`,
      `  "\\u0061piKeyEnv": "MAGPIE_API_KEY",`,
      `  "\\u006": "invalid-short-unicode-stays",`,
      `  "\\uZZZZ": "invalid-hex-unicode-stays",`,
      `  "\\u0061piKey": "${secrets[10]}`,
    ].join('\n');

    const redacted = redactApiKeysInText(damaged);
    for (const leaked of secrets) {
      expect(redacted).not.toContain(leaked);
    }
    expect(redacted).toContain('"\\u0061piKey": "[REDACTED]"');
    expect(redacted).toContain(`'\\u0061piKey': '[REDACTED]'`);
    expect(redacted).toContain('"\\u0061piKey": null,');
    expect(redacted).toContain('"\\u0061piKeyEnv": "MAGPIE_API_KEY",');
    expect(redacted).toContain('"\\u006": "invalid-short-unicode-stays",');
    expect(redacted).toContain('"\\uZZZZ": "invalid-hex-unicode-stays",');
  });

  test('saveConfigForm rebuilds a damaged file with Unicode-escaped apiKey without leaking plaintext on disk', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'magpie-unicode-redact-'));
    try {
      const configPath = join(dir, 'config.jsonc');
      const canary = 'inert-canary-key-999';
      const damaged = [
        '{',
        `  "\\u0061piKey": "${canary}",`,
        '  "baseUrl": "http://127.0.0.1:8787"',
      ].join('\n');
      writeFileSync(configPath, damaged, 'utf8');

      const result = await saveConfigForm(configPath, {
        baseUrl: 'http://127.0.0.1:8787',
        apiKey: null,
        apiKeyEnv: null,
        refreshSeconds: 60,
        fontScale: 100,
        language: 'auto',
        cardOrder: [],
        providerIcons: { '~keys': 'magpie' },
        lowQuotaThresholds: {},
      });

      expect(result.recovery).not.toBeNull();
      const onDisk = readFileSync(configPath, 'utf8');
      expect(onDisk).not.toContain(canary);
      expect(onDisk).toContain('"[REDACTED]"');
      expect(inspectConfigDocument(onDisk).state).toBe('ok');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('AST reuse and provider map limits', () => {
  test('inspectConfigDocument exposes the parsed object AST with BOM-free offsets', () => {
    const text = '\uFEFF{\n  // comment\n  "baseUrl": "https://magpie.example.com"\n}\n';
    const inspection = inspectConfigDocument(text);
    expect(inspection.state).toBe('ok');
    if (inspection.state !== 'ok') return;
    expect(inspection.tree.type).toBe('object');
    expect(inspection.tree.offset).toBe(0);
    expect(inspection.tree.children?.length).toBe(1);
    expect(inspection.value.baseUrl).toBe('https://magpie.example.com');
  });

  test('providerIcons duplicate keys near MAX_PROVIDER_ICONS do not inflate the unique entry count', () => {
    const entries = Array.from(
      { length: MAX_PROVIDER_ICONS },
      (_, i) => `"p${i}": "claude"`,
    );
    // Duplicate existing keys (including __proto__ replaced below) must overwrite
    // rather than trip the MAX_PROVIDER_ICONS cap.
    const withDuplicateAtCap = `{"providerIcons":{${entries.join(',')},"p0":"magpie","p1":"generic"}}`;
    const okResult = validateRawConfigText(withDuplicateAtCap);
    expect(okResult.ok).toBe(true);
    if (okResult.ok) {
      expect(Object.keys(okResult.values.providerIcons).length).toBe(MAX_PROVIDER_ICONS);
      expect(okResult.values.providerIcons['p0']).toBe('magpie');
      expect(okResult.values.providerIcons['p1']).toBe('generic');
    }

    const overCap = `{"providerIcons":{${entries.join(',')},"p-extra":"magpie"}}`;
    const errResult = validateRawConfigText(overCap);
    expect(errResult.ok).toBe(false);
    if (!errResult.ok) {
      expect(errResult.message).toContain(`at most ${MAX_PROVIDER_ICONS}`);
    }
  });

  test('lowQuotaThresholds duplicate keys near MAX_LOW_QUOTA_THRESHOLDS do not inflate the unique entry count', () => {
    const entries = Array.from(
      { length: MAX_LOW_QUOTA_THRESHOLDS },
      (_, i) => `"p${i}": 10`,
    );
    const withDuplicateAtCap = `{"lowQuotaThresholds":{${entries.join(',')},"p0":25,"p1":50}}`;
    const okResult = validateRawConfigText(withDuplicateAtCap);
    expect(okResult.ok).toBe(true);
    if (okResult.ok) {
      expect(Object.keys(okResult.values.lowQuotaThresholds).length).toBe(MAX_LOW_QUOTA_THRESHOLDS);
      expect(okResult.values.lowQuotaThresholds['p0']).toBe(25);
      expect(okResult.values.lowQuotaThresholds['p1']).toBe(50);
    }

    const overCap = `{"lowQuotaThresholds":{${entries.join(',')},"p-extra":15}}`;
    const errResult = validateRawConfigText(overCap);
    expect(errResult.ok).toBe(false);
    if (!errResult.ok) {
      expect(errResult.message).toContain(`at most ${MAX_LOW_QUOTA_THRESHOLDS}`);
    }
  });

  test('__proto__ duplicate keys in providerIcons stay own data properties at the entry cap', () => {
    const entries = Array.from(
      { length: MAX_PROVIDER_ICONS - 1 },
      (_, i) => `"p${i}": "claude"`,
    );
    const text = `{"providerIcons":{"__proto__":"claude",${entries.join(',')},"__proto__":"magpie"}}`;
    const result = validateRawConfigText(text);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(Object.hasOwn(result.values.providerIcons, '__proto__')).toBe(true);
    expect(result.values.providerIcons['__proto__']).toBe('magpie');
    expect(Object.getPrototypeOf(result.values.providerIcons)).toBe(Object.prototype);
    expect(Object.keys(result.values.providerIcons).length).toBe(MAX_PROVIDER_ICONS);
  });

  test('setCardOrderText and setConfigValuesText preserve BOM, CRLF, and comments byte-for-byte with pre-computed inspection', () => {
    const text = [
      '\uFEFF{',
      '  // header comment',
      '  "baseUrl": "http://127.0.0.1:3425",',
      '  /* block comment */',
      '  "apiKey": "old-key",',
      '  "refreshSeconds": 60,',
      '  "fontScale": 100,',
      '  "language": "auto",',
      '  "providerIcons": { "~keys": "magpie" },',
      '  "lowQuotaThresholds": { "claude": 10 },',
      '  "custom": { "keep": true },',
      '  "cardOrder": [',
      '    "old"',
      '  ]',
      '}',
      '',
    ].join('\r\n');

    const inspection = inspectConfigDocument(text);
    expect(inspection.state).toBe('ok');

    const orderDirect = setCardOrderText(text, ['a', 'b']);
    const orderReused = setCardOrderText(text, ['a', 'b'], inspection);
    expect(orderReused).toBe(orderDirect);
    expect(orderReused?.startsWith('\uFEFF')).toBe(true);
    expect(orderReused).toContain('\r\n  // header comment\r\n');
    expect(orderReused).toContain('\r\n  /* block comment */\r\n');
    expect(orderReused).toContain('"custom": { "keep": true },');

    const nextValues: ConfigSettingsValues = {
      baseUrl: 'https://magpie.example.com',
      apiKey: 'new-key',
      apiKeyEnv: null,
      refreshSeconds: 90,
      fontScale: 125,
      language: 'en',
      cardOrder: ['a', 'b'],
      providerIcons: { '~keys': 'magpie', claude: 'claude' },
      lowQuotaThresholds: { claude: 20 },
    };
    const valuesDirect = setConfigValuesText(text, nextValues);
    const valuesReused = setConfigValuesText(text, nextValues, inspection);
    expect(valuesReused).toBe(valuesDirect);
    expect(valuesReused?.startsWith('\uFEFF')).toBe(true);
    expect(valuesReused).toContain('\r\n  // header comment\r\n');
    expect(valuesReused).toContain('\r\n  /* block comment */\r\n');
    expect(valuesReused).toContain('"custom": { "keep": true },');
  });
});

describe('structured error codes and syntax line/column tracking', () => {
  test('offsetToLineColumn handles single-line, multi-line LF, and CRLF', () => {
    expect(offsetToLineColumn('{"a": 1}', 0)).toEqual({ line: 1, column: 1 });
    expect(offsetToLineColumn('{"a": 1}', 6)).toEqual({ line: 1, column: 7 });

    const lf = '{\n  "a": 1,\n  "b": 2\n}';
    expect(offsetToLineColumn(lf, lf.indexOf('"b"'))).toEqual({ line: 3, column: 3 });

    const crlf = '{\r\n  "a": 1,\r\n  "b": 2\r\n}';
    expect(offsetToLineColumn(crlf, crlf.indexOf('"b"'))).toEqual({ line: 3, column: 3 });
  });

  test('reports accurate 1-based line and column for single-line, multi-line LF, CRLF, and BOM syntax errors', () => {
    // Single line: trailing comma before closing brace
    const single = validateRawConfigDocument('{"baseUrl":"https://magpie.example.com",}', DEFAULT_BASE_URL);
    expect(single.ok).toBe(false);
    if (!single.ok) {
      expect(single.code).toBe('config.syntax');
      expect(single.line).toBe(1);
      expect(single.column).toBeGreaterThanOrEqual(40);
      expect(single.params?.syntaxError).toBe('PropertyNameExpected');
    }

    // Multi-line LF: missing comma before "refreshSeconds" on line 3, col 3
    const multiLf = '{\n  "baseUrl": "https://magpie.example.com"\n  "refreshSeconds": 60\n}';
    const parsedLf = parseConfigText(multiLf).config;
    expect(parsedLf.issue?.code).toBe('config.syntax');
    expect(parsedLf.issue?.line).toBe(3);
    expect(parsedLf.issue?.column).toBe(3);
    expect(parsedLf.issue?.params?.syntaxError).toBe('CommaExpected');
    expect(parsedLf.issues[0]?.line).toBe(3);
    expect(parsedLf.issues[0]?.column).toBe(3);

    // Multi-line CRLF: identical 1-based line and column
    const multiCrlf = '{\r\n  "baseUrl": "https://magpie.example.com"\r\n  "refreshSeconds": 60\r\n}';
    const parsedCrlf = validateRawConfigDocument(multiCrlf, DEFAULT_BASE_URL);
    expect(parsedCrlf.ok).toBe(false);
    if (!parsedCrlf.ok) {
      expect(parsedCrlf.code).toBe('config.syntax');
      expect(parsedCrlf.line).toBe(3);
      expect(parsedCrlf.column).toBe(3);
      expect(parsedCrlf.params?.syntaxError).toBe('CommaExpected');
    }

    // Leading UTF-8 BOM: single BOM does not shift column 1
    const withBom = `\uFEFF${multiCrlf}`;
    const parsedBom = validateRawConfigDocument(withBom, DEFAULT_BASE_URL);
    expect(parsedBom.ok).toBe(false);
    if (!parsedBom.ok) {
      expect(parsedBom.code).toBe('config.syntax');
      expect(parsedBom.line).toBe(3);
      expect(parsedBom.column).toBe(3);
      expect(parsedBom.params?.syntaxError).toBe('CommaExpected');
    }
  });

  test('assigns stable structured error codes for duplicate keys, non-object root, and all fields', () => {
    const cases: Array<[string, ConfigErrorCode, Record<string, string | number> | undefined]> = [
      ['{"baseUrl":"https://a.test","baseUrl":"https://b.test"}', 'config.duplicateKey', { keys: 'baseUrl' }],
      ['[1, 2, 3]', 'config.notObject', undefined],
      ['{"baseUrl": 123}', 'config.baseUrl.notString', undefined],
      ['{"baseUrl": "   "}', 'config.baseUrl.empty', undefined],
      ['{"baseUrl": "/relative"}', 'config.baseUrl.notAbsolute', undefined],
      ['{"baseUrl": "ftp://example.com"}', 'config.baseUrl.invalidProtocol', undefined],
      ['{"baseUrl": "https://u:p@example.com"}', 'config.baseUrl.hasCredentials', undefined],
      ['{"baseUrl": "https://example.com/?a=1"}', 'config.baseUrl.hasQueryOrFragment', undefined],
      ['{"baseUrl": "http://example.com"}', 'config.baseUrl.httpsRequired', undefined],
      ['{"apiKey": 42}', 'config.apiKey.notString', undefined],
      ['{"apiKey": "   "}', 'config.apiKey.empty', undefined],
      ['{"apiKey": "has space"}', 'config.apiKey.invalidChars', undefined],
      ['{"apiKeyEnv": 1}', 'config.apiKeyEnv.notString', undefined],
      ['{"apiKeyEnv": ""}', 'config.apiKeyEnv.empty', undefined],
      ['{"apiKeyEnv": "1BAD"}', 'config.apiKeyEnv.invalidName', undefined],
      ['{"refreshSeconds": 1.5}', 'config.refreshSeconds.notInteger', undefined],
      ['{"refreshSeconds": 1}', 'config.refreshSeconds.outOfRange', { min: 5, max: 3600 }],
      ['{"fontScale": 10}', 'config.fontScale.outOfRange', { min: 50, max: 200 }],
      ['{"language": ""}', 'config.language.invalid', undefined],
      ['{"cardOrder": "bad"}', 'config.cardOrder.notArray', undefined],
      ['{"cardOrder": [""]}', 'config.cardOrder.invalidEntry', { max: 200 }],
      ['{"providerIcons": []}', 'config.providerIcons.notObject', undefined],
      ['{"providerIcons": {"": "claude"}}', 'config.providerIcons.invalidKey', { max: 80 }],
      ['{"providerIcons": {"claude": ""}}', 'config.providerIcons.invalidValue', { max: 80 }],
      ['{"lowQuotaThresholds": []}', 'config.lowQuotaThresholds.notObject', undefined],
      ['{"lowQuotaThresholds": {"": 10}}', 'config.lowQuotaThresholds.invalidKey', { max: 80 }],
      ['{"lowQuotaThresholds": {"claude": 150}}', 'config.lowQuotaThresholds.invalidValue', { min: 0, max: 100 }],
    ];

    for (const [text, expectedCode, expectedParams] of cases) {
      const result = validateRawConfigDocument(text, DEFAULT_BASE_URL);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.code).toBe(expectedCode);
        if (expectedParams) expect(result.params).toEqual(expectedParams);
      }
    }
  });

  test('parseConfigText and validateRawConfigDocument produce identical document-level errors without leaking kind or undefined keys', () => {
    const cases: Array<{
      text: string;
      expectedKind: 'invalid-json' | 'duplicate-key' | 'invalid';
      hasParams: boolean;
      hasPosition: boolean;
    }> = [
      {
        text: '{\n  "baseUrl": "https://magpie.example.com"\n  "refreshSeconds": 60\n}',
        expectedKind: 'invalid-json',
        hasParams: true,
        hasPosition: true,
      },
      {
        text: '',
        expectedKind: 'invalid-json',
        hasParams: true,
        hasPosition: true,
      },
      {
        text: '{"baseUrl":"https://a.test","apiKey":"k1","baseUrl":"https://b.test","apiKey":"k2"}',
        expectedKind: 'duplicate-key',
        hasParams: true,
        hasPosition: false,
      },
      {
        text: '[1, 2, 3]',
        expectedKind: 'invalid',
        hasParams: false,
        hasPosition: false,
      },
      {
        text: 'null',
        expectedKind: 'invalid',
        hasParams: false,
        hasPosition: false,
      },
    ];

    for (const { text, expectedKind, hasParams, hasPosition } of cases) {
      const parsed = parseConfigText(text).config;
      const raw = validateRawConfigDocument(text, DEFAULT_BASE_URL);

      expect(parsed.validity).toBe('invalid');
      expect(parsed.issue).not.toBeNull();
      expect(raw.ok).toBe(false);
      if (!parsed.issue || raw.ok) continue;

      expect(parsed.issue.kind).toBe(expectedKind);
      expect(parsed.issues[0]?.field).toBe('document');
      expect(raw.code).toBe(parsed.issue.code);
      expect(raw.message).toBe(parsed.issue.message);
      expect(raw.params).toEqual(parsed.issue.params);
      expect(raw.line).toBe(parsed.issue.line);
      expect(raw.column).toBe(parsed.issue.column);

      // RawConfigValidationResult must never leak `kind` or write `undefined` optional fields.
      expect('kind' in raw).toBe(false);
      expect('params' in raw).toBe(hasParams);
      expect('line' in raw).toBe(hasPosition);
      expect('column' in raw).toBe(hasPosition);
    }
  });

  test('validateRawConfigDocument returns clean failure shapes for root map fields without undefined optional properties', () => {
    const noParamsCases: Array<[string, ConfigErrorCode]> = [
      ['{"providerIcons": "bad"}', 'config.providerIcons.notObject'],
      ['{"lowQuotaThresholds": "bad"}', 'config.lowQuotaThresholds.notObject'],
    ];
    for (const [text, code] of noParamsCases) {
      const result = validateRawConfigDocument(text, DEFAULT_BASE_URL);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.code).toBe(code);
        expect('params' in result).toBe(false);
        expect('kind' in result).toBe(false);
      }
    }

    const withParamsCases: Array<[string, ConfigErrorCode, Record<string, number>]> = [
      ['{"providerIcons": {"": "claude"}}', 'config.providerIcons.invalidKey', { max: 80 }],
      ['{"providerIcons": {"claude": ""}}', 'config.providerIcons.invalidValue', { max: 80 }],
      ['{"lowQuotaThresholds": {"": 10}}', 'config.lowQuotaThresholds.invalidKey', { max: 80 }],
      ['{"lowQuotaThresholds": {"claude": 101}}', 'config.lowQuotaThresholds.invalidValue', { min: 0, max: 100 }],
    ];
    for (const [text, code, params] of withParamsCases) {
      const result = validateRawConfigDocument(text, DEFAULT_BASE_URL);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.code).toBe(code);
        expect(result.params).toEqual(params);
        expect('kind' in result).toBe(false);
      }
    }
  });
});
