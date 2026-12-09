#!/usr/bin/env node
/**
 * openai-endpoint-check — verify an OpenAI-compatible endpoint in one command.
 *
 * Usage:
 *   npx openai-endpoint-check --base-url https://api.example.com --api-key sk-xxx
 *   OPENAI_BASE_URL=... OPENAI_API_KEY=... npx openai-endpoint-check --model gpt-5.2
 *
 * Exit codes are stable so this can gate CI:
 *   0 pass   1 unreachable   2 auth   3 path   4 stream   5 throttled/upstream
 */

import process from 'node:process';
import { checkEndpoint } from '../src/check.mjs';

const VERSION = '1.0.0';

const HELP = `openai-endpoint-check ${VERSION}

Verify an OpenAI-compatible endpoint: reachability, key validity, model list,
and streaming support — with an explicit diagnosis when something fails.

Usage
  openai-endpoint-check [options]

Options
  --base-url <url>    Endpoint base URL. Falls back to OPENAI_BASE_URL.
  --api-key <key>     API key. Falls back to OPENAI_API_KEY.
  --model <name>      Also test streaming with this model. Falls back to OPENAI_MODEL.
  --timeout <ms>      Per-request timeout. Default 15000.
  --json              Machine-readable output.
  --quiet             Only print the verdict line.
  --no-color          Disable ANSI colors.
  -h, --help          Show this help.
  -v, --version       Show the version.

Exit codes
  0  all checks passed
  1  unreachable, timed out, or invalid address
  2  authentication failed (401 / 403 / missing key)
  3  wrong path, usually a missing /v1 in base_url (404)
  4  streaming unsupported or broken
  5  throttled, out of balance, or upstream error

Examples
  openai-endpoint-check --base-url https://api.example.com --api-key sk-xxx
  OPENAI_BASE_URL=https://api.example.com/v1 OPENAI_API_KEY=sk-xxx openai-endpoint-check --model gpt-4o-mini
  openai-endpoint-check --base-url https://api.example.com --api-key sk-xxx --json | jq .verdict
`;

/** @param {string[]} argv */
function parseArgs(argv) {
  const options = {
    baseUrl: process.env.OPENAI_BASE_URL ?? '',
    apiKey: process.env.OPENAI_API_KEY ?? '',
    model: process.env.OPENAI_MODEL ?? '',
    timeoutMs: 15000,
    json: false,
    quiet: false,
    color: process.stdout.isTTY && !process.env.NO_COLOR,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case '--base-url':
      case '--base_url':
        options.baseUrl = argv[++i] ?? '';
        break;
      case '--api-key':
      case '--api_key':
        options.apiKey = argv[++i] ?? '';
        break;
      case '--model':
        options.model = argv[++i] ?? '';
        break;
      case '--timeout':
        options.timeoutMs = Number(argv[++i]);
        break;
      case '--json':
        options.json = true;
        break;
      case '--quiet':
        options.quiet = true;
        break;
      case '--no-color':
        options.color = false;
        break;
      case '-h':
      case '--help':
        process.stdout.write(HELP);
        process.exit(0);
        break;
      case '-v':
      case '--version':
        process.stdout.write(VERSION + '\n');
        process.exit(0);
        break;
      default:
        if (arg.startsWith('--')) {
          process.stderr.write('Unknown option: ' + arg + '\n\n' + HELP);
          process.exit(64);
        }
    }
  }

  return options;
}

const VERDICT_EXIT = {
  ok: 0,
  'invalid-url': 1,
  'invalid-scheme': 1,
  'invalid-credentials': 1,
  'blocked-host': 1,
  'endpoint-not-base': 3,
  unreachable: 1,
  timeout: 1,
  auth: 2,
  path: 3,
  stream: 4,
  rate: 5,
  balance: 5,
  upstream: 5,
  unknown: 5,
};

const VERDICT_TEXT = {
  'zh-CN': {
    ok: '端点可用。地址、密钥、协议都对得上。',
    'invalid-url': '地址不是合法 URL，检查是否漏了 https://。',
    'invalid-scheme': '只支持 http 和 https。',
    'invalid-credentials': '不要把用户名密码写进地址。',
    'blocked-host': '这个地址指向内网或本机，公开端点不该探测这类目标。',
    'endpoint-not-base': 'base_url 填成了完整接口地址。它只该写到 /v1 为止，/chat/completions 由 SDK 自己拼。',
    unreachable: '连不上：域名解析、TLS 握手或网络被拦，都会到这里。',
    timeout: '请求超时。上游没响应，或从这里到上游的线路不通。',
    auth: '鉴权失败（401/403）。换一枚密钥，注意别带上前后空格与换行。',
    path: '路径不对（404）。base_url 要写到 /v1 为止，SDK 会自己拼 /chat/completions。',
    stream: '流式不可用。请求成功但没收到 SSE 数据块，可能不支持 stream:true。',
    rate: '被限流（429）。降到并发或加退避重试，换密钥无效。',
    balance: '余额不足（402）。这不是鉴权问题，先看账户余额。',
    upstream: '上游故障（5xx）。不是你这边的问题，稍后重试。',
    unknown: '返回了预期外的状态码，看上面的 HTTP status。',
  },
  en: {
    ok: 'Endpoint is ready. Address, key, and protocol all line up.',
    'invalid-url': 'Not a valid URL — did you forget https://?',
    'invalid-scheme': 'Only http and https are supported.',
    'invalid-credentials': 'Do not embed credentials in the URL.',
    'blocked-host': 'That address points at a private or loopback host; shared runners must not probe those.',
    'endpoint-not-base': 'base_url points at a full endpoint. It must stop at /v1; the SDK appends /chat/completions.',
    unreachable: 'No connection: DNS failure, TLS failure, or a firewall all land here.',
    timeout: 'Timed out. The upstream did not answer, or the route is blocked.',
    auth: 'Authentication failed (401/403). Use a fresh key, without stray whitespace.',
    path: 'Wrong path (404). base_url must stop at /v1; the SDK appends /chat/completions.',
    stream: 'Streaming unavailable. The request succeeded but no SSE chunk arrived.',
    rate: 'Throttled (429). Lower concurrency or add backoff — rotating keys will not help.',
    balance: 'Insufficient balance (402). Not an auth problem; check the account.',
    upstream: 'Upstream failure (5xx). Not your side; retry shortly.',
    unknown: 'Unexpected status code. See the HTTP status above.',
  },
};

