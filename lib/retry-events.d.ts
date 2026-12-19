/**
 * Session events this plugin records so a retry is visible in the chat UI.
 *
 * `dsh-llm-retry` declares the same two events. This plugin cannot import that
 * package (it is not a dependency and may be disabled), so the shape is
 * restated here: identical fields, same meaning, and the UI treats both
 * producers the same way.
 *
 * @module dsh-smart-retry/retry-events
 */
import type { LlmFailure } from '@deepseek-ai/dsh-llm';
declare module '@deepseek-ai/dsh-session/types' {
    interface SessionEventMap {
        /** One retry this plugin scheduled: which rule, how many, and how long the wait. */
        'llm/retry': {
            retryId: string;
            turn: number;
            step: number;
            provider: string;
            mode: 'normal';
            policyKey: string;
            retry: number;
            maxRetries: number;
            delayMs: number;
            failure: LlmFailure;
        };
        /** Written after the wait completes, right before the next attempt starts. */
        'llm/retry-started': {
            retryId: string;
            turn: number;
            step: number;
            retry: number;
        };
    }
}
export {};
//# sourceMappingURL=retry-events.d.ts.map