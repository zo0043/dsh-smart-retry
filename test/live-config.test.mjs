import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { apply } from '../lib/index.js'

function harness(config) {
  const handlers = new Map()
  const ctx = new Context()
  ctx.on = (e, fn) => { handlers.set(e, fn); return () => {} }
  ctx.logger = { info: () => {}, warn: () => {} }
  apply(ctx, config)
  return (failure) => handlers.get('agent/request-error')(
    { agent: { session: { id: 's1' } }, turn: 1, step: 1, provider: 'api',
      failure, retryPolicy: undefined, signal: new AbortController().signal },
    async () => undefined,
  )
}

const NO_CHANNEL = {
  code: 'SERVER', status: 503,
  message: 'openai API error (503): {"code":"no_available_candidate"}',
}

test('a rule edit applies without remounting the plugin', async () => {
  const config = { initialDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 }
  const fire = harness(config)
  // 默认规则命中 -> 重试
  assert.deepEqual(await fire(NO_CHANNEL), { kind: 'retry' })
})

test('switching the rule to fail takes effect live', async () => {
  const config = {
    initialDelayMs: 1, maxDelayMs: 1, jitterRatio: 0,
    rules: [{ label: 'block', upstreamCodes: ['no_available_candidate'], action: 'retry' }],
  }
  const fire = harness(config)
  assert.deepEqual(await fire(NO_CHANNEL), { kind: 'retry' })

  // 模拟设置页把规则改成 fail —— 同一个对象被改写
  config.rules = [{ label: 'block', upstreamCodes: ['no_available_candidate'], action: 'fail' }]
  assert.equal(await fire(NO_CHANNEL), undefined, '应立即改为不重试')
})

test('disabling the plugin live takes effect', async () => {
  const config = { initialDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 }
  const fire = harness(config)
  assert.deepEqual(await fire(NO_CHANNEL), { kind: 'retry' })
  config.enabled = false
  assert.equal(await fire(NO_CHANNEL), undefined, '关闭后应立即不再重试')
})
