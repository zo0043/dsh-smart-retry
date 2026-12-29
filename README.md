# dsh-smart-retry

面向 DeepSeek Harness 的响应体感知 LLM 请求重试插件。

## 为什么需要

内置的 `@deepseek-ai/dsh-llm-retry` 执行器只根据与提供商无关的
`LlmFailure.code` 判断。同时复用多个上游的网关会把不同原因归并成同一个 HTTP
状态码，于是**终态**的密钥错误和**瞬时**的“上游无可用通道”可能都表现为 `AUTH`
或 `SERVER`。只看错误码的策略要么放弃本可恢复的请求，要么反复重试永远不会成功
的请求。

本插件会读取提供商返回的原始错误体——pi-ai 适配器会将其原样保留在
`LlmFailure.message` 中，例如 `openai API error (503): {"code":"…"}`——并按
上游机器错误码路由重试决策。

## 规则

插件会扫描响应体中包含的**每一个** `code` / `type` 字符串；只要**任意一个**
候选值命中规则，该规则就生效。终态规则排在前面，因此同一响应体里的包装错误码
（例如 `upstream_error`）不会掩盖永久性原因（例如 `invalid_access_key`）。
没有命中任何规则的失败会交给下层处理，提供商的 `retryPolicy` 仍然生效。命中
终态规则或重试预算已耗尽的失败则直接结束本步，不再询问下层，避免原生重试策略
继续重试插件已判定为无意义的请求。

| 默认规则 | 信号 | 动作 |
| --- | --- | --- |
| invalid-credential | `invalid_access_key`、`invalid_api_key` 等 / `Incorrect API key`、`Authentication Fails` | 快速失败 |
| no-upstream-channel | `no_available_candidate`、`model_not_available` 等 / `no available channel` | 重试 |
| upstream-overloaded | `upstream_error`、`upstream_sse_stream_failed` 等 | 重试 |
| quota-exhausted | `insufficient_quota`、`insufficient_balance` 等 / `Insufficient quota` | 快速失败 |
| no-model-access | 报错文本：`You do not have access to model …`（仅 4xx） | 快速失败 |
| no-plan-subscription | 报错文本：`no active step plan subscription` | 快速失败 |

## 重试安全

- **输出后不重放。** 如果当前尝试已经输出可见文本或工具调用（持久化的
  `assistant/attempt` 中已有记录），请求不会被重试；这一点对流式响应在返回
  `200` 后失败尤其重要，重放会重复输出内容并产生重复副作用。
- **不会缩短 `Retry-After`。** 当提供商要求的等待时间超过 `maxDelayMs` 时，
  插件会结束本步，而不会提前重试。
- **预算按步计算。** `maxRetries` 统计单个 step 内的尝试次数，step 或 turn
  结束时释放。

## 运行要求

同时兼容 DSH 0.3 与 DSH 0.4（`>=0.3.0-rc.3 <0.5.0`，已在 `engines.dsh` 中声明）：

- 在 DSH 0.4 中通过 `agent/request-finish` waterfall 钩子与 `remote:commands` 服务工作；
- 在 DSH 0.3 中通过 `agent/request-error` waterfall 钩子、`session/event`（`assistant/message`）成功恢复与 `remote.commands` 服务工作，两条路径共享同一套重试判定、退避合并与熔断器逻辑。

插件要求宿主提供 `@deepseek-ai/cordis`、`@deepseek-ai/dsh-agent`、`@deepseek-ai/dsh-llm`
和 `@deepseek-ai/dsh-settings`；这四项均已声明为 peer dependency。

## 设置页

本插件使用独立配置页，而不是模式自动生成的表单。打开**插件**页，选择
`dsh-smart-retry`，再进入**智能重试**配置页；页面会展示全局字段以及有序的
`rules` 列表（`upstreamCodes` / `messagePatterns` / `codes` / `statuses` /
`action`，以及可选的单条规则覆盖项 `maxRetries` / `initialDelayMs` /
`maxDelayMs`）。

浏览器端读写的是页面提供的、由宿主管理的配置表单，因此校验、基于修订版本的
写入保护，以及写入被拒后的重新读取仍由宿主负责。只会发送你实际改动的字段。
每次重试决策都会重新读取配置，所以修改规则后，下一次失败即可生效，无需重启
DSH。保持 `rules` 为空会继续使用内置默认规则；只保存其他设置、不修改规则时，
不会把规则写入你的 profile。

## 配置

```yaml
- id: smart-retry
  name: dsh-smart-retry
  config:
    mode: supplement
    emitRetryEvents: true
    maxRetries: 8
    initialDelayMs: 2000
    maxDelayMs: 60000
    jitterRatio: 0.2
    rules:
      - label: invalid-credential (terminal)
        upstreamCodes: [invalid_access_key, invalid_api_key]
        action: fail
      - label: no-upstream-channel (transient)
        upstreamCodes: [no_available_candidate]
        action: retry
```

每条规则支持 `upstreamCodes`、`messagePatterns`、`codes`（与提供商无关的
失败码）、`statuses`、`action`，以及可选的单条规则覆盖项 `maxRetries` /
`initialDelayMs` / `maxDelayMs`。

## 谁负责重试

`dsh-llm-retry` 先注册并在本插件之前做决定，因此两者不会同时“拥有”一次重试
决策。`mode` 决定由谁负责：

| 模式 | 本插件负责 | 未命中的失败 |
| --- | --- | --- |
| `supplement`（默认） | 仅负责命中的规则 | 交给原生策略 |
| `exclusive` | 所有失败 | 结束本步，不再由其他策略重试 |

无论哪种模式，命中终态规则（`action: fail`）以及预算耗尽都是最终决定：
监听器直接返回而不调用 `next()`，在 Cordis 的 waterfall 中这是决定性动作，
因此原生执行器无法把无效密钥或已耗尽预算的请求重新变成重试。

只想捕获原生策略判断错误的上游错误码时使用 `supplement`；想让本插件的预算和
规则全权决定所负责提供商的重试行为时使用 `exclusive`。

## 查看重试

会话因可识别的 LLM 接口错误中断后，最新错误下方会出现**加入重试规则并继续**。
点击后，宿主从该会话读取原始错误，优先用上游错误码（包括 Cloudflare `error_name`），必要时用简短错误文本，
并结合 DSH 错误码与 HTTP 状态限定匹配。已有重试规则覆盖时会直接复用，无需再提取指纹；
已有规则明确要求停止时会保留该决定并提示原因。
配置保存成功后，插件向同一个会话发送 `go on`。如果保存失败，会话会显示命令结果。

开启 `emitRetryEvents` 后，本插件安排的每次重试都会记录为与原生执行器相同的
`llm/retry` / `llm/retry-started` 事件对，聊天界面会显示一个重试节点，包含
尝试次数、失败原因和等待时间，避免对话看起来停滞。这些事件只用于展示；即使
记录失败，重试仍会照常进行。

## 开发与验证

GitHub Actions CI（[`.github/workflows/ci.yml`](.github/workflows/ci.yml)）在每次 `push` 与 `pull_request` 上自动执行类型检查、构建产物一致性校验、单元测试与发布包完整性校验。本地可直接运行：

```bash
npm run check
npm run build && git diff --exit-code lib/
npm test
npm run verify:pack
```

其中 `npm run verify:pack` 会生成临时 npm tarball，校验发布文件白名单、`engines.dsh` 版本兼容矩阵与 `cordis.patch.yml` 清单，并在结束后自动清理临时目录。
