/**
 * Shared probe layer: one request, one structured result.
 *
 * This module is the single source of truth for "how to test an OpenAI-compatible
 * endpoint". Both the CLI (check.mjs) and the website's Cloudflare Worker call
 * these functions, so the diagnosis the CLI prints and the diagnosis the web
 * tool prints can never drift apart.
 *
 * Constraints this file must keep:
 *   - No imports. It is vendored into the site's worker without a bundler.
 *   - Only Web-standard APIs (fetch, TextDecoder, AbortSignal). Runs on Node >= 18
 *     and on Cloudflare Workers unchanged.
 *   - Every function takes an injectable fetchImpl so it can be tested offline.
 */

export const DEFAULT_TIMEOUT_MS = 15000;
export const MAX_BODY_BYTES = 262144;

/** Hosts that must never be probed, on a shared runner or from a public edge. */
const BLOCKED_SUFFIXES = ['.localhost', '.local', '.internal', '.home.arpa'];

/**
 * Reject loopback, private, link-local, and cloud-metadata addresses.
 * @param {string} hostname
 * @returns {boolean}
 */
export function isBlockedHostname(hostname) {
  const host = String(hostname ?? '').toLowerCase();
  if (host === 'localhost' || host === 'metadata.google.internal' || host === 'instance-data') {
    return true;
  }
  if (BLOCKED_SUFFIXES.some((suffix) => host.endsWith(suffix))) return true;

  const v4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const a = Number(v4[1]);
    const b = Number(v4[2]);
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a >= 224) return true;
  }

  if (host.includes(':')) {
    const inner = host.replace(/^\[|\]$/g, '');
    if (inner === '::' || inner === '::1' || inner === '0:0:0:0:0:0:0:1') return true;
    if (/^(fe80|fc|fd|ff)/.test(inner)) return true;
    if (inner.startsWith('::ffff:')) return true;
  }

  return false;
}

/**
 * Normalize a user-supplied address into a base URL that ends at /v1.
 *
 * The SDKs append /chat/completions and /models themselves, so base_url stops
 * at /v1. A bare host is accepted and /v1 appended; a full endpoint pasted in
 * is rejected rather than silently producing a doubled path.
 *
 * @param {string} raw
 * @returns {{ baseUrl: string, origin: string, hostname: string } | { error: string }}
 */
