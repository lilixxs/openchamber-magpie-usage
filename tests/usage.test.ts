import { afterEach, describe, expect, test } from 'bun:test';
import { join } from 'node:path';

import { quotaPayload, sparseUsagePayload, usagePayload } from './fixtures.ts';
import {
  call,
  deadPortUrl,
  makeTempDir,
  post,
  startGateway,
  startService,
  stopAll,
  writeConfig,
  type TempDir,
} from './harness.ts';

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

const gatewayFor = async (body: unknown, status = 200) =>
  startGateway(() => ({ status, body: typeof body === 'string' ? body : JSON.stringify(body) }));

const serviceFor = async (baseUrl: string, extra: Record<string, unknown> = {}) => {
  const dir = tempDir();
  const configPath = writeConfig(dir, { baseUrl });
  return startService({ configPath, ...extra });
};

describe('GET /v1/magpie/usage', () => {
  test('forwards the period and the key, then normalises the summary', async () => {
    const gateway = await gatewayFor(usagePayload);
    const dir = tempDir();
    const configPath = writeConfig(dir, { baseUrl: gateway.url, apiKey: 'gateway-key' });
    const keyed = await startService({ configPath });

    const answer = await call(keyed.url, '/v1/magpie/usage?period=7d');
    expect(answer.status).toBe(200);

    expect(gateway.requests).toHaveLength(1);
    expect(gateway.requests[0]?.path).toBe('/v1/magpie/usage');
    expect(gateway.requests[0]?.query).toEqual({ period: '7d' });
    expect(gateway.requests[0]?.authorization).toBe('Bearer gateway-key');

    const body = JSON.parse(answer.body);
    expect(body.period).toBe('7d');
    expect(body.since).toBe('2026-10-26T00:00:00+08:00');
    expect(body.endpoint).toBe(gateway.url);
    expect(body.host).toBe(gateway.url.replace('http://', ''));
    expect(body.loopback).toBe(true);
    expect(body.totals).toEqual({
      calls: 6274,
      errors: 50,
      retried: 12,
      loops: 0,
      input: 16_184_969,
      output: 2_622_360,
      cacheRead: 607_959_073,
      cacheWrite: 0,
      reasoning: 12_345,
      cost: 53.2038,
      unpriced: 7,
      credits: 1326.22,
      credited: 410,
    });
    expect(body.series).toHaveLength(3);
    expect(body.series[1]).toEqual({
      label: '10-31',
      time: '2026-10-31T00:00:00+08:00',
      calls: 20,
      input: 2000,
      output: 300,
      cacheRead: 9000,
      cacheWrite: 0,
      cost: 1.5,
    });
    await gateway.close();
  });

  test('sends no authorization header when no key is configured', async () => {
    const gateway = await gatewayFor(usagePayload);
    const service = await serviceFor(gateway.url);
    await call(service.url, '/v1/magpie/usage?period=today');
    expect(gateway.requests[0]?.authorization).toBeNull();
    expect(gateway.requests[0]?.query).toEqual({ period: 'today' });
    await gateway.close();
  });

  test('defaults to today when no period is given', async () => {
    const gateway = await gatewayFor(usagePayload);
    const service = await serviceFor(gateway.url);
    await call(service.url, '/v1/magpie/usage');
    expect(gateway.requests[0]?.query).toEqual({ period: 'today' });
    await gateway.close();
  });

  test('rejects an unknown period before touching the gateway', async () => {
    const gateway = await gatewayFor(usagePayload);
    const service = await serviceFor(gateway.url);
    const answer = await call(service.url, '/v1/magpie/usage?period=all');
    expect(answer.status).toBe(400);
    expect(JSON.parse(answer.body).error.kind).toBe('bad-request');
    expect(gateway.requests).toHaveLength(0);
    await gateway.close();
  });

  test('missing optional fields become zeros and nulls, never NaN', async () => {
    const gateway = await gatewayFor(sparseUsagePayload);
    const service = await serviceFor(gateway.url);
    const answer = await call(service.url, '/v1/magpie/usage?period=today');
    expect(answer.status).toBe(200);
    expect(answer.body.includes('NaN')).toBe(false);
    const body = JSON.parse(answer.body);
    expect(body.totals.input).toBe(0);
    expect(body.totals.cost).toBeNull();
    expect(body.totals.credits).toBeNull();
    expect(body.since).toBeNull();
    expect(body.series).toEqual([]);
    await gateway.close();
  });

  test('a malformed optional number is dropped instead of leaking NaN', async () => {
    const gateway = await gatewayFor({ calls: 2, cost: 'free', series: [{ label: 'a', input: 'many' }] });
    const service = await serviceFor(gateway.url);
    const body = JSON.parse((await call(service.url, '/v1/magpie/usage?period=today')).body);
    expect(body.totals.cost).toBeNull();
    expect(body.totals.input).toBe(0);
    expect(body.series[0].input).toBe(0);
    await gateway.close();
  });
});

