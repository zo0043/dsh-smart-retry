import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import semver from 'semver'
import { Context } from '@deepseek-ai/cordis'
import { apply } from '../lib/index.js'

const NO_CHANNEL = {
  code: 'SERVER',
  status: 503,
  message: 'openai API error (503): {"code":"no_available_candidate","message":"No available upstream candidate."}',
}

const BAD_KEY = {
  code: 'AUTH',
  status: 401,
  message: 'openai API error (401): {"code":"invalid_access_key","message":"Invalid access key."}',
}

const UNKNOWN_ERROR = {
  code: 'SERVER',
  status: 500,
  message: 'unexpected opaque gateway failure',
}

const CONTEXT_OVERFLOW = {
  code: 'CONTEXT_WINDOW_EXCEEDED',
  status: 502,
  message: '{"code":"upstream_error","message":"maximum context length exceeded"}',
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

function makeSession(id, initialOwnEvents = []) {
  const events = []
  return {
    id,
    events,
    ownEvents: () => initialOwnEvents,
    append(type, data) {
      events.push({ type, data })
      return { type, data, seq: events.length }
    },
  }
}

/**
 * Create a real Cordis runtime harness simulating either DSH 0.3 or DSH 0.4:
 * - DSH 0.3 dispatches failures via `agent/request-error` and reports
 *   provider successes via `session/event` (`assistant/message`).
 * - DSH 0.4 dispatches failures and finishes via `agent/request-finish` (and
 *   also emits `session/event` `assistant/message` on committed responses).
 */
function createRuntime(version, config = {}, { now, random, withNativeRetry = false } = {}) {
  const root = new Context()
  root.logger = { info() {}, warn() {}, error() {} }

  if (withNativeRetry) {
    if (version === '0.3') {
      root.on('agent/request-error', async (_payload, next) => {
        const decision = await next()
        return decision ?? { kind: 'retry' }
      })
    } else {
      root.on('agent/request-finish', async (payload, next) => {
        if (payload.reason.kind !== 'error' && payload.reason.kind !== 'aborted') {
          return next()
        }
        const decision = await next()
        return decision ?? { kind: 'retry' }
      })
    }
  }

  let state
  const fork = root.plugin((subCtx) => {
    apply(
      subCtx,
      { initialDelayMs: 1, maxDelayMs: 50, jitterRatio: 0, ...config },
      {
        ...(now === undefined ? {} : { now }),
        ...(random === undefined ? {} : { random }),
        onStateReady: (s) => { state = s },
      },
    )
  })

  async function fail({
    session = makeSession('session-1'),
    provider = 'api',
    turn = 1,
    step = 1,
    failure = NO_CHANNEL,
    signal = new AbortController().signal,
    fallback = async () => undefined,
  } = {}) {
    if (version === '0.3') {
      return root.waterfall(
        'agent/request-error',
        { agent: { session }, turn, step, provider, failure, retryPolicy: undefined, signal },
        fallback,
      )
    }
    return root.waterfall(
      'agent/request-finish',
      {
        agent: { session },
        turn,
        step,
        attemptId: 'attempt-1',
        config: { provider, model: 'test-model' },
        reason: { kind: 'error', failure },
        startTime: 1000,
        endTime: 1010,
        retryPolicy: undefined,
        signal,
      },
      fallback,
    )
  }

  async function succeed({
    session = makeSession('session-1'),
    provider = 'api',
    turn = 1,
    step = 1,
    signal = new AbortController().signal,
  } = {}) {
    if (version === '0.4') {
      await root.waterfall(
        'agent/request-finish',
        {
          agent: { session },
          turn,
          step,
          attemptId: 'attempt-ok',
          config: { provider, model: 'test-model' },
          reason: { kind: 'stop' },
          startTime: 1000,
          endTime: 1010,
          retryPolicy: undefined,
          signal,
        },
        async () => undefined,
      )
    }
    // Both DSH 0.3 and DSH 0.4 append `assistant/message` on committed responses.
    // On 0.3 this is the sole success signal; on 0.4 it confirms idempotency.
    root.emit('session/event', session, {
      type: 'assistant/message',
      data: {
        turn,
        step,
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'ok' }],
          source: { provider, model: 'test-model' },
        },
        stream: [],
      },
    })
  }

  function emitStepStart(session, turn, step) {
    root.emit('session/event', session, { type: 'step/start', data: { turn, step } })
  }

  function emitTurnEnd(session, turn) {
    root.emit('session/event', session, { type: 'turn/end', data: { turn, reason: { kind: 'completed' } } })
  }

  return {
    root,
    fork,
    get state() { return state },
    fail,
    succeed,
    emitStepStart,
    emitTurnEnd,
  }
}

