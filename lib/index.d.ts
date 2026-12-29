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
import type { Context } from '@deepseek-ai/cordis';
import z from '@deepseek-ai/schemastery';
import type { Volatile } from '@deepseek-ai/cosmokit';
import type { LlmFailure } from '@deepseek-ai/dsh-llm';
export declare const name = "smart-retry";
/** Only the agent registry is needed: recovery hooks are per-agent events. */
export declare const inject: string[];
/** One classification rule evaluated against a failed attempt. */
export interface RuleConfig {
    /** Rule name, used in logs and diagnostics. */
    label?: string;
    /**
     * Upstream machine codes (the `code` field of the provider's JSON error
     * body) that this rule matches. Case-insensitive.
     */
    upstreamCodes?: string[];
    /**
     * Substrings matched against the raw failure message, for gateways that
     * report errors without a machine-readable `code`.
     */
    messagePatterns?: string[];
    /**
     * Provider-neutral failure codes this rule may act on. When omitted the rule
     * applies to every code.
     */
    codes?: string[];
    /**
     * HTTP statuses this rule may act on. When omitted the rule applies to every
     * status.
     */
    statuses?: number[];
    /** Whether a match under this rule is retried. */
    action: 'retry' | 'fail';
    /** Override the global maximum retries for this rule. */
    maxRetries?: number;
    /** Override the global initial backoff delay (ms) for this rule. */
    initialDelayMs?: number;
    /** Override the global maximum backoff delay (ms) for this rule. */
    maxDelayMs?: number;
}
export interface Config {
    /** Turn the plugin on. When false every failure passes through untouched. */
    enabled?: boolean;
    /**
     * Who owns retry decisions. `supplement` only answers for matched rules and
     * leaves everything else to the native retry policy; `exclusive` takes over,
     * so an unmatched failure ends the step instead of being retried elsewhere.
     */
    mode?: 'supplement' | 'exclusive';
    /** Only handle failures from these provider routes. Empty means every provider. */
    providers?: string[];
    /** Record each retry as an `llm/retry` event so the chat UI can show it. */
    emitRetryEvents?: boolean;
    /** Maximum eligible retries per step, counted by this plugin's own ledger. */
    maxRetries?: number;
    /** First locally scheduled delay in milliseconds. */
    initialDelayMs?: number;
    /** Ceiling for any locally scheduled delay in milliseconds. */
    maxDelayMs?: number;
    /** Symmetric random multiplier range around one (0 disables jitter). */
    jitterRatio?: number;
    /** Honor a provider-supplied `Retry-After` when it is below `maxDelayMs`. */
    respectRetryAfter?: boolean;
    /**
     * Coalesce retry delays across concurrent agents/sessions hitting transient
     * failures on the same provider so Hive seats do not trigger a retry storm.
     */
    coalesceProviderBackoff?: boolean;
    /**
     * Consecutive transient failures on the same provider before opening the
     * circuit breaker and failing fast. Set to `0` (default) to disable.
     */
    circuitBreakerThreshold?: number;
    /**
     * Milliseconds an open provider circuit breaker stays open before admitting
     * a single half-open recovery probe.
     */
    circuitBreakerCooldownMs?: number;
    /**
     * Ordered rules; the first match wins. An unmatched failure is delegated to
     * the layers below, so the configured `retryPolicy` still applies.
     */
    rules?: RuleConfig[];
}
export declare const Config: z<NoInfer<Schemastery.ObjectS<NoInfer<{
    enabled: z<boolean, boolean, "defined">;
    mode: z<"supplement" | "exclusive", "supplement" | "exclusive", "defined">;
    providers: z<string[], string[], "defined">;
    emitRetryEvents: z<boolean, boolean, "defined">;
    maxRetries: z<number, number, "defined">;
    initialDelayMs: z<number, number, "defined">;
    maxDelayMs: z<number, number, "defined">;
    jitterRatio: z<number, number, "defined">;
    respectRetryAfter: z<boolean, boolean, "defined">;
    coalesceProviderBackoff: z<boolean, boolean, "defined">;
    circuitBreakerThreshold: z<number, number, "defined">;
    circuitBreakerCooldownMs: z<number, number, "defined">;
    rules: z<RuleConfig[], RuleConfig[], "defined">;
}>>>, NoInfer<Schemastery.ObjectT<NoInfer<{
    enabled: z<boolean, boolean, "defined">;
    mode: z<"supplement" | "exclusive", "supplement" | "exclusive", "defined">;
    providers: z<string[], string[], "defined">;
    emitRetryEvents: z<boolean, boolean, "defined">;
    maxRetries: z<number, number, "defined">;
    initialDelayMs: z<number, number, "defined">;
    maxDelayMs: z<number, number, "defined">;
    jitterRatio: z<number, number, "defined">;
    respectRetryAfter: z<boolean, boolean, "defined">;
    coalesceProviderBackoff: z<boolean, boolean, "defined">;
    circuitBreakerThreshold: z<number, number, "defined">;
    circuitBreakerCooldownMs: z<number, number, "defined">;
    rules: z<RuleConfig[], RuleConfig[], "defined">;
}>>>, "volatile">;
/**
 * Default rules tuned for relay gateways that multiplex many upstreams.
 * Terminal rules come first so a genuinely bad credential is never retried,
 * even when the same HTTP status also carries transient upstream codes.
 */
