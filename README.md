# openai-endpoint-check

Verify an OpenAI-compatible endpoint in one command — reachability, key validity, model list, and streaming support — and get an explicit **diagnosis** instead of a bare status code.

Zero dependencies. Node >= 18. Works against any OpenAI-compatible service: a vendor API, a self-hosted gateway, or a relay.

```
npx openai-endpoint-check --base-url https://api.example.com --api-key sk-xxx --model gpt-4o-mini
```

## Why this exists

Three different problems look identical from the client side, and they have three different fixes:

| What you see | What it actually means | What to change |
| --- | --- | --- |
| `404` | base_url is wrong — usually a missing `/v1`, or a full endpoint pasted in | `base_url` stops at `/v1`; the SDK appends `/chat/completions` |
| `401` | The key is wrong, expired, or copied with a trailing newline | Use a fresh key |
| `429` | You are being throttled (RPM or TPM) | Lower concurrency or add backoff — rotating keys does nothing |
| `402` | Out of balance | Not an auth problem; check the account |
| `5xx` | The upstream is broken | Retry later; not your side |

Most integration time is lost guessing between these. This tool makes the distinction explicit, exits with a distinct code for each, and prints the one next step that applies.

## Install

Nothing to install — run it with `npx`:

```bash
npx openai-endpoint-check --base-url https://api.example.com --api-key sk-xxx
```

Or install globally:

```bash
npm install -g openai-endpoint-check
```

## Usage

```bash
# Minimum: reachability and key validity
openai-endpoint-check --base-url https://api.example.com --api-key sk-xxx

# Also test streaming with a specific model
openai-endpoint-check --base-url https://api.example.com --api-key sk-xxx --model gpt-4o-mini

# Read both from the environment, the same variables OpenAI clients use
OPENAI_BASE_URL=https://api.example.com/v1 OPENAI_API_KEY=sk-xxx openai-endpoint-check

# Machine-readable
openai-endpoint-check --base-url https://api.example.com --api-key sk-xxx --json | jq .verdict
```

### Options

| Flag | Description |
| --- | --- |
| `--base-url <url>` | Endpoint base URL. Falls back to `OPENAI_BASE_URL`. |
| `--api-key <key>` | API key. Falls back to `OPENAI_API_KEY`. |
| `--model <name>` | Also test streaming with this model. Falls back to `OPENAI_MODEL`. |
| `--timeout <ms>` | Per-request timeout. Default `15000`. |
| `--json` | Machine-readable output. |
| `--quiet` | Only print the verdict line. |
| `--no-color` | Disable ANSI colors. |

Set `CHECK_LANG=zh-CN` for Chinese output; otherwise the language follows `LANG`.

## Output

Passing, with streaming confirmed:

```
  endpoint check v1.0.0

  ✓ base_url  https://api.example.com/v1
  ✓ reach     HTTP 200 in 132 ms
  ✓ models    HTTP 200 in 132 ms (54 models)
  ✓ stream    first chunk in 210 ms

  PASS  Endpoint is ready. Address, key, and protocol all line up.
```

Failing, with the one fix that applies:

```
  endpoint check v1.0.0

  ✓ base_url  https://api.openai.com/v1
  ✓ reach     HTTP 401 in 1130 ms
  ✗ models    HTTP 401
  ✗ path      without credentials: 401 — rejected before routing; this says nothing about the path

  FAIL  Authentication failed (401/403). Use a fresh key, without stray whitespace.

  Copy a fresh key from the console; confirm no stray whitespace.
  Test with curl once to rule out the client.
```

That `path` line is the reason this tool exists. When auth fails, it repeats the
request **with no credentials at all**, because that request is judged by the
router instead of the auth middleware. If the unauthenticated attempt comes back
`404`, your path is wrong too — a new key would not have fixed it. If it comes
back `401`, the service authenticates before routing and this run can tell you
nothing about the path either way.

## Exit codes

Stable, so this can gate a deploy or a smoke test:

