/**
 * dsh-smart-retry — response-body-aware retry for DeepSeek Harness.
 *
 * The built-in `llm-retry` executor matches only on the provider-neutral
 * `LlmFailure.code`. Relay gateways collapse distinct upstream causes onto the
 * same HTTP status, so "no upstream channel" (transient) and "bad API key"
 * (terminal) can both surface as AUTH or PI_AI_ERROR. This plugin reads the
 * provider's raw response body — which the pi-ai adapter preserves verbatim in
 * `LlmFailure.message` — and decides per upstream machine code instead.
 *
 * @module dsh-smart-retry
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { Volatile } from '@deepseek-ai/cosmokit'
import type { Agent, RequestFinishAction, RequestFinishPayload } from '@deepseek-ai/dsh-agent'
import { createUserMessage, LLM_FAILURE_CODES } from '@deepseek-ai/dsh-llm'
import type { LlmFailure } from '@deepseek-ai/dsh-llm'
// Type-only: pulls the settings plugin's Context merge (ctx.settings).
import type {} from '@deepseek-ai/dsh-settings'
// The retry events the chat UI renders; declared here because this plugin
// records its own retries in the same shape when the native executor is not the
// one scheduling them.
import type {} from './retry-events.ts'

export const name = 'smart-retry'

/** Only the agent registry is needed: recovery hooks are per-agent events. */
export const inject = ['agents']

/**
 * Failure codes the built-in durable repairs own: `compaction-basic` shrinks the
 * surface for the first, `compaction-image-offload` drops images for the second.
 * Both return a retry from a repaired surface, so this plugin must stay out of
 * their way even when a relay wrapped them in a transient-looking body.
 */
const STRUCTURAL_CODES: ReadonlySet<string> = new Set([
  'CONTEXT_WINDOW_EXCEEDED',
  'IMAGE_OFFLOAD_REQUIRED',
])

/** One classification rule evaluated against a failed attempt. */
export interface RuleConfig {
  /** Rule name, used in logs and diagnostics. */
  label?: string
  /**
   * Upstream machine codes (the `code` field of the provider's JSON error
   * body) that this rule matches. Case-insensitive.
   */
  upstreamCodes?: string[]
  /**
   * Substrings matched against the raw failure message, for gateways that
   * report errors without a machine-readable `code`.
   */
  messagePatterns?: string[]
  /**
   * Provider-neutral failure codes this rule may act on. When omitted the rule
   * applies to every code.
   */
  codes?: string[]
  /**
   * HTTP statuses this rule may act on. When omitted the rule applies to every
   * status.
   */
  statuses?: number[]
  /** Whether a match under this rule is retried. */
  action: 'retry' | 'fail'
  /** Override the global maximum retries for this rule. */
  maxRetries?: number
  /** Override the global initial backoff delay (ms) for this rule. */
  initialDelayMs?: number
  /** Override the global maximum backoff delay (ms) for this rule. */
  maxDelayMs?: number
}

export interface Config {
  /** Turn the plugin on. When false every failure passes through untouched. */
  enabled?: boolean
  /**
   * Who owns retry decisions. `supplement` only answers for matched rules and
   * leaves everything else to the native retry policy; `exclusive` takes over,
   * so an unmatched failure ends the step instead of being retried elsewhere.
   */
  mode?: 'supplement' | 'exclusive'
  /** Only handle failures from these provider routes. Empty means every provider. */
  providers?: string[]
  /** Record each retry as an `llm/retry` event so the chat UI can show it. */
  emitRetryEvents?: boolean
  /** Maximum eligible retries per step, counted by this plugin's own ledger. */
  maxRetries?: number
  /** First locally scheduled delay in milliseconds. */
  initialDelayMs?: number
  /** Ceiling for any locally scheduled delay in milliseconds. */
  maxDelayMs?: number
  /** Symmetric random multiplier range around one (0 disables jitter). */
  jitterRatio?: number
  /** Honor a provider-supplied `Retry-After` when it is below `maxDelayMs`. */
  respectRetryAfter?: boolean
  /**
   * Coalesce retry delays across concurrent agents/sessions hitting transient
   * failures on the same provider so Hive seats do not trigger a retry storm.
   */
  coalesceProviderBackoff?: boolean
  /**
   * Consecutive transient failures on the same provider before opening the
   * circuit breaker and failing fast. Set to `0` (default) to disable.
   */
  circuitBreakerThreshold?: number
  /**
   * Milliseconds an open provider circuit breaker stays open before admitting
   * a single half-open recovery probe.
   */
  circuitBreakerCooldownMs?: number
  /**
   * Ordered rules; the first match wins. An unmatched failure is delegated to
   * the layers below, so the configured `retryPolicy` still applies.
   */
  rules?: RuleConfig[]
}

const ruleSchema: z<RuleConfig> = z.object({
  label: z.string().description('规则名称，出现在日志里，方便排查是哪条规则生效'),
  upstreamCodes: z.array(z.string()).description(
    '上游返回体里的 code 字段（最关键）。例如 no_available_candidate、invalid_access_key。大小写不敏感',
  ),
  messagePatterns: z.array(z.string()).description(
    '报错文本里的子串，用于返回体不含 code 的网关。例如 no active step plan subscription',
  ),
  codes: z.array(z.string()).description('DSH 内部错误码，如 AUTH、SERVER、PI_AI_ERROR。留空表示不限'),
  statuses: z.array(z.number().step(1).min(100).max(599))
    .description('HTTP 状态码，如 401、503。留空表示不限'),
  action: z.union([z.const('retry'), z.const('fail')])
    .required()
    .description('retry = 退避后重试；fail = 结束本步，不再交给下层重试'),
  maxRetries: z.number().step(1).min(0).max(1000).description('覆盖全局 maxRetries'),
  initialDelayMs: z.number().min(1).max(3_600_000).description('覆盖全局 initialDelayMs'),
  maxDelayMs: z.number().min(1).max(3_600_000).description('覆盖全局 maxDelayMs'),
})

