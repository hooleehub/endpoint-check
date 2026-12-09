/**
 * The CLI-facing check, built on the shared probe layer.
 *
 * probe.mjs decides what a single request means; this file decides what the
 * sequence of requests means and shapes it for a terminal. The website's worker
 * imports probe.mjs directly, so both surfaces agree on every diagnosis.
 */

import { diagnose, probeModels, probeRoute, probeStream } from './probe.mjs';

export { countModels, diagnose, isBlockedHostname, normalizeBaseUrl } from './probe.mjs';
export { probeModels, probeRoute, probeStream } from './probe.mjs';

/**
 * Run every check against one endpoint.
 *
 * @param {{
 *   baseUrl: string,
 *   apiKey: string,
 *   model?: string,
 *   timeoutMs?: number,
 *   fetchImpl?: typeof fetch,
 * }} options
 */
export async function checkEndpoint(options) {
  const steps = [];
  const models = await probeModels(options);

  if (models.error === 'invalid-url' || models.error === 'invalid-scheme' ||
      models.error === 'invalid-credentials' || models.error === 'blocked-host' ||
      models.error === 'endpoint-not-base') {
    steps.push({ id: 'format', ok: false, detail: models.error });
    return { ok: false, verdict: models.error, steps, baseUrl: null, modelCount: 0 };
  }

  const baseUrl = models.normalized?.baseUrl ?? null;
  steps.push({ id: 'format', ok: true, detail: baseUrl });

  if (models.error === 'missing-key') {
    steps.push({ id: 'auth', ok: false, detail: 'missing-key' });
    return { ok: false, verdict: 'auth', steps, baseUrl, modelCount: 0 };
  }

  if (!models.reached) {
    steps.push({ id: 'reach', ok: false, detail: models.error, ms: models.ms });
    return { ok: false, verdict: models.error, steps, baseUrl, modelCount: 0 };
  }

  let verdict = diagnose(models);
  steps.push({ id: 'reach', ok: true, status: models.status, ms: models.ms, detail: 'HTTP ' + models.status });
  steps.push({
    id: 'models',
    ok: models.ok,
    status: models.status,
    count: models.modelCount,
    detail: models.ok ? 'HTTP 200' : 'HTTP ' + models.status,
  });

  // An invalid key can hide a wrong path: services that authenticate before
  // routing answer 401 for every URL. Ask once with no credentials at all —
  // that request is judged by the router, not the auth middleware.
  if (!models.ok && (models.status === 401 || models.status === 403)) {
    const route = await probeRoute(options);
    if (route.reached && route.status === 404) {
      verdict = 'path';
      steps.push({
        id: 'route',
        ok: false,
        status: 404,
        detail: 'without credentials: 404 — the path is wrong as well as the key',
      });
    } else if (route.reached && route.rejectedBeforeRouting) {
      steps.push({
        id: 'route',
        ok: false,
        status: route.status,
        detail: 'without credentials: ' + route.status + ' — rejected before routing; this says nothing about the path',
      });
    } else if (route.reached) {
      steps.push({ id: 'route', ok: true, status: route.status, detail: 'without credentials: HTTP ' + route.status });
    }
  }

  const summary = { ok: verdict === 'ok', verdict, steps, baseUrl, modelCount: models.modelCount };
  if (verdict !== 'ok') return summary;
  if (!options.model) return summary;

  const stream = await probeStream({ ...options, model: options.model });

  if (!stream.reached) {
    steps.push({ id: 'stream', ok: false, detail: stream.error });
    return { ...summary, ok: false, verdict: stream.error === 'timeout' ? 'timeout' : 'stream', steps };
  }
  if (stream.status < 200 || stream.status >= 300) {
    steps.push({
      id: 'stream',
      ok: false,
      status: stream.status,
      detail: 'HTTP ' + stream.status + (stream.head ? ': ' + stream.head.slice(0, 200) : ''),
    });
    return { ...summary, ok: false, verdict: 'stream', steps };
  }
  if (!stream.sse) {
    steps.push({ id: 'stream', ok: false, detail: 'no SSE chunk received' });
    return { ...summary, ok: false, verdict: 'stream', steps };
  }

  steps.push({ id: 'stream', ok: true, detail: 'first chunk in ' + stream.firstChunkMs + ' ms', firstChunkMs: stream.firstChunkMs });
  return { ...summary, ok: true, verdict: 'ok', steps };
}
