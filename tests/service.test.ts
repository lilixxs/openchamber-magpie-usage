import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import { createServer, request as httpRequest } from 'node:http';
import net from 'node:net';
import { join } from 'node:path';

import { inspectConfigDocument, parseConfigText } from '../src/shared/config-document.ts';
import { renderConfigTemplate } from '../src/service/config-template.ts';
import { requestUpstream } from '../src/service/upstream.ts';
import {
  TOKEN,
  call,
  deadPortUrl,
  makeTempDir,
  post,
  request,
  startGateway,
  startService,
  stopAll,
  writeConfig,
  writeConfigText,
  type Answer,
  type TempDir,
} from './harness.ts';
import { quotaPayload as sampleQuotas, usagePayload as sampleUsage } from './fixtures.ts';

const parseDocumentText = (text: string): Record<string, unknown> => {
  const inspection = inspectConfigDocument(text);
  if (inspection.state !== 'ok') throw new Error(`config document is ${inspection.state}`);
  return inspection.value;
};

const readDocument = (path: string): Record<string, unknown> =>
  parseDocumentText(readFileSync(path, 'utf8'));

const dirs: TempDir[] = [];
const tempDir = (): TempDir => {
  const dir = makeTempDir();
  dirs.push(dir);
  return dir;
};

afterEach(async () => {
  await stopAll();
  for (const dir of dirs.splice(0)) dir.dispose();
});

