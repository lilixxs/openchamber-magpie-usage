// The only place that talks to the configured magpie endpoint. Failure kinds
// are kept apart so the panel can say what actually went wrong.
import { describeServiceError, type ServiceErrorKind } from '../shared/magpie.ts';

export type UpstreamFailureKind = Extract<ServiceErrorKind, `upstream-${string}`>;

export type UpstreamFailure = {
  kind: UpstreamFailureKind;
  message: string;
  status?: number;
  retryAfterSeconds?: number;
};

export type UpstreamAnswer = { ok: true; value: unknown } | { ok: false; error: UpstreamFailure };

export type UpstreamOptions = {
  baseUrl: string;
  apiKey: string | null;
  path: string;
  query: Record<string, string>;
  timeoutMs: number;
  fetchImpl: typeof fetch;
  /** Maximum upstream HTTP response body size in bytes. Defaults to 4 MiB. */
  maxResponseBytes?: number;
  /** Clock seam for HTTP-date Retry-After parsing. Defaults to `Date.now`. */
  now?: () => number;
};

export const DEFAULT_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
export const MAX_RETRY_AFTER_SECONDS = 3600;
const MAX_REDIRECTS = 3;

const joinPath = (baseUrl: string, path: string): string =>
  `${baseUrl.replace(/\/+$/, '')}${path.startsWith('/') ? path : `/${path}`}`;

const isAbort = (error: unknown): boolean => {
  if (typeof error !== 'object' || error === null) return false;
  const name = (error as { name?: unknown }).name;
  return name === 'TimeoutError' || name === 'AbortError';
};

const failure = (
  kind: UpstreamFailureKind,
  status?: number,
  retryAfterSeconds?: number,
): UpstreamFailure => ({
  kind,
  status,
  ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }),
  message: describeServiceError(kind),
});

/**
 * Parses an HTTP `Retry-After` header (non-negative integer seconds or HTTP-date)
 * into whole seconds clamped to `[0, MAX_RETRY_AFTER_SECONDS]`.
 */
export const parseRetryAfterSeconds = (header: string | null, nowMs: number = Date.now()): number | undefined => {
  if (header === null) return undefined;
  const trimmed = header.trim();
  if (trimmed === '') return undefined;
  if (/^\d+$/.test(trimmed)) {
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed)) return undefined;
    return Math.min(MAX_RETRY_AFTER_SECONDS, Math.max(0, Math.floor(parsed)));
  }
  const timestamp = Date.parse(trimmed);
  if (!Number.isFinite(timestamp)) return undefined;
  const deltaSeconds = Math.ceil((timestamp - nowMs) / 1000);
  return Math.min(MAX_RETRY_AFTER_SECONDS, Math.max(0, deltaSeconds));
};

const cancelBody = async (response: Response): Promise<void> => {
  await response.body?.cancel().catch(() => undefined);
};

const parseContentLength = (header: string | null): number | null => {
  if (header === null) return null;
  const trimmed = header.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
};

type BoundedBodyRead = { ok: true; text: string } | { ok: false; kind: 'too-large' };

const readBoundedText = async (response: Response, maxBytes: number): Promise<BoundedBodyRead> => {
  if (response.body === null) {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      return { ok: false, kind: 'too-large' };
    }
    return { ok: true, text };
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let totalBytes = 0;
  let text = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return { ok: false, kind: 'too-large' };
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    return { ok: true, text };
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
};

/** GET a JSON document, with the key pinned to the origin it was configured for. */
export const requestUpstream = async (options: UpstreamOptions): Promise<UpstreamAnswer> => {
  const {
    baseUrl,
    apiKey,
    path,
    query,
    timeoutMs,
    fetchImpl,
    maxResponseBytes = DEFAULT_MAX_RESPONSE_BYTES,
    now = Date.now,
  } = options;

  let target: URL;
  try {
    target = new URL(joinPath(baseUrl, path));
  } catch {
    return { ok: false, error: { kind: 'upstream-network', message: 'The configured endpoint is not a URL.' } };
  }
  for (const [name, value] of Object.entries(query)) target.searchParams.set(name, value);

  const origin = target.origin;
  let redirects = 0;

  for (;;) {
    const headers: Record<string, string> = { accept: 'application/json' };
    // Same-origin only: a redirect off the configured origin never sees the key.
    if (apiKey !== null && target.origin === origin) headers.authorization = `Bearer ${apiKey}`;

    let response: Response;
    try {
      response = await fetchImpl(target, {
        method: 'GET',
        headers,
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      return { ok: false, error: isAbort(error) ? failure('upstream-timeout') : failure('upstream-network') };
    }

    if (response.status >= 300 && response.status < 400) {
      await cancelBody(response);
      const location = response.headers.get('location');
      if (!location) {
        return {
          ok: false,
          error: {
            kind: 'upstream-status',
            status: response.status,
            message: `The gateway answered HTTP ${response.status} without a Location header.`,
          },
        };
      }
      let next: URL;
      try {
        next = new URL(location, target);
      } catch {
        return { ok: false, error: failure('upstream-status', response.status) };
      }
      if (next.origin !== origin) return { ok: false, error: failure('upstream-redirect', response.status) };
      if (next.protocol !== 'http:' && next.protocol !== 'https:') {
        return { ok: false, error: failure('upstream-redirect', response.status) };
      }
      if (redirects >= MAX_REDIRECTS) {
        return {
          ok: false,
          error: { kind: 'upstream-redirect', status: response.status, message: 'The gateway redirected too many times.' },
        };
      }
      target = next;
      redirects += 1;
      continue;
    }

    if (!response.ok) {
      await cancelBody(response);
      if (response.status === 401) return { ok: false, error: failure('upstream-unauthorized', 401) };
      if (response.status === 403) return { ok: false, error: failure('upstream-forbidden', 403) };
      if (response.status === 429) {
        const retryAfterSeconds = parseRetryAfterSeconds(response.headers.get('retry-after'), now());
        return { ok: false, error: failure('upstream-rate-limited', 429, retryAfterSeconds) };
      }
      return { ok: false, error: failure('upstream-status', response.status) };
    }

    const contentLength = parseContentLength(response.headers.get('content-length'));
    if (contentLength !== null && contentLength > maxResponseBytes) {
      await cancelBody(response);
      return { ok: false, error: failure('upstream-too-large', response.status) };
    }

    let body: string;
    try {
      const read = await readBoundedText(response, maxResponseBytes);
      if (!read.ok) {
        return { ok: false, error: failure('upstream-too-large', response.status) };
      }
      body = read.text;
    } catch (error) {
      return {
        ok: false,
        error: isAbort(error) ? failure('upstream-timeout', response.status) : failure('upstream-network', response.status),
      };
    }

    try {
      return { ok: true, value: JSON.parse(body) as unknown };
    } catch {
      return { ok: false, error: failure('upstream-not-json', response.status) };
    }
  }
};