export const Config: z<Config, Config, 'volatile'> = z.object({
  enabled: z.boolean().default(true).description('插件总开关'),
  mode: z.union([z.const('supplement'), z.const('exclusive')]).default('supplement')
    .description(
      'supplement = 未命中的失败仍交给原生重试；exclusive = 本插件接管重试预算与终止判定，未被规则命中的失败也不重试',
    ),
  providers: z.array(z.string()).default([]).description(
    '只处理这些 provider，留空表示全部。例如 ["api"]',
  ),
  emitRetryEvents: z.boolean().default(true)
    .description('把每次重试记为 llm/retry 事件，聊天界面会显示重试次数与倒计时'),
  maxRetries: z.number().step(1).min(0).max(1000).default(8)
    .description('每个 step 最多重试几次'),
  initialDelayMs: z.number().min(1).max(3_600_000).default(2000)
    .description('首次退避等待（毫秒），之后每次翻倍'),
  maxDelayMs: z.number().min(1).max(3_600_000).default(60000)
    .description('单次退避上限（毫秒）'),
  jitterRatio: z.number().min(0).max(1).default(0.2)
    .description('抖动比例，0.2 表示 ±20%，避免多请求同时重试'),
  respectRetryAfter: z.boolean().default(true)
    .description('尊重上游返回的 Retry-After，且不超过 maxDelayMs'),
  coalesceProviderBackoff: z.boolean().default(true)
    .description('跨并发会话共享同 provider 退避窗口，防止多代理同时重试引发风暴'),
  circuitBreakerThreshold: z.number().step(1).min(0).max(1000).default(0)
    .description('同 provider 连续瞬时失败达到该次数后打开熔断器（0 表示关闭）'),
  circuitBreakerCooldownMs: z.number().min(1).max(3_600_000).default(30000)
    .description('熔断器打开后的冷却时长（毫秒），冷却结束后放行单次半开探测'),
  rules: z.array(ruleSchema).default([]).description(
    '判定规则，从上到下匹配，第一条命中即生效。留空则使用内置默认规则。终态规则请放前面',
  ),
})
  // `.volatile()` is what makes this Config eligible for the generated settings
  // page: SettingsForms.describe() keeps only a field subtree that is declared
  // volatile (see dsh-settings volatileForm). Without it the entry is filtered
  // out and the plugin silently never shows up under 设置 → 插件. Volatile also
  // keeps edits live, so this pairs with apply() re-reading the config per
  // decision instead of capturing it once.
  .volatile()

/**
 * Default rules tuned for relay gateways that multiplex many upstreams.
 * Terminal rules come first so a genuinely bad credential is never retried,
 * even when the same HTTP status also carries transient upstream codes.
 */
export const DEFAULT_RULES: readonly RuleConfig[] = Object.freeze([
  {
    label: 'invalid-credential (terminal)',
    upstreamCodes: [
      'invalid_access_key',
      'invalid_api_key',
      'incorrect_api_key',
      'invalid_token',
      'authentication_error',
      'invalidapikey',
    ],
    // Bare-message shapes: some providers and relays return no machine code,
    // only the provider's English sentence. Keep these short and provider-real.
    messagePatterns: [
      'incorrect api key',
      'invalid api key',
      'authentication fails',
      'api key not valid',
    ],
    action: 'fail',
  },
  {
    label: 'quota-exhausted (terminal)',
    upstreamCodes: ['insufficient_quota', 'insufficient_balance', 'quota_exhausted', 'billing_hard_limit_reached'],
    messagePatterns: ['insufficient quota', 'insufficient balance', 'quota exceeded'],
    action: 'fail',
  },
  {
    label: 'no-plan-subscription (terminal)',
    messagePatterns: ['no active step plan subscription'],
    action: 'fail',
  },
  {
    // Only a 4xx is a permission decision. A relay can wrap the same words in a
    // transient 5xx, where another upstream may well serve the request.
    label: 'no-model-access (terminal)',
    messagePatterns: [
      'does not have access to model',
      // OpenAI's actual wording is "You do not have access to model ...".
      'do not have access to model',
    ],
    statuses: [400, 401, 402, 403, 404, 422],
    action: 'fail',
  },
  {
    label: 'no-upstream-channel (transient)',
    upstreamCodes: [
      'no_available_candidate',
      'no_available_channel',
      'no_channel_available',
      'model_not_available',
      'channel_error',
    ],
    messagePatterns: [
      'no available channel',
      'no available candidate',
      'no channel available',
      'no available upstream',
    ],
    action: 'retry',
  },
  {
    label: 'upstream-overloaded (transient)',
    upstreamCodes: [
      'upstream_error',
      'upstream_timeout',
      'upstream_sse_stream_failed',
      'bad_gateway',
      'service_unavailable',
    ],
    action: 'retry',
  },
] as RuleConfig[])

/**
 * Turn the failure already shown in Chat into a narrow, retryable rule.
 * Credential-looking text is refused outright: copying an API key into the
 * profile would be much worse than asking the user to fix the connection.
 */