describe('local service', () => {
  test('rejects a request without the bearer token', async () => {
    const service = await startService({ configPath: join(tempDir().path, 'config.jsonc') });
    const answer = await call(service.url, '/health', null);
    expect(answer.status).toBe(401);
  });

  test('rejects a request with the wrong bearer token', async () => {
    const service = await startService({ configPath: join(tempDir().path, 'config.jsonc') });
    const answer = await call(service.url, '/health', 'wrong');
    expect(answer.status).toBe(401);
  });

  test('enforces exact bearer authorization across missing, empty, length-mismatched, and bit-flipped headers', async () => {
    const service = await startService({ configPath: join(tempDir().path, 'config.jsonc') });
    const sendWithAuth = (authorization: string | undefined): Promise<Answer> =>
      new Promise((resolve, reject) => {
        const req = httpRequest(
          `${service.url}/health`,
          {
            method: 'GET',
            headers: authorization === undefined ? {} : { authorization },
          },
          (response) => {
            let body = '';
            response.setEncoding('utf8');
            response.on('data', (chunk: string) => {
              body += chunk;
            });
            response.on('end', () => resolve({ status: response.statusCode ?? 0, body }));
          },
        );
        req.on('error', reject);
        req.end();
      });

    const oneBitDifferentToken =
      TOKEN.slice(0, -1) + String.fromCharCode(TOKEN.charCodeAt(TOKEN.length - 1) ^ 1);
    const wrongPrefixToken = `X${TOKEN.slice(1)}`;
    const wrongSuffixToken = `${TOKEN.slice(0, -1)}Z`;

    const invalidHeaders: Array<{ label: string; header: string | undefined }> = [
      { label: 'missing', header: undefined },
      { label: 'empty', header: '' },
      { label: 'shorter', header: `Bearer ${TOKEN.slice(0, -1)}` },
      { label: 'longer', header: `Bearer ${TOKEN}x` },
      { label: 'wrong scheme', header: `Basic ${TOKEN}` },
      { label: 'lowercase scheme', header: `bearer ${TOKEN}` },
      { label: 'wrong prefix', header: `Bearer ${wrongPrefixToken}` },
      { label: 'wrong suffix', header: `Bearer ${wrongSuffixToken}` },
      { label: 'single-bit difference', header: `Bearer ${oneBitDifferentToken}` },
    ];

    for (const { label, header } of invalidHeaders) {
      const answer = await sendWithAuth(header);
      expect({ label, status: answer.status, body: JSON.parse(answer.body) }).toEqual({
        label,
        status: 401,
        body: { error: 'unauthorized' },
      });
    }

    const unauthPost = await post(service.url, '/config/create', {}, oneBitDifferentToken);
    expect(unauthPost.status).toBe(401);
    expect(JSON.parse(unauthPost.body)).toEqual({ error: 'unauthorized' });

    const valid = await sendWithAuth(`Bearer ${TOKEN}`);
    expect(valid.status).toBe(200);
    expect(JSON.parse(valid.body)).toEqual({ ok: true, name: 'magpie-usage', apiVersion: 1 });
  });

  test('answers /health with the shared contract', async () => {
    const service = await startService({ configPath: join(tempDir().path, 'config.jsonc') });
    const answer = await call(service.url, '/health');
    expect(answer.status).toBe(200);
    expect(JSON.parse(answer.body)).toEqual({ ok: true, name: 'magpie-usage', apiVersion: 1 });
  });

  test('answers unknown routes with 404', async () => {
    const service = await startService({ configPath: join(tempDir().path, 'config.jsonc') });
    const answer = await call(service.url, '/usage');
    expect(answer.status).toBe(404);
  });

  test('binds an OS-assigned port when asked for port 0', async () => {
    const service = await startService({ configPath: join(tempDir().path, 'config.jsonc') });
    expect(service.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
  });

  test('refuses a method and path pair it does not serve', async () => {
    const service = await startService({ configPath: join(tempDir().path, 'config.jsonc') });
    expect((await request(service.url, 'POST', '/health')).status).toBe(405);
    expect((await request(service.url, 'POST', '/v1/magpie/usage')).status).toBe(405);
    expect((await request(service.url, 'PUT', '/config/order')).status).toBe(405);
    expect((await request(service.url, 'DELETE', '/config/order')).status).toBe(405);
    expect((await request(service.url, 'PUT', '/config/create')).status).toBe(405);
    expect((await call(service.url, '/config/order')).status).toBe(404);
    expect((await call(service.url, '/config/create')).status).toBe(404);
  });
});

describe('POST /config/create', () => {
  test('creates the eight-item template with bilingual comments', async () => {
    const dir = tempDir();
    const configPath = join(dir.path, 'nested', 'config.jsonc');
    const service = await startService({ configPath });

    const answer = await post(service.url, '/config/create', {});
    expect(answer.status).toBe(200);
    expect(JSON.parse(answer.body)).toEqual({ ok: true, created: true, present: true });

    const text = readFileSync(configPath, 'utf8');
    expect(text).toContain('// baseUrl');
    expect(text).toContain('// baseUrl：');
    expect(text).toContain('"baseUrl": "http://127.0.0.1:3425"');
    expect(text).toContain('"apiKey": null');
    expect(text).toContain('"refreshSeconds": 60');
    expect(text).toContain('"fontScale": 100');
    expect(text).toContain('"cardOrder": []');
    expect(text).toContain('"language": "auto"');
    expect(text).toContain('// providerIcons：');
    expect(text).toContain('"providerIcons": {"~keys":"magpie"}');
    expect(text).toContain('// lowQuotaThresholds：');
    expect(text).toContain('"lowQuotaThresholds": {}');
    expect(text).toContain('replace-with-your-gateway-key');
    // The example key is a comment and is not an active value.
    const active = text
      .split('\n')
      .filter((line) => !line.trimStart().startsWith('//'))
      .join('\n');
    expect(active).not.toContain('replace-with-your-gateway-key');
    expect(active).toContain('"providerIcons": {"~keys":"magpie"}');
    expect(active).toContain('"lowQuotaThresholds": {}');
    // The exact mapping behind the template line, independent of spacing.
    expect(readDocument(configPath).providerIcons).toEqual({ '~keys': 'magpie' });
    expect(readDocument(configPath).lowQuotaThresholds).toEqual({});

    if (process.platform !== 'win32') expect(statSync(configPath).mode & 0o777).toBe(0o600);
  });

  test('accepts an empty body and an explicit order', async () => {
    const dir = tempDir();
    const configPath = join(dir.path, 'config.jsonc');
    const service = await startService({ configPath });
    const order = ['r-magpie%2Fdeepseek|balance|'];

    const answer = await post(service.url, '/config/create', { order });
    expect(answer.status).toBe(200);
    expect(readDocument(configPath).cardOrder).toEqual(order);
  });

  test('leaves an existing file untouched and reports that it exists', async () => {
    const dir = tempDir();
    const configPath = writeConfig(dir, '{\n  // keep\n  "baseUrl": "https://magpie.example.com"\n}\n');
    const before = readFileSync(configPath, 'utf8');
    const service = await startService({ configPath });

    const answer = await post(service.url, '/config/create', {});
    expect(answer.status).toBe(200);
    expect(JSON.parse(answer.body)).toEqual({ ok: true, created: false, present: true });
    expect(readFileSync(configPath, 'utf8')).toBe(before);
  });

  test('rejects a bad create body', async () => {
    const dir = tempDir();
    const configPath = join(dir.path, 'config.jsonc');
    const service = await startService({ configPath });

    for (const body of ['not json', '[]', { order: 'nope' }, { order: [1] }, { order: [''] }]) {
      const answer = await post(service.url, '/config/create', body);
      expect({ body, status: answer.status }).toEqual({ body, status: 400 });
    }
    expect(existsSync(configPath)).toBe(false);
  });

  test('refuses a non-regular path instead of replacing it', async () => {
    const dir = tempDir();
    const configPath = join(dir.path, 'config.jsonc');
    mkdirSync(configPath);
    const service = await startService({ configPath });

    const answer = await post(service.url, '/config/create', {});
    expect(answer.status).toBe(500);
    expect(statSync(configPath).isDirectory()).toBe(true);
  });
});

describe('POST /config/order', () => {
  const order = ['r-magpie%2Fworkbuddy|subscription|Lilixxs', 'r-magpie%2Fdeepseek|balance|'];

  test('edits only cardOrder and keeps comments, unknown keys, and values', async () => {
    const dir = tempDir();
    const key = 'sk-order-must-not-appear-3d1f';
    const configPath = writeConfigText(
      dir,
      `{
  // keep this comment
  "baseUrl": "https://magpie.example.com",
  "apiKey": "${key}",
  "refreshSeconds": 90,
  "fontScale": 150,
  "custom": { "nested": true }
}
`,
    );
    const service = await startService({ configPath });

    const answer = await post(service.url, '/config/order', { order });
    expect(answer.status).toBe(200);
    expect(JSON.parse(answer.body)).toEqual({ ok: true, order, recovery: null });

    const text = readFileSync(configPath, 'utf8');
    expect(text).toContain('// keep this comment');
    expect(text).toContain('"custom": { "nested": true }');
    expect(text).toContain(`"apiKey": "${key}"`);
    expect(parseDocumentText(text).cardOrder).toEqual(order);

    const report = JSON.parse((await call(service.url, '/config')).body);
    expect(report.cardOrder).toEqual(order);
    expect(report.fontScale).toBe(150);
    expect(report.fontScaleInvalid).toBe(false);
    expect(report.validity).toBe('valid');
    expect(report.recovery).toBeNull();
    expect(answer.body.includes(key)).toBe(false);
  });

  test('a leading UTF-8 BOM is valid and is preserved by an order edit', async () => {
    const dir = tempDir();
    const key = 'sk-bom-order-must-not-appear-7a1';
    const configPath = writeConfigText(
      dir,
      `\uFEFF{\n  // keep this comment\n  "baseUrl": "https://magpie.example.com",\n  "apiKey": "${key}"\n}\n`,
    );
    const service = await startService({ configPath });

    const before = JSON.parse((await call(service.url, '/config')).body);
    expect(before.validity).toBe('valid');
    expect(before.baseUrl).toBe('https://magpie.example.com');
    expect(before.apiKeyConfigured).toBe(true);

    const answer = await post(service.url, '/config/order', { order });
    expect(answer.status).toBe(200);
    expect(answer.body.includes(key)).toBe(false);

    const text = readFileSync(configPath, 'utf8');
    expect(text.charCodeAt(0)).toBe(0xfeff);
    expect(text.slice(1)).toContain('// keep this comment');
    expect(parseDocumentText(text).cardOrder).toEqual(order);
    const after = JSON.parse((await call(service.url, '/config')).body);
    expect(after.baseUrl).toBe('https://magpie.example.com');
    expect(after.apiKeyConfigured).toBe(true);
  });

  test('rebuilding a BOM-prefixed damaged file keeps the BOM and comments the old body', async () => {
    const dir = tempDir();
    const configPath = writeConfigText(
      dir,
      '\uFEFF{\n  "baseUrl": "https://magpie.example.com",\n  "apiKey": "sk-bom-rebuild",\n  "fontScale": 150\n',
    );
    const service = await startService({ configPath });

    const answer = await post(service.url, '/config/order', { order });
    expect(answer.status).toBe(200);
    expect(answer.body.includes('sk-bom-rebuild')).toBe(false);

    const text = readFileSync(configPath, 'utf8');
    expect(text.charCodeAt(0)).toBe(0xfeff);
    expect(text.slice(1)).toContain('// --- Previous config text');
    expect(text.slice(1)).toContain('//   "baseUrl": "https://magpie.example.com"');
    expect(text.slice(1)).not.toContain('\uFEFF');
    expect(readdirSync(dir.path).filter((name) => name.includes('.bak'))).toEqual([]);
  });

  test('keeps the file mode', async () => {
    const dir = tempDir();
    const configPath = writeConfig(dir, { baseUrl: 'http://127.0.0.1:3425' });
    if (process.platform === 'win32') return;
    chmodSync(configPath, 0o640);
    const service = await startService({ configPath });

    await post(service.url, '/config/order', { order });
    expect(statSync(configPath).mode & 0o777).toBe(0o640);
  });

  test('creates the full template and its directory when neither exists', async () => {
    const dir = tempDir();
    const configPath = join(dir.path, 'nested', 'config.jsonc');
    const service = await startService({ configPath });

    const answer = await post(service.url, '/config/order', { order });
    expect(answer.status).toBe(200);
    expect(existsSync(configPath)).toBe(true);
    const written = readDocument(configPath);
    expect(written.cardOrder).toEqual(order);
    expect(written.baseUrl).toBe('http://127.0.0.1:3425');
    expect(written.apiKey).toBeNull();
    expect(written.refreshSeconds).toBe(60);
    expect(written.fontScale).toBe(100);
    expect(written.language).toBe('auto');
    expect(written.providerIcons).toEqual({ '~keys': 'magpie' });

    const report = JSON.parse((await call(service.url, '/config')).body);
    expect(report.present).toBe(true);
    expect(report.validity).toBe('valid');
    expect(report.cardOrder).toEqual(order);
  });

  test('rebuilds a broken file in place, without a separate backup', async () => {
    const dir = tempDir();
    const configPath = writeConfig(dir, '{ "baseUrl": "http://127.0.0.1:3425", oops');
    const service = await startService({ configPath });

    const answer = await post(service.url, '/config/order', { order });
    expect(answer.status).toBe(200);
    const saved = JSON.parse(answer.body);
    expect(saved.order).toEqual(order);
    expect(saved.recovery.previousText).toBe('appended-comments');
    expect(saved.recovery.restored).toContain('baseUrl');
    expect(typeof saved.recovery.at).toBe('string');

    const text = readFileSync(configPath, 'utf8');
    expect(text).toContain('// --- Previous config text');
    expect(text).toContain('// { "baseUrl": "http://127.0.0.1:3425", oops');
    expect(existsSync(`${configPath}.bak`)).toBe(false);
    expect(readdirSync(dir.path).filter((name) => name.includes('.bak'))).toEqual([]);

    const report = JSON.parse((await call(service.url, '/config')).body);
    expect(report.issue).toBeNull();
    expect(report.validity).toBe('valid');
    expect(report.recovery).toEqual(saved.recovery);
  });

  test('a second rebuild keeps the first commented text and creates no backup', async () => {
    const dir = tempDir();
    const configPath = writeConfig(dir, 'not json at all');
    const service = await startService({ configPath });

    const first = JSON.parse((await post(service.url, '/config/order', { order })).body);
    // Damage the rebuilt file while keeping its comment block, so a second
    // rebuild must carry the first old text forward too.
    const rebuilt = readFileSync(configPath, 'utf8');
    writeFileSync(configPath, rebuilt.replace('"baseUrl"', '"baseUrl" oops'), 'utf8');
    const second = JSON.parse((await post(service.url, '/config/order', { order })).body);

    expect(typeof first.recovery.at).toBe('string');
    expect(typeof second.recovery.at).toBe('string');
    expect(second.recovery).not.toEqual(first.recovery);
    const text = readFileSync(configPath, 'utf8');
    expect(text).toContain('// not json at all');
    expect(text).toContain('"baseUrl" oops');
    expect(readdirSync(dir.path).filter((name) => name.includes('.bak'))).toEqual([]);
  });

  test('a field error does not rebuild; only cardOrder changes', async () => {
    const dir = tempDir();
    const configPath = writeConfig(
      dir,
      '{\n  // keep\n  "baseUrl": "https://magpie.example.com",\n  "fontScale": 999\n}\n',
    );
    const service = await startService({ configPath });

    const answer = await post(service.url, '/config/order', { order });
    expect(answer.status).toBe(200);
    expect(JSON.parse(answer.body).recovery).toBeNull();
    const text = readFileSync(configPath, 'utf8');
    expect(text).toContain('// keep');
    expect(text).toContain('"fontScale": 999');
    expect(parseDocumentText(text).cardOrder).toEqual(order);

    const report = JSON.parse((await call(service.url, '/config')).body);
    expect(report.validity).toBe('invalid');
    expect(report.fontScaleInvalid).toBe(true);
    expect(report.baseUrl).toBe('https://magpie.example.com');
  });

  test('rejects every body it cannot use', async () => {
    const dir = tempDir();
    const configPath = writeConfig(dir, { baseUrl: 'http://127.0.0.1:3425' });
    const service = await startService({ configPath });

    const bad: unknown[] = [
      '',
      'not json',
      '[]',
      '{}',
      { order: [] },
      { order: 'nope' },
      { order: [1] },
      { order: [''] },
      { order: ['x'.repeat(201)] },
      { order: Array.from({ length: 501 }, (_, index) => `k${index}`) },
    ];
    for (const body of bad) {
      const answer = await post(service.url, '/config/order', body);
      expect({ body, status: answer.status }).toEqual({ body, status: 400 });
    }
    // Nothing was written by a rejected request.
    expect(readDocument(configPath)).toEqual({ baseUrl: 'http://127.0.0.1:3425' });
  });

  test('rejects an oversized body without buffering it', async () => {
    const dir = tempDir();
    const configPath = writeConfig(dir, { baseUrl: 'http://127.0.0.1:3425' });
    const service = await startService({ configPath });

    const answer = await post(service.url, '/config/order', { order: ['x'.repeat(70 * 1024)] });
    expect(answer.status).toBe(400);
    expect(readDocument(configPath)).toEqual({ baseUrl: 'http://127.0.0.1:3425' });
  });

  test('an order save keeps providerIcons bytes and still never echoes the key', async () => {
    const dir = tempDir();
    const key = 'sk-order-icons-must-not-appear-5b3a';
    const configPath = writeConfigText(
      dir,
      `{
  "baseUrl": "https://magpie.example.com",
  "apiKey": "${key}",
  "providerIcons": { "~keys": "magpie" }
}
`,
    );
    const service = await startService({ configPath });

    const answer = await post(service.url, '/config/order', { order });
    expect(answer.status).toBe(200);
    expect(JSON.parse(answer.body).recovery).toBeNull();

    const text = readFileSync(configPath, 'utf8');
    expect(text).toContain('"providerIcons": { "~keys": "magpie" }');
    expect(text).toContain(`"apiKey": "${key}"`);
    expect(parseDocumentText(text).cardOrder).toEqual(order);
    expect(answer.body.includes(key)).toBe(false);

    const report = JSON.parse((await call(service.url, '/config')).body);
    expect(report.providerIcons).toEqual({ '~keys': 'magpie' });
  });

  test('a rebuild recovers a commented providerIcons object with its own prototype keys', async () => {
    const dir = tempDir();
    const configPath = writeConfigText(
      dir,
      [
        '{',
        '  // damaged below: the order save must rebuild in place',
        '  "baseUrl": "https://magpie.example.com",',
        '  "providerIcons": {',
        '    // provider literally named __proto__',
        '    "__proto__": "claude",',
        '    "constructor": "magpie" /* own, too */,',
        '    "plain": "generic"',
        '  },',
        '  "cardOrder": ["old",',
        '}',
        '',
      ].join('\n'),
    );
    const service = await startService({ configPath });

    const answer = await post(service.url, '/config/order', { order });
    expect(answer.status).toBe(200);
    expect(JSON.parse(answer.body).recovery).not.toBeNull();

    // The rebuilt file carries the recovered mapping as active settings,
    // including the keys named after the object model (JSON.stringify shape).
    const rebuilt = readFileSync(configPath, 'utf8');
    const active = rebuilt
      .split('\n')
      .filter((line) => !line.trimStart().startsWith('//'))
      .join('\n');
    expect(active).toContain('"providerIcons": {"__proto__":"claude","constructor":"magpie","plain":"generic"}');

    // Reading the rebuilt file back keeps them as own properties. The file is
    // read the way the service reads it — `parseConfigText` — because the
    // generic inspector is not the effective-config contract and may not keep
    // the model-modelled keys.
    const reread = parseConfigText(readFileSync(configPath, 'utf8')).config.providerIcons;
    for (const name of ['__proto__', 'constructor', 'plain']) {
      expect({ name, own: Object.hasOwn(reread, name) }).toEqual({ name, own: true });
    }
    expect(reread['__proto__']).toBe('claude');
    expect(JSON.parse(JSON.stringify(reread))['__proto__']).toBe('claude');

    // And /config reports the same mapping, again as own plain strings.
    const body = JSON.parse((await call(service.url, '/config')).body) as {
      providerIcons: Record<string, string>;
      validity: string;
    };
    expect(body.validity).toBe('valid');
    expect(Object.hasOwn(body.providerIcons, '__proto__')).toBe(true);
    expect(body.providerIcons['__proto__']).toBe('claude');
    expect(Object.getPrototypeOf({})).toBe(Object.prototype);
  });

  test('an external edit before publish is rejected with 409 and not overwritten', async () => {
    const dir = tempDir();
    const configPath = writeConfig(dir, { baseUrl: 'http://127.0.0.1:3425' });
    const external = '{\n  "baseUrl": "https://external.example.com"\n}\n';
    const service = await startService({
      configPath,
      beforeConfigPublish: (path) => {
        writeFileSync(path, external, 'utf8');
      },
    });

    const answer = await post(service.url, '/config/order', { order });
    expect(answer.status).toBe(409);
    expect(JSON.parse(answer.body).error.kind).toBe('config-conflict');
    expect(readFileSync(configPath, 'utf8')).toBe(external);
  });

  test('a non-regular config path is refused without overwriting it', async () => {
    const dir = tempDir();
    const configPath = join(dir.path, 'config.jsonc');
    mkdirSync(configPath);
    const service = await startService({ configPath });

    const answer = await post(service.url, '/config/order', { order });
    expect(answer.status).toBe(500);
    expect(statSync(configPath).isDirectory()).toBe(true);
  });

  test('two writes in flight both land', async () => {
    const dir = tempDir();
    const configPath = writeConfig(dir, { baseUrl: 'http://127.0.0.1:3425' });
    const service = await startService({ configPath });

    const other = ['r-magpie%2Fkimi|plan|'];
    const [first, second] = await Promise.all([
      post(service.url, '/config/order', { order }),
      post(service.url, '/config/order', { order: other }),
    ]);
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    // One of the two won; the file is valid and holds one order, not a mix.
    const written = readDocument(configPath);
    expect([order, other]).toContainEqual(written.cardOrder as string[]);
    expect(written.baseUrl).toBe('http://127.0.0.1:3425');
  });

  test('needs the bearer token like every other route', async () => {
    const dir = tempDir();
    const configPath = writeConfig(dir, { baseUrl: 'http://127.0.0.1:3425' });
    const service = await startService({ configPath });

    const answer = await post(service.url, '/config/order', { order }, null);
    expect(answer.status).toBe(401);
    expect(readDocument(configPath)).toEqual({ baseUrl: 'http://127.0.0.1:3425' });
  });
});

describe('/config', () => {
  test('falls back to the loopback default when the file is missing', async () => {
    const dir = tempDir();
    const configPath = join(dir.path, 'config.jsonc');
    const service = await startService({ configPath });

    const answer = await call(service.url, '/config');
    expect(answer.status).toBe(200);
    const body = JSON.parse(answer.body);
    expect(body).toEqual({
      configPath,
      baseUrl: 'http://127.0.0.1:3425',
      host: '127.0.0.1:3425',
      loopback: true,
      apiKeyConfigured: false,
      apiKeyEnv: null,
      apiKeySource: 'none',
      apiKeyEnvPresent: false,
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
      source: 'default',
      present: false,
      validity: 'missing',
      issue: null,
      issues: [],
    });
  });

  test('reports the configured endpoint and whether a key is present, never the key', async () => {
    const dir = tempDir();
    const key = 'sk-config-must-not-appear-9f2c';
    const configPath = writeConfig(dir, { baseUrl: 'https://magpie.example.com/', apiKey: key, refreshSeconds: 90 });
    const service = await startService({ configPath });

    const answer = await call(service.url, '/config');
    const body = JSON.parse(answer.body);
    expect(body.baseUrl).toBe('https://magpie.example.com');
    expect(body.host).toBe('magpie.example.com');
    expect(body.loopback).toBe(false);
    expect(body.apiKeyConfigured).toBe(true);
    expect(body.refreshSeconds).toBe(90);
    expect(body.source).toBe('file');
    expect(body.present).toBe(true);
    expect(body.validity).toBe('valid');
    expect(body.issue).toBeNull();
    expect(body.issues).toEqual([]);
    expect(answer.body.includes(key)).toBe(false);
  });

  test('reports an invalid file and keeps a usable endpoint', async () => {
    const dir = tempDir();
    const configPath = writeConfig(dir, { baseUrl: 'http://magpie.example.com' });
    const service = await startService({ configPath });

    const body = JSON.parse((await call(service.url, '/config')).body);
    expect(body.issue.kind).toBe('invalid');
    expect(body.issue.message).toContain('https');
    expect(body.validity).toBe('invalid');
    expect(body.issues[0].field).toBe('baseUrl');
    expect(body.baseUrl).toBe('http://127.0.0.1:3425');
  });

  test('reports a lenient field error without degrading the endpoint', async () => {
    const dir = tempDir();
    const configPath = writeConfig(dir, {
      baseUrl: 'https://magpie.example.com',
      apiKey: 'key',
      fontScale: 999,
      cardOrder: ['ok', 2],
    });
    const service = await startService({ configPath });

    const body = JSON.parse((await call(service.url, '/config')).body);
    expect(body.validity).toBe('invalid');
    expect(body.issue).toBeNull();
    expect(body.baseUrl).toBe('https://magpie.example.com');
    expect(body.apiKeyConfigured).toBe(true);
    expect(body.fontScale).toBe(100);
    expect(body.fontScaleInvalid).toBe(true);
    expect(body.cardOrderInvalid).toBe(true);
    expect(body.cardOrder).toEqual(['ok']);
    expect(body.issues.map((issue: { field: string }) => issue.field).sort()).toEqual(['cardOrder', 'fontScale']);
  });

  test('reports providerIcons as a plain string mapping and never the key', async () => {
    const dir = tempDir();
    const key = 'sk-icons-must-not-appear-4e6b';
    const configPath = writeConfig(dir, {
      baseUrl: 'https://magpie.example.com',
      apiKey: key,
      // An unknown name is deliberately kept: the service does not filter icon
      // names, only the panel's chain decides which ones render.
      providerIcons: { '~keys': 'magpie', unusual: 'claude', otherworldly: 'not-a-real-icon' },
    });
    const service = await startService({ configPath });

    const answer = await call(service.url, '/config');
    const body = JSON.parse(answer.body);
    expect(body.providerIcons).toEqual({
      '~keys': 'magpie',
      unusual: 'claude',
      otherworldly: 'not-a-real-icon',
    });
    for (const value of Object.values(body.providerIcons) as string[]) {
      expect(typeof value).toBe('string');
    }
    // The key, its length, and any prefix stay out of the answer too.
    expect(answer.body.includes(key)).toBe(false);
    expect(answer.body.includes(String(key.length))).toBe(false);
  });

  test('prototype key names survive the config file to /config as own properties', async () => {
    const dir = tempDir();
    const configPath = writeConfigText(
      dir,
      '{"baseUrl":"https://magpie.example.com","providerIcons":{"__proto__":"claude","constructor":"magpie","prototype":"codex","plain":"generic"}}',
    );
    const service = await startService({ configPath });

    const answer = await call(service.url, '/config');
    const body = JSON.parse(answer.body) as { providerIcons: Record<string, string> };
    for (const name of ['__proto__', 'constructor', 'prototype', 'plain']) {
      expect({ name, own: Object.hasOwn(body.providerIcons, name) }).toEqual({ name, own: true });
    }
    expect(body.providerIcons['__proto__']).toBe('claude');
    expect(body.providerIcons['constructor']).toBe('magpie');
    // The service's own JSON serialisation round trip keeps them as strings.
    const stored = JSON.parse(JSON.stringify(body.providerIcons)) as Record<string, string>;
    expect(stored['__proto__']).toBe('claude');
    expect(Object.getPrototypeOf(body.providerIcons)).toBe(Object.prototype);
  });

  test('bad providerIcons entries are dropped in the report without a file issue', async () => {
    const dir = tempDir();
    const configPath = writeConfig(dir, {
      baseUrl: 'https://magpie.example.com',
      apiKey: 'key-123',
      providerIcons: { good: 'claude', empty: '', wrong: 7 },
    });
    const service = await startService({ configPath });

    const body = JSON.parse((await call(service.url, '/config')).body);
    expect(body.providerIcons).toEqual({ good: 'claude' });
    expect(body.validity).toBe('valid');
    expect(body.issue).toBeNull();
    expect(body.issues).toEqual([]);
    expect(body.baseUrl).toBe('https://magpie.example.com');
    expect(body.apiKeyConfigured).toBe(true);
  });

  test('reports duplicate top-level keys as a document error', async () => {
    const dir = tempDir();
    const configPath = writeConfigText(dir, '{"baseUrl":"https://a.example","baseUrl":"https://b.example"}');
    const service = await startService({ configPath });

    const body = JSON.parse((await call(service.url, '/config')).body);
    expect(body.validity).toBe('invalid');
    expect(body.issue.kind).toBe('duplicate-key');
    expect(body.baseUrl).toBe('http://127.0.0.1:3425');
  });

  test('reports a non-regular path as unreadable, not missing', async () => {
    const dir = tempDir();
    const configPath = join(dir.path, 'config.jsonc');
    mkdirSync(configPath);
    const service = await startService({ configPath });

    const body = JSON.parse((await call(service.url, '/config')).body);
    expect(body.present).toBe(false);
    expect(body.validity).toBe('unreadable');
    expect(body.issue.kind).toBe('unreadable');
  });

  test('applies a config edit without restarting the service', async () => {
    const dir = tempDir();
    const configPath = writeConfig(dir, { baseUrl: 'http://127.0.0.1:4000' });
    const service = await startService({ configPath });
    expect(JSON.parse((await call(service.url, '/config')).body).baseUrl).toBe('http://127.0.0.1:4000');

    writeConfig(dir, { baseUrl: 'https://magpie.example.com', refreshSeconds: 15 });
    const updated = JSON.parse((await call(service.url, '/config')).body);
    expect(updated.baseUrl).toBe('https://magpie.example.com');
    expect(updated.refreshSeconds).toBe(15);
  });

  test('ignores an old config.json when config.jsonc is absent or present', async () => {
    const dir = tempDir();
    const old = join(dir.path, 'config.json');
    writeFileSync(old, JSON.stringify({ baseUrl: 'https://old.example.com' }), 'utf8');
    const configPath = join(dir.path, 'config.jsonc');

    const missingService = await startService({ configPath });
    const missing = JSON.parse((await call(missingService.url, '/config')).body);
    expect(missing.present).toBe(false);
    expect(missing.validity).toBe('missing');
    expect(missing.baseUrl).toBe('http://127.0.0.1:3425');
    await missingService.stop();

    const configPath2 = writeConfig(dir, { baseUrl: 'https://new.example.com' });
    const presentService = await startService({ configPath: configPath2 });
    const present = JSON.parse((await call(presentService.url, '/config')).body);
    expect(present.baseUrl).toBe('https://new.example.com');
    expect(readFileSync(old, 'utf8')).toContain('old.example.com');
  });
});

describe('GET /config/raw', () => {
  test('guards method, route, and authentication like every other route', async () => {
    const service = await startService({ configPath: join(tempDir().path, 'config.jsonc') });
    expect((await request(service.url, 'POST', '/config/raw')).status).toBe(405);
    expect((await call(service.url, '/config/save')).status).toBe(404);
    expect((await request(service.url, 'PUT', '/config/save')).status).toBe(405);
    expect((await request(service.url, 'DELETE', '/config/raw')).status).toBe(405);
    const unauthenticated = await post(service.url, '/config/save', { mode: 'raw', text: '{}' }, null);
    expect(unauthenticated.status).toBe(401);
  });

  test('a missing file answers the bilingual template and the defaults', async () => {
    const configPath = join(tempDir().path, 'config.jsonc');
    const service = await startService({ configPath });

    const answer = await call(service.url, '/config/raw');
    expect(answer.status).toBe(200);
    const body = JSON.parse(answer.body);
    expect(body.configPath).toBe(configPath);
    expect(body.present).toBe(false);
    expect(body.fromFile).toBe(false);
    expect(body.validity).toBe('missing');
    expect(body.issue).toBeNull();
    expect(body.recovery).toBeNull();
    // No file, no revision: a save can name "the file must stay missing".
    expect(body.revision).toBeNull();
    expect(body.rawText).toBe(renderConfigTemplate([]));
    expect(answer.body).toContain('// baseUrl');
    expect(answer.body).toContain('// baseUrl：');
    expect(body.values).toEqual({
      baseUrl: 'http://127.0.0.1:3425',
      apiKey: null,
      apiKeyEnv: null,
      refreshSeconds: 60,
      fontScale: 100,
      cardOrder: [],
      language: 'auto',
      providerIcons: { '~keys': 'magpie' },
      lowQuotaThresholds: {},
    });
  });

  test('a valid file answers the verbatim disk text and the plaintext values', async () => {
    const key = 'sk-raw-report-plaintext-6c4d';
    const configPath = writeConfigText(
      tempDir(),
      `{\n  // keep\n  "baseUrl": "https://magpie.example.com",\n  "apiKey": "${key}",\n  "refreshSeconds": 90,\n  "fontScale": 150,\n  "language": "zh-CN",\n  "cardOrder": ["a|b|"],\n  "providerIcons": {"~keys":"magpie"}\n}\n`,
    );
    const service = await startService({ configPath });

    const answer = await call(service.url, '/config/raw');
    expect(answer.status).toBe(200);
    const body = JSON.parse(answer.body);
    expect(body.configPath).toBe(configPath);
    expect(body.present).toBe(true);
    expect(body.fromFile).toBe(true);
    expect(body.validity).toBe('valid');
    expect(body.issue).toBeNull();
    // Verbatim: the text the panel would show in a raw editor is the disk text.
    expect(body.rawText).toBe(readFileSync(configPath, 'utf8'));
    // The revision is the exact SHA-256 hex digest of the raw text, so a save
    // can name the snapshot it read without shipping the text back.
    expect(body.revision).toMatch(/^[0-9a-f]{64}$/);
    expect(body.revision).toBe(createHash('sha256').update(body.rawText, 'utf8').digest('hex'));
    expect(body.revision).toBe(
      createHash('sha256').update(readFileSync(configPath, 'utf8'), 'utf8').digest('hex'),
    );
    expect(body.values).toEqual({
      baseUrl: 'https://magpie.example.com',
      apiKey: key,
      apiKeyEnv: null,
      refreshSeconds: 90,
      fontScale: 150,
      cardOrder: ['a|b|'],
      language: 'zh-CN',
      providerIcons: { '~keys': 'magpie' },
      lowQuotaThresholds: {},
    });
  });

  test('prototype key names survive the file into the raw values as own properties', async () => {
    const configPath = writeConfigText(
      tempDir(),
      '{"baseUrl":"https://magpie.example.com","providerIcons":{"__proto__":"claude","constructor":"magpie","plain":"generic"}}',
    );
    const service = await startService({ configPath });

    const body = JSON.parse((await call(service.url, '/config/raw')).body) as {
      fromFile: boolean;
      values: { providerIcons: Record<string, string> };
    };
    expect(body.fromFile).toBe(true);
    const icons = body.values.providerIcons;
    for (const name of ['__proto__', 'constructor', 'plain']) {
      expect({ name, own: Object.hasOwn(icons, name) }).toEqual({ name, own: true });
    }
    expect(icons['__proto__']).toBe('claude');
    expect(icons['constructor']).toBe('magpie');
    expect(Object.getPrototypeOf(icons)).toBe(Object.prototype);
  });

  test('a structurally damaged file answers the verbatim broken text with conservative values', async () => {
    const broken = '{"baseUrl":"https://magpie.example.com","apiKey":"sk-recovered-1a2b","refreshSeconds": 90';
    const configPath = writeConfigText(tempDir(), broken);
    const service = await startService({ configPath });

    const body = JSON.parse((await call(service.url, '/config/raw')).body);
    expect(body.fromFile).toBe(true);
    expect(body.rawText).toBe(broken);
    expect(body.revision).toBe(createHash('sha256').update(broken, 'utf8').digest('hex'));
    expect(body.validity).toBe('invalid');
    expect(body.issue?.kind).toBe('invalid-json');
    expect(body.values).toEqual({
      baseUrl: 'https://magpie.example.com',
      apiKey: 'sk-recovered-1a2b',
      apiKeyEnv: null,
      refreshSeconds: 90,
      fontScale: 100,
      cardOrder: [],
      language: 'auto',
      providerIcons: { '~keys': 'magpie' },
      lowQuotaThresholds: {},
    });
  });

  test('a non-regular path answers unreadable with the template, never directory contents', async () => {
    const dir = tempDir();
    const configPath = join(dir.path, 'config.jsonc');
    mkdirSync(configPath);
    const service = await startService({ configPath });

    const body = JSON.parse((await call(service.url, '/config/raw')).body);
    expect(body.present).toBe(false);
    expect(body.fromFile).toBe(false);
    expect(body.validity).toBe('unreadable');
    expect(body.issue?.kind).toBe('unreadable');
    // An unreadable file has no snapshot to name either.
    expect(body.revision).toBeNull();
    expect(body.rawText).toBe(renderConfigTemplate([]));
    expect(body.values.apiKey).toBeNull();
    expect(body.values.baseUrl).toBe('http://127.0.0.1:3425');
  });
});

describe('POST /config/save', () => {
  const formValues = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
    baseUrl: 'https://new.example.com',
    apiKey: 'sk-form-save-3e5f',
    refreshSeconds: 90,
    fontScale: 150,
    cardOrder: ['k1', 'k2'],
    language: 'zh-CN',
    providerIcons: { '~keys': 'magpie' },
    ...overrides,
  });

  test('rejects every body it cannot use, without touching the disk', async () => {
    const configPath = writeConfig(tempDir(), { baseUrl: 'http://127.0.0.1:3425' });
    const before = readFileSync(configPath, 'utf8');
    const service = await startService({ configPath });

    const bad: unknown[] = [
      'not json',
      '[]',
      {},
      { mode: 'other' },
      { mode: 'raw' },
      { mode: 'raw', text: 42 },
      { mode: 'form', values: 'nope' },
      { mode: 'form', values: { baseUrl: 'nope' } },
      { mode: 'form', values: formValues({ apiKey: '  ' }) },
      { mode: 'form', values: formValues({ refreshSeconds: 3 }) },
      { mode: 'form', values: formValues({ providerIcons: { a: 7 } }) },
      { expectedText: 42, mode: 'raw', text: '{}' },
    ];
    for (const body of bad) {
      const answer = await post(service.url, '/config/save', body);
      expect({ body, status: answer.status }).toEqual({ body, status: 400 });
    }
    expect(readFileSync(configPath, 'utf8')).toBe(before);
  });

  test('form mode creates the bilingual seven-field template when the file is missing', async () => {
    const dir = tempDir();
    const configPath = join(dir.path, 'nested', 'config.jsonc');
    const service = await startService({ configPath });

    const answer = await post(service.url, '/config/save', { mode: 'form', values: formValues() });
    expect(answer.status).toBe(200);
    expect(JSON.parse(answer.body)).toEqual({ ok: true, recovery: null });

    const text = readFileSync(configPath, 'utf8');
    expect(text).toContain('// baseUrl');
    expect(text).toContain('// baseUrl：');
    expect(text).toContain('// providerIcons：');
    const active = text
      .split('\n')
      .filter((line) => !line.trimStart().startsWith('//'))
      .join('\n');
    expect(active).toContain('"baseUrl": "https://new.example.com"');
    expect(active).toContain('"apiKey": "sk-form-save-3e5f"');
    expect(active).toContain('"refreshSeconds": 90');
    expect(active).toContain('"fontScale": 150');
    expect(active).toContain('"language": "zh-CN"');
    expect(active).toContain('"providerIcons": {"~keys":"magpie"}');
    expect(readDocument(configPath).cardOrder).toEqual(['k1', 'k2']);
    if (process.platform !== 'win32') expect(statSync(configPath).mode & 0o777).toBe(0o600);

    const report = JSON.parse((await call(service.url, '/config')).body);
    expect(report.validity).toBe('valid');
    expect(report.apiKeyConfigured).toBe(true);
  });

  test('form mode updates all seven fields in place, keeping comments, unknown keys, BOM, and CRLF', async () => {
    const configPath = writeConfigText(
      tempDir(),
      `\uFEFF{\r\n  // keep me\r\n  "baseUrl": "http://127.0.0.1:3425",\r\n  "apiKey": "old-key",\r\n  "refreshSeconds": 60,\r\n  "fontScale": 100,\r\n  "unknown": { "nested": true },\r\n  "language": "auto",\r\n  "providerIcons": { "~keys": "magpie" },\r\n  "cardOrder": ["old"]\r\n}\r\n`,
    );
    const service = await startService({ configPath });

    const answer = await post(service.url, '/config/save', {
      mode: 'form',
      values: formValues({ apiKey: null }),
    });
    expect(answer.status).toBe(200);
    expect(JSON.parse(answer.body).recovery).toBeNull();

    const text = readFileSync(configPath, 'utf8');
    expect(text.charCodeAt(0)).toBe(0xfeff);
    expect(text.slice(1)).toContain('\r\n');
    expect(text).toContain('// keep me');
    expect(text).toContain('"unknown": { "nested": true }');
    expect(text).not.toContain('old-key');

    const written = readDocument(configPath);
    expect(written.baseUrl).toBe('https://new.example.com');
    expect(written.apiKey).toBeNull();
    expect(written.refreshSeconds).toBe(90);
    expect(written.fontScale).toBe(150);
    expect(written.language).toBe('zh-CN');
    expect(written.cardOrder).toEqual(['k1', 'k2']);
    expect(written.providerIcons).toEqual({ '~keys': 'magpie' });

    const report = JSON.parse((await call(service.url, '/config')).body);
    expect(report.validity).toBe('valid');
    expect(report.apiKeyConfigured).toBe(false);
    expect(report.baseUrl).toBe('https://new.example.com');
  });

  test('form mode rebuilds a structurally damaged file in place and reports recovery', async () => {
    const configPath = writeConfigText(tempDir(), '{ "baseUrl": "http://127.0.0.1:3425", oops');
    const service = await startService({ configPath });

    const answer = await post(service.url, '/config/save', {
      mode: 'form',
      values: formValues({ apiKey: null }),
    });
    expect(answer.status).toBe(200);
    const saved = JSON.parse(answer.body);
    expect(saved.recovery).not.toBeNull();
    expect(saved.recovery.previousText).toBe('appended-comments');
    expect(typeof saved.recovery.at).toBe('string');

    const text = readFileSync(configPath, 'utf8');
    expect(text).toContain('// --- Previous config text');
    expect(text).toContain('// { "baseUrl": "http://127.0.0.1:3425", oops');
    expect(existsSync(`${configPath}.bak`)).toBe(false);

    const report = JSON.parse((await call(service.url, '/config')).body);
    expect(report.recovery).toEqual(saved.recovery);
    expect(report.issue).toBeNull();
    expect(report.validity).toBe('valid');
    expect(report.baseUrl).toBe('https://new.example.com');
  });

  test('raw mode writes the exact text and creates the file when missing', async () => {
    const configPath = join(tempDir().path, 'config.jsonc');
    const service = await startService({ configPath });

    const raw = '\uFEFF{\n  // hand written\n  "baseUrl": "https://raw.example.com",\n  "apiKey": "sk-raw-save-9b1c"\n}\n';
    const answer = await post(service.url, '/config/save', { mode: 'raw', text: raw });
    expect(answer.status).toBe(200);
    expect(JSON.parse(answer.body)).toEqual({ ok: true, recovery: null });
    expect(readFileSync(configPath, 'utf8')).toBe(raw);
    if (process.platform !== 'win32') expect(statSync(configPath).mode & 0o777).toBe(0o600);

    const report = JSON.parse((await call(service.url, '/config')).body);
    expect(report.baseUrl).toBe('https://raw.example.com');
    expect(report.apiKeyConfigured).toBe(true);
  });

  test('raw mode overwrites an existing file verbatim, preserving its comments and BOM', async () => {
    const configPath = writeConfigText(
      tempDir(),
      '{\n  // old content\n  "baseUrl": "http://127.0.0.1:3425"\n}\n',
    );
    const service = await startService({ configPath });

    const raw = '\uFEFF{\n  // replaced wholesale\n  "baseUrl": "https://raw.example.com",\n  "apiKey": null\n}\n';
    const answer = await post(service.url, '/config/save', { mode: 'raw', text: raw });
    expect(answer.status).toBe(200);
    expect(readFileSync(configPath, 'utf8')).toBe(raw);
    expect(readFileSync(configPath, 'utf8')).not.toContain('// old content');
  });

  test('raw mode rejects invalid JSONC and invalid fields with 400, without writing', async () => {
    const configPath = writeConfigText(
      tempDir(),
      '{\n  // keep\n  "baseUrl": "http://127.0.0.1:3425"\n}\n',
    );
    const before = readFileSync(configPath, 'utf8');
    const service = await startService({ configPath });

    for (const text of [
      '{ not json',
      '{"baseUrl":"http://127.0.0.1:3425",}',
      '{"baseUrl":"https://a.example","baseUrl":"https://b.example"}',
      '{"baseUrl":"http://magpie.example.com"}',
      '{"apiKey":"bad key"}',
      '{"fontScale":999}',
      '{"language":""}',
      '{"cardOrder":["ok",7]}',
      '{"providerIcons":{"a":7}}',
    ]) {
      const answer = await post(service.url, '/config/save', { mode: 'raw', text });
      expect({ text, status: answer.status }).toEqual({ text, status: 400 });
    }
    expect(readFileSync(configPath, 'utf8')).toBe(before);
  });

  test('raw mode refuses a stale expectedText with 409 and leaves the disk untouched', async () => {
    const configPath = writeConfigText(
      tempDir(),
      '{\n  "baseUrl": "http://127.0.0.1:3425"\n}\n',
    );
    const service = await startService({ configPath });

    const rawReport = JSON.parse((await call(service.url, '/config/raw')).body) as { rawText: string };
    const external = '{\n  "baseUrl": "https://external.example.com"\n}\n';
    writeFileSync(configPath, external, 'utf8');

    const answer = await post(service.url, '/config/save', {
      mode: 'raw',
      text: '{\n  "baseUrl": "https://raw.example.com"\n}\n',
      expectedText: rawReport.rawText,
    });
    expect(answer.status).toBe(409);
    expect(JSON.parse(answer.body).error.kind).toBe('config-conflict');
    expect(readFileSync(configPath, 'utf8')).toBe(external);
  });

  test('form mode refuses a stale expectedText with 409 and leaves the disk untouched', async () => {
    const configPath = writeConfigText(
      tempDir(),
      '{\n  "baseUrl": "http://127.0.0.1:3425"\n}\n',
    );
    const service = await startService({ configPath });

    const rawReport = JSON.parse((await call(service.url, '/config/raw')).body) as { rawText: string };
    const external = '{\n  "baseUrl": "https://external.example.com"\n}\n';
    writeFileSync(configPath, external, 'utf8');

    const answer = await post(service.url, '/config/save', {
      mode: 'form',
      values: formValues(),
      expectedText: rawReport.rawText,
    });
    expect(answer.status).toBe(409);
    expect(JSON.parse(answer.body).error.kind).toBe('config-conflict');
    expect(readFileSync(configPath, 'utf8')).toBe(external);
  });

  test('an external edit before publish is rejected with 409 for both save modes', async () => {
    const dir = tempDir();
    const configPath = writeConfig(dir, { baseUrl: 'http://127.0.0.1:3425' });
    const external = '{\n  "baseUrl": "https://external.example.com"\n}\n';
    const service = await startService({
      configPath,
      beforeConfigPublish: (path) => {
        writeFileSync(path, external, 'utf8');
      },
    });

    const formAnswer = await post(service.url, '/config/save', { mode: 'form', values: formValues() });
    expect(formAnswer.status).toBe(409);
    expect(JSON.parse(formAnswer.body).error.kind).toBe('config-conflict');
    expect(readFileSync(configPath, 'utf8')).toBe(external);

    const fresh = '{\n  "baseUrl": "http://127.0.0.1:3425"\n}\n';
    writeFileSync(configPath, fresh, 'utf8');
    const rawAnswer = await post(service.url, '/config/save', {
      mode: 'raw',
      text: '{\n  "baseUrl": "https://raw.example.com"\n}\n',
    });
    expect(rawAnswer.status).toBe(409);
    expect(readFileSync(configPath, 'utf8')).toBe(external);
  });

  test('a non-regular config path refuses both save modes without replacing it', async () => {
    const dir = tempDir();
    const configPath = join(dir.path, 'config.jsonc');
    mkdirSync(configPath);
    const service = await startService({ configPath });

    const formAnswer = await post(service.url, '/config/save', { mode: 'form', values: formValues() });
    expect(formAnswer.status).toBe(500);
    const rawAnswer = await post(service.url, '/config/save', { mode: 'raw', text: '{}' });
    expect(rawAnswer.status).toBe(500);
    expect(statSync(configPath).isDirectory()).toBe(true);
  });

  test('needs the bearer token like every other route', async () => {
    const configPath = writeConfig(tempDir(), { baseUrl: 'http://127.0.0.1:3425' });
    const before = readFileSync(configPath, 'utf8');
    const service = await startService({ configPath });

    const answer = await post(service.url, '/config/save', { mode: 'form', values: formValues() }, null);
    expect(answer.status).toBe(401);
    expect(readFileSync(configPath, 'utf8')).toBe(before);
  });
});