async function runParity(scenario) {
  const result03 = await scenario('0.3')
  const result04 = await scenario('0.4')
  assert.deepEqual(result03, result04, 'DSH 0.3 and DSH 0.4 behavior must be 100% identical')
  return { result03, result04 }
}

// ---------------------------------------------------------------------------
// 1. Core decisions, retry ledger, and llm/retry event parity
// ---------------------------------------------------------------------------

test('parity: transient retry, terminal fast-fail, structural delegation, provider filter, disabled, and aborted signal', async () => {
  await runParity(async (version) => {
    const rt = createRuntime(version, { maxRetries: 3 })
    await rt.fork

    const retryDecision = await rt.fail({ failure: NO_CHANNEL })
    let delegatedOnTerminal = false
    const terminalDecision = await rt.fail({
      failure: BAD_KEY,
      fallback: async () => { delegatedOnTerminal = true; return { kind: 'retry' } },
    })

    let delegatedOnUnknown = false
    const unknownDecision = await rt.fail({
      failure: UNKNOWN_ERROR,
      fallback: async () => { delegatedOnUnknown = true; return { kind: 'retry' } },
    })

    let delegatedOnStructural = false
    const beforeResend = () => 'compacted'
    const structuralDecision = await rt.fail({
      failure: CONTEXT_OVERFLOW,
      fallback: async () => { delegatedOnStructural = true; return { kind: 'retry', beforeResend } },
    })

    const abortedController = new AbortController()
    abortedController.abort()
    let delegatedOnAborted = false
    const abortedDecision = await rt.fail({
      failure: NO_CHANNEL,
      signal: abortedController.signal,
      fallback: async () => { delegatedOnAborted = true; return undefined },
    })

    const rtFiltered = createRuntime(version, { providers: ['other'] })
    await rtFiltered.fork
    let delegatedOnFiltered = false
    await rtFiltered.fail({
      provider: 'api',
      failure: NO_CHANNEL,
      fallback: async () => { delegatedOnFiltered = true; return undefined },
    })

    const rtDisabled = createRuntime(version, { enabled: false })
    await rtDisabled.fork
    let delegatedOnDisabled = false
    await rtDisabled.fail({
      failure: NO_CHANNEL,
      fallback: async () => { delegatedOnDisabled = true; return undefined },
    })

    await rt.fork.dispose()
    await rtFiltered.fork.dispose()
    await rtDisabled.fork.dispose()

    return {
      retryDecision,
      terminalDecision,
      delegatedOnTerminal,
      unknownDecision,
      delegatedOnUnknown,
      structuralKind: structuralDecision?.kind,
      structuralMarker: structuralDecision?.beforeResend?.(),
      delegatedOnStructural,
      abortedDecision,
      delegatedOnAborted,
      delegatedOnFiltered,
      delegatedOnDisabled,
    }
  })
})