export function deriveCapturedRule(input: { code?: string; message?: string; status?: number }): RuleConfig | null {
  const code = typeof input.code === 'string' ? input.code.trim() : ''
  const raw = typeof input.message === 'string' ? input.message.trim() : ''
  if (!raw || !/^[A-Z][A-Z0-9_]{0,63}$/.test(code) || STRUCTURAL_CODES.has(code)) return null
  if (/(?:\b(?:sk-|gh[pousr]_|AIza)[A-Za-z0-9_-]{8,}|\bBearer\s+\S+|(?:api[ _-]?key|token|secret|password|authorization|cookie)["']?\s*[:=]\s*["']?[^\s"',}]+)/i.test(raw)) {
    return null
  }
  const status = readUpstreamFacts({ code, message: raw, ...(input.status === undefined ? {} : { status: input.status }) }).status
  if (status !== undefined && (!Number.isInteger(status) || status < 100 || status > 599)) return null
  // Prefer the innermost specific code, with a value that looks like a code.
  const specificCode = (value: string) => /^[a-z][a-z0-9_.-]{1,63}$/i.test(value)
    && !/[a-z0-9]{24,}/i.test(value)
    && !/^(?:error|api_error|upstream_error|server_error|new_api_error)$/i.test(value)
  const explicitCodes = [...raw.matchAll(/"(?:code|error_name)"\s*:\s*"([^"]{1,120})"/g)].map(match => match[1]!)
  const upstreamCode = explicitCodes.findLast(specificCode) ?? extractUpstreamCodes(raw).findLast(specificCode)
  // For a code-less JSON response, keep only a plain error sentence: prefer
  // `message`, then `title` / `detail` (Cloudflare puts its explanation there).
  const body = raw.replace(/^.*?\bAPI error\s*\(\s*\d{3}\s*\):\s*/i, '')
  const field = (name: string) => new RegExp(`"${name}"\\s*:\\s*"([^"\\\\]+)"`).exec(body)?.[1]
  const message = (field('message') ?? field('title') ?? field('detail') ?? body).trim()
  const safeMessage = /^[\p{L}\p{N}][\p{L}\p{N} ,.()!?:'’–—，。！？：、（）-]{5,239}$/u.test(message)
    && !/\b[A-Za-z0-9_-]{24,}\b|\b[0-9a-f]{8}-[0-9a-f-]{27,}\b/i.test(message)
    && (!/\b(?:api[ _-]?key|token|secret|password|authorization|cookie)\b/i.test(message)
      || /^(?:incorrect|invalid|expired|missing) api key[.!]?$/i.test(message))
  if (!upstreamCode && !safeMessage) return null
  return {
    label: `Captured LLM error (${upstreamCode ?? code})`,
    ...(upstreamCode ? { upstreamCodes: [upstreamCode.toLowerCase()] } : { messagePatterns: [message] }),
    codes: [code],
    ...(status === undefined ? {} : { statuses: [status] }),
    action: 'retry',
  }
}

interface CaptureEntry {
  options: { id?: string; name?: string }
}

interface CaptureServices {
  commands: {
    register(definition: {
      name: string
      description: string
      input: { hint: string }
      recordInput: false
      handler(invocation: { agent: Agent; rawInput: string; signal: AbortSignal }): Promise<{ kind: 'success'; text: string } | { kind: 'error'; text: string }>
    }): () => void
  }
  configEditor: {
    entries(): CaptureEntry[]
    edit(
      entry: CaptureEntry,
      change: (raw: Record<string, unknown>, inherited: Record<string, unknown>) => Record<string, unknown>,
    ): Promise<void>
  }
  agents: { get(id: string): Agent | undefined }
}

function latestFailedTurn(agent: Agent) {
  const event = agent.session.ownEvents().findLast(item => item.type === 'turn/end' || item.type === 'turn/start')
  return event?.type === 'turn/end' && event.data.reason.kind === 'error' ? event : undefined
}

/** Register the user-only one-click action invoked by the button under a failed turn. */
function registerCaptureAction(ctx: Context, snapshot: () => Config): void {
  const lastContinued = new WeakMap<Agent, number>()
  const pending = new WeakSet<Agent>()
  ctx.inject(['commands', 'configEditor', 'agents'], (scope) => {
    const services = scope as unknown as CaptureServices
    scope.effect(() => services.commands.register({
      name: 'smart-retry-capture',
      description: 'Add an LLM error to smart-retry rules and continue the session with go on',
      input: { hint: 'failed turn event sequence' },
      recordInput: false,
      handler: async ({ agent, rawInput, signal }) => {
        const seq = /^\d+$/.test(rawInput.trim()) ? Number(rawInput.trim()) : NaN
        const event = latestFailedTurn(agent)
        const reason = event?.data.reason
        if (services.agents.get(agent.id) !== agent || !Number.isSafeInteger(seq) || event?.seq !== seq
          || reason?.kind !== 'error' || pending.has(agent) || lastContinued.get(agent) === seq) {
          return { kind: 'error', text: 'The failed turn is no longer available to continue.' }
        }
        const failure = reason.error
        const facts = readUpstreamFacts(failure)
        const isRequestFailure = failure.code !== 'ABORTED' && (
          Object.hasOwn(LLM_FAILURE_CODES, failure.code) && failure.code !== 'UNKNOWN'
          || /^HTTP_[45]\d\d$/.test(failure.code) || facts.status !== undefined
        )
        if (!isRequestFailure) return { kind: 'error', text: 'This error has no safe retry rule fingerprint.' }
        if (snapshot().enabled === false) return { kind: 'error', text: 'Smart Retry is disabled.' }
        // An already-configured rule decides the failure before any fingerprint
        // is required: a covering retry rule only needs the go on, and a
        // terminal rule keeps blocking the continuation as before.
        const settings = snapshot()
        const configured = settings.rules
        const current = Array.isArray(configured) && configured.length > 0
          ? configured as RuleConfig[] : DEFAULT_RULES
        const existing = current.find(candidate => ruleMatches(candidate, failure, facts))
        if (existing?.action === 'fail') {
          return { kind: 'error', text: 'An existing terminal rule already handles this error.' }
        }
        const covered = existing?.action === 'retry'
        const addition: RuleConfig | null = covered ? null : deriveCapturedRule(failure)
        if (!covered && addition === null) return { kind: 'error', text: 'This error has no safe retry rule fingerprint.' }
        const entry = covered ? undefined : services.configEditor.entries().find((row) =>
          row.options.name === 'dsh-smart-retry' && row.options.id === 'smart-retry')
        if (!covered && entry === undefined) return { kind: 'error', text: 'Smart Retry configuration is unavailable.' }
        pending.add(agent)
        const terminalMatch = new Error('An existing terminal rule already handles this error.')
        let added = false
        let saved = covered
        try {
          if (!covered && entry !== undefined) {
            const rule = addition
            await services.configEditor.edit(entry, (raw) => {
              signal.throwIfAborted()
              if (services.agents.get(agent.id) !== agent || latestFailedTurn(agent)?.seq !== seq) throw new Error('stale turn')
              const configured = raw.rules
              const current = Array.isArray(configured) && configured.length > 0
                ? configured as RuleConfig[] : DEFAULT_RULES
              const existing = current.find(candidate => ruleMatches(candidate, failure, facts))
              if (existing?.action === 'retry') return raw
              if (existing?.action === 'fail') throw terminalMatch
              added = true
              return { ...raw, rules: [...current, rule] }
            })
            saved = true
          }
          if (signal.aborted || services.agents.get(agent.id) !== agent || latestFailedTurn(agent)?.seq !== seq) {
            return { kind: 'error', text: 'The retry rule is available, but the session changed before go on could be sent.' }
          }
          agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go on' }], source: { kind: 'user' } }))
          lastContinued.set(agent, seq)
          return { kind: 'success', text: added ? 'Retry rule added. Sent go on.' : 'Retry rule already covers this error. Sent go on.' }
        } catch (error) {
          if (error === terminalMatch) return { kind: 'error', text: terminalMatch.message }
          return { kind: 'error', text: saved ? 'The retry rule is available, but go on could not be sent.' : 'Could not save the retry rule.' }
        } finally {
          pending.delete(agent)
        }
      },
    }), 'smart-retry: capture command')
  })
}