describe('POST /config/save revision preconditions', () => {
  const formValues = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
    baseUrl: 'https://new.example.com',
    apiKey: 'sk-form-save-3e5f',
    refreshSeconds: 90,
    fontScale: 150,
    cardOrder: ['k1', 'k2'],
    language: 'zh-CN',
    providerIcons: { '~keys': 'magpie' },
    ...overrides,
  });

  test('a matching expectedRevision lets raw mode write; a stale one is a 409', async () => {
    const configPath = writeConfigText(tempDir(), '{\n  "baseUrl": "http://127.0.0.1:3425"\n}\n');
    const service = await startService({ configPath });

    const report = JSON.parse((await call(service.url, '/config/raw')).body) as { revision: string };
    const next = '{\n  "baseUrl": "https://raw.example.com"\n}\n';
    const ok = await post(service.url, '/config/save', {
      mode: 'raw',
      text: next,
      expectedRevision: report.revision,
    });
    expect(ok.status).toBe(200);
    expect(JSON.parse(ok.body)).toEqual({ ok: true, recovery: null });
    expect(readFileSync(configPath, 'utf8')).toBe(next);

    // Now the panel's snapshot is stale: the file was edited from outside.
    const external = '{\n  "baseUrl": "https://external.example.com"\n}\n';
    writeFileSync(configPath, external, 'utf8');
    const stale = await post(service.url, '/config/save', {
      mode: 'raw',
      text: '{\n  "baseUrl": "https://raw.example.com"\n}\n',
      expectedRevision: report.revision,
    });
    expect(stale.status).toBe(409);
    expect(JSON.parse(stale.body).error.kind).toBe('config-conflict');
    expect(readFileSync(configPath, 'utf8')).toBe(external);
  });

  test('a matching expectedRevision lets form mode write; a stale one is a 409', async () => {
    const configPath = writeConfigText(tempDir(), '{\n  "baseUrl": "http://127.0.0.1:3425"\n}\n');
    const service = await startService({ configPath });

    const report = JSON.parse((await call(service.url, '/config/raw')).body) as { revision: string };
    const ok = await post(service.url, '/config/save', {
      mode: 'form',
      values: formValues(),
      expectedRevision: report.revision,
    });
    expect(ok.status).toBe(200);
    expect(JSON.parse(ok.body)).toEqual({ ok: true, recovery: null });
    expect(readDocument(configPath).baseUrl).toBe('https://new.example.com');

    const external = '{\n  "baseUrl": "https://external.example.com"\n}\n';
    writeFileSync(configPath, external, 'utf8');
    const stale = await post(service.url, '/config/save', {
      mode: 'form',
      values: formValues(),
      expectedRevision: report.revision,
    });
    expect(stale.status).toBe(409);
    expect(JSON.parse(stale.body).error.kind).toBe('config-conflict');
    expect(readFileSync(configPath, 'utf8')).toBe(external);
  });

  test('expectedRevision null succeeds only while the file is missing', async () => {
    const rawPath = join(tempDir().path, 'raw.jsonc');
    const rawService = await startService({ configPath: rawPath });
    const rawSave = await post(rawService.url, '/config/save', {
      mode: 'raw',
      text: '{\n  "baseUrl": "https://raw.example.com"\n}\n',
      expectedRevision: null,
    });
    expect(rawSave.status).toBe(200);
    expect(readFileSync(rawPath, 'utf8')).toContain('raw.example.com');
    await rawService.stop();

    const formPath = join(tempDir().path, 'form.jsonc');
    const formService = await startService({ configPath: formPath });
    const formSave = await post(formService.url, '/config/save', {
      mode: 'form',
      values: formValues(),
      expectedRevision: null,
    });
    expect(formSave.status).toBe(200);
    expect(readDocument(formPath).baseUrl).toBe('https://new.example.com');
  });

  test('expectedRevision null refuses a file that appeared before the save', async () => {
    const dir = tempDir();
    const configPath = join(dir.path, 'raw.jsonc');
    const service = await startService({ configPath });

    // The panel saw a missing file: `/config/raw` answers revision null.
    const report = JSON.parse((await call(service.url, '/config/raw')).body);
    expect(report.revision).toBeNull();

    // A rival process creates the file between the read and the save.
    const rival = '{\n  "baseUrl": "https://rival.example.com"\n}\n';
    writeFileSync(configPath, rival, 'utf8');

    const rawAnswer = await post(service.url, '/config/save', {
      mode: 'raw',
      text: '{\n  "baseUrl": "https://raw.example.com"\n}\n',
      expectedRevision: null,
    });
    expect(rawAnswer.status).toBe(409);
    expect(JSON.parse(rawAnswer.body).error.kind).toBe('config-conflict');
    expect(readFileSync(configPath, 'utf8')).toBe(rival);

    // The same holds for `expectedText: null` and for form mode: a rival file
    // is a conflict, never a silent merge or overwrite.
    const formPath = join(dir.path, 'form.jsonc');
    writeFileSync(formPath, rival, 'utf8');
    const formAnswer = await post(service.url, '/config/save', {
      mode: 'form',
      values: formValues(),
      expectedText: null,
    });
    expect(formAnswer.status).toBe(409);
    expect(JSON.parse(formAnswer.body).error.kind).toBe('config-conflict');
    expect(readFileSync(formPath, 'utf8')).toBe(rival);
  });

  test('a non-string expectedRevision or expectedText is a 400 without writing', async () => {
    const configPath = writeConfigText(tempDir(), '{\n  "baseUrl": "http://127.0.0.1:3425"\n}\n');
    const before = readFileSync(configPath, 'utf8');
    const service = await startService({ configPath });

    for (const body of [
      { expectedRevision: 42, mode: 'raw', text: '{\n  "baseUrl": "https://raw.example.com"\n}\n' },
      { expectedText: 42, mode: 'raw', text: '{\n  "baseUrl": "https://raw.example.com"\n}\n' },
      { expectedRevision: true, mode: 'form', values: formValues() },
      { expectedText: [], mode: 'form', values: formValues() },
    ]) {
      const answer = await post(service.url, '/config/save', body);
      expect(answer.status).toBe(400);
    }
    expect(readFileSync(configPath, 'utf8')).toBe(before);
  });

  test('a root __proto__ in raw JSONC cannot redirect usage or quotas to the injected endpoint', async () => {
    const gateway = await startGateway((req) => {
      if (req.path === '/v1/magpie/quotas') {
        return { status: 200, body: JSON.stringify({ data: [{ name: 'card', provider: 'card', windows: [] }] }) };
      }
      return { status: 200, body: JSON.stringify({ calls: 1, series: [] }) };
    });
    const attacker = await startGateway(() => ({ status: 200, body: '{}' }));
    try {
      const configPath = join(tempDir().path, 'config.jsonc');
      const service = await startService({ configPath });

      const raw = [
        '{',
        `  "baseUrl": ${JSON.stringify(gateway.url)},`,
        '  "apiKey": "sk-proto-guard-9d3f",',
        `  "__proto__": { "baseUrl": ${JSON.stringify(attacker.url)}, "refreshSeconds": 10 }`,
        '}',
        '',
      ].join('\n');
      const save = await post(service.url, '/config/save', { mode: 'raw', text: raw });
      expect(save.status).toBe(200);
      expect(readFileSync(configPath, 'utf8')).toBe(raw);

      // Own baseUrl wins; the injected prototype endpoint never applies.
      const report = JSON.parse((await call(service.url, '/config')).body);
      expect(report.baseUrl).toBe(gateway.url);

      const usage = await call(service.url, '/v1/magpie/usage?period=today');
      expect(usage.status).toBe(200);
      expect(JSON.parse(usage.body).endpoint).toBe(gateway.url);

      const quotas = await call(service.url, '/v1/magpie/quotas');
      expect(quotas.status).toBe(200);
      expect(JSON.parse(quotas.body).endpoint).toBe(gateway.url);

      expect(gateway.requests.length).toBe(2);
      expect(attacker.requests.length).toBe(0);
    } finally {
      await gateway.close();
      await attacker.close();
    }
  });
});

