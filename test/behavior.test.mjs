import { test } from 'node:test'
import assert from 'node:assert/strict'

import { Context } from '@deepseek-ai/cordis'
import { apply, DEFAULT_RULES } from '../lib/index.js'

/**
 * Build a plugin context that records event listeners instead of dispatching,
 * so each case can drive `agent/request-finish` directly and observe the
 * decision the plugin hands back to the agent loop.
 */
function harness(config = {}) {
  const handlers = new Map()
  const logs = []
  const ctx = new Context()
  ctx.on = (event, listener) => {
    handlers.set(event, listener)
    return () => handlers.delete(event)
  }
  ctx.logger = {
    info: (...args) => logs.push(args.map(String).join(' ')),
    warn: (...args) => logs.push(args.map(String).join(' ')),
  }
  apply(ctx, { initialDelayMs: 1, maxDelayMs: 2, jitterRatio: 0, ...config })
  const fire = (payload, next) => handlers.get('agent/request-finish')(payload, next)
  return { ctx, handlers, logs, fire }
}

const failure = (overrides) => ({ message: '', code: 'SERVER', ...overrides })

const agent = { session: { id: 'session-1' } }

function payload(overrides = {}) {
  const { provider = 'api', failure: f, reason, config, ...rest } = overrides
  return {
    agent,
    turn: 1,
    step: 1,
    attemptId: 'attempt-1',
    config: config ?? { provider, model: 'test-model' },
    reason: reason ?? { kind: 'error', failure: f },
    startTime: 1000,
    endTime: 1010,
    signal: new AbortController().signal,
    retryPolicy: undefined,
    ...rest,
  }
}

const NO_CHANNEL = failure({
  status: 503,
  message: 'openai API error (503): {"code":"no_available_candidate","message":"No available upstream candidate."}',
})

const BAD_KEY = failure({
  status: 401,
  message: 'openai API error (401): {"code":"invalid_access_key","message":"Invalid access key."}',
})

test('an upstream with no available channel is retried', async () => {
  const { fire } = harness({ maxRetries: 3 })
  const decision = await fire(payload({ failure: NO_CHANNEL }), async () => undefined)
  assert.deepEqual(decision, { kind: 'retry' })
})

test('a genuinely invalid API key is never retried', async () => {
  const { fire } = harness()
  let delegated = false
  const decision = await fire(payload({ failure: BAD_KEY }), async () => {
    delegated = true
    return undefined
  })
  assert.equal(decision, undefined)
  assert.equal(delegated, false)
})

test('terminal messages override transient wrapper codes behind a 4xx status', async () => {
  const { fire } = harness()
  const error = failure({status:403, message:'{"code":"upstream_error","message":"does not have access to model"}'})
  assert.equal(await fire(payload({failure:error}), async () => ({kind:'retry'})), undefined)
})

test('matched zero budget stops a previously registered retry listener', async () => {
  const ctx = new Context()
  ctx.logger = {info(){}, warn(){}}
  ctx.on('agent/request-finish', async () => ({kind:'retry'}))
  apply(ctx, {maxRetries:0})
  for (const f of [BAD_KEY, NO_CHANNEL]) {
    assert.equal(await ctx.waterfall('agent/request-finish', payload({failure:f}), async () => undefined), undefined)
  }
})

test('structural recovery codes are delegated so built-in repair can run', async () => {
  const { fire } = harness()
  // A relay renders an overflow as a transient wrapper; compaction must still see it.
  const overflow = failure({
    code: 'CONTEXT_WINDOW_EXCEEDED',
    status: 502,
    message: '{"code":"upstream_error","message":"maximum context length is 128000 tokens"}',
  })
  let delegated = false
  const beforeResend = async () => {}
  const decision = await fire(payload({ failure: overflow }), async () => {
    delegated = true
    return { kind: 'retry', beforeResend }
  })
  assert.equal(delegated, true)
  assert.deepEqual(decision, { kind: 'retry', beforeResend })
  assert.equal(decision.beforeResend, beforeResend)
})

test('a model-access message is terminal only behind a 4xx status', async () => {
  const { fire } = harness()
  const denied = failure({ status: 403, message: '{"code":"model_forbidden","message":"does not have access to model gpt-x"}' })
  let delegated = false
  assert.equal(await fire(payload({ failure: denied }), async () => {
    delegated = true
  }), undefined)
  assert.equal(delegated, false)
  // The same words wrapped in a 5xx are a transient upstream, not a permission decision.
  const wrapped = failure({ status: 502, message: '{"code":"upstream_error","message":"does not have access to model gpt-x"}' })
  assert.deepEqual(await fire(payload({ failure: wrapped }), async () => undefined), { kind: 'retry' })
})

test('the retry budget is honoured without delegating exhausted requests', async () => {
  const { fire } = harness({ maxRetries: 2 })
  const outcomes = []
  for (let attempt = 0; attempt < 4; attempt += 1) {
    let delegated = false
    const decision = await fire(payload({ failure: NO_CHANNEL }), async () => {
      delegated = true
      return undefined
    })
    outcomes.push(delegated ? 'delegated' : decision?.kind === 'retry' ? 'retry' : 'none')
  }
  assert.deepEqual(outcomes, ['retry', 'retry', 'none', 'none'])
})