/** Structured view of one provider error body. */
export interface UpstreamFacts {
  /** First machine code from the JSON body (`code` / `error.code` / `error.type`). */
  upstreamCode?: string
  /**
   * Every machine code found in the body, in textual order. A relay commonly
   * wraps the real cause in a transient-looking code, so rules must be able to
   * match any candidate rather than only the first one.
   */
  upstreamCodes: string[]
  /** HTTP status, from the failure or parsed out of its rendered message. */
  status?: number
  /** The text the rules match against. */
  text: string
}

const CODE_VALUE = /"(?:code|type|error_name)"\s*:\s*"([^"]{1,120})"/g
const LEADING_STATUS = /^[45]\d\d\b/
const EMBEDDED_STATUS = /\b(?:API error|error)\s*\(\s*([45]\d\d)\s*\)/

/** Collect every `code` / `type` string in the body, preserving order. */
function extractUpstreamCodes(text: string): string[] {
  const found: string[] = []
  const seen = new Set<string>()
  for (const match of text.matchAll(CODE_VALUE)) {
    const value = match[1]
    if (value !== undefined && !seen.has(value)) {
      seen.add(value)
      found.push(value)
    }
  }
  return found
}

/**
 * Extract the facts a rule needs from one failure.
 * @param failure - provider-neutral facts the adapter reported.
 * @returns every upstream machine code, status, and matchable text.
 */
export function readUpstreamFacts(failure: LlmFailure): UpstreamFacts {
  const text = failure.message ?? ''
  const upstreamCodes = extractUpstreamCodes(text)
  const upstreamCode = upstreamCodes[0]
  const parsed = Number.parseInt(
    EMBEDDED_STATUS.exec(text)?.[1] ?? LEADING_STATUS.exec(text)?.[0] ?? '',
    10,
  )
  const status = failure.status ?? (Number.isFinite(parsed) ? parsed : undefined)
  return {
    ...upstreamCode === undefined ? {} : { upstreamCode },
    upstreamCodes,
    ...status === undefined ? {} : { status },
    text,
  }
}

/**
 * Decide whether one rule matches a failure.
 * @param rule - the rule to test.
 * @param failure - the failed attempt.
 * @param facts - parsed upstream facts.
 * @returns true when the rule points at this failure.
 */
export function ruleMatches(rule: RuleConfig, failure: LlmFailure, facts: UpstreamFacts): boolean {
  const candidates = (facts.upstreamCodes ?? (facts.upstreamCode === undefined ? [] : [facts.upstreamCode]))
    .map(candidate => candidate.toLowerCase())
  const upstreamCodes = rule.upstreamCodes ?? []
  const patterns = rule.messagePatterns ?? []
  // A rule with no fingerprint would match every failure; that is what the
  // provider's own retryPolicy is for, so require at least one positive signal.
  if (upstreamCodes.length === 0 && patterns.length === 0) return false
  const byCode = candidates.some(code => upstreamCodes.some(candidate => candidate.toLowerCase() === code))
  const byPattern = patterns.length > 0 && patternMatches(rule, facts)
  if (upstreamCodes.length > 0 && !byCode && !byPattern) return false
  if (upstreamCodes.length === 0 && !byPattern) return false
  return dimensionMatches(rule, failure, facts)
}

function patternMatches(rule: RuleConfig, facts: UpstreamFacts): boolean {
  const lowered = facts.text.toLowerCase()
  return (rule.messagePatterns ?? []).some(pattern => lowered.includes(pattern.toLowerCase()))
}

function dimensionMatches(rule: RuleConfig, failure: LlmFailure, facts: UpstreamFacts): boolean {
  const codes = rule.codes ?? []
  if (codes.length > 0 && !codes.includes(failure.code)) return false
  const statuses = rule.statuses ?? []
  if (statuses.length > 0 && (facts.status === undefined || !statuses.includes(facts.status))) return false
  return true
}

/**
 * Whether one durable stream record already carries visible model output.
 * Tool-call records count: replaying them would duplicate side effects.
 */
function streamRecordHasOutput(record: unknown): boolean {
  if (record === null || typeof record !== 'object') return false
  const value = record as Record<string, any>
  if (value.type === 'tool-call-chunks') return true
  if (value.type === 'text-chunks' || value.type === 'reasoning-chunks') {
    const texts = Array.isArray(value.texts) ? value.texts : []
    return texts.some((text: unknown) => typeof text === 'string' && text.length > 0)
  }
  if (value.type === 'chunk') {
    const chunk = value.chunk as Record<string, any> | undefined
    if (chunk === undefined || chunk === null) return false
    if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') {
      return typeof chunk.text === 'string' && chunk.text.length > 0
    }
    if (chunk.type === 'tool-call-delta') {
      return (typeof chunk.argumentsDelta === 'string' && chunk.argumentsDelta.length > 0)
        || typeof chunk.name === 'string'
    }
  }
  return false
}

