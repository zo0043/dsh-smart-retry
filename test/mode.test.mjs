import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { apply } from '../lib/index.js'

/**
 * The native retry executor registers first in the base bundle, so it sits
 * behind this plugin once `apply` prepends its `agent/request-finish` listener.
 */
function chain(config, downstream) {
  const ctx = new Context()
  const logs = []
  ctx.logger = { info: (...a) => logs.push(a.map(String).join(' ')), warn: (...a) => logs.push(a.map(String).join(' ')) }
  // Stands in for dsh-llm-retry: retries every failed attempt, like mode 'always'.
  ctx.on('agent/request-finish', async (payload, next) => {
    if (payload.reason.kind !== 'error' && payload.reason.kind !== 'aborted') {
      return downstream ? downstream(payload, next) : next()
    }
    const decision = await next()
    return decision ?? { kind: 'retry' }
  })
  apply(ctx, { initialDelayMs: 1, maxDelayMs: 1, jitterRatio: 0, ...config })
  return { ctx, logs }
}

const finishPayload = (reason) => ({
  agent: { session: { id: 's1' } },
  turn: 1,
  step: 1,
  attemptId: 'attempt-1',
  config: { provider: 'api', model: 'test-model' },
  reason,
  startTime: 1000,
  endTime: 1010,
  retryPolicy: undefined,
  signal: new AbortController().signal,
})

const payload = (failure) => finishPayload({ kind: 'error', failure })

const BAD_KEY = { code: 'AUTH', status: 401, message: '{"code":"invalid_access_key"}' }
const NO_CHANNEL = { code: 'SERVER', status: 503, message: '{"code":"no_available_candidate"}' }

test('a terminal rule still stops an earlier listener that defaults to retry', async () => {
  const { ctx } = chain({})
  const decision = await ctx.waterfall('agent/request-finish', payload(BAD_KEY), async () => undefined)
  assert.equal(decision, undefined, 'a bad key must not be retried by the native policy either')
})

test('exclusive mode owns the budget even when native retry already claimed the step', async () => {
  const { ctx } = chain({ mode: 'exclusive', maxRetries: 1 })
  const out = []
  for (let i = 0; i < 3; i += 1) {
    const decision = await ctx.waterfall('agent/request-finish', payload(NO_CHANNEL), async () => undefined)
    out.push(decision?.kind === 'retry' ? 'retry' : 'none')
  }
  assert.deepEqual(out, ['retry', 'none', 'none'])
})

test('supplement mode leaves unmatched failures to the native policy', async () => {
  const { ctx } = chain({ mode: 'supplement' })
  const unknown = { code: 'SERVER', status: 500, message: 'something entirely unexpected' }
  const decision = await ctx.waterfall('agent/request-finish', payload(unknown), async () => undefined)
  assert.deepEqual(decision, { kind: 'retry' }, 'unmatched failures keep the native behavior')
})

test('exclusive mode stops unmatched error and aborted failures instead of letting native retry run', async () => {
  const { ctx } = chain({ mode: 'exclusive' })
  const unknown = { code: 'SERVER', status: 500, message: 'something entirely unexpected' }
  assert.equal(await ctx.waterfall('agent/request-finish', payload(unknown), async () => undefined), undefined)
  assert.equal(
    await ctx.waterfall('agent/request-finish', finishPayload({ kind: 'aborted', failure: unknown }), async () => undefined),
    undefined,
  )
})

test('exclusive mode still delegates non-failure finishes so downstream beforeResend compaction works', async () => {
  let compacted = false
  const beforeResend = async () => { compacted = true }
  const { ctx } = chain({ mode: 'exclusive' }, async (p, next) => {
    if (p.reason.kind === 'max-tokens' && p.reason.maxTokens !== undefined) {
      return { kind: 'retry', beforeResend }
    }
    return next()
  })
  assert.equal(await ctx.waterfall('agent/request-finish', finishPayload({ kind: 'stop' }), async () => undefined), undefined)
  assert.equal(await ctx.waterfall('agent/request-finish', finishPayload({ kind: 'tool-calls' }), async () => undefined), undefined)
  const decision = await ctx.waterfall(
    'agent/request-finish',
    finishPayload({ kind: 'max-tokens', maxTokens: 512 }),
    async () => undefined,
  )
  assert.equal(decision?.kind, 'retry')
  assert.equal(decision?.beforeResend, beforeResend)
  await decision.beforeResend()
  assert.equal(compacted, true)
})