describe('upstream failures', () => {
  const kindOf = (body: string): string => JSON.parse(body).error.kind;

  test('401 is reported as an authorization failure', async () => {
    const gateway = await gatewayFor({ error: 'nope' }, 401);
    const service = await serviceFor(gateway.url);
    const answer = await call(service.url, '/v1/magpie/usage?period=today');
    expect(answer.status).toBe(502);
    expect(kindOf(answer.body)).toBe('upstream-unauthorized');
    expect(JSON.parse(answer.body).error.status).toBe(401);
    await gateway.close();
  });

  test('403 is reported as a scope refusal', async () => {
    const gateway = await gatewayFor({ error: 'nope' }, 403);
    const service = await serviceFor(gateway.url);
    const answer = await call(service.url, '/v1/magpie/usage?period=today');
    expect(answer.status).toBe(502);
    expect(kindOf(answer.body)).toBe('upstream-forbidden');
    await gateway.close();
  });

  test('429 with integer Retry-After is reported as upstream-rate-limited with retryAfterSeconds', async () => {
    const gateway = await startGateway(() => ({
      status: 429,
      headers: { 'retry-after': '45' },
      body: JSON.stringify({ error: 'slow down' }),
    }));
    const service = await serviceFor(gateway.url);
    const answer = await call(service.url, '/v1/magpie/usage?period=today');
    expect(answer.status).toBe(502);
    const parsed = JSON.parse(answer.body);
    expect(parsed.error.kind).toBe('upstream-rate-limited');
    expect(parsed.error.status).toBe(429);
    expect(parsed.error.retryAfterSeconds).toBe(45);
    expect(parsed.error.endpoint).toBe(gateway.url);
    await gateway.close();
  });

  test('429 with HTTP-date Retry-After parses delta seconds against service clock and clamps upper bound', async () => {
    const fixedNow = Date.parse('2026-12-26T12:00:00.000Z');
    const retryDate = new Date(fixedNow + 90_000).toUTCString();
    const gateway = await startGateway(() => ({
      status: 429,
      headers: { 'retry-after': retryDate },
      body: JSON.stringify({ error: 'rate limit' }),
    }));
    const service = await serviceFor(gateway.url, { now: () => fixedNow });
    const answer = await call(service.url, '/v1/magpie/usage?period=today');
    expect(answer.status).toBe(502);
    const parsed = JSON.parse(answer.body);
    expect(parsed.error.kind).toBe('upstream-rate-limited');
    expect(parsed.error.status).toBe(429);
    expect(parsed.error.retryAfterSeconds).toBe(90);
    await gateway.close();

    // Oversized Retry-After is clamped to 3600s; missing/invalid omits retryAfterSeconds.
    const hugeGateway = await startGateway(() => ({
      status: 429,
      headers: { 'retry-after': '999999' },
      body: '{}',
    }));
    const hugeService = await serviceFor(hugeGateway.url);
    const hugeAns = JSON.parse((await call(hugeService.url, '/v1/magpie/usage?period=today')).body);
    expect(hugeAns.error.kind).toBe('upstream-rate-limited');
    expect(hugeAns.error.retryAfterSeconds).toBe(3600);
    await hugeGateway.close();

    const invalidGateway = await startGateway(() => ({
      status: 429,
      headers: { 'retry-after': 'not-a-date' },
      body: '{}',
    }));
    const invalidService = await serviceFor(invalidGateway.url);
    const invalidAns = JSON.parse((await call(invalidService.url, '/v1/magpie/usage?period=today')).body);
    expect(invalidAns.error.kind).toBe('upstream-rate-limited');
    expect(invalidAns.error.retryAfterSeconds).toBeUndefined();
    await invalidGateway.close();
  });

  test('another status is reported as a status failure', async () => {
    const gateway = await gatewayFor({ error: 'boom' }, 500);
    const service = await serviceFor(gateway.url);
    const answer = await call(service.url, '/v1/magpie/usage?period=today');
    expect(answer.status).toBe(502);
    expect(kindOf(answer.body)).toBe('upstream-status');
    expect(JSON.parse(answer.body).error.status).toBe(500);
    await gateway.close();
  });

  test('a slow gateway is a timeout, not a network error', async () => {
    const gateway = await startGateway(async () => {
      await new Promise((resolve) => setTimeout(resolve, 300));
      return { status: 200, body: JSON.stringify(usagePayload) };
    });
    const service = await serviceFor(gateway.url, { upstreamTimeoutMs: 40 });
    const answer = await call(service.url, '/v1/magpie/usage?period=today');
    expect(answer.status).toBe(504);
    expect(kindOf(answer.body)).toBe('upstream-timeout');
    await gateway.close();
  });

  test('a refused connection is a network error', async () => {
    const service = await serviceFor(await deadPortUrl());
    const answer = await call(service.url, '/v1/magpie/usage?period=today');
    expect(answer.status).toBe(502);
    expect(kindOf(answer.body)).toBe('upstream-network');
  });

  test('a non-JSON answer is kept apart from a schema mismatch', async () => {
    const gateway = await startGateway(() => ({ status: 200, body: '<html>login</html>' }));
    const service = await serviceFor(gateway.url);
    const answer = await call(service.url, '/v1/magpie/usage?period=today');
    expect(kindOf(answer.body)).toBe('upstream-not-json');
    await gateway.close();
  });

  test('JSON that is not a usage summary is a schema mismatch', async () => {
    const gateway = await gatewayFor({ hello: 'world' });
    const service = await serviceFor(gateway.url);
    const answer = await call(service.url, '/v1/magpie/usage?period=today');
    expect(kindOf(answer.body)).toBe('upstream-schema');
    expect(JSON.parse(answer.body).error.message).toContain('calls');
    await gateway.close();
  });

  test('a series that is not an array is a schema mismatch', async () => {
    const gateway = await gatewayFor({ calls: 1, series: 'nope' });
    const service = await serviceFor(gateway.url);
    const answer = await call(service.url, '/v1/magpie/usage?period=today');
    expect(kindOf(answer.body)).toBe('upstream-schema');
    await gateway.close();
  });
});

