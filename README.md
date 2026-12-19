# dsh-smart-retry

Response-body-aware LLM request retry for DeepSeek Harness.

## Why

The built-in `@deepseek-ai/dsh-llm-retry` executor decides purely on the
provider-neutral `LlmFailure.code`. Relay gateways that multiplex many upstreams
collapse distinct causes onto the same HTTP status, so a **terminal** bad
credential and a **transient** "no upstream channel" can both arrive as `AUTH`
or `SERVER`. A code-only policy then either gives up on something that would
clear, or retries something that never will.

This plugin reads the provider's raw error body — which the pi-ai adapter keeps
verbatim in `LlmFailure.message` as `openai API error (503): {"code":"…"}` — and
routes on the upstream machine code.

## Rules

The first matching rule wins; terminal rules are listed first so a wrapper code
such as `upstream_error` cannot mask a permanent cause in the same body. A
failure that matches no rule is delegated to the layers below, so the
provider's own `retryPolicy` still applies. A failure that *does* match a
terminal rule, or one whose retry budget is exhausted, ends the step without
asking the layers below — otherwise the native retry policy could still retry a
request this plugin decided was pointless.

| Default rule | Signal | Action |
| --- | --- | --- |
| invalid-credential | `invalid_access_key`, `invalid_api_key`, … | fail fast |
| no-upstream-channel | `no_available_candidate`, `model_not_available`, … | retry |
| upstream-overloaded | `upstream_error`, `upstream_sse_stream_failed`, … | retry |
| quota-exhausted | `insufficient_quota`, `insufficient_balance`, … | fail fast |
| no-plan-subscription | message: `no active step plan subscription` | fail fast |

## Settings page

This plugin ships its own page instead of the schema-generated form. Open
**插件**, pick `dsh-smart-retry`, then the `smart-retry` row; the page renders the
global fields plus the ordered `rules` list (`upstreamCodes` /
`messagePatterns` / `codes` / `statuses` / `action`, and the optional per-rule
`maxRetries` / `initialDelayMs` / `maxDelayMs` overrides).

The browser half reads and writes the Host-owned config form the page provides,
so validation, revision fencing, and the reload after a refused write stay with
the Host. Only the fields you changed are sent. Edits are re-read on every retry
decision, so a rule change applies to the next failure without restarting DSH.
Leaving `rules` empty keeps the built-in defaults in force, and saving without
touching the rules never writes them into your profile.

## Configuration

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

Each rule accepts `upstreamCodes`, `messagePatterns`, `codes` (provider-neutral
failure codes), `statuses`, `action`, and optional per-rule `maxRetries` /
`initialDelayMs` / `maxDelayMs`.

## Who owns a retry

`dsh-llm-retry` registers first and decides before this plugin ever runs, so the
two cannot both "have" a retry decision. `mode` states which one owns it:

| Mode | This plugin answers for | Unmatched failures |
| --- | --- | --- |
| `supplement` (default) | only the rules it matches | fall through to the native policy |
| `exclusive` | every failure | end the step; nothing else retries |

Either way a matched terminal rule (`action: fail`) and an exhausted budget are
final: the listener returns without calling `next()`, which in a Cordis
waterfall is decisive, so the native executor cannot turn a bad API key or an
exhausted budget back into a retry.

Use `supplement` when you only want to catch upstream codes the native policy
gets wrong. Use `exclusive` when you want this plugin's budget and rules to be
the whole retry story for the providers it handles.

## Seeing a retry

With `emitRetryEvents` on, every retry this plugin schedules is recorded as the
same `llm/retry` / `llm/retry-started` pair the native executor writes, so the
chat renders one retry node with the attempt number, the failure, and the wait,
instead of the conversation appearing to stall. The events are display only: if
recording fails, the retry still happens.