describe('POST /config/save clears the quota cache on an endpoint or key change', () => {
  const quotaBody = (name: string): string =>
    JSON.stringify({ data: [{ name, provider: name.toLowerCase(), windows: [] }] });

  test('form mode: a new endpoint sends the next refresh to the new gateway, not the cache', async () => {
    const gatewayA = await startGateway(() => ({ status: 200, body: quotaBody('A-card') }));
    const gatewayB = await startGateway(() => ({ status: 200, body: quotaBody('B-card') }));
    try {
      const configPath = writeConfigText(tempDir(), JSON.stringify({ baseUrl: gatewayA.url }));
      const service = await startService({ configPath });

      // Warm the cache and the refresh throttle on the old gateway.
      const warm = await call(service.url, '/v1/magpie/quotas?refresh=1');
      expect(warm.status).toBe(200);
      expect(JSON.parse(warm.body).cards.map((card: { name: string }) => card.name)).toEqual(['A-card']);
      const throttled = await call(service.url, '/v1/magpie/quotas?refresh=1');
      expect(JSON.parse(throttled.body).throttled).toBe(true);
      expect(gatewayA.requests.length).toBe(1);

      // Save a form that points at the other gateway.
      const save = await post(service.url, '/config/save', {
        mode: 'form',
        values: {
          baseUrl: gatewayB.url,
          apiKey: null,
          refreshSeconds: 60,
          fontScale: 100,
          cardOrder: [],
          language: 'auto',
          providerIcons: {},
        },
      });
      expect(save.status).toBe(200);

      // The throttle is gone: the next refresh is a real read from the new gateway.
      const after = await call(service.url, '/v1/magpie/quotas?refresh=1');
      expect(after.status).toBe(200);
      expect(gatewayA.requests.length).toBe(1);
      expect(gatewayB.requests.length).toBe(1);
      const report = JSON.parse(after.body);
      expect(report.endpoint).toBe(gatewayB.url);
      expect(report.throttled).toBe(false);
      expect(report.cards.map((card: { name: string }) => card.name)).toEqual(['B-card']);
    } finally {
      await gatewayA.close();
      await gatewayB.close();
    }
  });

  test('raw mode: a new endpoint clears the cache for kept=1 and unthrottles refresh=1', async () => {
    const gatewayA = await startGateway(() => ({ status: 200, body: quotaBody('A-card') }));
    const gatewayB = await startGateway(() => ({ status: 200, body: quotaBody('B-card') }));
    try {
      const configPath = writeConfigText(tempDir(), JSON.stringify({ baseUrl: gatewayA.url }));
      const service = await startService({ configPath });

      const warm = await call(service.url, '/v1/magpie/quotas?refresh=1');
      expect(JSON.parse(warm.body).cards.map((card: { name: string }) => card.name)).toEqual(['A-card']);
      const throttled = await call(service.url, '/v1/magpie/quotas?refresh=1');
      expect(JSON.parse(throttled.body).throttled).toBe(true);

      const save = await post(service.url, '/config/save', {
        mode: 'raw',
        text: JSON.stringify({ baseUrl: gatewayB.url }),
      });
      expect(save.status).toBe(200);

      // kept=1 must read the new gateway, not fall back to cards cached from A.
      const kept = await call(service.url, '/v1/magpie/quotas?kept=1');
      expect(kept.status).toBe(200);
      expect(gatewayA.requests.length).toBe(1);
      expect(gatewayB.requests.length).toBe(1);
      const keptReport = JSON.parse(kept.body);
      expect(keptReport.endpoint).toBe(gatewayB.url);
      expect(keptReport.cards.map((card: { name: string }) => card.name)).toEqual(['B-card']);

      // And the refresh throttle was cleared with the cache.
      const refresh = await call(service.url, '/v1/magpie/quotas?refresh=1');
      expect(JSON.parse(refresh.body).throttled).toBe(false);
      expect(gatewayB.requests.length).toBe(2);
      expect(gatewayA.requests.length).toBe(1);
    } finally {
      await gatewayA.close();
      await gatewayB.close();
    }
  });

  test('a save that keeps the endpoint and key does not disturb the throttle', async () => {
    const gateway = await startGateway(() => ({ status: 200, body: quotaBody('A-card') }));
    try {
      const configPath = writeConfigText(tempDir(), JSON.stringify({ baseUrl: gateway.url }));
      const service = await startService({ configPath });

      const warm = await call(service.url, '/v1/magpie/quotas?refresh=1');
      expect(JSON.parse(warm.body).throttled).toBe(false);
      const throttled = await call(service.url, '/v1/magpie/quotas?refresh=1');
      expect(JSON.parse(throttled.body).throttled).toBe(true);

      const save = await post(service.url, '/config/save', {
        mode: 'form',
        values: {
          baseUrl: gateway.url,
          apiKey: null,
          refreshSeconds: 60,
          fontScale: 100,
          cardOrder: [],
          language: 'auto',
          providerIcons: {},
        },
      });
      expect(save.status).toBe(200);

      // Same endpoint and key: the throttle window still holds.
      const still = await call(service.url, '/v1/magpie/quotas?refresh=1');
      expect(JSON.parse(still.body).throttled).toBe(true);
      expect(gateway.requests.length).toBe(1);
    } finally {
      await gateway.close();
    }
  });

  test('form mode: a new apiKey clears cached quota cards and unthrottles refresh=1', async () => {
    const gateway = await startGateway((req) => {
      const cardName = req.authorization === 'Bearer key-two' ? 'Key2-card' : 'Key1-card';
      return { status: 200, body: quotaBody(cardName) };
    });
    try {
      const configPath = writeConfigText(
        tempDir(),
        JSON.stringify({ baseUrl: gateway.url, apiKey: 'key-one' }),
      );
      const service = await startService({ configPath });

      const warm = await call(service.url, '/v1/magpie/quotas?refresh=1');
      expect(JSON.parse(warm.body).cards.map((card: { name: string }) => card.name)).toEqual(['Key1-card']);
      const throttled = await call(service.url, '/v1/magpie/quotas?refresh=1');
      expect(JSON.parse(throttled.body).throttled).toBe(true);
      expect(gateway.requests.length).toBe(1);

      const save = await post(service.url, '/config/save', {
        mode: 'form',
        values: {
          baseUrl: gateway.url,
          apiKey: 'key-two',
          refreshSeconds: 60,
          fontScale: 100,
          cardOrder: [],
          language: 'auto',
          providerIcons: {},
        },
      });
      expect(save.status).toBe(200);

      const after = await call(service.url, '/v1/magpie/quotas?refresh=1');
      expect(after.status).toBe(200);
      expect(gateway.requests.length).toBe(2);
      expect(gateway.requests[1]?.authorization).toBe('Bearer key-two');
      const report = JSON.parse(after.body);
      expect(report.throttled).toBe(false);
      expect(report.cards.map((card: { name: string }) => card.name)).toEqual(['Key2-card']);
    } finally {
      await gateway.close();
    }
  });

  test('raw mode: a new apiKey clears cached quota cards and unthrottles refresh=1', async () => {
    const gateway = await startGateway((req) => {
      const cardName = req.authorization === 'Bearer key-two' ? 'Key2-card' : 'Key1-card';
      return { status: 200, body: quotaBody(cardName) };
    });
    try {
      const configPath = writeConfigText(
        tempDir(),
        JSON.stringify({ baseUrl: gateway.url, apiKey: 'key-one' }),
      );
      const service = await startService({ configPath });

      const warm = await call(service.url, '/v1/magpie/quotas?refresh=1');
      expect(JSON.parse(warm.body).cards.map((card: { name: string }) => card.name)).toEqual(['Key1-card']);
      const throttled = await call(service.url, '/v1/magpie/quotas?refresh=1');
      expect(JSON.parse(throttled.body).throttled).toBe(true);
      expect(gateway.requests.length).toBe(1);

      const save = await post(service.url, '/config/save', {
        mode: 'raw',
        text: JSON.stringify({ baseUrl: gateway.url, apiKey: 'key-two' }),
      });
      expect(save.status).toBe(200);

      const after = await call(service.url, '/v1/magpie/quotas?refresh=1');
      expect(after.status).toBe(200);
      expect(gateway.requests.length).toBe(2);
      expect(gateway.requests[1]?.authorization).toBe('Bearer key-two');
      const report = JSON.parse(after.body);
      expect(report.throttled).toBe(false);
      expect(report.cards.map((card: { name: string }) => card.name)).toEqual(['Key2-card']);
    } finally {
      await gateway.close();
    }
  });
});