test('parity: retry ledger exhaustion, step/turn resets, and llm/retry + llm/retry-started events', async () => {
  const { result03 } = await runParity(async (version) => {
    const rt = createRuntime(version, { maxRetries: 2, initialDelayMs: 2, maxDelayMs: 10, jitterRatio: 0 })
    await rt.fork
    const s = makeSession('sess-ledger')

    const d1 = await rt.fail({ session: s, turn: 1, step: 1, failure: NO_CHANNEL })
    const d2 = await rt.fail({ session: s, turn: 1, step: 1, failure: NO_CHANNEL })
    let delegatedOnExhausted = false
    const d3 = await rt.fail({
      session: s,
      turn: 1,
      step: 1,
      failure: NO_CHANNEL,
      fallback: async () => { delegatedOnExhausted = true; return { kind: 'retry' } },
    })
    const ledgerBeforeReset = rt.state.ledgerSize

    // Reset via step/start -> budget restarts from retry 1
    rt.emitStepStart(s, 1, 1)
    const ledgerAfterStepStart = rt.state.ledgerSize
    const d4 = await rt.fail({ session: s, turn: 1, step: 1, failure: NO_CHANNEL })

    // Reset via turn/end -> purges session
    rt.emitTurnEnd(s, 1)
    const ledgerAfterTurnEnd = rt.state.ledgerSize

    await rt.fork.dispose()
    return {
      decisions: [d1, d2, d3, d4],
      delegatedOnExhausted,
      ledgerBeforeReset,
      ledgerAfterStepStart,
      ledgerAfterTurnEnd,
      events: s.events,
    }
  })

  assert.deepEqual(result03.decisions, [{ kind: 'retry' }, { kind: 'retry' }, undefined, { kind: 'retry' }])
  assert.equal(result03.delegatedOnExhausted, false)
  assert.equal(result03.ledgerBeforeReset, 1)
  assert.equal(result03.ledgerAfterStepStart, 0)
  assert.equal(result03.ledgerAfterTurnEnd, 0)
  const retryEvents = result03.events.filter(e => e.type === 'llm/retry').map(e => e.data)
  assert.deepEqual(retryEvents.map(e => e.retry), [1, 2, 1])
  assert.deepEqual(retryEvents.map(e => e.delayMs), [2, 4, 2])
  assert.equal(retryEvents[0].retryId, retryEvents[1].retryId)
  assert.equal(result03.events.filter(e => e.type === 'llm/retry-started').length, 3)
})

// ---------------------------------------------------------------------------
// 2. Exclusive vs supplement mode with downstream native retry listener
// ---------------------------------------------------------------------------

test('parity: exclusive vs supplement mode with downstream native retry executor', async () => {
  const { result03 } = await runParity(async (version) => {
    const sup = createRuntime(version, { mode: 'supplement', maxRetries: 1 }, { withNativeRetry: true })
    await sup.fork
    const supUnknown = await sup.fail({ failure: UNKNOWN_ERROR })
    const supTerminal = await sup.fail({ failure: BAD_KEY })
    await sup.fork.dispose()

    const exc = createRuntime(version, { mode: 'exclusive', maxRetries: 1 }, { withNativeRetry: true })
    await exc.fork
    const excUnknown = await exc.fail({ failure: UNKNOWN_ERROR })
    const excRetry1 = await exc.fail({ failure: NO_CHANNEL })
    const excRetry2 = await exc.fail({ failure: NO_CHANNEL })
    await exc.fork.dispose()

    return { supUnknown, supTerminal, excUnknown, excRetry1, excRetry2 }
  })

  assert.deepEqual(result03, {
    supUnknown: { kind: 'retry' },
    supTerminal: undefined,
    excUnknown: undefined,
    excRetry1: { kind: 'retry' },
    excRetry2: undefined,
  })
})

// ---------------------------------------------------------------------------
// 3. Output-already-produced refusal & Retry-After handling
// ---------------------------------------------------------------------------

