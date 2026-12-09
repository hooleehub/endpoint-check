import assert from 'node:assert/strict';
import test from 'node:test';

import { checkEndpoint } from '../src/check.mjs';
import { countModels, diagnose, normalizeBaseUrl, probeModels, probeRoute, probeStream } from '../src/probe.mjs';

const jsonResponse = (payload, status = 200) =>
  new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } });

test('probeModels returns the normalized base, model count, and raw body', async () => {
  const result = await probeModels({
    baseUrl: 'https://api.example.com',
    apiKey: 'sk-test',
    fetchImpl: async (url, init) => {
      assert.equal(url, 'https://api.example.com/v1/models');
      assert.equal(init.headers.authorization, 'Bearer sk-test');
      return jsonResponse({ data: [{ id: 'a' }, { id: 'b' }] });
    },
  });

  assert.equal(result.reached, true);
  assert.equal(result.status, 200);
  assert.equal(result.modelCount, 2);
  assert.equal(result.normalized.baseUrl, 'https://api.example.com/v1');
  assert.match(result.body, /"data"/);
});

test('probeModels carries the diagnosis inputs for a 404 without throwing', async () => {
  const result = await probeModels({
    baseUrl: 'https://api.example.com',
    apiKey: 'sk-test',
    fetchImpl: async () => jsonResponse({ error: 'nope' }, 404),
  });

  assert.equal(result.reached, true);
  assert.equal(result.status, 404);
  assert.equal(diagnose(result), 'path');
});

test('probeModels never calls fetch for a blocked or malformed address', async () => {
  for (const [baseUrl, expected] of [
    ['http://127.0.0.1:8080', 'blocked-host'],
    ['https://api.example.com/v1/models', 'endpoint-not-base'],
    ['ftp://api.example.com', 'invalid-scheme'],
    ['nonsense', 'invalid-url'],
  ]) {
    let called = false;
    const result = await probeModels({
      baseUrl,
      apiKey: 'sk-test',
      fetchImpl: async () => {
        called = true;
        return jsonResponse({});
      },
    });
    assert.equal(result.error, expected, baseUrl);
    assert.equal(called, false, baseUrl);
  }
});

test('probeModels reports a missing key as its own error, not as auth', async () => {
  const result = await probeModels({ baseUrl: 'https://api.example.com', apiKey: '  ' });
  assert.equal(result.error, 'missing-key');
  assert.equal(result.reached, false);
});

test('probeStream detects an SSE frame and stops reading early', async () => {
  let frames = 0;
  const result = await probeStream({
    baseUrl: 'https://api.example.com',
    apiKey: 'sk-test',
    model: 'gpt-4o-mini',
    fetchImpl: async (url, init) => {
      assert.equal(url, 'https://api.example.com/v1/chat/completions');
      assert.equal(JSON.parse(init.body).stream, true);
      assert.equal(JSON.parse(init.body).model, 'gpt-4o-mini');
      return new Response(
        new ReadableStream({
          pull(controller) {
            frames += 1;
            if (frames > 50) {
              controller.close();
              return;
            }
            controller.enqueue(new TextEncoder().encode('data: {"choices":[]}\n\n'));
          },
        }),
        { status: 200, headers: { 'content-type': 'text/event-stream' } }
      );
    },
  });

  assert.equal(result.reached, true);
  assert.equal(result.sse, true);
  assert.equal(result.contentType.includes('event-stream'), true);
  assert.ok(frames < 50, 'should stop pulling once an SSE frame is seen');
});

test('probeStream flags a JSON reply as not streaming', async () => {
  const result = await probeStream({
    baseUrl: 'https://api.example.com',
    apiKey: 'sk-test',
    model: 'gpt-4o-mini',
    fetchImpl: async () => jsonResponse({ choices: [{ message: { content: 'hi' } }] }),
  });

  assert.equal(result.reached, true);
  assert.equal(result.sse, false);
});

test('probeStream requires a model name', async () => {
  const result = await probeStream({ baseUrl: 'https://api.example.com', apiKey: 'sk-test', model: '' });
  assert.equal(result.error, 'missing-model');
});

test('probeRoute sends no credentials and reports a missing path as 404', async () => {
  const result = await probeRoute({
    baseUrl: 'https://api.example.com/v1',
    fetchImpl: async (url, init) => {
      assert.equal(url, 'https://api.example.com/v1/models');
      assert.equal(init.headers.authorization, undefined);
      return jsonResponse({ error: 'not found' }, 404);
    },
  });

  assert.equal(result.status, 404);
  assert.equal(result.rejectedBeforeRouting, false);
});

test('probeRoute flags a pre-routing rejection, which says nothing about the path', async () => {
  for (const status of [401, 403]) {
    const result = await probeRoute({
      baseUrl: 'https://api.example.com/v1',
      fetchImpl: async () => jsonResponse({ error: 'unauthorized' }, status),
    });
    assert.equal(result.status, status);
    assert.equal(result.rejectedBeforeRouting, true, 'HTTP ' + status + ' must not be read as "path exists"');
  }
});

test('checkEndpoint reclassifies 401 as a path problem when the unauthenticated probe 404s', async () => {
  const result = await checkEndpoint({
    baseUrl: 'https://api.example.com/doubled/v1',
    apiKey: 'sk-bad',
    fetchImpl: async (url, init) => {
      // With a key: auth rejects first. Without one: the router answers and the
      // path does not exist.
      if (init.headers.authorization) return jsonResponse({ error: 'invalid key' }, 401);
      return jsonResponse({ error: 'not found' }, 404);
    },
  });

  assert.equal(result.verdict, 'path');
  assert.equal(result.ok, false);
  const routeStep = result.steps.find((step) => step.id === 'route');
  assert.ok(routeStep, 'the route step should be reported');
  assert.equal(routeStep.status, 404);
});

test('checkEndpoint keeps the auth verdict when the unauthenticated probe is also 401', async () => {
  const result = await checkEndpoint({
    baseUrl: 'https://api.example.com',
    apiKey: 'sk-bad',
    fetchImpl: async () => jsonResponse({ error: 'unauthorized' }, 401),
  });

  assert.equal(result.verdict, 'auth');
  const routeStep = result.steps.find((step) => step.id === 'route');
  assert.ok(routeStep);
  assert.equal(routeStep.ok, false);
});

test('countModels tolerates malformed and unexpected payloads', () => {
  assert.equal(countModels('{"data":[1,2,3]}'), 3);
  assert.equal(countModels('{"data":"not-an-array"}'), 0);
  assert.equal(countModels('<html>502</html>'), 0);
  assert.equal(countModels(''), 0);
});

test('normalizeBaseUrl keeps a path prefix and never doubles /v1', () => {
  assert.equal(normalizeBaseUrl('https://api.example.com/gw/v1/').baseUrl, 'https://api.example.com/gw/v1');
  assert.equal(normalizeBaseUrl('https://api.example.com/gw/v1/chat').baseUrl, 'https://api.example.com/gw/v1/chat');
});
