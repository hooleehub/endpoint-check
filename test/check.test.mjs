import assert from 'node:assert/strict';
import test from 'node:test';

import {
  checkEndpoint,
  diagnose,
  isBlockedHostname,
  normalizeBaseUrl,
} from '../src/check.mjs';

test('normalizeBaseUrl appends /v1 when the bare host is given', () => {
  const result = normalizeBaseUrl('https://api.example.com');
  assert.equal(result.baseUrl, 'https://api.example.com/v1');
  assert.equal(result.origin, 'https://api.example.com');
  assert.equal(result.hostname, 'api.example.com');
});

test('normalizeBaseUrl keeps an existing /v1 and strips trailing slashes', () => {
  assert.equal(normalizeBaseUrl('https://api.example.com/v1/').baseUrl, 'https://api.example.com/v1');
  assert.equal(normalizeBaseUrl('https://api.example.com/v1').baseUrl, 'https://api.example.com/v1');
});

test('normalizeBaseUrl keeps a path prefix before /v1', () => {
  assert.equal(normalizeBaseUrl('https://api.example.com/proxy/v1/').baseUrl, 'https://api.example.com/proxy/v1');
});

test('normalizeBaseUrl rejects non-http schemes', () => {
  assert.equal(normalizeBaseUrl('ftp://api.example.com').error, 'invalid-scheme');
});

test('normalizeBaseUrl rejects unparsable input', () => {
  assert.equal(normalizeBaseUrl('not a url').error, 'invalid-url');
});

test('normalizeBaseUrl rejects credentials embedded in the URL', () => {
  assert.equal(normalizeBaseUrl('https://user:pass@api.example.com/v1').error, 'invalid-credentials');
});

test('normalizeBaseUrl rejects a full endpoint pasted as base_url', () => {
  assert.equal(
    normalizeBaseUrl('https://api.example.com/v1/chat/completions').error,
    'endpoint-not-base'
  );
  assert.equal(normalizeBaseUrl('https://api.example.com/v1/models').error, 'endpoint-not-base');
});

test('normalizeBaseUrl does not double-append /v1 when the path already has it', () => {
  assert.equal(normalizeBaseUrl('https://api.example.com/v1/chat').baseUrl, 'https://api.example.com/v1/chat');
});

test('isBlockedHostname covers loopback, private, and metadata ranges', () => {
  for (const host of [
    'localhost',
    '127.0.0.1',
    '10.1.2.3',
    '172.16.0.1',
    '192.168.1.9',
    '169.254.169.254',
    '::1',
    'metadata.google.internal',
    'box.internal',
  ]) {
    assert.equal(isBlockedHostname(host), true, host + ' should be blocked');
  }
  for (const host of ['api.example.com', '8.8.8.8', '203.0.113.7']) {
    assert.equal(isBlockedHostname(host), false, host + ' should be allowed');
  }
});

test('diagnose maps each status to one verdict', () => {
  assert.equal(diagnose({ reached: true, status: 200 }), 'ok');
  assert.equal(diagnose({ reached: true, status: 401 }), 'auth');
  assert.equal(diagnose({ reached: true, status: 403 }), 'auth');
  assert.equal(diagnose({ reached: true, status: 404 }), 'path');
  assert.equal(diagnose({ reached: true, status: 402 }), 'balance');
  assert.equal(diagnose({ reached: true, status: 429 }), 'rate');
  assert.equal(diagnose({ reached: true, status: 503 }), 'upstream');
  assert.equal(diagnose({ reached: false, error: 'timeout' }), 'timeout');
  assert.equal(diagnose({ reached: false, error: 'network' }), 'unreachable');
});

const jsonResponse = (payload, status = 200) =>
  new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } });

test('checkEndpoint passes when models responds 200', async () => {
  const seen = [];
  const result = await checkEndpoint({
    baseUrl: 'https://api.example.com',
    apiKey: 'sk-test',
    fetchImpl: async (url, init) => {
      seen.push({ url, auth: init.headers.authorization });
      return jsonResponse({ data: [{ id: 'a' }, { id: 'b' }, { id: 'c' }] });
    },
  });

  assert.equal(result.ok, true);
  assert.equal(result.verdict, 'ok');
  assert.equal(result.modelCount, 3);
  assert.equal(seen[0].url, 'https://api.example.com/v1/models');
  assert.equal(seen[0].auth, 'Bearer sk-test');
});