export declare const DEFAULT_RULES: readonly RuleConfig[];
/**
 * Turn the failure already shown in Chat into a narrow, retryable rule.
 * Credential-looking text is refused outright: copying an API key into the
 * profile would be much worse than asking the user to fix the connection.
 */
export declare function deriveCapturedRule(input: {
    code?: string;
    message?: string;
    status?: number;
}): RuleConfig | null;
/** Structured view of one provider error body. */
export interface UpstreamFacts {
    /** First machine code from the JSON body (`code` / `error.code` / `error.type`). */
    upstreamCode?: string;
    /**
     * Every machine code found in the body, in textual order. A relay commonly
     * wraps the real cause in a transient-looking code, so rules must be able to
     * match any candidate rather than only the first one.
     */
    upstreamCodes: string[];
    /** HTTP status, from the failure or parsed out of its rendered message. */
    status?: number;
    /** The text the rules match against. */
    text: string;
}
/**
 * Extract the facts a rule needs from one failure.
 * @param failure - provider-neutral facts the adapter reported.
 * @returns every upstream machine code, status, and matchable text.
 */
export declare function readUpstreamFacts(failure: LlmFailure): UpstreamFacts;
/**
 * Decide whether one rule matches a failure.
 * @param rule - the rule to test.
 * @param failure - the failed attempt.
 * @param facts - parsed upstream facts.
 * @returns true when the rule points at this failure.
 */
export declare function ruleMatches(rule: RuleConfig, failure: LlmFailure, facts: UpstreamFacts): boolean;
/** Read-only view of runtime retry state, exposed to test/diagnostic hooks. */
export interface SmartRetryRuntimeState {
    readonly ledgerSize: number;
    readonly retryIdsSize: number;
    readonly providerCooldownUntil: ReadonlyMap<string, number>;
    getProviderCircuitState(provider: string): {
        readonly state: 'closed' | 'open' | 'half-open';
        readonly consecutiveFailures: number;
        readonly openUntil: number;
        readonly halfOpenProbeKey?: string;
    } | undefined;
}
/** Non-serializable hooks used to make decision timing deterministic in tests. */
export interface SmartRetryInternals {
    /** Random sample in the inclusive zero-to-one range used for jitter. */
    random?: () => number;
    /** Current clock in milliseconds used for shared backoff and circuit-breaker windows. */
    now?: () => number;
    /** Optional diagnostic/test hook receiving read-only access to runtime maps and circuit states. */
    onStateReady?: (state: SmartRetryRuntimeState) => void;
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
export declare function apply(ctx: Context, config?: Volatile<Config | undefined> | Config, internals?: SmartRetryInternals): void;
//# sourceMappingURL=index.d.ts.map