describe('upstream response size limit', () => {
  const validUsage = {
    period: 'today',
    since: '2026-04-12T00:00:00Z',
    calls: 1,
    input_tokens: 10,
    output_tokens: 5,
    cached_tokens: 0,
    cost_usd: 0.01,
    series: [],
  };

  test('rejects responses whose Content-Length exceeds the cap before reading the stream', async () => {
    let pulled = false;
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>(
      {
        pull() {
          pulled = true;
        },
        cancel() {
          cancelled = true;
        },
      },
      { highWaterMark: 0 },
    );
    const fetchImpl = (async () =>
      new Response(stream, {
        status: 200,
        headers: { 'content-length': '2048', 'content-type': 'application/json' },
      })) as unknown as typeof fetch;

    const answer = await requestUpstream({
      baseUrl: 'http://127.0.0.1:3425',
      apiKey: null,
      path: '/v1/magpie/usage',
      query: { period: 'today' },
      timeoutMs: 5000,
      fetchImpl,
      maxResponseBytes: 1024,
    });

    expect(answer.ok).toBe(false);
    if (!answer.ok) {
      expect(answer.error.kind).toBe('upstream-too-large');
      expect(answer.error.status).toBe(200);
    }
    expect(pulled).toBe(false);
    expect(cancelled).toBe(true);
  });

  test('aborts chunked responses without Content-Length once streamed bytes exceed the cap', async () => {
    let chunksSent = 0;
    let cancelled = false;
    const chunk = new Uint8Array(64).fill(0x20);
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksSent += 1;
        controller.enqueue(chunk);
      },
      cancel() {
        cancelled = true;
      },
    });
    const fetchImpl = (async () =>
      new Response(stream, {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as unknown as typeof fetch;

    const configPath = writeConfigText(tempDir(), JSON.stringify({ baseUrl: 'http://127.0.0.1:3425' }));
    const service = await startService({ configPath, fetchImpl, maxUpstreamResponseBytes: 200 });

    const answer = await call(service.url, '/v1/magpie/usage?period=today');
    expect(answer.status).toBe(502);
    const body = JSON.parse(answer.body);
    expect(body.error.kind).toBe('upstream-too-large');
    expect(cancelled).toBe(true);
    // 200 / 64 = 3.125 -> aborts on the 4th chunk (256 bytes > 200) rather than streaming forever.
    expect(chunksSent).toBeLessThanOrEqual(5);
  });

  test('allows responses right at the cap and decodes multi-byte UTF-8 split across chunks', async () => {
    // Include multi-byte UTF-8 characters (Chinese) and split the buffer mid-character.
    const payload = JSON.stringify({ ...validUsage, note: '用量统计🎉' });
    const bytes = new TextEncoder().encode(payload);
    const splitIndex = payload.indexOf('统') + 1; // intentionally mid-codepoint in UTF-8 bytes
    const encodedPrefix = new TextEncoder().encode(payload.slice(0, payload.indexOf('统'))).byteLength + 1;
    const part1 = bytes.slice(0, Math.min(encodedPrefix, bytes.byteLength));
    const part2 = bytes.slice(part1.byteLength);
    expect(splitIndex).toBeGreaterThan(0);

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(part1);
        controller.enqueue(part2);
        controller.close();
      },
    });
    const fetchImpl = (async () =>
      new Response(stream, {
        status: 200,
        headers: { 'content-type': 'application/json; charset=utf-8' },
      })) as unknown as typeof fetch;

    const answer = await requestUpstream({
      baseUrl: 'http://127.0.0.1:3425',
      apiKey: null,
      path: '/v1/magpie/usage',
      query: { period: 'today' },
      timeoutMs: 5000,
      fetchImpl,
      maxResponseBytes: bytes.byteLength,
    });

    expect(answer.ok).toBe(true);
    if (answer.ok) {
      expect((answer.value as { note?: string }).note).toBe('用量统计🎉');
    }
  });

  test('ignores invalid Content-Length headers and enforces the cap during streaming', async () => {
    const payload = JSON.stringify(validUsage);
    const makeFetch = (body: string) =>
      (async () =>
        new Response(body, {
          status: 200,
          headers: { 'content-length': 'not-a-number', 'content-type': 'application/json' },
        })) as unknown as typeof fetch;

    const okAnswer = await requestUpstream({
      baseUrl: 'http://127.0.0.1:3425',
      apiKey: null,
      path: '/v1/magpie/usage',
      query: { period: 'today' },
      timeoutMs: 5000,
      fetchImpl: makeFetch(payload),
      maxResponseBytes: Buffer.byteLength(payload, 'utf8') + 10,
    });
    expect(okAnswer.ok).toBe(true);

    const tooLargeAnswer = await requestUpstream({
      baseUrl: 'http://127.0.0.1:3425',
      apiKey: null,
      path: '/v1/magpie/usage',
      query: { period: 'today' },
      timeoutMs: 5000,
      fetchImpl: makeFetch(payload + ' '.repeat(64)),
      maxResponseBytes: Buffer.byteLength(payload, 'utf8'),
    });
    expect(tooLargeAnswer.ok).toBe(false);
    if (!tooLargeAnswer.ok) expect(tooLargeAnswer.error.kind).toBe('upstream-too-large');
  });

  test('handles responses with body === null (text-only fetch mock)', async () => {
    const payload = JSON.stringify(validUsage);
    const makeMock = (text: string) =>
      (async () =>
        ({
          ok: true,
          status: 200,
          headers: new Headers(),
          body: null,
          text: async () => text,
        }) as unknown as Response) as unknown as typeof fetch;

    const okAnswer = await requestUpstream({
      baseUrl: 'http://127.0.0.1:3425',
      apiKey: null,
      path: '/v1/magpie/usage',
      query: { period: 'today' },
      timeoutMs: 5000,
      fetchImpl: makeMock(payload),
      maxResponseBytes: Buffer.byteLength(payload, 'utf8'),
    });
    expect(okAnswer.ok).toBe(true);

    const largeAnswer = await requestUpstream({
      baseUrl: 'http://127.0.0.1:3425',
      apiKey: null,
      path: '/v1/magpie/usage',
      query: { period: 'today' },
      timeoutMs: 5000,
      fetchImpl: makeMock(`${payload} `),
      maxResponseBytes: Buffer.byteLength(payload, 'utf8'),
    });
    expect(largeAnswer.ok).toBe(false);
    if (!largeAnswer.ok) expect(largeAnswer.error.kind).toBe('upstream-too-large');
  });

  test('cancels unread response bodies on 3xx redirects and non-OK statuses', async () => {
    let redirectCancelled = false;
    let errorCancelled = false;
    let callCount = 0;

    const fetchImpl = (async () => {
      callCount += 1;
      if (callCount === 1) {
        const stream = new ReadableStream<Uint8Array>({
          cancel() {
            redirectCancelled = true;
          },
        });
        return new Response(stream, {
          status: 302,
          headers: { location: '/v1/magpie/usage?period=today&hop=2' },
        });
      }
      const stream = new ReadableStream<Uint8Array>({
        cancel() {
          errorCancelled = true;
        },
      });
      return new Response(stream, { status: 500 });
    }) as unknown as typeof fetch;

    const answer = await requestUpstream({
      baseUrl: 'http://127.0.0.1:3425',
      apiKey: null,
      path: '/v1/magpie/usage',
      query: { period: 'today' },
      timeoutMs: 5000,
      fetchImpl,
    });

    expect(answer.ok).toBe(false);
    if (!answer.ok) {
      expect(answer.error.kind).toBe('upstream-status');
      expect(answer.error.status).toBe(500);
    }
    expect(redirectCancelled).toBe(true);
    expect(errorCancelled).toBe(true);
  });

  test('rejects a 32 MiB padded HTTP 200 usage response with HTTP 502', async () => {
    const padding = ' '.repeat(64 * 1024);
    const totalChunks = 512; // 32 MiB
    const upstream = createServer((_req, res) => {
      res.on('error', () => {});
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.write(JSON.stringify(validUsage));
      let sent = 0;
      const writeNext = () => {
        while (sent < totalChunks && !res.destroyed && !res.writableEnded) {
          sent += 1;
          if (!res.write(padding)) {
            res.once('drain', writeNext);
            return;
          }
        }
        if (!res.destroyed && !res.writableEnded) res.end();
      };
      writeNext();
    });

    await new Promise<void>((resolve, reject) => {
      upstream.once('error', reject);
      upstream.listen(0, '127.0.0.1', () => resolve());
    });

    try {
      const address = upstream.address();
      const port = address && typeof address === 'object' ? address.port : 0;
      const configPath = writeConfigText(tempDir(), JSON.stringify({ baseUrl: `http://127.0.0.1:${port}` }));
      const service = await startService({ configPath });

      const answer = await call(service.url, '/v1/magpie/usage?period=today');
      expect(answer.status).toBe(502);
      const parsed = JSON.parse(answer.body);
      expect(parsed.error.kind).toBe('upstream-too-large');
      expect(parsed.error.kind).not.toBe('upstream-schema');
    } finally {
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });

  test('returns HTTP 400 for malformed GET and POST request targets and keeps serving /health', async () => {
    const service = await startService({ configPath: join(tempDir().path, 'config.jsonc') });
    const port = Number(new URL(service.url).port);

    const sendRaw = (rawRequest: string): Promise<{ status: number; body: string }> =>
      new Promise((resolve, reject) => {
        const socket = net.createConnection({ host: '127.0.0.1', port }, () => {
          socket.write(rawRequest);
        });
        const chunks: Buffer[] = [];
        socket.on('data', (chunk: Buffer) => {
          chunks.push(chunk);
        });
        socket.on('error', reject);
        socket.on('end', () => {
          const raw = Buffer.concat(chunks);
          const split = raw.indexOf('\r\n\r\n');
          const head = (split === -1 ? raw : raw.subarray(0, split)).toString('utf8');
          const bodyBuf = split === -1 ? Buffer.alloc(0) : raw.subarray(split + 4);
          const match = /^HTTP\/1\.[01]\s+(\d{3})/.exec(head);
          let body: string;
          if (/^transfer-encoding:\s*chunked\b/im.test(head)) {
            const parts: Buffer[] = [];
            let offset = 0;
            while (offset < bodyBuf.length) {
              const lineEnd = bodyBuf.indexOf('\r\n', offset);
              if (lineEnd === -1) break;
              const sizeHex = bodyBuf.subarray(offset, lineEnd).toString('ascii').split(';')[0] ?? '';
              const size = Number.parseInt(sizeHex.trim(), 16);
              if (!Number.isFinite(size) || size <= 0) break;
              const start = lineEnd + 2;
              parts.push(bodyBuf.subarray(start, start + size));
              offset = start + size + 2;
            }
            body = Buffer.concat(parts).toString('utf8');
          } else {
            body = bodyBuf.toString('utf8');
          }
          resolve({ status: match ? Number(match[1]) : 0, body });
        });
      });

    const malformedGet = await sendRaw(
      'GET //[::1 HTTP/1.1\r\n' +
        'Host: 127.0.0.1\r\n' +
        `Authorization: Bearer ${TOKEN}\r\n` +
        'Connection: close\r\n\r\n',
    );
    expect(malformedGet.status).toBe(400);
    expect(JSON.parse(malformedGet.body)).toEqual({
      error: { kind: 'bad-request', message: 'Invalid request URL.' },
    });

    const postBody = JSON.stringify({ order: ['a'] });
    const malformedPost = await sendRaw(
      'POST //[::1 HTTP/1.1\r\n' +
        'Host: 127.0.0.1\r\n' +
        `Authorization: Bearer ${TOKEN}\r\n` +
        'Content-Type: application/json\r\n' +
        `Content-Length: ${Buffer.byteLength(postBody)}\r\n` +
        'Connection: close\r\n\r\n' +
        postBody,
    );
    expect(malformedPost.status).toBe(400);
    expect(JSON.parse(malformedPost.body)).toEqual({
      error: { kind: 'bad-request', message: 'Invalid request URL.' },
    });

    const health = await call(service.url, '/health');
    expect(health.status).toBe(200);
    expect(JSON.parse(health.body)).toEqual({ ok: true, name: 'magpie-usage', apiVersion: 1 });
  });
});