test('parity: output-already-produced refusal and Retry-After honor vs refusal', async () => {
  const { result03 } = await runParity(async (version) => {
    const rt = createRuntime(version, { maxDelayMs: 50, respectRetryAfter: true })
    await rt.fork

    const sessionWithOutput = makeSession('sess-output', [
      { type: 'step/start', data: { turn: 1, step: 1 } },
      {
        type: 'assistant/attempt',
        data: {
          turn: 1,
          step: 1,
          stream: [{ type: 'text-chunks', texts: ['already streamed'] }],
        },
      },
    ])
    const outputRefused = await rt.fail({
      session: sessionWithOutput,
      failure: { code: 'SERVER', status: 200, message: '{"error":{"type":"upstream_sse_stream_failed"}}' },
      fallback: async () => ({ kind: 'retry' }),
    })

    const sessionToolOutput = makeSession('sess-tool-output', [
      { type: 'step/start', data: { turn: 1, step: 1 } },
      {
        type: 'assistant/attempt',
        data: { turn: 1, step: 1, stream: [{ type: 'tool-call-chunks' }] },
      },
    ])
    const toolOutputRefused = await rt.fail({
      session: sessionToolOutput,
      failure: NO_CHANNEL,
      fallback: async () => ({ kind: 'retry' }),
    })

    const sessionRetryAfterOk = makeSession('sess-ra-ok')
    const retryAfterOk = await rt.fail({
      session: sessionRetryAfterOk,
      failure: { ...NO_CHANNEL, providerRetryAfterMs: 7 },
    })

    const sessionRetryAfterTooLong = makeSession('sess-ra-long')
    let delegatedOnLongRetryAfter = false
    const retryAfterTooLong = await rt.fail({
      session: sessionRetryAfterTooLong,
      failure: { ...NO_CHANNEL, providerRetryAfterMs: 60_000 },
      fallback: async () => { delegatedOnLongRetryAfter = true; return { kind: 'retry' } },
    })

    await rt.fork.dispose()
    return {
      outputRefused,
      toolOutputRefused,
      retryAfterOk,
      retryAfterOkDelay: sessionRetryAfterOk.events.find(e => e.type === 'llm/retry')?.data.delayMs,
      retryAfterTooLong,
      delegatedOnLongRetryAfter,
    }
  })

  assert.deepEqual(result03, {
    outputRefused: undefined,
    toolOutputRefused: undefined,
    retryAfterOk: { kind: 'retry' },
    retryAfterOkDelay: 7,
    retryAfterTooLong: undefined,
    delegatedOnLongRetryAfter: false,
  })
})

// ---------------------------------------------------------------------------
// 4. Backoff coalescing and success cooldown clearing parity
// ---------------------------------------------------------------------------

test('parity: provider backoff coalescing and success cooldown clearing', async () => {
  const { result03 } = await runParity(async (version) => {
    let clock = 100_000
    const rt = createRuntime(
      version,
      {
        initialDelayMs: 5,
        maxDelayMs: 100,
        jitterRatio: 0,
        coalesceProviderBackoff: true,
        rules: [RATE_LIMIT_RULE],
      },
      { now: () => clock },
    )
    await rt.fork

    const seat1 = makeSession('seat-1')
    const seat2 = makeSession('seat-2')
    const seatOther = makeSession('seat-other')

    const p1 = rt.fail({
      session: seat1,
      provider: 'api',
      failure: { ...RATE_LIMIT_429, providerRetryAfterMs: 30 },
    })
    clock += 5
    const p2 = rt.fail({
      session: seat2,
      provider: 'api',
      failure: RATE_LIMIT_429,
    })
    const pOther = rt.fail({
      session: seatOther,
      provider: 'anthropic',
      failure: RATE_LIMIT_429,
    })
    const decisions = await Promise.all([p1, p2, pOther])

    const cooldownBeforeSuccess = rt.state.providerCooldownUntil.get('api')
    await rt.succeed({ session: seat1, provider: 'api' })
    const cooldownAfterSuccess = rt.state.providerCooldownUntil.get('api')

    const seat3 = makeSession('seat-3')
    await rt.fail({ session: seat3, provider: 'api', failure: RATE_LIMIT_429 })
    const delayAfterSuccess = seat3.events.find(e => e.type === 'llm/retry')?.data.delayMs

    await rt.fork.dispose()
    return {
      decisions,
      seat1Delay: seat1.events.find(e => e.type === 'llm/retry')?.data.delayMs,
      seat2Delay: seat2.events.find(e => e.type === 'llm/retry')?.data.delayMs,
      seatOtherDelay: seatOther.events.find(e => e.type === 'llm/retry')?.data.delayMs,
      cooldownBeforeSuccess,
      cooldownAfterSuccess,
      delayAfterSuccess,
    }
  })

  assert.deepEqual(result03, {
    decisions: [{ kind: 'retry' }, { kind: 'retry' }, { kind: 'retry' }],
    seat1Delay: 30,
    seat2Delay: 25,
    seatOtherDelay: 5,
    cooldownBeforeSuccess: 100_030,
    cooldownAfterSuccess: undefined,
    delayAfterSuccess: 5,
  })
})