test('an unclassified failure is delegated untouched', async () => {
  const { fire } = harness()
  let delegated = false
  await fire(payload({ failure: failure({ status: 500, message: 'something unexpected' }) }), async () => {
    delegated = true
    return undefined
  })
  assert.equal(delegated, true)
})

test('a provider outside the allowlist is delegated untouched', async () => {
  const { fire } = harness({ providers: ['other'] })
  let delegated = false
  await fire(payload({ provider: 'api', failure: NO_CHANNEL }), async () => {
    delegated = true
    return undefined
  })
  assert.equal(delegated, true)
})

test('disabling the plugin delegates every failure', async () => {
  const { fire } = harness({ enabled: false })
  let delegated = false
  await fire(payload({ failure: NO_CHANNEL }), async () => {
    delegated = true
    return undefined
  })
  assert.equal(delegated, true)
})

test('custom rules replace the defaults', async () => {
  const { fire } = harness({
    rules: [
      { label: 'everything-transient', messagePatterns: ['flaky'], action: 'retry' },
    ],
  })
  const decision = await fire(
    payload({ failure: failure({ status: 500, message: 'flaky upstream' }) }),
    async () => undefined,
  )
  assert.deepEqual(decision, { kind: 'retry' })
  // A default-rule code is no longer claimed once custom rules are supplied.
  let delegated = false
  await fire(payload({ failure: NO_CHANNEL }), async () => {
    delegated = true
    return undefined
  })
  assert.equal(delegated, true)
})

test('an aborted request never schedules a retry', async () => {
  const { fire } = harness()
  const controller = new AbortController()
  controller.abort()
  let delegated = false
  await fire(payload({ reason: { kind: 'aborted', failure: NO_CHANNEL }, signal: controller.signal }), async () => {
    delegated = true
    return undefined
  })
  assert.equal(delegated, true)
})

test('aborted finish reason with live turn signal still applies rules', async () => {
  const { fire } = harness({ maxRetries: 2 })
  const retryDecision = await fire(
    payload({ reason: { kind: 'aborted', failure: NO_CHANNEL } }),
    async () => undefined,
  )
  assert.deepEqual(retryDecision, { kind: 'retry' })

  let delegated = false
  const failDecision = await fire(
    payload({ reason: { kind: 'aborted', failure: BAD_KEY } }),
    async () => {
      delegated = true
      return { kind: 'retry' }
    },
  )
  assert.equal(failDecision, undefined)
  assert.equal(delegated, false)
})

test('non-failure finish reasons (stop, tool-calls, max-tokens) always delegate via next()', async () => {
  for (const mode of ['supplement', 'exclusive']) {
    const { fire } = harness({ mode })
    for (const reason of [
      { kind: 'stop' },
      { kind: 'tool-calls' },
      { kind: 'max-tokens' },
      { kind: 'max-tokens', maxTokens: 512 },
    ]) {
      let delegated = false
      const decision = await fire(payload({ reason }), async () => {
        delegated = true
        return undefined
      })
      assert.equal(delegated, true, `expected delegation for ${reason.kind} in ${mode} mode`)
      assert.equal(decision, undefined)
    }
  }
})

test('downstream retry action with beforeResend is preserved verbatim on max-tokens and stop', async () => {
  for (const mode of ['supplement', 'exclusive']) {
    const { fire } = harness({ mode })
    for (const reason of [{ kind: 'max-tokens', maxTokens: 256 }, { kind: 'stop' }]) {
      let ran = false
      const beforeResend = async () => { ran = true }
      const decision = await fire(payload({ reason }), async () => ({ kind: 'retry', beforeResend }))
      assert.equal(decision?.kind, 'retry', `expected retry passthrough for ${reason.kind} in ${mode} mode`)
      assert.equal(decision?.beforeResend, beforeResend)
      await decision.beforeResend()
      assert.equal(ran, true)
    }
  }
})

test('default rules cover the documented terminal and transient cases', () => {
  const actions = Object.fromEntries(DEFAULT_RULES.map(rule => [rule.label, rule.action]))
  assert.equal(actions['invalid-credential (terminal)'], 'fail')
  assert.equal(actions['no-upstream-channel (transient)'], 'retry')
  assert.equal(actions['upstream-overloaded (transient)'], 'retry')
  assert.equal(actions['quota-exhausted (terminal)'], 'fail')
})

test('closing a turn releases its retry budget', async () => {
  // Without the session/event reset, the next turn reusing the same step
  // coordinates would inherit an exhausted budget and stop retrying.
  const { handlers, fire } = harness({ maxRetries: 1 })
  const p = payload({ failure: NO_CHANNEL })
  assert.deepEqual(await fire(p, async () => undefined), { kind: 'retry' })
  assert.equal(await fire(p, async () => undefined), undefined)
  handlers.get('session/event')({ id: 'session-1' }, { type: 'turn/end' })
  assert.deepEqual(await fire(p, async () => undefined), { kind: 'retry' })
})