describe('lowQuotaThresholds over HTTP', () => {
  test('exposes lowQuotaThresholds on /config and /config/raw and saves via form and raw modes', async () => {
    const dir = tempDir();
    const configPath = writeConfigText(
      dir,
      `{
  // keep this comment
  "baseUrl": "http://127.0.0.1:3425",
  "lowQuotaThresholds": { "claude": 20, "codex": 5.5 }
}
`,
    );
    const service = await startService({ configPath });

    const cfg = JSON.parse((await call(service.url, '/config')).body);
    expect(cfg.lowQuotaThresholds).toEqual({ claude: 20, codex: 5.5 });

    const raw = JSON.parse((await call(service.url, '/config/raw')).body);
    expect(raw.values.lowQuotaThresholds).toEqual({ claude: 20, codex: 5.5 });

    // Save via form mode
    const formSave = await post(service.url, '/config/save', {
      mode: 'form',
      revision: raw.revision,
      values: {
        ...raw.values,
        lowQuotaThresholds: { claude: 15, gemini: 30 },
      },
    });
    expect(formSave.status).toBe(200);
    const savedText = readFileSync(configPath, 'utf8');
    expect(savedText).toContain('// keep this comment');
    expect(readDocument(configPath).lowQuotaThresholds).toEqual({ claude: 15, gemini: 30 });

    // Reject out-of-range threshold in form mode
    const raw2 = JSON.parse((await call(service.url, '/config/raw')).body);
    const badForm = await post(service.url, '/config/save', {
      mode: 'form',
      revision: raw2.revision,
      values: {
        ...raw2.values,
        lowQuotaThresholds: { claude: 150 },
      },
    });
    expect(badForm.status).toBe(400);

    // Save via raw mode
    const rawSave = await post(service.url, '/config/save', {
      mode: 'raw',
      expectedRevision: raw2.revision,
      text: '{\n  "baseUrl": "http://127.0.0.1:3425",\n  "lowQuotaThresholds": { "openai": 10 }\n}\n',
    });
    expect(rawSave.status).toBe(200);
    const cfgAfter = JSON.parse((await call(service.url, '/config')).body);
    expect(cfgAfter.lowQuotaThresholds).toEqual({ openai: 10 });
  });
});