/**
 * Decide whether the attempt for this turn/step already emitted output.
 * For failed (`error` / `aborted`) attempts, the agent loop appends the partial
 * `assistant/attempt` before dispatching `agent/request-finish` (DSH 0.4) or
 * `agent/request-error` (DSH 0.3), so the session log is the authority here.
 *
 * @param session - the live session (structured to tolerate test doubles).
 * @param turn - turn being retried.
 * @param step - step being retried.
 * @returns true when replaying the request would duplicate visible output.
 */
function attemptProducedOutput(session: unknown, turn: number, step: number): boolean {
  const candidate = session as { ownEvents?: () => readonly unknown[] } | null | undefined
  if (candidate === null || candidate === undefined || typeof candidate.ownEvents !== 'function') return false
  let events: readonly unknown[]
  try {
    events = candidate.ownEvents()
  } catch {
    return false
  }
  if (!Array.isArray(events)) return false
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index] as Record<string, any> | undefined
    if (event === undefined) continue
    const data = event.data as Record<string, any> | undefined
    if (event.type === 'step/start' && data?.turn === turn && data?.step === step) break
    if (data?.turn !== turn || data?.step !== step) continue
    if (event.type === 'assistant/message') return true
    if (event.type === 'assistant/attempt') {
      const stream = data.stream
      if (Array.isArray(stream) && stream.some(streamRecordHasOutput)) return true
    }
  }
  return false
}

function backoffDelay(
  initialDelayMs: number,
  maxDelayMs: number,
  jitterRatio: number,
  retry: number,
  random: () => number,
): number {
  const exponential = Math.min(initialDelayMs * 2 ** Math.min(retry - 1, 16), maxDelayMs)
  const jitter = 1 - jitterRatio + 2 * jitterRatio * random()
  return Math.min(Math.max(1, Math.round(exponential * jitter)), maxDelayMs)
}