test('checkEndpoint reports path problems on 404, not auth problems', async () => {
  const result = await checkEndpoint({
    baseUrl: 'https://api.example.com/wrong-path',
    apiKey: 'sk-test',
    fetchImpl: async () => jsonResponse({ error: 'not found' }, 404),
  });

  assert.equal(result.ok, false);
  assert.equal(result.verdict, 'path');
});

test('checkEndpoint reports auth problems on 401', async () => {
  const result = await checkEndpoint({
    baseUrl: 'https://api.example.com',
    apiKey: 'sk-bad',
    fetchImpl: async () => jsonResponse({ error: 'invalid key' }, 401),
  });

  assert.equal(result.verdict, 'auth');
});

test('checkEndpoint reports throttling on 429', async () => {
  const result = await checkEndpoint({
    baseUrl: 'https://api.example.com',
    apiKey: 'sk-test',
    fetchImpl: async () => jsonResponse({ error: 'rate limited' }, 429),
  });

  assert.equal(result.verdict, 'rate');
});

test('checkEndpoint reports unreachable when fetch throws', async () => {
  const result = await checkEndpoint({
    baseUrl: 'https://api.example.com',
    apiKey: 'sk-test',
    fetchImpl: async () => {
      throw new TypeError('fetch failed');
    },
  });

  assert.equal(result.verdict, 'unreachable');
});

test('checkEndpoint reports timeout distinctly from unreachable', async () => {
  const result = await checkEndpoint({
    baseUrl: 'https://api.example.com',
    apiKey: 'sk-test',
    fetchImpl: async () => {
      const error = new Error('timed out');
      error.name = 'TimeoutError';
      throw error;
    },
  });

  assert.equal(result.verdict, 'timeout');
});

test('checkEndpoint refuses loopback targets without calling fetch', async () => {
  let called = false;
  const result = await checkEndpoint({
    baseUrl: 'http://127.0.0.1:8080',
    apiKey: 'sk-test',
    fetchImpl: async () => {
      called = true;
      return jsonResponse({});
    },
  });

  assert.equal(result.verdict, 'blocked-host');
  assert.equal(called, false);
});

test('checkEndpoint rejects a missing key before any request', async () => {
  let called = false;
  const result = await checkEndpoint({
    baseUrl: 'https://api.example.com',
    apiKey: '   ',
    fetchImpl: async () => {
      called = true;
      return jsonResponse({});
    },
  });

  assert.equal(result.verdict, 'auth');
  assert.equal(called, false);
});

test('checkEndpoint confirms streaming when SSE arrives', async () => {
  const result = await checkEndpoint({
    baseUrl: 'https://api.example.com',
    apiKey: 'sk-test',
    model: 'gpt-4o-mini',
    fetchImpl: async (url) => {
      if (url.endsWith('/models')) return jsonResponse({ data: [{ id: 'gpt-4o-mini' }] });
      return new Response('data: {"choices":[{"delta":{"content":"p"}}]}\n\n', {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    },
  });

  assert.equal(result.ok, true);
  assert.equal(result.verdict, 'ok');
  const stream = result.steps.find((step) => step.id === 'stream');
  assert.equal(stream.ok, true);
});

test('checkEndpoint flags a stream that returns JSON instead of SSE', async () => {
  const result = await checkEndpoint({
    baseUrl: 'https://api.example.com',
    apiKey: 'sk-test',
    model: 'gpt-4o-mini',
    fetchImpl: async (url) => {
      if (url.endsWith('/models')) return jsonResponse({ data: [{ id: 'gpt-4o-mini' }] });
      return jsonResponse({ choices: [{ message: { content: 'hi' } }] });
    },
  });

  assert.equal(result.ok, false);
  assert.equal(result.verdict, 'stream');
});
