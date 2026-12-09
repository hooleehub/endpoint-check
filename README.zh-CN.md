# openai-endpoint-check

一条命令验证 OpenAI 兼容端点：连通性、密钥有效性、模型列表、流式支持——失败时给出**明确诊断**，而不只是一个状态码。

零依赖，Node >= 18。任何 OpenAI 兼容服务都能测：厂商官方、自建网关、中转服务。

```
npx openai-endpoint-check --base-url https://api.example.com --api-key sk-xxx --model gpt-4o-mini
```

## 为什么需要它

三种完全不同的问题，在客户端看起来一模一样，修法却完全相反：

| 你看到的 | 实际含义 | 要改什么 |
| --- | --- | --- |
| `404` | base_url 不对——多数是少了 `/v1`，或把完整接口地址填了进去 | `base_url` 写到 `/v1` 为止，`/chat/completions` 由 SDK 拼 |
| `401` | 密钥无效、过期，或复制时带了换行 | 换一枚新密钥 |
| `429` | 被限流（RPM 或 TPM 超限） | 降并发或加退避重试，换密钥没用 |
| `402` | 余额不足 | 不是鉴权问题，看账户余额 |
| `5xx` | 上游故障 | 稍后重试，不是你这边的问题 |

接入时间基本都浪费在"到底是哪一种"的猜测上。这个工具把区别显式化，每种情况对应一个独立的退出码，并只打印下一步该做的事。

## 安装

无需安装，直接用 `npx`：

```bash
npx openai-endpoint-check --base-url https://api.example.com --api-key sk-xxx
```

或全局安装：

```bash
npm install -g openai-endpoint-check
```

## 用法

```bash
# 最小用法：只测连通性与密钥
openai-endpoint-check --base-url https://api.example.com --api-key sk-xxx

# 加测流式
openai-endpoint-check --base-url https://api.example.com --api-key sk-xxx --model gpt-4o-mini

# 用 OpenAI 客户端同名的环境变量
OPENAI_BASE_URL=https://api.example.com/v1 OPENAI_API_KEY=sk-xxx openai-endpoint-check

# 机器可读
openai-endpoint-check --base-url https://api.example.com --api-key sk-xxx --json | jq .verdict
```

### 参数

| 参数 | 说明 |
| --- | --- |
| `--base-url <url>` | 端点地址，缺省读 `OPENAI_BASE_URL` |
| `--api-key <key>` | 密钥，缺省读 `OPENAI_API_KEY` |
| `--model <name>` | 同时测流式，缺省读 `OPENAI_MODEL` |
| `--timeout <ms>` | 单次请求超时，默认 `15000` |
| `--json` | 输出 JSON |
| `--quiet` | 只打印结论行 |
| `--no-color` | 关闭颜色 |

设 `CHECK_LANG=zh-CN` 输出中文；否则跟随 `LANG`。

## 输出

全部通过，含流式：

```
  endpoint check v1.0.0

  ✓ base_url  https://api.example.com/v1
  ✓ reach     HTTP 200 in 132 ms
  ✓ models    HTTP 200 in 132 ms (54 models)
  ✓ stream    first chunk in 210 ms

  PASS  Endpoint is ready. Address, key, and protocol all line up.
```

失败时，只给那一条适用的修法：

```
  endpoint check v1.0.0

  ✓ base_url  https://api.openai.com/v1
  ✓ reach     HTTP 401 in 1130 ms
  ✗ models    HTTP 401

  FAIL  Authentication failed (401/403). Use a fresh key, without stray whitespace.
```

## 退出码

稳定不变，可直接用来卡 CI：

| 码 | 含义 |
| --- | --- |
| `0` | 全部通过 |
| `1` | 连不上、超时，或地址非法 |
| `2` | 鉴权失败（401 / 403 / 缺密钥） |
| `3` | 路径错误——通常是 `base_url` 少了 `/v1`（404），或填了完整接口地址 |
| `4` | 流式不可用或异常 |
| `5` | 限流（429）、余额不足（402），或上游故障（5xx） |
| `64` | 命令行用法错误 |

## 在 CI 里用

```yaml
- name: Smoke-test the model endpoint
  run: npx openai-endpoint-check --base-url "${{ secrets.LLM_BASE_URL }}" --api-key "${{ secrets.LLM_API_KEY }}"
```

非零退出即失败。因为码是分开的，密钥轮换导致的 401 和配置改坏了 base_url 导致的 404 能区分开。

## Node API

```js
import { checkEndpoint } from 'openai-endpoint-check';

const result = await checkEndpoint({
  baseUrl: 'https://api.example.com',
  apiKey: process.env.OPENAI_API_KEY,
  model: 'gpt-4o-mini',
});

console.log(result.verdict);  // 'ok' | 'auth' | 'path' | 'rate' | 'timeout' | ...
console.log(result.steps);    // 每一步的状态码与耗时
```

只需要地址逻辑时，`normalizeBaseUrl` 和 `isBlockedHostname` 也单独导出。

如果你已经有自己的输出层，可以直接用探测层——一次请求返回一个结构化结果，不含任何排版：

```js
import { probeModels, probeStream, diagnose } from 'openai-endpoint-check/probe';

const probe = await probeModels({ baseUrl: 'https://api.example.com', apiKey: 'sk-xxx' });
console.log(probe.status, probe.modelCount, diagnose(probe));  // 200 54 'ok'
```

`src/probe.mjs` 没有任何 import，只用 Web 标准 API，所以 Node、Deno、Bun、Cloudflare Workers 上都能原样运行。下面那个网页版跑的正是这份文件。

## 常见问题

**base_url 要不要带 `/v1`？**
要。OpenAI SDK 会自己拼 `/chat/completions` 和 `/models`，所以 `base_url` 必须停在 `/v1`。填成 `https://api.example.com/v1/chat/completions` 会拼出 `.../chat/completions/chat/completions`，必然失败。这个工具接受裸域名并自动补 `/v1`。

**怎么判断一个 OpenAI API Key 是否有效？**
只调一个接口：`GET {base_url}/models`，带 `Authorization: Bearer <key>`。返回 `200` 且 `data` 是数组，说明密钥有效、地址也是 OpenAI 兼容端点。这正是 `models` 这一步做的事。

**为什么我以为是 404，实际返回 401？**
多数厂商先鉴权再路由。密钥无效时不管你路径对不对都返回 `401`，所以路径问题会被掩盖，直到密钥有效才暴露。先拿到能用的密钥，`404` 才代表你以为的意思。

**429 是密钥问题吗？**
不是。`429` 表示被限流：每分钟请求数（RPM）或每分钟 token 数（TPM）超限。换密钥无效，只能降并发、加指数退避，或提高额度档位。

**`--model` 该填哪个模型？**
填端点确实提供的任意一个。不确定就先不带 `--model` 跑一次——`models` 这一步会报出端点暴露了多少个模型，即使跳过流式测试，也足以确认密钥没问题。

**自建网关（LiteLLM、one-api、new-api、Ollama）能用吗？**
能，只要它暴露 OpenAI 兼容的 `/v1`。把 `--base-url` 指向网关即可。

## 网页版

同样的检测有浏览器版本，无需安装，探测在边缘节点完成，密钥不会留在你的 shell 历史里：**https://www.yongaile.com/tools/endpoint-check/**

## 相关

- [base_url 到底怎么填](https://www.yongaile.com/guides/openai-sdk-base-url/)
- [OpenAI 兼容接口报错对照表](https://www.yongaile.com/guides/openai-error-codes/)
- [流式响应被截断、超时、卡住](https://www.yongaile.com/guides/stream-timeout-truncated/)

## 许可

MIT
