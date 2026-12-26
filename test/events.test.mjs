import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { apply } from '../lib/index.js'

/** A session stand-in that records everything the plugin appends. */
function session() {
  const events = []
  return {
    id: 's1',
    surface: {},
    append(type, data) {
      if (type === 'llm/retry' && typeof data.retryId !== 'string') throw new Error('bad event')
      events.push({ type, data })
      return { type, data, seq: events.length }
    },
    events,
  }
}

function harness(config = {}) {
  const handlers = new Map()
  const ctx = new Context()
  const logs = []
  ctx.logger = { info: (...a) => logs.push(a.map(String).join(' ')), warn: (...a) => logs.push(a.map(String).join(' ')) }
  ctx.on = (name, fn) => { handlers.set(name, fn); return () => {} }
  apply(ctx, { initialDelayMs: 1, maxDelayMs: 1, jitterRatio: 0, ...config })
  return { ctx, handlers, logs }
}

const NO_CHANNEL = { code: 'SERVER', status: 503, message: '{"code":"no_available_candidate"}' }

function requestFinishPayload(s, overrides = {}) {
  return {
    agent: { session: s },
    turn: 1,
    step: 1,
    attemptId: 'attempt-1',
    config: { provider: 'api', model: 'test-model' },
    reason: { kind: 'error', failure: NO_CHANNEL },
    startTime: 1000,
    endTime: 1010,
    retryPolicy: undefined,
    signal: new AbortController().signal,
    ...overrides,
  }
}

test('a scheduled retry becomes a llm/retry event the chat UI can render', async () => {
  const { handlers } = harness()
  const s = session()
  const payload = requestFinishPayload(s, { turn: 2, step: 3 })
  const decision = await handlers.get('agent/request-finish')(payload, async () => undefined)
  assert.deepEqual(decision, { kind: 'retry' })
  const types = s.events.map(e => e.type)
  assert.deepEqual(types, ['llm/retry', 'llm/retry-started'])
  const scheduled = s.events[0].data
  assert.equal(scheduled.retry, 1)
  assert.equal(scheduled.maxRetries, 8)
  assert.equal(scheduled.turn, 2)
  assert.equal(scheduled.step, 3)
  assert.equal(scheduled.delayMs, 1)
  assert.equal(scheduled.failure.code, 'SERVER')
  assert.equal(s.events[1].data.retryId, scheduled.retryId)
})

test('one policy chain keeps one retryId, as the session format requires', async () => {
  const { handlers } = harness()
  const s = session()
  const call = () => handlers.get('agent/request-finish')(
    requestFinishPayload(s),
    async () => undefined,
  )
  await call()
  await call()
  const scheduled = s.events.filter(e => e.type === 'llm/retry').map(e => e.data)
  assert.deepEqual(scheduled.map(e => e.retry), [1, 2])
  // `llm/retry must keep one retryId per policy chain` — a fresh id per attempt
  // makes the log fail strict validation and strands the UI after attempt 1.
  assert.equal(scheduled[0].retryId, scheduled[1].retryId)
  assert.equal(scheduled[0].policyKey, scheduled[1].policyKey)
})

test('a recording failure never changes the retry decision', async () => {
  const { handlers, logs } = harness()
  const s = session()
  s.append = () => { throw new Error('append refused') }
  const decision = await handlers.get('agent/request-finish')(
    requestFinishPayload(s),
    async () => undefined,
  )
  assert.deepEqual(decision, { kind: 'retry' })
  assert.match(logs.join('\n'), /could not record/)
})

test('turning the events off keeps retry working without recording', async () => {
  const { handlers } = harness({ emitRetryEvents: false })
  const s = session()
  const decision = await handlers.get('agent/request-finish')(
    requestFinishPayload(s),
    async () => undefined,
  )
  assert.deepEqual(decision, { kind: 'retry' })
  assert.deepEqual(s.events, [])
})
