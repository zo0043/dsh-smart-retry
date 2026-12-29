import { test } from 'node:test'
import assert from 'node:assert/strict'

import { Context } from '@deepseek-ai/cordis'
import { apply, readUpstreamFacts, ruleMatches, DEFAULT_RULES } from '../lib/index.js'

/** Minimal harness that lets each case observe the retry decision. */
function harness(config = {}) {
  const handlers = new Map()
  const ctx = new Context()
  ctx.on = (event, listener) => {
    handlers.set(event, listener)
    return () => handlers.delete(event)
  }
  ctx.logger = { info() {}, warn() {}, error() {} }
  apply(ctx, { initialDelayMs: 1, maxDelayMs: 2, jitterRatio: 0, ...config })
  return {
    fire: (payload, next = async () => undefined) => handlers.get('agent/request-finish')(payload, next),
  }
}

const NO_CHANNEL = {
  code: 'SERVER',
  status: 503,
  message: 'openai API error (503): {"code":"no_available_candidate","message":"No available upstream candidate."}',
}

function payload(overrides = {}) {
  const { provider = 'api', failure, reason, config, ...rest } = overrides
  return {
    agent: { session: { id: 'session-1' } },
    turn: 1,
    step: 1,
    attemptId: 'attempt-1',
    config: config ?? { provider, model: 'test-model' },
    reason: reason ?? { kind: 'error', failure },
    startTime: 1000,
    endTime: 1010,
    signal: new AbortController().signal,
    retryPolicy: undefined,
    ...rest,
  }
}

test('a wrapper code no longer hides a terminal code in the same body', async () => {
  const failure = {
    code: 'SERVER',
    status: 503,
    message: 'openai API error (503): {"code":"upstream_error","error":{"code":"invalid_access_key"}}',
  }
  const facts = readUpstreamFacts(failure)
  assert.ok(facts.upstreamCodes.includes('upstream_error'))
  assert.ok(facts.upstreamCodes.includes('invalid_access_key'))

  let delegated = false
  const decision = await harness().fire(payload({ failure }), async () => {
    delegated = true
    return { kind: 'retry' }
  })
  assert.equal(decision, undefined, 'bad key must fail fast even inside a transient wrapper')
  assert.equal(delegated, false)
})

test('every code candidate is considered, not just the first', () => {
  const failure = {
    code: 'AUTH',
    status: 401,
    message: '{"code":"some_relay_code","error":{"type":"authentication_error"}}',
  }
  const facts = readUpstreamFacts(failure)
  assert.ok(facts.upstreamCodes.includes('some_relay_code'))
  assert.ok(facts.upstreamCodes.includes('authentication_error'))
  const terminal = DEFAULT_RULES.find(candidate => candidate.label?.startsWith('invalid-credential'))
  assert.ok(terminal)
  assert.equal(ruleMatches(terminal, failure, facts), true)
})

test('provider-real authentication wording is terminal without a machine code', async () => {
  const texts = [
    'Authentication Fails (no such user)',
    'Incorrect API key provided: sk-xxxx',
    '{"error":{"message":"Invalid API key"}}',
  ]
  for (const message of texts) {
    const decision = await harness().fire(payload({ failure: { code: 'AUTH', status: 401, message } }))
    assert.equal(decision, undefined, `expected terminal for: ${message}`)
  }
})

test('OpenAI wording "You do not have access to model" is terminal behind 403', async () => {
  const failure = {
    code: 'PI_AI_ERROR',
    status: 403,
    message: 'You do not have access to model gpt-x',
  }
  assert.equal(await harness().fire(payload({ failure })), undefined)
})

test('provider-specific envelopes are classified', async () => {
  const shapes = [
    {
      code: 'AUTH', status: 401,
      message: '{"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}',
    },
    {
      code: 'INVALID_REQUEST', status: 400,
      message: '{"error":{"code":400,"status":"INVALID_ARGUMENT","message":"API key not valid. Please pass a valid API key."}}',
    },
    {
      code: 'RATE_LIMIT', status: 429,
      message: '{"error":{"type":"insufficient_quota","message":"quota"}}',
    },
  ]
  for (const failure of shapes) {
    assert.equal(await harness().fire(payload({ failure })), undefined, `expected terminal for ${failure.message}`)
  }
})

test('Retry-After above maxDelayMs refuses to retry early', async () => {
  let delegated = false
  const decision = await harness({ maxDelayMs: 100 }).fire(
    payload({ failure: { ...NO_CHANNEL, providerRetryAfterMs: 60_000 } }),
    async () => {
      delegated = true
      return { kind: 'retry' }
    },
  )
  assert.equal(decision, undefined, 'must not retry before the server-requested delay')
  assert.equal(delegated, false)
})

test('Retry-After within maxDelayMs is honoured verbatim', async () => {
  let scheduled
  const session = {
    id: 'session-1',
    append(type, data) {
      if (type === 'llm/retry') scheduled = data
    },
  }
  const decision = await harness({ maxDelayMs: 100 }).fire(
    payload({ agent: { session }, failure: { ...NO_CHANNEL, providerRetryAfterMs: 5 } }),
  )
  assert.deepEqual(decision, { kind: 'retry' })
  assert.equal(scheduled.delayMs, 5)
})

test('a failure after visible stream output is never replayed', async () => {
  const session = {
    id: 'session-1',
    append() {},
    ownEvents: () => [
      { type: 'step/start', data: { turn: 1, step: 1 } },
      {
        type: 'assistant/attempt',
        data: {
          turn: 1, step: 1,
          stream: [{ type: 'text-chunks', time0: 0, index: 0, dt: [], texts: ['partial answer'] }],
        },
      },
    ],
  }
  const decision = await harness().fire(
    payload({
      agent: { session },
      failure: {
        code: 'SERVER',
        status: 200,
        message: '{"error":{"type":"upstream_sse_stream_failed"}}',
      },
    }),
    async () => ({ kind: 'retry' }),
  )
  assert.equal(decision, undefined, 'replaying committed output would duplicate tokens')
})

test('a failure before any output still retries normally', async () => {
  const session = {
    id: 'session-1',
    append() {},
    ownEvents: () => [
      { type: 'step/start', data: { turn: 1, step: 1 } },
      { type: 'assistant/attempt', data: { turn: 1, step: 1, stream: [] } },
    ],
  }
  const decision = await harness().fire(payload({ agent: { session }, failure: NO_CHANNEL }))
  assert.deepEqual(decision, { kind: 'retry' })
})