// ---------------------------------------------------------------------------
// 5. Circuit breaker trip -> open -> half-open -> re-open -> close parity
// ---------------------------------------------------------------------------

test('parity: circuit breaker trip -> open -> half-open -> re-open -> close recovery', async () => {
  const { result03 } = await runParity(async (version) => {
    let clock = 50_000
    const rt = createRuntime(
      version,
      {
        initialDelayMs: 1,
        maxDelayMs: 10,
        jitterRatio: 0,
        maxRetries: 10,
        circuitBreakerThreshold: 2,
        circuitBreakerCooldownMs: 10_000,
      },
      { now: () => clock },
    )
    await rt.fork

    const s1 = makeSession('cb-1')
    const s2 = makeSession('cb-2')
    const s3 = makeSession('cb-3')
    const s4 = makeSession('cb-4')

    // Failure 1: retries (consecutiveFailures = 1)
    const f1 = await rt.fail({ session: s1, failure: NO_CHANNEL })
    const stateAfter1 = rt.state.getProviderCircuitState('api')

    // Failure 2: trips circuit (open for 10_000ms), fast-fails
    const f2 = await rt.fail({ session: s1, failure: NO_CHANNEL })
    const stateAfterTrip = rt.state.getProviderCircuitState('api')

    // While open, another session fast-fails
    clock += 4_000
    const whileOpen = await rt.fail({ session: s2, failure: NO_CHANNEL })

    // Cooldown elapses -> half-open; first failure admitted as probe, sibling rejected
    clock += 6_000
    const stateHalfOpen = rt.state.getProviderCircuitState('api')
    const probe1 = await rt.fail({ session: s2, failure: NO_CHANNEL })
    const siblingDuringProbe = await rt.fail({ session: s3, failure: NO_CHANNEL })

    // Half-open probe fails again -> immediately re-opens circuit
    const probe1SecondFailure = await rt.fail({ session: s2, failure: NO_CHANNEL })
    const stateAfterReopen = rt.state.getProviderCircuitState('api')

    // Advance past second cooldown -> admit s4 as new half-open probe
    clock += 10_000
    const probe2 = await rt.fail({ session: s4, failure: NO_CHANNEL })
    const stateWithProbe2 = rt.state.getProviderCircuitState('api')

    // Probe 2 succeeds -> closes circuit completely
    await rt.succeed({ session: s4, provider: 'api' })
    const stateAfterClose = rt.state.getProviderCircuitState('api')

    // Next failure starts fresh from consecutiveFailures = 1 and retries
    const afterRecovery = await rt.fail({ session: s4, turn: 2, step: 1, failure: NO_CHANNEL })
    const stateAfterFreshFail = rt.state.getProviderCircuitState('api')

    await rt.fork.dispose()
    return {
      f1,
      stateAfter1,
      f2,
      stateAfterTrip,
      whileOpen,
      stateHalfOpen,
      probe1,
      siblingDuringProbe,
      probe1SecondFailure,
      stateAfterReopen,
      probe2,
      stateWithProbe2,
      stateAfterClose,
      afterRecovery,
      stateAfterFreshFail,
    }
  })

  assert.deepEqual(result03.f1, { kind: 'retry' })
  assert.equal(result03.stateAfter1.state, 'closed')
  assert.equal(result03.stateAfter1.consecutiveFailures, 1)
  assert.equal(result03.f2, undefined)
  assert.equal(result03.stateAfterTrip.state, 'open')
  assert.equal(result03.whileOpen, undefined)
  assert.equal(result03.stateHalfOpen.state, 'half-open')
  assert.deepEqual(result03.probe1, { kind: 'retry' })
  assert.equal(result03.siblingDuringProbe, undefined)
  assert.equal(result03.probe1SecondFailure, undefined)
  assert.equal(result03.stateAfterReopen.state, 'open')
  assert.deepEqual(result03.probe2, { kind: 'retry' })
  assert.equal(result03.stateWithProbe2.halfOpenProbeKey, 'cb-4\u00001\u00001')
  assert.equal(result03.stateAfterClose, undefined)
  assert.deepEqual(result03.afterRecovery, { kind: 'retry' })
  assert.equal(result03.stateAfterFreshFail.consecutiveFailures, 1)
})