describe('in-flight usage coalescing', () => {
  test('coalesces 10 concurrent usage requests into one upstream call without caching sequential refreshes', async () => {
    const gateway = await startGateway(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
      return { status: 200, body: JSON.stringify(usagePayload) };
    });
    const service = await serviceFor(gateway.url);

    try {
      const burst = await Promise.all(
        Array.from({ length: 10 }, () => call(service.url, '/v1/magpie/usage?period=today')),
      );
      expect(gateway.requests).toHaveLength(1);
      expect(gateway.requests[0]?.path).toBe('/v1/magpie/usage');
      expect(gateway.requests[0]?.query).toEqual({ period: 'today' });
      for (const answer of burst) {
        expect(answer.status).toBe(200);
        const body = JSON.parse(answer.body);
        expect(body.totals.calls).toBe(6274);
        expect(body.endpoint).toBe(gateway.url);
      }

      // A sequential request after settlement must hit upstream again (no TTL cache).
      const next = await call(service.url, '/v1/magpie/usage?period=today');
      expect(next.status).toBe(200);
      expect(gateway.requests).toHaveLength(2);
    } finally {
      await gateway.close();
    }
  });

  test('coalesces 10 concurrent snapshot requests into one upstream usage call', async () => {
    const gateway = await startGateway(async (req) => {
      await new Promise((resolve) => setTimeout(resolve, 40));
      if (req.path === '/v1/magpie/quotas') {
        return { status: 200, body: JSON.stringify(quotaPayload) };
      }
      return { status: 200, body: JSON.stringify(usagePayload) };
    });
    const service = await serviceFor(gateway.url);

    try {
      const burst = await Promise.all(
        Array.from({ length: 10 }, () => call(service.url, '/v1/magpie/snapshot?period=today&kept=1')),
      );
      const usageReqs = gateway.requests.filter((r) => r.path === '/v1/magpie/usage');
      const quotaReqs = gateway.requests.filter((r) => r.path === '/v1/magpie/quotas');
      expect(usageReqs).toHaveLength(1);
      expect(quotaReqs).toHaveLength(1);
      for (const answer of burst) {
        expect(answer.status).toBe(200);
        const body = JSON.parse(answer.body);
        expect(body.usage.ok).toBe(true);
        expect(body.usage.value.totals.calls).toBe(6274);
        expect(body.quotas.ok).toBe(true);
        expect(body.quotas.value.cards).toHaveLength(7);
      }
    } finally {
      await gateway.close();
    }
  });

  test('shares one upstream usage call across concurrent /usage and /snapshot requests for the same period', async () => {
    const gateway = await startGateway(async (req) => {
      await new Promise((resolve) => setTimeout(resolve, 40));
      if (req.path === '/v1/magpie/quotas') {
        return { status: 200, body: JSON.stringify(quotaPayload) };
      }
      return { status: 200, body: JSON.stringify(usagePayload) };
    });
    const service = await serviceFor(gateway.url);

    try {
      const [usageRes, snapshotRes] = await Promise.all([
        call(service.url, '/v1/magpie/usage?period=today'),
        call(service.url, '/v1/magpie/snapshot?period=today&kept=1'),
      ]);
      expect(usageRes.status).toBe(200);
      expect(snapshotRes.status).toBe(200);
      const usageReqs = gateway.requests.filter((r) => r.path === '/v1/magpie/usage');
      expect(usageReqs).toHaveLength(1);
      expect(JSON.parse(usageRes.body).totals.calls).toBe(6274);
      expect(JSON.parse(snapshotRes.body).usage.value.totals.calls).toBe(6274);
    } finally {
      await gateway.close();
    }
  });

  test('isolates concurrent requests for different periods (today, 7d, 30d)', async () => {
    const gateway = await startGateway(async (req) => {
      await new Promise((resolve) => setTimeout(resolve, 40));
      const period = req.query.period ?? 'today';
      const callsByPeriod: Record<string, number> = { today: 10, '7d': 70, '30d': 300 };
      return {
        status: 200,
        body: JSON.stringify({ ...usagePayload, period, calls: callsByPeriod[period] ?? 0 }),
      };
    });
    const service = await serviceFor(gateway.url);

    try {
      const [todayRes, weekRes, monthRes] = await Promise.all([
        call(service.url, '/v1/magpie/usage?period=today'),
        call(service.url, '/v1/magpie/usage?period=7d'),
        call(service.url, '/v1/magpie/usage?period=30d'),
      ]);
      expect(gateway.requests).toHaveLength(3);
      expect(JSON.parse(todayRes.body).totals.calls).toBe(10);
      expect(JSON.parse(weekRes.body).totals.calls).toBe(70);
      expect(JSON.parse(monthRes.body).totals.calls).toBe(300);
    } finally {
      await gateway.close();
    }
  });

  test('coalesces concurrent 401 failures and allows an immediate retry to succeed', async () => {
    let shouldFail = true;
    const gateway = await startGateway(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
      if (shouldFail) return { status: 401, body: '{}' };
      return { status: 200, body: JSON.stringify(usagePayload) };
    });
    const service = await serviceFor(gateway.url);

    try {
      const failed = await Promise.all(
        Array.from({ length: 5 }, () => call(service.url, '/v1/magpie/usage?period=today')),
      );
      expect(gateway.requests).toHaveLength(1);
      for (const answer of failed) {
        expect(answer.status).toBe(502);
        expect(JSON.parse(answer.body).error.kind).toBe('upstream-unauthorized');
      }

      shouldFail = false;
      const retry = await call(service.url, '/v1/magpie/usage?period=today');
      expect(retry.status).toBe(200);
      expect(JSON.parse(retry.body).totals.calls).toBe(6274);
      expect(gateway.requests).toHaveLength(2);
    } finally {
      await gateway.close();
    }
  });

  test('coalesces concurrent upstream timeouts and allows an immediate retry to succeed', async () => {
    let shouldTimeout = true;
    const gateway = await startGateway(async () => {
      if (shouldTimeout) {
        await new Promise((resolve) => setTimeout(resolve, 150));
      }
      return { status: 200, body: JSON.stringify(usagePayload) };
    });
    const service = await serviceFor(gateway.url, { upstreamTimeoutMs: 50 });

    try {
      const timedOut = await Promise.all(
        Array.from({ length: 5 }, () => call(service.url, '/v1/magpie/usage?period=today')),
      );
      expect(gateway.requests).toHaveLength(1);
      for (const answer of timedOut) {
        expect(answer.status).toBe(504);
        expect(JSON.parse(answer.body).error.kind).toBe('upstream-timeout');
      }

      shouldTimeout = false;
      const retry = await call(service.url, '/v1/magpie/usage?period=today');
      expect(retry.status).toBe(200);
      expect(JSON.parse(retry.body).totals.calls).toBe(6274);
      expect(gateway.requests).toHaveLength(2);
    } finally {
      await gateway.close();
    }
  });

  test('config save switching baseUrl during an in-flight usage request isolates the new gateway', async () => {
    let releaseGatewayA!: () => void;
    const gatewayAGate = new Promise<void>((resolve) => {
      releaseGatewayA = resolve;
    });
    let gatewayAReceived!: () => void;
    const gatewayAStarted = new Promise<void>((resolve) => {
      gatewayAReceived = resolve;
    });

    const gatewayA = await startGateway(async () => {
      gatewayAReceived();
      await gatewayAGate;
      return { status: 200, body: JSON.stringify({ ...usagePayload, calls: 111 }) };
    });
    const gatewayB = await startGateway(() => ({
      status: 200,
      body: JSON.stringify({ ...usagePayload, calls: 222 }),
    }));
    const service = await serviceFor(gatewayA.url);

    try {
      const inFlightA = call(service.url, '/v1/magpie/usage?period=today');
      await gatewayAStarted;

      const save = await post(service.url, '/config/save', {
        mode: 'raw',
        text: JSON.stringify({ baseUrl: gatewayB.url }),
      });
      expect(save.status).toBe(200);

      // While A is still in flight, a request to B runs immediately against B without coalescing with A.
      const answerB = await call(service.url, '/v1/magpie/usage?period=today');
      expect(answerB.status).toBe(200);
      const bodyB = JSON.parse(answerB.body);
      expect(bodyB.endpoint).toBe(gatewayB.url);
      expect(bodyB.totals.calls).toBe(222);

      releaseGatewayA();
      const answerA = await inFlightA;
      expect(answerA.status).toBe(200);
      const bodyA = JSON.parse(answerA.body);
      expect(bodyA.endpoint).toBe(gatewayA.url);
      expect(bodyA.totals.calls).toBe(111);
      expect(gatewayA.requests).toHaveLength(1);
      expect(gatewayB.requests).toHaveLength(1);
    } finally {
      releaseGatewayA();
      await gatewayA.close();
      await gatewayB.close();
    }
  });

  test('config save switching apiKey during an in-flight usage request isolates the new credential', async () => {
    let releaseOld!: () => void;
    const oldGate = new Promise<void>((resolve) => {
      releaseOld = resolve;
    });
    let oldReceived!: () => void;
    const oldStarted = new Promise<void>((resolve) => {
      oldReceived = resolve;
    });

    const gateway = await startGateway(async (req) => {
      if (req.authorization === 'Bearer old-key') {
        oldReceived();
        await oldGate;
        return { status: 200, body: JSON.stringify({ ...usagePayload, calls: 11 }) };
      }
      return { status: 200, body: JSON.stringify({ ...usagePayload, calls: 22 }) };
    });
    const dir = tempDir();
    const configPath = writeConfig(dir, { baseUrl: gateway.url, apiKey: 'old-key' });
    const service = await startService({ configPath });

    try {
      const inFlightOld = call(service.url, '/v1/magpie/usage?period=today');
      await oldStarted;

      const save = await post(service.url, '/config/save', {
        mode: 'form',
        values: {
          baseUrl: gateway.url,
          apiKey: 'new-key',
          refreshSeconds: 60,
          fontScale: 100,
          cardOrder: [],
          language: 'auto',
          providerIcons: {},
          lowQuotaThresholds: {},
        },
      });
      expect(save.status).toBe(200);

      // While old-key is still in flight, new-key issues an independent request and gets its own response.
      const answerNew = await call(service.url, '/v1/magpie/usage?period=today');
      expect(answerNew.status).toBe(200);
      expect(JSON.parse(answerNew.body).totals.calls).toBe(22);

      releaseOld();
      const answerOld = await inFlightOld;
      expect(answerOld.status).toBe(200);
      expect(JSON.parse(answerOld.body).totals.calls).toBe(11);
      expect(gateway.requests).toHaveLength(2);
      expect(gateway.requests.map((r) => r.authorization).sort()).toEqual(['Bearer new-key', 'Bearer old-key']);
    } finally {
      releaseOld();
      await gateway.close();
    }
  });
});