function painter(enabled) {
  const wrap = (code) => (text) => (enabled ? '\u001b[' + code + 'm' + text + '\u001b[0m' : text);
  return {
    dim: wrap('2'),
    bold: wrap('1'),
    green: wrap('32'),
    red: wrap('31'),
    yellow: wrap('33'),
    cyan: wrap('36'),
  };
}

function detectLocale() {
  const forced = (process.env.CHECK_LANG ?? '').toLowerCase();
  if (forced === 'en') return 'en';
  if (forced.startsWith('zh')) return 'zh-CN';
  const lang = (process.env.LANG ?? process.env.LC_ALL ?? '').toLowerCase();
  return lang.startsWith('zh') ? 'zh-CN' : 'en';
}

const STEP_LABEL = {
  format: 'base_url',
  auth: 'api key ',
  reach: 'reach   ',
  models: 'models  ',
  route: 'path    ',
  stream: 'stream  ',
};

/** @param {Awaited<ReturnType<typeof checkEndpoint>>} result */
function renderHuman(result, options) {
  const c = painter(options.color);
  const locale = detectLocale();
  const out = [];

  if (!options.quiet) {
    out.push('');
    out.push('  ' + c.dim('endpoint check') + ' ' + c.dim('v' + VERSION));
    out.push('');
    for (const step of result.steps) {
      const label = STEP_LABEL[step.id] ?? step.id;
      const mark = step.ok ? c.green('✓') : c.red('✗');
      // A failed format step carries an internal error code; the verdict line
      // below already states it in plain language, so do not echo the code.
      if (step.id === 'format' && !step.ok) {
        out.push('  ' + mark + ' ' + c.dim(label));
        continue;
      }
      const detail = step.ms !== undefined ? step.detail + ' in ' + step.ms + ' ms' : step.detail;
      out.push('  ' + mark + ' ' + c.dim(label) + '  ' + detail + (step.count ? ' (' + step.count + ' models)' : ''));
    }
    out.push('');
  }

  const message = VERDICT_TEXT[locale][result.verdict] ?? VERDICT_TEXT[locale].unknown;
  const head = result.ok ? c.green('PASS') : c.red('FAIL');
  out.push('  ' + head + '  ' + message);

  if (!result.ok && !options.quiet) {
    out.push('');
    const fixes = {
      'zh-CN': {
        path: [
          '  先把 base_url 改成以 /v1 结尾，再跑一次。',
          '  例：https://api.example.com/v1',
          '  上面的 path 步骤显示不带密钥也是 404，说明路径确实错了，换密钥解决不了。',
        ],
        auth: ['  到控制台重新复制一枚密钥，确认没有前后空格或换行。', '  用 curl 单独测一次可以排除客户端因素。'],
        rate: ['  降低并发，或加指数退避重试。', '  持续 429 说明额度档位不够。'],
        unreachable: ['  curl -sS -o /dev/null -w "%{http_code}" <base_url>/models 在本机再测一次。'],
        timeout: ['  换一条网络或稍后重试；持续超时多半是线路问题。'],
      },
      en: {
        path: [
          '  Change base_url so it ends at /v1, then run again.',
          '  e.g. https://api.example.com/v1',
          '  The path step above got a 404 without any key, so the path really is wrong — a new key will not help.',
        ],
        auth: ['  Copy a fresh key from the console; confirm no stray whitespace.', '  Test with curl once to rule out the client.'],
        rate: ['  Lower concurrency or add exponential backoff.', '  Persistent 429 means the tier is too small.'],
        unreachable: ['  Retry locally: curl -sS -o /dev/null -w "%{http_code}" <base_url>/models'],
        timeout: ['  Try another network or retry later; repeated timeouts are usually routing.'],
      },
    };
    for (const line of fixes[locale][result.verdict] ?? []) out.push(line);
  }

  out.push('');
  return out.join('\n');
}

async function main() {
  const options = parseArgs(process.argv.slice(2));

  if (!options.baseUrl) {
    process.stderr.write(
      'Missing --base-url (or OPENAI_BASE_URL).\n\n' + HELP
    );
    process.exit(64);
  }

  const result = await checkEndpoint({
    baseUrl: options.baseUrl,
    apiKey: options.apiKey,
    model: options.model || undefined,
    timeoutMs: Number.isFinite(options.timeoutMs) ? options.timeoutMs : 15000,
  });

  if (options.json) {
    process.stdout.write(JSON.stringify({ ok: result.ok, verdict: result.verdict, baseUrl: result.baseUrl, modelCount: result.modelCount, steps: result.steps }, null, 2) + '\n');
  } else {
    process.stdout.write(renderHuman(result, options) + '\n');
  }

  process.exit(VERDICT_EXIT[result.verdict] ?? 1);
}

main().catch((error) => {
  process.stderr.write('Unexpected failure: ' + (error?.message ?? String(error)) + '\n');
  process.exit(70);
});