test('DSH 0.3 fallback assistant/message shape (event.message.source.provider) also closes circuit and clears cooldown', async () => {
  const clock = 20_000
  const rt = createRuntime(
    '0.3',
    {
      initialDelayMs: 1,
      maxDelayMs: 50,
      jitterRatio: 0,
      circuitBreakerThreshold: 1,
      circuitBreakerCooldownMs: 30_000,
    },
    { now: () => clock },
  )
  await rt.fork
  const s = makeSession('fallback-shape')

  // Seed cooldown and trip circuit
  await rt.fail({ session: s, failure: { ...NO_CHANNEL, providerRetryAfterMs: 100 } })
  await rt.fail({ session: s, failure: NO_CHANNEL })
  assert.equal(rt.state.getProviderCircuitState('api')?.state, 'open')
  assert.ok(rt.state.providerCooldownUntil.has('api'))

  // Emit fallback event shape without `.data` wrapper
  rt.root.emit('session/event', s, {
    type: 'assistant/message',
    message: { source: { provider: 'api', model: 'test-model' } },
  })
  assert.equal(rt.state.getProviderCircuitState('api'), undefined)
  assert.equal(rt.state.providerCooldownUntil.has('api'), false)

  await rt.fork.dispose()
})

test('DSH 0.3 malformed or missing failure payload on agent/request-error delegates safely to next()', async () => {
  const rt = createRuntime('0.3')
  await rt.fork
  const s = makeSession('malformed')

  for (const badFailure of [undefined, null, {}, { message: 'missing code' }, { code: 'SERVER', message: 42 }]) {
    let delegated = false
    const decision = await rt.root.waterfall(
      'agent/request-error',
      {
        agent: { session: s },
        turn: 1,
        step: 1,
        provider: 'api',
        failure: badFailure,
        signal: new AbortController().signal,
      },
      async () => {
        delegated = true
        return { kind: 'retry' }
      },
    )
    assert.equal(delegated, true)
    assert.deepEqual(decision, { kind: 'retry' })
  }

  await rt.fork.dispose()
})

// ---------------------------------------------------------------------------
// 6. Disposal cleanup parity (both listeners removed, active waits aborted)
// ---------------------------------------------------------------------------

test('parity: plugin disposal removes both agent/request-finish and agent/request-error listeners and aborts active waits', async () => {
  await runParity(async (version) => {
    const rt = createRuntime(version, {
      initialDelayMs: 500,
      maxDelayMs: 500,
      jitterRatio: 0,
      circuitBreakerThreshold: 5,
    })
    await rt.fork

    const s = makeSession('dispose-wait')
    const inflight = rt.fail({ session: s, failure: NO_CHANNEL })
    await new Promise(resolve => setTimeout(resolve, 10))
    const activeBeforeDispose = {
      ledgerSize: rt.state.ledgerSize,
      retryIdsSize: rt.state.retryIdsSize,
      hasCooldown: rt.state.providerCooldownUntil.has('api'),
      hasCircuit: rt.state.getProviderCircuitState('api') !== undefined,
    }

    await rt.fork.dispose()
    const inflightResult = await inflight

    // After disposal, BOTH hooks must delegate directly to fallback (neither listener remains registered).
    let delegatedFinish = false
    await rt.root.waterfall(
      'agent/request-finish',
      {
        agent: { session: s },
        turn: 1,
        step: 1,
        attemptId: 'after-dispose',
        config: { provider: 'api', model: 'test-model' },
        reason: { kind: 'error', failure: BAD_KEY },
        startTime: 1000,
        endTime: 1010,
        signal: new AbortController().signal,
      },
      async () => { delegatedFinish = true; return undefined },
    )
    let delegatedLegacy = false
    await rt.root.waterfall(
      'agent/request-error',
      {
        agent: { session: s },
        turn: 1,
        step: 1,
        provider: 'api',
        failure: BAD_KEY,
        signal: new AbortController().signal,
      },
      async () => { delegatedLegacy = true; return undefined },
    )

    return {
      activeBeforeDispose,
      inflightResult,
      afterDispose: {
        ledgerSize: rt.state.ledgerSize,
        retryIdsSize: rt.state.retryIdsSize,
        cooldownSize: rt.state.providerCooldownUntil.size,
        hasCircuit: rt.state.getProviderCircuitState('api') !== undefined,
      },
      delegatedFinish,
      delegatedLegacy,
    }
  })
})