export function normalizeBaseUrl(raw) {
  let parsed;
  try {
    parsed = new URL(String(raw ?? '').trim());
  } catch {
    return { error: 'invalid-url' };
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return { error: 'invalid-scheme' };
  if (parsed.username || parsed.password) return { error: 'invalid-credentials' };
  if (isBlockedHostname(parsed.hostname)) return { error: 'blocked-host' };

  let pathname = parsed.pathname.replace(/\/+$/, '');

  if (/\/(chat\/completions|completions|embeddings|models|responses)$/i.test(pathname)) {
    return { error: 'endpoint-not-base' };
  }
  if (!/\/v1(\/|$)/i.test(pathname)) pathname += '/v1';

  return { baseUrl: parsed.origin + pathname, origin: parsed.origin, hostname: parsed.hostname };
}

/**
 * Read at most MAX_BODY_BYTES so a hostile or broken endpoint cannot exhaust memory.
 * @param {Response} response
 * @returns {Promise<{ text: string, truncated: boolean }>}
 */
async function readLimited(response) {
  if (!response.body) return { text: '', truncated: false };
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let bytes = 0;
  let truncated = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_BODY_BYTES) {
        truncated = true;
        break;
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return { text, truncated };
}

/** @param {string} body */
export function countModels(body) {
  try {
    const parsed = JSON.parse(body);
    return Array.isArray(parsed.data) ? parsed.data.length : 0;
  } catch {
    return 0;
  }
}

/** @param {unknown} error */
function classifyFailure(error) {
  const name = /** @type {{ name?: string }} */ (error)?.name;
  return name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'unreachable';
}

/**
 * GET {base}/models. The one call that distinguishes address problems from key problems.
 *
 * @param {{
 *   baseUrl: string,
 *   apiKey: string,
 *   timeoutMs?: number,
 *   fetchImpl?: typeof fetch,
 * }} options
 */
export async function probeModels(options) {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  const normalized = normalizeBaseUrl(options.baseUrl);
  if (normalized.error) {
    return { ok: false, error: normalized.error, reached: false, status: 0, ms: 0, modelCount: 0, body: '', truncated: false };
  }

  const apiKey = String(options.apiKey ?? '').trim();
  if (!apiKey) {
    return {
      ok: false,
      error: 'missing-key',
      reached: false,
      status: 0,
      ms: 0,
      modelCount: 0,
      body: '',
      truncated: false,
      normalized,
    };
  }

  const started = Date.now();
  let response;
  try {
    response = await fetchImpl(normalized.baseUrl + '/models', {
      method: 'GET',
      headers: { authorization: 'Bearer ' + apiKey, accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    return {
      ok: false,
      error: classifyFailure(error),
      reached: false,
      status: 0,
      ms: Date.now() - started,
      modelCount: 0,
      body: '',
      truncated: false,
      normalized,
    };
  }

  const ms = Date.now() - started;
  const { text, truncated } = await readLimited(response);

  return {
    ok: response.ok,
    error: null,
    reached: true,
    status: response.status,
    ms,
    modelCount: countModels(text),
    body: text,
    truncated,
    normalized,
  };
}

/**
 * POST {base}/chat/completions with stream:true, and only keep the first chunks.
 * The reply is never read to completion — existence of an SSE frame is the signal.
 *
 * @param {{
 *   baseUrl: string,
 *   apiKey: string,
 *   model: string,
 *   timeoutMs?: number,
 *   fetchImpl?: typeof fetch,
 * }} options
 */
export async function probeStream(options) {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  const normalized = normalizeBaseUrl(options.baseUrl);
  if (normalized.error) {
    return { reached: false, error: normalized.error, status: 0, ms: 0, firstChunkMs: null, contentType: '', sse: false, head: '' };
  }

  const apiKey = String(options.apiKey ?? '').trim();
  const model = String(options.model ?? '').trim();
  if (!apiKey) {
    return { reached: false, error: 'missing-key', status: 0, ms: 0, firstChunkMs: null, contentType: '', sse: false, head: '' };
  }
  if (!model) {
    return { reached: false, error: 'missing-model', status: 0, ms: 0, firstChunkMs: null, contentType: '', sse: false, head: '' };
  }

  const started = Date.now();
  let response;
  try {
    response = await fetchImpl(normalized.baseUrl + '/chat/completions', {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + apiKey,
        'content-type': 'application/json',
        accept: 'text/event-stream',
      },
      body: JSON.stringify({
        model,
        stream: true,
        max_tokens: 16,
        messages: [{ role: 'user', content: 'ping' }],
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    return {
      reached: false,
      error: classifyFailure(error),
      status: 0,
      ms: Date.now() - started,
      firstChunkMs: null,
      contentType: '',
      sse: false,
      head: '',
    };
  }

  const contentType = response.headers.get('content-type') || '';

  if (!response.ok) {
    const { text } = await readLimited(response);
    return {
      reached: true,
      error: null,
      status: response.status,
      ms: Date.now() - started,
      firstChunkMs: null,
      contentType,
      sse: false,
      head: text.slice(0, 1200),
    };
  }

  // Read only until the first SSE frame shows up, then drop the connection.
  const reader = response.body ? response.body.getReader() : null;
  const decoder = new TextDecoder();
  let head = '';
  let firstChunkMs = null;
  if (reader) {
    try {
      while (head.length < 4096) {
        const { done, value } = await reader.read();
        if (done) break;
        if (firstChunkMs === null) firstChunkMs = Date.now() - started;
        head += decoder.decode(value, { stream: true });
        if (head.includes('data:')) break;
      }
    } catch {
      // A dropped stream still counts as "streaming started"; the caller judges
      // from whatever arrived.
    } finally {
      await reader.cancel().catch(() => {});
    }
  }

  return {
    reached: true,
    error: null,
    status: response.status,
    ms: Date.now() - started,
    firstChunkMs: firstChunkMs ?? Date.now() - started,
    contentType,
    sse: head.includes('data:'),
    head: head.slice(0, 4096),
  };
}

/**
 * Turn a completed models probe into one diagnosis.
 * @param {{ reached: boolean, status: number, error: string | null }} probe
 * @returns {'ok'|'auth'|'path'|'balance'|'rate'|'upstream'|'timeout'|'unreachable'|'unknown'}
 */
export function diagnose(probe) {
  if (!probe.reached) return probe.error === 'timeout' ? 'timeout' : 'unreachable';
  if (probe.status === 401 || probe.status === 403) return 'auth';
  if (probe.status === 404) return 'path';
  if (probe.status === 402) return 'balance';
  if (probe.status === 429) return 'rate';
  if (probe.status >= 500) return 'upstream';
  if (probe.status >= 200 && probe.status < 300) return 'ok';
  return 'unknown';
}
/**
 * GET {base}/models without any credentials.
 *
 * This answers a different question from probeModels: does this path exist at
 * all? Some services authenticate before routing, in which case an invalid key
 * hides a wrong path behind a 401 and the 404 never surfaces. Asking with no
 * key at all is the only way to tell those two orders apart.
 *
 * @param {{ baseUrl: string, timeoutMs?: number, fetchImpl?: typeof fetch }} options
 */
export async function probeRoute(options) {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  const normalized = normalizeBaseUrl(options.baseUrl);
  if (normalized.error) {
    return { reached: false, error: normalized.error, status: 0, ms: 0, authFirst: false };
  }

  const started = Date.now();
  let response;
  try {
    response = await fetchImpl(normalized.baseUrl + '/models', {
      method: 'GET',
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    return { reached: false, error: classifyFailure(error), status: 0, ms: Date.now() - started, authFirst: false };
  }

  await readLimited(response);

  return {
    reached: true,
    error: null,
    status: response.status,
    ms: Date.now() - started,
    // A 401/403 with no credentials means the request was rejected before the
    // router could answer, so this result says nothing about the path. Only a
    // 404 is proof that the path does not exist; a 200 is proof that it does.
    rejectedBeforeRouting: response.status === 401 || response.status === 403,
  };
}