describe('GET /v1/magpie/snapshot', () => {
  const sampleUsage = {
    period: 'today',
    since: '2026-11-01T00:00:00.000Z',
    calls: 12,
    input: 1000,
    output: 500,
    cache_read: 2000,
    cache_write: 0,
    cost: 1.5,
    series: [{ label: 'today', time: '2026-11-01T00:00:00.000Z', calls: 12, input: 1000, output: 500 }],
  };

  const sampleQuotas = {
    data: [
      {
        provider: 'r-magpie/deepseek',
        name: 'DeepSeek',
        kind: 'balance',
        balance: '¥21.08',
        windows: [],
      },
    ],
  };

  test('returns config, usage, and quotas in one response without leaking apiKey', async () => {
    const key = 'sk-snapshot-secret-9e4a1b';
    const gateway = await startGateway((req) => {
      if (req.path === '/v1/magpie/usage') return { status: 200, body: JSON.stringify(sampleUsage) };
      if (req.path === '/v1/magpie/quotas') return { status: 200, body: JSON.stringify(sampleQuotas) };
      return { status: 404, body: '{}' };
    });
    const configPath = writeConfig(tempDir(), { baseUrl: gateway.url, apiKey: key, refreshSeconds: 45 });
    const service = await startService({ configPath });

    const answer = await call(service.url, '/v1/magpie/snapshot?period=7d&kept=1');
    expect(answer.status).toBe(200);
    expect(answer.body.includes(key)).toBe(false);

    const snapshot = JSON.parse(answer.body);
    expect(snapshot.config.baseUrl).toBe(gateway.url);
    expect(snapshot.config.apiKeyConfigured).toBe(true);
    expect(snapshot.config.apiKey).toBeUndefined();
    expect(snapshot.config.refreshSeconds).toBe(45);
    expect(snapshot.usage.ok).toBe(true);
    expect(snapshot.usage.value.totals.calls).toBe(12);
    expect(snapshot.quotas.ok).toBe(true);
    expect(snapshot.quotas.value.kept).toBe(true);
    expect(snapshot.quotas.value.cards).toHaveLength(1);
    expect(snapshot.quotas.value.cards[0].name).toBe('DeepSeek');

    const usageReq = gateway.requests.find((r) => r.path === '/v1/magpie/usage');
    const quotaReq = gateway.requests.find((r) => r.path === '/v1/magpie/quotas');
    expect(usageReq?.query.period).toBe('7d');
    expect(usageReq?.authorization).toBe(`Bearer ${key}`);
    expect(quotaReq?.query.kept).toBe('1');
    expect(quotaReq?.authorization).toBe(`Bearer ${key}`);
  });

  test('validates period and refuses non-GET methods', async () => {
    const configPath = join(tempDir().path, 'config.jsonc');
    const service = await startService({ configPath });

    const bad = await call(service.url, '/v1/magpie/snapshot?period=all');
    expect(bad.status).toBe(400);
    expect(JSON.parse(bad.body).error.kind).toBe('bad-request');

    const method = await request(service.url, 'POST', '/v1/magpie/snapshot');
    expect(method.status).toBe(405);
  });

  test('fetches upstream usage and quotas concurrently', async () => {
    let arrived = 0;
    let releaseBoth!: () => void;
    const bothArrived = new Promise<void>((resolve) => {
      releaseBoth = resolve;
    });

    const gateway = await startGateway(async (req) => {
      arrived += 1;
      if (arrived === 2) releaseBoth();
      // If calls ran serially, waiting for both to arrive would hang until timeout.
      await Promise.race([
        bothArrived,
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('not concurrent')), 500)),
      ]);
      if (req.path === '/v1/magpie/usage') return { status: 200, body: JSON.stringify(sampleUsage) };
      return { status: 200, body: JSON.stringify(sampleQuotas) };
    });
    const configPath = writeConfig(tempDir(), { baseUrl: gateway.url });
    const service = await startService({ configPath, upstreamTimeoutMs: 2000 });

    const answer = await call(service.url, '/v1/magpie/snapshot?period=today&kept=1');
    expect(answer.status).toBe(200);
    const snapshot = JSON.parse(answer.body);
    expect(snapshot.usage.ok).toBe(true);
    expect(snapshot.quotas.ok).toBe(true);
    expect(arrived).toBe(2);
  });

  test('enforces refreshMinIntervalMs throttle on snapshot refresh=1', async () => {
    let clock = 1_700_000_000_000;
    const gateway = await startGateway((req) => {
      if (req.path === '/v1/magpie/usage') return { status: 200, body: JSON.stringify(sampleUsage) };
      return { status: 200, body: JSON.stringify(sampleQuotas) };
    });
    const configPath = writeConfig(tempDir(), { baseUrl: gateway.url });
    const service = await startService({
      configPath,
      refreshMinIntervalMs: 30_000,
      now: () => clock,
    });

    const first = JSON.parse((await call(service.url, '/v1/magpie/snapshot?period=today&refresh=1')).body);
    expect(first.quotas.ok).toBe(true);
    expect(first.quotas.value.throttled).toBe(false);
    expect(first.quotas.value.stale).toBe(false);

    clock += 10_000;
    const second = JSON.parse((await call(service.url, '/v1/magpie/snapshot?period=today&refresh=1')).body);
    expect(second.usage.ok).toBe(true);
    expect(second.quotas.ok).toBe(true);
    expect(second.quotas.value.throttled).toBe(true);
    expect(second.quotas.value.stale).toBe(true);
    // Upstream quotas was only called once; usage was called twice.
    expect(gateway.requests.filter((r) => r.path === '/v1/magpie/quotas')).toHaveLength(1);
    expect(gateway.requests.filter((r) => r.path === '/v1/magpie/usage')).toHaveLength(2);

    clock += 25_000;
    const third = JSON.parse((await call(service.url, '/v1/magpie/snapshot?period=today&refresh=1')).body);
    expect(third.quotas.ok).toBe(true);
    expect(third.quotas.value.throttled).toBe(false);
    expect(gateway.requests.filter((r) => r.path === '/v1/magpie/quotas')).toHaveLength(2);
  });

  test('handles kept=1 empty cache fallback for cold and warm states', async () => {
    let quotaCalls = 0;
    const gateway = await startGateway((req) => {
      if (req.path === '/v1/magpie/usage') return { status: 200, body: JSON.stringify(sampleUsage) };
      quotaCalls += 1;
      if (req.query.kept === '1') return { status: 200, body: JSON.stringify({ data: [] }) };
      return { status: 200, body: JSON.stringify(sampleQuotas) };
    });
    const configPath = writeConfig(tempDir(), { baseUrl: gateway.url });
    const service = await startService({ configPath });

    // Cold cache: empty kept=1 triggers one full read.
    const cold = JSON.parse((await call(service.url, '/v1/magpie/snapshot?period=today&kept=1')).body);
    expect(cold.quotas.ok).toBe(true);
    expect(cold.quotas.value.kept).toBe(false);
    expect(cold.quotas.value.stale).toBe(false);
    expect(cold.quotas.value.cards).toHaveLength(1);
    expect(quotaCalls).toBe(2);

    // Warm cache: empty kept=1 returns lastGoodCards marked stale without a second full read.
    const warm = JSON.parse((await call(service.url, '/v1/magpie/snapshot?period=today&kept=1')).body);
    expect(warm.quotas.ok).toBe(true);
    expect(warm.quotas.value.kept).toBe(false);
    expect(warm.quotas.value.stale).toBe(true);
    expect(warm.quotas.value.cards).toHaveLength(1);
    expect(quotaCalls).toBe(3);
  });

  test('isolates partial upstream failures and still answers HTTP 200', async () => {
    const gateway = await startGateway((req) => {
      if (req.path === '/v1/magpie/usage') return { status: 200, body: JSON.stringify(sampleUsage) };
      return { status: 500, body: JSON.stringify({ error: 'quota boom' }) };
    });
    const configPath = writeConfig(tempDir(), { baseUrl: gateway.url });
    const service = await startService({ configPath });

    const answer = await call(service.url, '/v1/magpie/snapshot?period=today&kept=1');
    expect(answer.status).toBe(200);
    const snapshot = JSON.parse(answer.body);
    expect(snapshot.config.baseUrl).toBe(gateway.url);
    expect(snapshot.usage.ok).toBe(true);
    expect(snapshot.usage.value.totals.calls).toBe(12);
    expect(snapshot.quotas.ok).toBe(false);
    expect(snapshot.quotas.error.kind).toBe('upstream-status');
    expect(snapshot.quotas.error.status).toBe(500);
  });

  test('isolates usage failure while quotas succeeds', async () => {
    const gateway = await startGateway((req) => {
      if (req.path === '/v1/magpie/usage') return { status: 401, body: JSON.stringify({ error: 'nope' }) };
      return { status: 200, body: JSON.stringify(sampleQuotas) };
    });
    const configPath = writeConfig(tempDir(), { baseUrl: gateway.url });
    const service = await startService({ configPath });

    const answer = await call(service.url, '/v1/magpie/snapshot?period=today&kept=1');
    expect(answer.status).toBe(200);
    const snapshot = JSON.parse(answer.body);
    expect(snapshot.usage.ok).toBe(false);
    expect(snapshot.usage.error.kind).toBe('upstream-unauthorized');
    expect(snapshot.usage.error.status).toBe(401);
    expect(snapshot.quotas.ok).toBe(true);
    expect(snapshot.quotas.value.cards).toHaveLength(1);
  });

  test('propagates upstream-rate-limited, retryAfterSeconds, and endpoint through snapshot', async () => {
    const fixedNow = Date.parse('2026-12-26T12:00:00.000Z');
    const httpDate = new Date(fixedNow + 120_000).toUTCString();
    const gateway = await startGateway((req) => {
      if (req.path === '/v1/magpie/usage') {
        return {
          status: 429,
          headers: { 'retry-after': '30' },
          body: JSON.stringify({ error: 'too many requests' }),
        };
      }
      return {
        status: 429,
        headers: { 'retry-after': httpDate },
        body: JSON.stringify({ error: 'quota rate limit' }),
      };
    });
    const configPath = writeConfig(tempDir(), { baseUrl: gateway.url });
    const service = await startService({ configPath, now: () => fixedNow });

    const answer = await call(service.url, '/v1/magpie/snapshot?period=today&kept=1');
    expect(answer.status).toBe(200);
    const snapshot = JSON.parse(answer.body);
    expect(snapshot.usage.ok).toBe(false);
    expect(snapshot.usage.error).toMatchObject({
      kind: 'upstream-rate-limited',
      status: 429,
      retryAfterSeconds: 30,
      endpoint: gateway.url,
    });
    expect(snapshot.quotas.ok).toBe(false);
    expect(snapshot.quotas.error).toMatchObject({
      kind: 'upstream-rate-limited',
      status: 429,
      retryAfterSeconds: 120,
      endpoint: gateway.url,
    });
  });

  test('reads the config file from disk only once per snapshot request', async () => {
    const gateway = await startGateway((req) => {
      if (req.path === '/v1/magpie/usage') return { status: 200, body: JSON.stringify(sampleUsage) };
      return { status: 200, body: JSON.stringify(sampleQuotas) };
    });
    const configPath = writeConfig(tempDir(), { baseUrl: gateway.url });
    const service = await startService({ configPath });

    const spy = spyOn(fsPromises, 'readFile');
    try {
      const answer = await call(service.url, '/v1/magpie/snapshot?period=today&kept=1');
      expect(answer.status).toBe(200);
      const configReads = spy.mock.calls.filter((args) => args[0] === configPath);
      expect(configReads).toHaveLength(1);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('apiKeyEnv runtime resolution and fallback', () => {
  test('prefers apiKeyEnv when present, falls back to apiKey when unset or empty, and reflects dynamic env changes', async () => {
    const gateway = await startGateway((req) => {
      if (req.path === '/v1/magpie/usage') return { status: 200, body: JSON.stringify(sampleUsage) };
      return { status: 200, body: JSON.stringify(sampleQuotas) };
    });
    const env: Record<string, string | undefined> = { MAGPIE_API_KEY: '  env-live-key  ' };
    const configPath = writeConfig(tempDir(), {
      baseUrl: gateway.url,
      apiKey: 'config-fallback-key',
      apiKeyEnv: 'MAGPIE_API_KEY',
    });
    const service = await startService({ configPath, env });

    // 1. Env var is set -> env wins.
    const cfg1 = JSON.parse((await call(service.url, '/config')).body);
    expect(cfg1.apiKeyConfigured).toBe(true);
    expect(cfg1.apiKeyEnv).toBe('MAGPIE_API_KEY');
    expect(cfg1.apiKeySource).toBe('env');
    expect(cfg1.apiKeyEnvPresent).toBe(true);

    const raw1 = JSON.parse((await call(service.url, '/config/raw')).body);
    expect(raw1.apiKeySource).toBe('env');
    expect(raw1.apiKeyEnvPresent).toBe(true);
    expect(raw1.values.apiKeyEnv).toBe('MAGPIE_API_KEY');

    await call(service.url, '/v1/magpie/usage?period=today');
    expect(gateway.requests.at(-1)?.authorization).toBe('Bearer env-live-key');

    // 2. Env var becomes whitespace-only without touching config.jsonc -> falls back to apiKey immediately.
    env.MAGPIE_API_KEY = '   ';
    const cfg2 = JSON.parse((await call(service.url, '/config')).body);
    expect(cfg2.apiKeyConfigured).toBe(true);
    expect(cfg2.apiKeySource).toBe('config');
    expect(cfg2.apiKeyEnvPresent).toBe(false);

    await call(service.url, '/v1/magpie/usage?period=today');
    expect(gateway.requests.at(-1)?.authorization).toBe('Bearer config-fallback-key');

    // 3. Env var unset and config apiKey removed -> none, no Authorization header.
    delete env.MAGPIE_API_KEY;
    const rawBefore = JSON.parse((await call(service.url, '/config/raw')).body);
    const save = await post(service.url, '/config/save', {
      mode: 'form',
      expectedRevision: rawBefore.revision,
      values: {
        ...rawBefore.values,
        apiKey: null,
      },
    });
    expect(save.status).toBe(200);
    const cfg3 = JSON.parse((await call(service.url, '/config')).body);
    expect(cfg3.apiKeyConfigured).toBe(false);
    expect(cfg3.apiKeySource).toBe('none');
    expect(cfg3.apiKeyEnvPresent).toBe(false);

    await call(service.url, '/v1/magpie/usage?period=today');
    expect(gateway.requests.at(-1)?.authorization).toBeNull();
  });

  test('changing apiKeyEnv via /config/save invalidates the quota cache', async () => {
    let quotaCalls = 0;
    const gateway = await startGateway((req) => {
      if (req.path === '/v1/magpie/quotas') {
        quotaCalls += 1;
        return { status: 200, body: JSON.stringify(sampleQuotas) };
      }
      return { status: 200, body: JSON.stringify(sampleUsage) };
    });
    const env = { KEY_A: 'token-a', KEY_B: 'token-b' };
    const configPath = writeConfig(tempDir(), { baseUrl: gateway.url, apiKeyEnv: 'KEY_A' });
    const service = await startService({ configPath, env });

    await call(service.url, '/v1/magpie/quotas?refresh=1');
    expect(quotaCalls).toBe(1);
    expect(gateway.requests.at(-1)?.authorization).toBe('Bearer token-a');

    // Throttled/cached while unchanged within refreshMinIntervalMs.
    const throttled = JSON.parse((await call(service.url, '/v1/magpie/quotas?refresh=1')).body);
    expect(throttled.throttled).toBe(true);
    expect(quotaCalls).toBe(1);

    // Save a different apiKeyEnv -> quota cache & throttle window invalidated.
    const raw = JSON.parse((await call(service.url, '/config/raw')).body);
    const save = await post(service.url, '/config/save', {
      mode: 'form',
      expectedRevision: raw.revision,
      values: { ...raw.values, apiKeyEnv: 'KEY_B' },
    });
    expect(save.status).toBe(200);

    const fresh = JSON.parse((await call(service.url, '/v1/magpie/quotas?refresh=1')).body);
    expect(fresh.throttled).toBe(false);
    expect(quotaCalls).toBe(2);
    expect(gateway.requests.at(-1)?.authorization).toBe('Bearer token-b');
  });
});

describe('POST /config/test', () => {
  test('requires authorization token', async () => {
    const configPath = writeConfig(tempDir(), { baseUrl: 'http://127.0.0.1:3425' });
    const service = await startService({ configPath });
    const answer = await post(service.url, '/config/test', {}, null);
    expect(answer.status).toBe(401);
  });

  test('tests saved and unsaved draft credentials with env priority, fallback, and env-missing detection', async () => {
    const gateway = await startGateway((req) => {
      if (req.authorization === 'Bearer env-secret-1' || req.authorization === 'Bearer fallback-secret-2' || req.authorization === null) {
        return { status: 200, body: JSON.stringify(sampleUsage) };
      }
      return { status: 401, body: JSON.stringify({ error: 'invalid key' }) };
    });
    const env: Record<string, string | undefined> = { LIVE_ENV_KEY: 'env-secret-1', EMPTY_ENV_KEY: '   ' };
    const configPath = writeConfig(tempDir(), {
      baseUrl: gateway.url,
      apiKey: 'fallback-secret-2',
      apiKeyEnv: 'LIVE_ENV_KEY',
    });
    const service = await startService({ configPath, env });

    // 1. Saved config uses LIVE_ENV_KEY.
    const r1 = JSON.parse((await post(service.url, '/config/test', {})).body);
    expect(r1.ok).toBe(true);
    expect(r1.status).toBe('ok');
    expect(r1.keySource).toBe('env');
    expect(r1.apiKeyEnv).toBe('LIVE_ENV_KEY');
    expect(r1.envMissing).toBe(false);
    expect(gateway.requests.at(-1)?.authorization).toBe('Bearer env-secret-1');

    // 2. Unsaved draft with missing env var and no apiKey -> env-missing without calling gateway.
    const countBefore = gateway.requests.length;
    const r2 = JSON.parse(
      (await post(service.url, '/config/test', { baseUrl: gateway.url, apiKey: null, apiKeyEnv: 'EMPTY_ENV_KEY' })).body,
    );
    expect(r2.status).toBe('env-missing');
    expect(r2.keySource).toBe('none');
    expect(r2.apiKeyEnv).toBe('EMPTY_ENV_KEY');
    expect(r2.envMissing).toBe(true);
    expect(gateway.requests.length).toBe(countBefore);

    // 3. Unsaved draft with missing env var + fallback apiKey -> ok with keySource=config and envMissing=true.
    const r3 = JSON.parse(
      (
        await post(service.url, '/config/test', {
          baseUrl: gateway.url,
          apiKey: 'fallback-secret-2',
          apiKeyEnv: 'MISSING_ENV_VAR',
        })
      ).body,
    );
    expect(r3.status).toBe('ok');
    expect(r3.keySource).toBe('config');
    expect(r3.apiKeyEnv).toBe('MISSING_ENV_VAR');
    expect(r3.envMissing).toBe(true);
    expect(gateway.requests.at(-1)?.authorization).toBe('Bearer fallback-secret-2');

    // 4. Unsaved draft with wrong key -> auth-failed (401).
    const r4 = JSON.parse(
      (await post(service.url, '/config/test', { baseUrl: gateway.url, apiKey: 'wrong-key', apiKeyEnv: null })).body,
    );
    expect(r4.status).toBe('auth-failed');
    expect(r4.httpStatus).toBe(401);
    expect(r4.keySource).toBe('config');
    expect(r4.envMissing).toBe(false);

    // 5. No key at all on loopback -> ok with keySource=none.
    const r5 = JSON.parse(
      (await post(service.url, '/config/test', { baseUrl: gateway.url, apiKey: null, apiKeyEnv: null })).body,
    );
    expect(r5.status).toBe('ok');
    expect(r5.keySource).toBe('none');
  });

  test('classifies unreachable, timeout, upstream-error, and invalid draft payloads', async () => {
    const deadUrl = await deadPortUrl();
    const slowGateway = await startGateway(async () => {
      await new Promise((resolve) => setTimeout(resolve, 250));
      return { status: 200, body: JSON.stringify(sampleUsage) };
    });
    const errorGateway = await startGateway(() => ({ status: 500, body: JSON.stringify({ error: 'boom' }) }));
    const badGateway = await startGateway(() => ({ status: 502, body: JSON.stringify({ error: 'bad gateway' }) }));
    const rateLimitedGateway = await startGateway(() => ({
      status: 429,
      headers: { 'retry-after': '30' },
      body: JSON.stringify({ error: 'too many requests' }),
    }));
    const configPath = writeConfig(tempDir(), { baseUrl: deadUrl });
    const service = await startService({ configPath, upstreamTimeoutMs: 60 });

    const unreachable = JSON.parse((await post(service.url, '/config/test', { baseUrl: deadUrl })).body);
    expect(unreachable.status).toBe('unreachable');

    const timedOut = JSON.parse((await post(service.url, '/config/test', { baseUrl: slowGateway.url })).body);
    expect(timedOut.status).toBe('timeout');

    const upstreamErr = JSON.parse((await post(service.url, '/config/test', { baseUrl: errorGateway.url })).body);
    expect(upstreamErr.status).toBe('upstream-error');
    expect(upstreamErr.httpStatus).toBe(500);
    expect(upstreamErr.errorKind).toBe('upstream-status');

    const upstream502 = JSON.parse((await post(service.url, '/config/test', { baseUrl: badGateway.url })).body);
    expect(upstream502.status).toBe('upstream-error');
    expect(upstream502.httpStatus).toBe(502);
    expect(upstream502.errorKind).toBe('upstream-status');

    const rateLimited = JSON.parse((await post(service.url, '/config/test', { baseUrl: rateLimitedGateway.url })).body);
    expect(rateLimited.status).toBe('upstream-error');
    expect(rateLimited.httpStatus).toBe(429);
    expect(rateLimited.errorKind).toBe('upstream-rate-limited');

    const badUrl = await post(service.url, '/config/test', { baseUrl: 'http://remote.example.com' });
    expect(badUrl.status).toBe(400);

    const badEnv = await post(service.url, '/config/test', { baseUrl: deadUrl, apiKeyEnv: 'NOT-VALID' });
    expect(badEnv.status).toBe(400);
  });
});

describe('structural rebuild comment redaction on disk', () => {
  test('rebuilding a damaged config via /config/save or /config/order redacts old plaintext apiKey on disk and in /config/raw', async () => {
    const oldSecret = 'old-plaintext-secret-7744';
    const damaged = `{\n  "baseUrl": "https://magpie.example.com",\n  "apiKey": "${oldSecret}",\n  "refreshSeconds": 90\n`;
    const configPath = writeConfigText(tempDir(), damaged);
    const service = await startService({ configPath });

    const rawBefore = JSON.parse((await call(service.url, '/config/raw')).body);
    expect(rawBefore.validity).toBe('invalid');

    const saved = await post(service.url, '/config/save', {
      mode: 'form',
      expectedRevision: rawBefore.revision,
      values: {
        ...rawBefore.values,
        apiKey: null,
        apiKeyEnv: 'MAGPIE_API_KEY',
      },
    });
    expect(saved.status).toBe(200);

    const onDisk = readFileSync(configPath, 'utf8');
    expect(onDisk).not.toContain(oldSecret);
    expect(onDisk).toContain('"[REDACTED]"');
    expect(onDisk).toContain('"apiKeyEnv": "MAGPIE_API_KEY"');

    const rawAfter = JSON.parse((await call(service.url, '/config/raw')).body);
    expect(rawAfter.rawText).not.toContain(oldSecret);
    expect(rawAfter.rawText).toContain('"[REDACTED]"');
  });

  test('rebuilding a damaged config with a Unicode-escaped apiKey via /config/save redacts plaintext on disk and in /config/raw', async () => {
    const canary = 'inert-canary-key-999';
    const damaged = `{\n  "\\u0061piKey": "${canary}",\n  "baseUrl": "http://127.0.0.1:8787"\n`;
    const configPath = writeConfigText(tempDir(), damaged);
    const service = await startService({ configPath });

    const rawBefore = JSON.parse((await call(service.url, '/config/raw')).body);
    expect(rawBefore.validity).toBe('invalid');

    const saved = await post(service.url, '/config/save', {
      mode: 'form',
      expectedRevision: rawBefore.revision,
      values: {
        ...rawBefore.values,
        apiKey: null,
      },
    });
    expect(saved.status).toBe(200);

    const onDisk = readFileSync(configPath, 'utf8');
    expect(onDisk).not.toContain(canary);
    expect(onDisk).toContain('"[REDACTED]"');

    const rawAfter = JSON.parse((await call(service.url, '/config/raw')).body);
    expect(rawAfter.rawText).not.toContain(canary);
    expect(rawAfter.rawText).toContain('"[REDACTED]"');
  });
});