// ---------------------------------------------------------------------------
// 7. Package manifest compatibility matrix (DSH 0.3 & 0.4)
// ---------------------------------------------------------------------------

test('package.json engines.dsh and peerDependencies match DSH 0.3 (>=0.3.0-rc.3) and 0.4 (<0.5.0)', async () => {
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))

  const shouldPass = ['0.3.0-rc.3', '0.3.0-rc.5', '0.3.0', '0.4.0-alpha.1', '0.4.0-rc.1', '0.4.0']
  const shouldReject = ['0.2.3-alpha.4', '0.3.0-rc.2', '0.5.0']

  // Always verify directly with semver({ includePrerelease: true })
  const dshRange = manifest.engines.dsh
  for (const version of shouldPass) {
    assert.equal(
      semver.satisfies(version, dshRange, { includePrerelease: true }),
      true,
      `engines.dsh (${dshRange}) must accept ${version}`,
    )
    for (const peer of ['@deepseek-ai/dsh-agent', '@deepseek-ai/dsh-llm', '@deepseek-ai/dsh-settings']) {
      assert.equal(
        semver.satisfies(version, manifest.peerDependencies[peer], { includePrerelease: true }),
        true,
        `peerDependencies[${peer}] (${manifest.peerDependencies[peer]}) must accept ${version}`,
      )
    }
  }
  for (const version of shouldReject) {
    assert.equal(
      semver.satisfies(version, dshRange, { includePrerelease: true }),
      false,
      `engines.dsh (${dshRange}) must reject ${version}`,
    )
    for (const peer of ['@deepseek-ai/dsh-agent', '@deepseek-ai/dsh-llm', '@deepseek-ai/dsh-settings']) {
      assert.equal(
        semver.satisfies(version, manifest.peerDependencies[peer], { includePrerelease: true }),
        false,
        `peerDependencies[${peer}] (${manifest.peerDependencies[peer]}) must reject ${version}`,
      )
    }
  }

  // Verify cordis & schemastery ranges span 0.3 and 0.4 dependency versions
  for (const cordisVer of ['4.2.1', '4.2.2-alpha.3', '4.2.2', '4.9.0']) {
    assert.equal(semver.satisfies(cordisVer, manifest.peerDependencies['@deepseek-ai/cordis'], { includePrerelease: true }), true)
  }
  assert.equal(semver.satisfies('5.0.0', manifest.peerDependencies['@deepseek-ai/cordis'], { includePrerelease: true }), false)

  for (const schemaVer of ['3.20.1', '3.20.2-alpha.3', '3.20.2', '3.99.0']) {
    assert.equal(semver.satisfies(schemaVer, manifest.dependencies['@deepseek-ai/schemastery'], { includePrerelease: true }), true)
  }
  assert.equal(semver.satisfies('4.0.0', manifest.dependencies['@deepseek-ai/schemastery'], { includePrerelease: true }), false)

  // Also validate directly against deepseek-harness's real plugin-compatibility.ts when available
  const compatModulePath = '/home/antigravity/deepseek-harness/packages/boot/app-boot/src/plugin-compatibility.ts'
  if (existsSync(compatModulePath)) {
    const { evaluatePluginCompatibility } = await import(compatModulePath)
    for (const version of shouldPass) {
      assert.equal(
        evaluatePluginCompatibility(manifest, {}, version),
        undefined,
        `plugin-compatibility.ts must accept ${version}`,
      )
    }
    for (const version of shouldReject) {
      const issue = evaluatePluginCompatibility(manifest, {}, version)
      assert.ok(issue !== undefined, `plugin-compatibility.ts must reject ${version}`)
      assert.equal(issue.requirements['engines.dsh'], manifest.engines.dsh)
    }
  }
})