| Code | Meaning |
| --- | --- |
| `0` | All checks passed |
| `1` | Unreachable, timed out, or invalid address |
| `2` | Authentication failed (401 / 403 / missing key) |
| `3` | Wrong path — usually a missing `/v1` in `base_url` (404), or a full endpoint pasted in |
| `4` | Streaming unsupported or broken |
| `5` | Throttled (429), out of balance (402), or upstream error (5xx) |
| `64` | Bad command-line usage |

## Use in CI

```yaml
- name: Smoke-test the model endpoint
  run: npx openai-endpoint-check --base-url "${{ secrets.LLM_BASE_URL }}" --api-key "${{ secrets.LLM_API_KEY }}"
```

A non-zero exit fails the job. Because the codes are distinct, a 401 from a rotated secret is distinguishable from a 404 caused by a bad `base_url` in a config change.

## Node API

```js
import { checkEndpoint } from 'openai-endpoint-check';

const result = await checkEndpoint({
  baseUrl: 'https://api.example.com',
  apiKey: process.env.OPENAI_API_KEY,
  model: 'gpt-4o-mini',
});

console.log(result.verdict);  // 'ok' | 'auth' | 'path' | 'rate' | 'timeout' | ...
console.log(result.steps);    // per-step detail with status codes and timings
```

`normalizeBaseUrl` and `isBlockedHostname` are exported too if you only need the address logic.

If you already have your own reporting, import the probe layer directly — it does one request and returns one structured result, with no formatting:

```js
import { probeModels, probeStream, diagnose } from 'openai-endpoint-check/probe';

const probe = await probeModels({ baseUrl: 'https://api.example.com', apiKey: 'sk-xxx' });
console.log(probe.status, probe.modelCount, diagnose(probe));  // 200 54 'ok'
```

`src/probe.mjs` has no imports and uses only Web-standard APIs, so it runs unchanged on Node, Deno, Bun, and Cloudflare Workers. The web version below is running this exact file.

## FAQ

**Should base_url include `/v1`?**
Yes. The OpenAI SDK appends `/chat/completions` and `/models` itself, so `base_url` must end at `/v1`. Writing `https://api.example.com/v1/chat/completions` produces `https://api.example.com/v1/chat/completions/chat/completions` and always fails. This tool accepts a bare host and appends `/v1` for you.

**How do I tell whether an OpenAI API key is valid?**
Call exactly one endpoint: `GET {base_url}/models` with `Authorization: Bearer <key>`. A `200` with a `data` array means the key is valid and the address is an OpenAI-compatible endpoint. That is precisely what the `models` step does.

**Why did I get 401 when I expected 404?**
Most vendors check authentication before routing. With an invalid key you get `401` regardless of the path, so a path problem stays hidden until the key is valid. Get a working key first; only then does `404` mean what you think it means.

**Is 429 a key problem?**
No. `429` means rate limited — requests per minute (RPM) or tokens per minute (TPM) exceeded. Rotating keys does not help. Lower concurrency, add exponential backoff, or move to a higher tier.

**What does the `path` step mean?**
When the authenticated request fails with 401 or 403, the tool repeats it without credentials. That second request is answered by the router, not the auth middleware, so it can reveal a path that the invalid key was hiding. A `404` there means the path is wrong as well as the key. A `401` there means the service authenticates before routing, and no status code can settle the path question — you need a working key.

**Which model should I pass to `--model`?**
Any model the endpoint actually serves. If you are unsure, run once without `--model` — the `models` step reports how many models the endpoint exposes, which confirms the key is fine even if you skip the streaming test.

**Does it work with self-hosted gateways (LiteLLM, one-api, new-api, Ollama)?**
Yes, as long as they expose an OpenAI-compatible `/v1`. Point `--base-url` at the gateway.

## Web version

The same checks are available as a browser tool — no install, runs the probe from the edge so the key never sits in your shell history: **https://www.yongaile.com/tools/endpoint-check/**

## Related

- [What base_url should actually be](https://www.yongaile.com/guides/openai-sdk-base-url/)
- [OpenAI-compatible error codes reference](https://www.yongaile.com/guides/openai-error-codes/)
- [SSE stream truncated, timed out, or stuck](https://www.yongaile.com/guides/stream-timeout-truncated/)

## License

MIT
