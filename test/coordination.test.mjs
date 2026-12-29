import { test } from 'node:test'
import assert from 'node:assert/strict'

import { Context } from '@deepseek-ai/cordis'
import { apply, Config } from '../lib/index.js'

const NO_CHANNEL = {
  code: 'SERVER',
  status: 503,
  message: 'openai API error (503): {"code":"no_available_candidate","message":"No available upstream candidate."}',
}

const RATE_LIMIT_RULE = {
  label: 'rate-limit (transient)',
  codes: ['RATE_LIMIT'],
  statuses: [429],
  messagePatterns: ['rate limit'],
  action: 'retry',
}

const RATE_LIMIT_429 = {
  code: 'RATE_LIMIT',
  status: 429,
  message: 'openai API error (429): {"code":"rate_limit_exceeded","message":"Rate limit reached"}',
}

function makeSession(id) {
  const events = []
  return {
    id,
    events,
    append(type, data) {
      events.push({ type, data })
      return { type, data, seq: events.length }
    },
  }
}

function payload(overrides = {}) {
  const {
    session = makeSession('session-1'),
    provider = 'api',
    failure = NO_CHANNEL,
    reason,
    config,
    ...rest
  } = overrides
  return {
    agent: { session },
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

function harness(config = {}, internals = {}) {
  const handlers = new Map()
  const logs = []
  let state
  const ctx = new Context()
  ctx.on = (event, listener) => {
    handlers.set(event, listener)
    return () => handlers.delete(event)
  }
  ctx.logger = {
    info: (...args) => logs.push(args.map(String).join(' ')),
    warn: (...args) => logs.push(args.map(String).join(' ')),
    error: (...args) => logs.push(args.map(String).join(' ')),
  }
  apply(
    ctx,
    { initialDelayMs: 1, maxDelayMs: 50, jitterRatio: 0, ...config },
    { ...internals, onStateReady: (s) => { state = s } },
  )
  return {
    ctx,
    handlers,
    logs,
    state,
    fire: (p, next = async () => undefined) => handlers.get('agent/request-finish')(p, next),
  }
}

// ---------------------------------------------------------------------------
// 1. Memory leak & disposal cleanup tests
// ---------------------------------------------------------------------------

test('session/disposed purges ledger and retryIds for that session without affecting prefix-similar siblings', async () => {
  const { handlers, fire, state } = harness({ maxRetries: 1 })
  const s1 = makeSession('session-1')
  const s10 = makeSession('session-10')

  // Exhaust retry budget for both session-1 (two steps) and session-10.
  assert.deepEqual(await fire(payload({ session: s1, turn: 1, step: 1 })), { kind: 'retry' })
  assert.deepEqual(await fire(payload({ session: s1, turn: 1, step: 2 })), { kind: 'retry' })
  assert.deepEqual(await fire(payload({ session: s10, turn: 1, step: 1 })), { kind: 'retry' })
  assert.equal(state.ledgerSize, 3)
  assert.equal(state.retryIdsSize, 3)

  // Both are currently exhausted on (1, 1).
  assert.equal(await fire(payload({ session: s1, turn: 1, step: 1 })), undefined)
  assert.equal(await fire(payload({ session: s10, turn: 1, step: 1 })), undefined)

  // Disposing session-1 must purge only session-1 entries, leaving session-10 intact.
  handlers.get('session/disposed')(s1)
  assert.equal(state.ledgerSize, 1)
  assert.equal(state.retryIdsSize, 1)

  // session-10 is still exhausted, while session-1 starts fresh at retry 1.
  assert.equal(await fire(payload({ session: s10, turn: 1, step: 1 })), undefined)
  assert.deepEqual(await fire(payload({ session: s1, turn: 1, step: 1 })), { kind: 'retry' })
  const lastRetryEvent = s1.events.filter(e => e.type === 'llm/retry').at(-1)
  assert.equal(lastRetryEvent.data.retry, 1)

  // Disposing both leaves zero entries behind.
  handlers.get('session/disposed')(s1)
  handlers.get('session/disposed')(s10)
  assert.equal(state.ledgerSize, 0)
  assert.equal(state.retryIdsSize, 0)
})

test('agent/disposed purges ledger and retryIds and resets retry budget for the session', async () => {
  const { handlers, fire, state } = harness({ maxRetries: 1 })
  const s = makeSession('seat-42')

  assert.deepEqual(await fire(payload({ session: s })), { kind: 'retry' })
  assert.equal(await fire(payload({ session: s })), undefined)
  assert.equal(state.ledgerSize, 1)
  assert.equal(state.retryIdsSize, 1)

  handlers.get('agent/disposed')({ agent: { session: s } })
  assert.equal(state.ledgerSize, 0)
  assert.equal(state.retryIdsSize, 0)

  // Subsequent retry on the same coordinates starts fresh at retry 1.
  assert.deepEqual(await fire(payload({ session: s })), { kind: 'retry' })
  const retryEvents = s.events.filter(e => e.type === 'llm/retry')
  assert.deepEqual(retryEvents.map(e => e.data.retry), [1, 1])
})

test('long-running always-on workload over real Cordis context leaks zero entries after disposals', async () => {
  const ctx = new Context()
  ctx.logger = { info() {}, warn() {}, error() {} }
  let state
  apply(
    ctx,
    { initialDelayMs: 1, maxDelayMs: 5, jitterRatio: 0, maxRetries: 2 },
    { onStateReady: (s) => { state = s } },
  )

  for (let i = 0; i < 60; i += 1) {
    const s = makeSession(`ephemeral-seat-${i}`)
    const decision = await ctx.waterfall('agent/request-finish', payload({ session: s }), async () => undefined)
    assert.deepEqual(decision, { kind: 'retry' })
    if (i % 2 === 0) {
      ctx.emit('agent/disposed', { agent: { session: s } })
    } else {
      ctx.emit('session/disposed', s)
    }
  }

  assert.equal(state.ledgerSize, 0)
  assert.equal(state.retryIdsSize, 0)
})

test('plugin disposal clears ledger, retryIds, cooldowns, circuit states, and aborts active waits', async () => {
  const root = new Context()
  root.logger = { info() {}, warn() {}, error() {} }
  let state
  const clock = 10_000
  const fork = root.plugin((subCtx) => {
    apply(
      subCtx,
      {
        initialDelayMs: 500,
        maxDelayMs: 500,
        jitterRatio: 0,
        circuitBreakerThreshold: 5,
      },
      { now: () => clock, onStateReady: (s) => { state = s } },
    )
  })
  await fork

  const s = makeSession('long-wait')
  const inflight = root.waterfall('agent/request-finish', payload({ session: s }), async () => undefined)
  // Let recover() reach cancellableDelay.
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(state.ledgerSize, 1)
  assert.equal(state.retryIdsSize, 1)
  assert.ok(state.providerCooldownUntil.has('api'))
  assert.ok(state.getProviderCircuitState('api') !== undefined)

  await fork.dispose()
  assert.equal(await inflight, undefined, 'in-flight delay should abort cleanly on plugin disposal')
  assert.equal(state.ledgerSize, 0)
  assert.equal(state.retryIdsSize, 0)
  assert.equal(state.providerCooldownUntil.size, 0)
  assert.equal(state.getProviderCircuitState('api'), undefined)
})

// ---------------------------------------------------------------------------
// 2. Provider-level shared backoff coalescing tests
// ---------------------------------------------------------------------------

test('concurrent multi-session retries on the same provider coalesce onto the shared cooldown window', async () => {
  let clock = 100_000
  const { fire } = harness(
    {
      initialDelayMs: 5,
      maxDelayMs: 100,
      jitterRatio: 0,
      coalesceProviderBackoff: true,
      rules: [RATE_LIMIT_RULE],
    },
    { now: () => clock },
  )

  // 6 Hive seats hit 429 on provider 'api'; Seat 1 receives Retry-After: 40ms.
  const seat1 = makeSession('hive-seat-1')
  const p1 = fire(payload({
    session: seat1,
    provider: 'api',
    failure: { ...RATE_LIMIT_429, providerRetryAfterMs: 40 },
  }))

  // 5ms later, Seats 2..6 fail without Retry-After (local initialDelayMs = 5ms).
  clock += 5
  const otherSeats = Array.from({ length: 5 }, (_, idx) => makeSession(`hive-seat-${idx + 2}`))
  const otherPromises = otherSeats.map(s =>
    fire(payload({ session: s, provider: 'api', failure: RATE_LIMIT_429 })),
  )

  // Meanwhile Seat 7 fails on a completely different provider 'anthropic'.
  const anthropicSeat = makeSession('hive-seat-anthropic')
  const anthropicPromise = fire(payload({
    session: anthropicSeat,
    provider: 'anthropic',
    failure: RATE_LIMIT_429,
  }))

  const decisions = await Promise.all([p1, ...otherPromises, anthropicPromise])
  for (const d of decisions) assert.deepEqual(d, { kind: 'retry' })

  assert.equal(seat1.events.find(e => e.type === 'llm/retry').data.delayMs, 40)
  for (const s of otherSeats) {
    const scheduled = s.events.find(e => e.type === 'llm/retry').data
    assert.equal(scheduled.delayMs, 35, 'same-provider seats must respect remaining shared cooldown (40 - 5 = 35ms)')
  }
  assert.equal(
    anthropicSeat.events.find(e => e.type === 'llm/retry').data.delayMs,
    5,
    'unrelated providers must not be delayed by api cooldown',
  )
})

test('coalesced retries with jitter stagger after shared cooldown without ratcheting it', async () => {
  const clock = 50_000
  const { fire, state } = harness(
    {
      initialDelayMs: 5,
      maxDelayMs: 100,
      jitterRatio: 0.2,
      coalesceProviderBackoff: true,
    },
    { now: () => clock, random: () => 0.5 },
  )

  const seat1 = makeSession('seat-1')
  const seat2 = makeSession('seat-2')
  const seat3 = makeSession('seat-3')

  const p1 = fire(payload({ session: seat1, failure: { ...NO_CHANNEL, providerRetryAfterMs: 30 } }))
  const p2 = fire(payload({ session: seat2, failure: NO_CHANNEL }))
  const p3 = fire(payload({ session: seat3, failure: NO_CHANNEL }))
  await Promise.all([p1, p2, p3])

  // Shared cooldown horizon stays anchored at clock + 30 (no snowballing).
  assert.equal(state.providerCooldownUntil.get('api'), clock + 30)
  // Seats 2 & 3 wait remaining (30) + stagger (round(30 * 0.2 * 0.5) = 3) = 33ms.
  assert.equal(seat2.events.find(e => e.type === 'llm/retry').data.delayMs, 33)
  assert.equal(seat3.events.find(e => e.type === 'llm/retry').data.delayMs, 33)
})

test('disabling coalesceProviderBackoff keeps per-session delays independent', async () => {
  const clock = 10_000
  const { fire } = harness(
    {
      initialDelayMs: 5,
      maxDelayMs: 100,
      jitterRatio: 0,
      coalesceProviderBackoff: false,
    },
    { now: () => clock },
  )

  const seat1 = makeSession('seat-1')
  const seat2 = makeSession('seat-2')
  await Promise.all([
    fire(payload({ session: seat1, failure: { ...NO_CHANNEL, providerRetryAfterMs: 30 } })),
    fire(payload({ session: seat2, failure: NO_CHANNEL })),
  ])

  assert.equal(seat1.events.find(e => e.type === 'llm/retry').data.delayMs, 30)
  assert.equal(seat2.events.find(e => e.type === 'llm/retry').data.delayMs, 5)
})

test('Retry-After exceeding maxDelayMs still seeds shared cooldown capped by sibling maxDelayMs', async () => {
  const clock = 10_000
  const { fire } = harness(
    {
      initialDelayMs: 2,
      maxDelayMs: 25,
      jitterRatio: 0,
      coalesceProviderBackoff: true,
    },
    { now: () => clock },
  )

  const seat1 = makeSession('seat-1')
  const seat2 = makeSession('seat-2')

  // Seat 1 refuses to retry early because Retry-After (10_000) > maxDelayMs (25).
  assert.equal(
    await fire(payload({ session: seat1, failure: { ...NO_CHANNEL, providerRetryAfterMs: 10_000 } })),
    undefined,
  )
  // Seat 2 (no Retry-After) backs off up to its maxDelayMs ceiling (25ms) rather than 2ms.
  assert.deepEqual(await fire(payload({ session: seat2, failure: NO_CHANNEL })), { kind: 'retry' })
  assert.equal(seat2.events.find(e => e.type === 'llm/retry').data.delayMs, 25)
})

test('a successful finish on a provider clears its stale shared cooldown', async () => {
  const clock = 10_000
  const { fire, state } = harness(
    { initialDelayMs: 5, maxDelayMs: 100, jitterRatio: 0, coalesceProviderBackoff: true },
    { now: () => clock },
  )

  const seat1 = makeSession('seat-1')
  await fire(payload({ session: seat1, failure: { ...NO_CHANNEL, providerRetryAfterMs: 40 } }))
  assert.equal(state.providerCooldownUntil.get('api'), clock + 40)

  // Provider succeeds on another session -> cooldown cleared.
  await fire(payload({ session: makeSession('seat-ok'), reason: { kind: 'stop' } }), async () => undefined)
  assert.equal(state.providerCooldownUntil.has('api'), false)

  // Next failure uses its normal initialDelayMs (5ms) instead of 40ms.
  const seat2 = makeSession('seat-2')
  await fire(payload({ session: seat2, failure: NO_CHANNEL }))
  assert.equal(seat2.events.find(e => e.type === 'llm/retry').data.delayMs, 5)
})

// ---------------------------------------------------------------------------
// 3. Provider-level circuit breaker tests
// ---------------------------------------------------------------------------

test('circuit breaker trips after consecutive transient failures, fast-fails while open, and recovers via half-open probe', async () => {
  let clock = 100_000
  const { fire, state } = harness(
    {
      initialDelayMs: 2,
      maxDelayMs: 10,
      jitterRatio: 0,
      maxRetries: 3,
      circuitBreakerThreshold: 3,
      circuitBreakerCooldownMs: 30_000,
    },
    { now: () => clock },
  )

  // Failures #1 and #2 retry normally (circuit stays closed).
  assert.deepEqual(await fire(payload({ session: makeSession('s1') })), { kind: 'retry' })
  assert.deepEqual(await fire(payload({ session: makeSession('s2') })), { kind: 'retry' })
  assert.equal(state.getProviderCircuitState('api').state, 'closed')
  assert.equal(state.getProviderCircuitState('api').consecutiveFailures, 2)

  // Failure #3 reaches threshold -> trips circuit OPEN and refuses retry.
  assert.equal(await fire(payload({ session: makeSession('s3') })), undefined)
  assert.equal(state.getProviderCircuitState('api').state, 'open')
  assert.equal(state.getProviderCircuitState('api').openUntil, clock + 30_000)

  // Failure #4 during cooldown fast-fails immediately without adding ledger entry.
  clock += 10_000
  const beforeLedger = state.ledgerSize
  assert.equal(await fire(payload({ session: makeSession('s4') })), undefined)
  assert.equal(state.ledgerSize, beforeLedger)

  // Another provider is isolated and continues to retry normally.
  assert.deepEqual(
    await fire(payload({ session: makeSession('s-other'), provider: 'anthropic' })),
    { kind: 'retry' },
  )

  // Advance clock past cooldown -> HALF-OPEN.
  clock += 20_000
  assert.equal(state.getProviderCircuitState('api').state, 'half-open')

  // Concurrent failures in half-open: only the first is admitted as the probe; sibling fast-fails.
  const probeSession = makeSession('probe-1')
  const probePromise = fire(payload({ session: probeSession }))
  const concurrentSibling = await fire(payload({ session: makeSession('sibling-during-probe') }))
  assert.equal(concurrentSibling, undefined, 'only one half-open probe may be in flight at a time')
  assert.deepEqual(await probePromise, { kind: 'retry' })

  // Probe's retried LLM request succeeds -> circuit closes completely.
  await fire(payload({ session: probeSession, reason: { kind: 'stop' } }), async () => undefined)
  assert.equal(state.getProviderCircuitState('api'), undefined)

  // Next failure starts fresh from consecutiveFailures = 1 and retries.
  assert.deepEqual(await fire(payload({ session: makeSession('post-recovery') })), { kind: 'retry' })
  assert.equal(state.getProviderCircuitState('api').consecutiveFailures, 1)
})

test('a failing half-open probe immediately re-opens the circuit even when its retry budget is exhausted', async () => {
  let clock = 10_000
  const { fire, state } = harness(
    {
      initialDelayMs: 1,
      maxDelayMs: 5,
      jitterRatio: 0,
      maxRetries: 1,
      circuitBreakerThreshold: 2,
      circuitBreakerCooldownMs: 15_000,
    },
    { now: () => clock },
  )

  // Trip the breaker (threshold = 2).
  assert.deepEqual(await fire(payload({ session: makeSession('s1') })), { kind: 'retry' })
  assert.equal(await fire(payload({ session: makeSession('s2') })), undefined)
  assert.equal(state.getProviderCircuitState('api').state, 'open')

  // Cooldown elapses -> admit probe (uses its 1/1 retry budget).
  clock += 15_000
  const probe = makeSession('probe')
  assert.deepEqual(await fire(payload({ session: probe })), { kind: 'retry' })
  assert.equal(state.getProviderCircuitState('api').halfOpenProbeKey, 'probe\u00001\u00001')

  // Probe's retried attempt fails again (now used === 1 === maxRetries).
  clock += 100
  assert.equal(await fire(payload({ session: probe })), undefined)
  const circuit = state.getProviderCircuitState('api')
  assert.equal(circuit.state, 'open', 'failed half-open probe must immediately re-open the circuit')
  assert.equal(circuit.openUntil, clock + 15_000)
  assert.equal(circuit.halfOpenProbeKey, undefined)
})

test('aborting or disposing a half-open probe releases the probe slot instead of wedging the circuit', async () => {
  let clock = 20_000
  const { handlers, fire, state } = harness(
    {
      initialDelayMs: 50,
      maxDelayMs: 100,
      jitterRatio: 0,
      maxRetries: 2,
      circuitBreakerThreshold: 1,
      circuitBreakerCooldownMs: 5_000,
    },
    { now: () => clock },
  )

  // Failure #1 immediately trips circuit (threshold = 1).
  assert.equal(await fire(payload({ session: makeSession('s1') })), undefined)
  assert.equal(state.getProviderCircuitState('api').state, 'open')

  // Cooldown elapses -> start probe 1, then abort its wait mid-flight.
  clock += 5_000
  const abortController = new AbortController()
  const probe1 = fire(payload({ session: makeSession('probe-aborted'), signal: abortController.signal }))
  await new Promise(resolve => setTimeout(resolve, 5))
  assert.equal(state.getProviderCircuitState('api').halfOpenProbeKey, 'probe-aborted\u00001\u00001')
  abortController.abort()
  assert.equal(await probe1, undefined)
  assert.equal(state.getProviderCircuitState('api').halfOpenProbeKey, undefined)

  // Probe 2 can now claim the half-open slot; if its session is disposed before finishing, slot is also released.
  const probe2Session = makeSession('probe-disposed')
  const probe2 = fire(payload({ session: probe2Session }))
  await new Promise(resolve => setTimeout(resolve, 5))
  assert.equal(state.getProviderCircuitState('api').halfOpenProbeKey, 'probe-disposed\u00001\u00001')
  handlers.get('session/disposed')(probe2Session)
  assert.equal(state.getProviderCircuitState('api').halfOpenProbeKey, undefined)
  await probe2

  // Probe 3 is still admitted cleanly.
  const probe3Session = makeSession('probe-ok')
  assert.deepEqual(await fire(payload({ session: probe3Session })), { kind: 'retry' })
})

test('disabling circuitBreakerThreshold live via volatile config immediately unblocks an open circuit', async () => {
  const clock = 10_000
  let current = {
    initialDelayMs: 1,
    maxDelayMs: 5,
    jitterRatio: 0,
    circuitBreakerThreshold: 1,
    circuitBreakerCooldownMs: 60_000,
  }
  const volatileHandle = { get: () => current }
  const { fire, state } = harness(volatileHandle, { now: () => clock })

  // Trip the breaker.
  assert.equal(await fire(payload({ session: makeSession('s1') })), undefined)
  assert.equal(state.getProviderCircuitState('api').state, 'open')

  // Disable breaker live -> next failure retries immediately.
  current = { ...current, circuitBreakerThreshold: 0 }
  assert.deepEqual(await fire(payload({ session: makeSession('s2') })), { kind: 'retry' })
  assert.equal(state.getProviderCircuitState('api'), undefined)
})

test('Config schema exposes volatile defaults for backoff coalescing and circuit breaker', () => {
  assert.equal(Config.meta.volatile, true)
  const parsedHandle = Config({})
  assert.equal(typeof parsedHandle.get, 'function')
  const parsed = parsedHandle.get()
  assert.equal(parsed.coalesceProviderBackoff, true)
  assert.equal(parsed.circuitBreakerThreshold, 0)
  assert.equal(parsed.circuitBreakerCooldownMs, 30000)

  const custom = Config({
    coalesceProviderBackoff: false,
    circuitBreakerThreshold: 5,
    circuitBreakerCooldownMs: 12_000,
  }).get()
  assert.equal(custom.coalesceProviderBackoff, false)
  assert.equal(custom.circuitBreakerThreshold, 5)
  assert.equal(custom.circuitBreakerCooldownMs, 12_000)
})