function cancellableDelay(delayMs: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false)
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve(true)
    }, delayMs)
    function onAbort(): void {
      clearTimeout(timer)
      resolve(false)
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/** Read-only view of runtime retry state, exposed to test/diagnostic hooks. */
export interface SmartRetryRuntimeState {
  readonly ledgerSize: number
  readonly retryIdsSize: number
  readonly providerCooldownUntil: ReadonlyMap<string, number>
  getProviderCircuitState(provider: string): {
    readonly state: 'closed' | 'open' | 'half-open'
    readonly consecutiveFailures: number
    readonly openUntil: number
    readonly halfOpenProbeKey?: string
  } | undefined
}

/** Non-serializable hooks used to make decision timing deterministic in tests. */
export interface SmartRetryInternals {
  /** Random sample in the inclusive zero-to-one range used for jitter. */
  random?: () => number
  /** Current clock in milliseconds used for shared backoff and circuit-breaker windows. */
  now?: () => number
  /** Optional diagnostic/test hook receiving read-only access to runtime maps and circuit states. */
  onStateReady?: (state: SmartRetryRuntimeState) => void
}

interface ProviderCircuitState {
  consecutiveFailures: number
  openUntil: number
  halfOpenProbeKey?: string
}

/**
 * DSH 0.3 `agent/request-error` waterfall payload shape.
 * DSH 0.4 replaced this hook with `agent/request-finish`; declaring the legacy
 * shape locally keeps strict TypeScript checks intact while compiling against
 * `@deepseek-ai/dsh-agent` 0.4 types.
 */
interface LegacyRequestErrorPayload {
  agent: Agent
  turn: number
  step: number
  provider: string
  failure?: LlmFailure
  retryPolicy?: unknown
  signal: AbortSignal
}

/** Normalized failure input shared by both DSH 0.4 and DSH 0.3 hooks. */
interface NormalizedFailurePayload {
  agent: Agent
  turn: number
  step: number
  provider: string
  failure: LlmFailure
  signal: AbortSignal
}

interface LegacyRequestErrorRegistrar {
  on(
    name: 'agent/request-error',
    listener: (
      payload: LegacyRequestErrorPayload,
      next: () => Promise<RequestFinishAction>,
    ) => Promise<RequestFinishAction>,
    options?: { prepend?: boolean },
  ): () => boolean
}

function isValidFailure(value: unknown): value is LlmFailure {
  if (value === null || typeof value !== 'object') return false
  const candidate = value as { code?: unknown; message?: unknown }
  return typeof candidate.code === 'string'
    && (candidate.message === undefined || typeof candidate.message === 'string')
}

/**
 * Install response-body-aware request recovery.
 *
 * The handler sits in front of the built-in retry executor: when a rule says
 * `retry` it schedules the backoff itself, when a rule says `fail` it stops
 * without consulting lower layers, and when nothing matches it delegates, so
 * the configured `retryPolicy` still governs everything this plugin ignores.
 *
 * @param ctx - plugin context that owns the listeners and active waits.
 * @param config - rule set and backoff policy.
 * @param internals - non-serializable deterministic hooks for tests.
 * @returns when the recovery listener and its cleanup are installed.
 */
export function apply(
  ctx: Context,
  config: Volatile<Config | undefined> | Config = {},
  internals: SmartRetryInternals = {},
): void {
  // A volatile Config arrives as a live handle, so `get()` returns the current
  // validated snapshot on every call. Re-reading it per decision is what makes
  // a settings-page edit apply to the next failure without a restart; pinning
  // the values once at activation would freeze them until the next boot.
  // Plain objects (tests, a hand-built context) are read directly.
  const snapshot = (): Config => {
    const raw: unknown = typeof (config as { get?: unknown }).get === 'function'
      ? (config as { get(): Config | undefined }).get()
      : config
    return (raw ?? {}) as Config
  }
  const live = () => {
    const c = snapshot()
    return {
      enabled: c.enabled ?? true,
      mode: c.mode ?? 'supplement',
      providers: c.providers ?? [],
      emitRetryEvents: c.emitRetryEvents ?? true,
      maxRetries: c.maxRetries ?? 8,
      initialDelayMs: c.initialDelayMs ?? 2000,
      maxDelayMs: c.maxDelayMs ?? 60000,
      jitterRatio: c.jitterRatio ?? 0.2,
      respectRetryAfter: c.respectRetryAfter ?? true,
      coalesceProviderBackoff: c.coalesceProviderBackoff ?? true,
      circuitBreakerThreshold: c.circuitBreakerThreshold ?? 0,
      circuitBreakerCooldownMs: c.circuitBreakerCooldownMs ?? 30000,
      rules: (c.rules?.length ?? 0) > 0 ? c.rules as RuleConfig[] : DEFAULT_RULES,
    }
  }
  const random = internals.random ?? Math.random
  const now = internals.now ?? Date.now

  // Retry ledger per agent and step. Keyed by the Session id, which is the
  // live identity the agent reports for itself.
  const ledger = new Map<string, number>()
  /** One stable `llm/retry` id per (session, turn, step) chain, as the format requires. */
  const retryIds = new Map<string, string>()
  /** Shared per-provider cooldown horizon (epoch ms) to coalesce concurrent retry storms. */
  const providerCooldownUntil = new Map<string, number>()
  /** Per-provider circuit breaker state (active when circuitBreakerThreshold > 0). */
  const providerCircuits = new Map<string, ProviderCircuitState>()
  const lifetime = new AbortController()
  const active = new Set<Promise<RequestFinishAction>>()

  internals.onStateReady?.({
    get ledgerSize() {
      return ledger.size
    },
    get retryIdsSize() {
      return retryIds.size
    },
    providerCooldownUntil,
    getProviderCircuitState(provider: string) {
      const circuit = providerCircuits.get(provider)
      if (circuit === undefined) return undefined
      const currentTime = now()
      const state = circuit.openUntil <= 0
        ? 'closed'
        : currentTime < circuit.openUntil
          ? 'open'
          : 'half-open'
      return {
        state,
        consecutiveFailures: circuit.consecutiveFailures,
        openUntil: circuit.openUntil,
        ...(circuit.halfOpenProbeKey === undefined ? {} : { halfOpenProbeKey: circuit.halfOpenProbeKey }),
      }
    },
  })

  function track(operation: Promise<RequestFinishAction>): Promise<RequestFinishAction> {
    const tracked = operation.finally(() => active.delete(tracked))
    active.add(tracked)
    return tracked
  }

  function ledgerKey(sessionId: string, turn: number, step: number): string {
    return `${sessionId}\u0000${turn}\u0000${step}`
  }

  function purgeSession(sessionId: string): void {
    const prefix = `${sessionId}\u0000`
    for (const key of ledger.keys()) {
      if (key.startsWith(prefix)) ledger.delete(key)
    }
    for (const key of retryIds.keys()) {
      if (key.startsWith(prefix)) retryIds.delete(key)
    }
    for (const circuit of providerCircuits.values()) {
      if (circuit.halfOpenProbeKey?.startsWith(prefix)) {
        circuit.halfOpenProbeKey = undefined
      }
    }
  }

  function recordProviderSuccess(provider: string): void {
    if (provider.length === 0) return
    providerCircuits.delete(provider)
    providerCooldownUntil.delete(provider)
  }

  function releaseHalfOpenProbe(provider: string, key: string): void {
    const circuit = providerCircuits.get(provider)
    if (circuit !== undefined && circuit.halfOpenProbeKey === key) {
      circuit.halfOpenProbeKey = undefined
    }
  }

  function pruneExpiredCooldowns(currentTime: number): void {
    if (providerCooldownUntil.size <= 64) return
    for (const [provider, until] of providerCooldownUntil.entries()) {
      if (until <= currentTime) providerCooldownUntil.delete(provider)
    }
  }

  function selectRule(failure: LlmFailure, rules: readonly RuleConfig[]): RuleConfig | undefined {
    const facts = readUpstreamFacts(failure)
    return rules.find(rule => ruleMatches(rule, failure, facts))
  }

  /**
   * Finish the step with no recovery. A waterfall listener that returns without
   * calling `next()` is decisive, so the native executor never runs for this
   * failure — that is what makes "no retry" mean no retry at all.
   */
  function end(provider: string): RequestFinishAction {
    ctx.logger.info('smart-retry: stop recovery for provider "%s"', provider)
    return undefined
  }

  async function recoverFailure(
    { agent, turn, step, provider, failure, signal }: NormalizedFailurePayload,
    next: () => Promise<RequestFinishAction>,
  ): Promise<RequestFinishAction> {
    const settings = live()
    if (!settings.enabled) return next()
    if (settings.providers.length > 0 && !settings.providers.includes(provider)) return next()
    if (signal.aborted || ctx.fiber.uid === null || lifetime.signal.aborted) return next()
    if (STRUCTURAL_CODES.has(failure.code)) return next()

    const key = ledgerKey(String(agent.session.id), turn, step)

    // In exclusive mode this plugin owns every decision: an unmatched failure
    // ends the step instead of falling through to the native policy.
    const exclusive = settings.mode === 'exclusive'
    const rule = selectRule(failure, settings.rules)
    if (rule === undefined) {
      releaseHalfOpenProbe(provider, key)
      return exclusive ? end(provider) : next()
    }
    if (rule.action === 'fail') {
      releaseHalfOpenProbe(provider, key)
      ctx.logger.info(
        'smart-retry: rule "%s" is terminal for provider "%s" (code=%s): %s',
        rule.label ?? 'rule',
        provider,
        failure.code,
        (failure.message ?? '').slice(0, 200),
      )
      return end(provider)
    }

    const currentTime = now()
    if (settings.circuitBreakerThreshold > 0) {
      const existingCircuit = providerCircuits.get(provider)
      if (existingCircuit !== undefined && existingCircuit.openUntil > 0) {
        if (existingCircuit.halfOpenProbeKey === key) {
          // The single half-open recovery probe failed again; re-open immediately.
          existingCircuit.openUntil = currentTime + settings.circuitBreakerCooldownMs
          existingCircuit.halfOpenProbeKey = undefined
          ctx.logger.warn(
            'smart-retry: half-open probe failed for provider "%s"; re-opening circuit for %dms',
            provider,
            settings.circuitBreakerCooldownMs,
          )
          return end(provider)
        }
        if (currentTime < existingCircuit.openUntil) {
          ctx.logger.warn(
            'smart-retry: circuit breaker open for provider "%s" (%dms remaining); refusing retry',
            provider,
            existingCircuit.openUntil - currentTime,
          )
          return end(provider)
        }
      }
    } else {
      providerCircuits.delete(provider)
    }

    // Never replay a request that already produced visible output: doing so
    // duplicates tokens, billing, and tool side effects. This matters most for
    // a stream that breaks after a 200 response has started.
    if (attemptProducedOutput(agent.session, turn, step)) {
      ctx.logger.warn(
        'smart-retry: provider "%s" failed after producing output; refusing to replay the request',
        provider,
      )
      return end(provider)
    }

    const used = ledger.get(key) ?? 0
    const limit = rule.maxRetries ?? settings.maxRetries
    if (used >= limit) {
      ctx.logger.warn(
        'smart-retry: exhausted %d retries for provider "%s" under rule "%s"',
        limit,
        provider,
        rule.label ?? 'rule',
      )
      return end(provider)
    }

    const ceiling = rule.maxDelayMs ?? settings.maxDelayMs
    const retryAfter = failure.providerRetryAfterMs
    if (settings.respectRetryAfter && retryAfter !== undefined && Number.isFinite(retryAfter) && retryAfter > 0
      && retryAfter > ceiling) {
      if (settings.coalesceProviderBackoff) {
        pruneExpiredCooldowns(currentTime)
        const existingCooldownUntil = providerCooldownUntil.get(provider) ?? 0
        providerCooldownUntil.set(provider, Math.max(existingCooldownUntil, currentTime + retryAfter))
      }
      // Retrying before the server-requested delay is worse than not retrying.
      ctx.logger.warn(
        'smart-retry: Retry-After %dms exceeds maxDelayMs %dms for provider "%s"; refusing to retry early',
        retryAfter,
        ceiling,
        provider,
      )
      return end(provider)
    }

    let isHalfOpenProbe = false
    if (settings.circuitBreakerThreshold > 0) {
      let circuit = providerCircuits.get(provider)
      if (circuit === undefined) {
        circuit = { consecutiveFailures: 0, openUntil: 0 }
        providerCircuits.set(provider, circuit)
      }
      if (circuit.openUntil > 0) {
        // Cooldown has elapsed (`currentTime >= circuit.openUntil`) -> half-open.
        if (circuit.halfOpenProbeKey !== undefined) {
          ctx.logger.warn(
            'smart-retry: circuit breaker half-open probe already in flight for provider "%s"; refusing retry',
            provider,
          )
          return end(provider)
        }
        circuit.halfOpenProbeKey = key
        isHalfOpenProbe = true
      } else {
        circuit.consecutiveFailures += 1
        if (circuit.consecutiveFailures >= settings.circuitBreakerThreshold) {
          circuit.openUntil = currentTime + settings.circuitBreakerCooldownMs
          circuit.halfOpenProbeKey = undefined
          ctx.logger.warn(
            'smart-retry: circuit breaker tripped for provider "%s" after %d consecutive failures; open for %dms',
            provider,
            circuit.consecutiveFailures,
            settings.circuitBreakerCooldownMs,
          )
          return end(provider)
        }
      }
    }

    const retry = used + 1
    ledger.set(key, retry)
    const baseDelayMs = (settings.respectRetryAfter && retryAfter !== undefined && Number.isFinite(retryAfter) && retryAfter > 0)
      ? retryAfter
      : backoffDelay(
        rule.initialDelayMs ?? settings.initialDelayMs,
        ceiling,
        settings.jitterRatio,
        retry,
        random,
      )
    let delayMs = baseDelayMs
    if (settings.coalesceProviderBackoff) {
      pruneExpiredCooldowns(currentTime)
      const existingCooldownUntil = providerCooldownUntil.get(provider) ?? 0
      const targetCooldownUntil = currentTime + baseDelayMs
      if (existingCooldownUntil > targetCooldownUntil) {
        const remainingMs = existingCooldownUntil - currentTime
        // Spread concurrent retries slightly after the shared cooldown when
        // jitter is enabled without ratcheting the shared cooldown itself.
        const staggerMs = settings.jitterRatio > 0
          ? Math.round(remainingMs * settings.jitterRatio * random())
          : 0
        delayMs = Math.min(ceiling, Math.max(1, remainingMs + staggerMs))
      } else {
        providerCooldownUntil.set(provider, targetCooldownUntil)
      }
    }

    ctx.logger.info(
      'smart-retry: retry %d/%d in %dms for provider "%s" via rule "%s": %s',
      retry,
      limit,
      delayMs,
      provider,
      rule.label ?? 'rule',
      (failure.message ?? '').slice(0, 200),
    )

    // Record the retry on the session so the chat UI shows the attempt, its
    // number, and the wait — the same evidence the native executor emits.
    //
    // The id is stable for the whole policy chain: the session format requires
    // `llm/retry` to keep one retryId per chain ("must keep one retryId per
    // policy chain"), and the chat UI keys the retry node by it, so a fresh id
    // per attempt would strand attempts 2..N and fail strict log validation.
    const retryId = retryIds.get(key) ?? `smart-retry:${String(agent.session.id)}:${turn}:${step}`
    retryIds.set(key, retryId)
    if (settings.emitRetryEvents) {
      try {
        agent.session.append('llm/retry', {
          retryId,
          turn,
          step,
          provider,
          mode: 'normal',
          policyKey: 'smart-retry',
          retry,
          maxRetries: limit,
          delayMs,
          failure,
        })
      } catch (error) {
        // Never let a display concern change the recovery decision.
        ctx.logger.warn('smart-retry: could not record the retry event: %s', String(error))
      }
    }
    if (!await cancellableDelay(delayMs, AbortSignal.any([signal, lifetime.signal]))) {
      if (isHalfOpenProbe) releaseHalfOpenProbe(provider, key)
      return
    }
    if (settings.emitRetryEvents) {
      try {
        agent.session.append('llm/retry-started', { retryId, turn, step, retry })
      } catch (error) {
        ctx.logger.warn('smart-retry: could not record the retry start: %s', String(error))
      }
    }
    return { kind: 'retry' }
  }

  async function recoverFinish(
    { agent, turn, step, config: { provider }, reason, signal }: RequestFinishPayload,
    next: () => Promise<RequestFinishAction>,
  ): Promise<RequestFinishAction> {
    // Only failed attempts (`error` or `aborted`) belong to this retry plugin.
    // Non-failure finishes (`stop`, `tool-calls`, `max-tokens`, etc.) always
    // delegate via `next()`, even in `exclusive` mode, so downstream listeners
    // (such as `max-tokens` compaction with `beforeResend`) keep working.
    // A successful request also confirms the provider is healthy again, closing
    // any open/half-open circuit breaker and clearing stale shared cooldowns.
    if (reason.kind !== 'error' && reason.kind !== 'aborted') {
      recordProviderSuccess(provider)
      return next()
    }
    return recoverFailure({ agent, turn, step, provider, failure: reason.failure, signal }, next)
  }

  async function recoverLegacyError(
    payload: LegacyRequestErrorPayload,
    next: () => Promise<RequestFinishAction>,
  ): Promise<RequestFinishAction> {
    if (!isValidFailure(payload?.failure)) return next()
    return recoverFailure({
      agent: payload.agent,
      turn: payload.turn,
      step: payload.step,
      provider: payload.provider,
      failure: payload.failure,
      signal: payload.signal,
    }, next)
  }

  // Run before the native retry wrapper, including its always-mode fallback.
  // Register both DSH 0.4 (`agent/request-finish`) and DSH 0.3 (`agent/request-error`)
  // waterfall hooks; each runtime dispatches only its own event and shares the
  // exact same `recoverFailure` recovery path.
  const disposeFinishListener = ctx.on(
    'agent/request-finish',
    (payload, next) => track(recoverFinish(payload, next)),
    { prepend: true },
  )
  const disposeLegacyErrorListener = (ctx as unknown as LegacyRequestErrorRegistrar).on(
    'agent/request-error',
    (payload, next) => track(recoverLegacyError(payload, next)),
    { prepend: true },
  )

  // Visible evidence that the plugin mounted and how many rules it will apply.
  const startupRules = live().rules
  ctx.logger.info(
    'smart-retry: active with %d rule(s): %s',
    startupRules.length,
    startupRules.map(rule => `${rule.label ?? 'rule'}=${rule.action}`).join(', '),
  )

  // Drop the ledger for a step once it starts or its turn closes, so counters
  // never leak between steps and the map cannot grow without bound. Also
  // observe `assistant/message` for DSH 0.3 success recovery parity: DSH 0.3
  // does not fire `agent/request-error` on successful responses, so committed
  // assistant messages close circuit breakers and clear shared cooldowns.
  const disposeSessionEvents = ctx.on('session/event', (_session, event) => {
    if (event.type === 'assistant/message') {
      const candidate = event.data?.message?.source?.provider
        ?? (event as { message?: { source?: { provider?: unknown } } }).message?.source?.provider
      if (typeof candidate === 'string' && candidate.length > 0) {
        recordProviderSuccess(candidate)
      }
      return
    }
    if (event.type !== 'step/start' && event.type !== 'turn/end') return
    if (event.type === 'turn/end') {
      purgeSession(String(_session.id))
      return
    }
    const key = ledgerKey(String(_session.id), event.data.turn, event.data.step)
    ledger.delete(key)
    retryIds.delete(key)
    for (const circuit of providerCircuits.values()) {
      if (circuit.halfOpenProbeKey === key) circuit.halfOpenProbeKey = undefined
    }
  })

  // Purge session entries when an agent or session is disposed (e.g. aborted
  // mid-turn or ephemeral Hive seats exiting without a `turn/end` event),
  // preventing unbounded map growth in long-running Always-On daemons.
  const disposeAgentDisposed = ctx.on('agent/disposed', (payload) => {
    const sessionId = payload?.agent?.session?.id
    if (sessionId !== undefined && sessionId !== null) {
      purgeSession(String(sessionId))
    }
  })

  const disposeSessionDisposed = ctx.on('session/disposed', (session) => {
    const sessionId = session?.id
    if (sessionId !== undefined && sessionId !== null) {
      purgeSession(String(sessionId))
    }
  })

  // The page is shipped by this plugin, so suppress the schema-generated one for
  // the same entry; the page itself reads and writes through the Host-owned
  // config form, which owns validation, revision fencing, and recovery.
  registerCaptureAction(ctx, snapshot)

  ctx.inject(['settings'], (sctx) => {
    const forms = sctx.settings as unknown as {
      configure?: (presentation: { auto?: boolean }, owner?: unknown) => () => void
    }
    if (typeof forms.configure !== 'function') return
    sctx.effect(() => forms.configure!({ auto: false }, ctx.fiber), 'smart-retry: settings page policy')
  })

  ctx.effect(() => async () => {
    disposeFinishListener()
    disposeLegacyErrorListener()
    disposeSessionEvents()
    disposeAgentDisposed()
    disposeSessionDisposed()
    lifetime.abort(new Error('smart-retry disposed'))
    ledger.clear()
    retryIds.clear()
    providerCooldownUntil.clear()
    providerCircuits.clear()
    await Promise.allSettled([...active])
  }, 'smart-retry: abort and drain active recovery')
}
