import test from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { apply } from '../lib/index.js'

const READY = {
  code: 'AUTH', status: 403,
  message: 'openai API error (403): {"code":"quota_denied","message":"今日额度不足"}',
}

function setup(ctx, agent, editor, config, failure = READY) {
  const events = [{ type: 'turn/end', seq: 9, data: { turn: 1, reason: { kind: 'error', error: failure } } }]
  agent.session.ownEvents = () => events
  let command
  const scope = {
    agents: { get: () => agent },
    configEditor: editor,
    commands: { register(definition) { command = definition; return () => {} } },
    effect: callback => callback(),
  }
  const inject = ctx.inject.bind(ctx)
  ctx.inject = (dependencies, callback) => dependencies.includes('commands')
    ? callback(scope) : inject(dependencies, callback)
  apply(ctx, config)
  assert.ok(command, 'the capture command is registered')
  return {
    events,
    run: (rawInput = ' 9') => command.handler({ agent, rawInput, signal: new AbortController().signal }),
  }
}

test('captured upstream code is added as a retry rule and go on is sent after the write', async () => {
  const ctx = new Context()
  ctx.logger = { info() {}, warn() {} }
  let goOn = []
  const agent = {
    id: 's1', session: { id: 's1' },
    followup(message) { goOn.push(message) },
  }
  const entries = [{ options: { id: 'smart-retry', name: 'dsh-smart-retry' } }]
  let saved
  const config = { rules: [] }
  const { run } = setup(ctx, agent, {
    entries() { return entries },
    async edit(entry, change) {
      assert.equal(entry, entries[0])
      saved = change({ ...config }, {})
      Object.assign(config, saved)
    },
  }, config)
  const result = await run()
  assert.equal(result.kind, 'success')
  assert.equal(saved.rules.at(-1).upstreamCodes[0], 'quota_denied')
  assert.equal(saved.rules.at(-1).action, 'retry')
  assert.ok(saved.rules.some(rule => rule.label === 'invalid-credential (terminal)'))
  assert.equal(goOn.length, 1)
  assert.equal(goOn[0].content[0].text, 'go on')
  await run()
  assert.equal(goOn.length, 1, 'the same failed turn can only be continued once')
})

test('an older or forged failure reference cannot update the profile or send a message', async () => {
  const ctx = new Context()
  ctx.logger = { info() {}, warn() {} }
  const agent = { id: 's3', session: {}, followup() { assert.fail('must not continue') } }
  const { events, run } = setup(ctx, agent, {
    entries() { assert.fail('must not write') },
  }, {})
  assert.equal((await run('123')).kind, 'error')
  events.push({ type: 'turn/start', seq: 10, data: { turn: 2 } })
  assert.equal((await run()).kind, 'error')
})

test('a failed configuration write does not send go on', async () => {
  const ctx = new Context()
  ctx.logger = { info() {}, warn() {} }
  let sent = 0
  const agent = { id: 's2', session: { id: 's2' }, followup() { sent++ } }
  const { run } = setup(ctx, agent, {
    entries() { return [{ options: { id: 'smart-retry', name: 'dsh-smart-retry' } }] },
    async edit() { throw new Error('disk full') },
  }, { rules: [] })
  const result = await run()
  assert.equal(result.kind, 'error')
  assert.match(result.text, /save/)
  assert.equal(sent, 0)
})

test('credential-looking messages are rejected instead of being written to config', async () => {
  const { deriveCapturedRule } = await import('../lib/index.js')
  assert.equal(deriveCapturedRule({ code: 'AUTH', message: 'Incorrect API key sk-abcdef1234567890' }), null)
  assert.equal(deriveCapturedRule({ code: 'SERVER', message: 'Authorization: Bearer abc.def.ghi' }), null)
  assert.equal(deriveCapturedRule({ code: 'SERVER', message: '{"error":{"code":"abcdefghijklmnopqrstuvwx"}}' }), null)
})

test('an existing terminal rule keeps priority and blocks automatic continuation', async () => {
  const ctx = new Context()
  ctx.logger = { info() {}, warn() {} }
  const agent = { id: 's4', session: {}, followup() { assert.fail('must not continue') } }
  const config = { rules: [{ upstreamCodes: ['quota_denied'], action: 'fail' }] }
  const { run } = setup(ctx, agent, {
    entries: () => [{ options: { id: 'smart-retry', name: 'dsh-smart-retry' } }],
    async edit(_entry, change) {
      config.rules = change(config, {}).rules
    },
  }, config)
  assert.match((await run()).text, /terminal rule/)
  assert.deepEqual(config.rules, [{ upstreamCodes: ['quota_denied'], action: 'fail' }])
})

test('a missing upstream code falls back to a bounded message pattern', async () => {
  const { deriveCapturedRule } = await import('../lib/index.js')
  const rule = deriveCapturedRule({ code: 'SERVER', message: 'upstream temporarily unavailable' })
  assert.equal(rule.upstreamCodes, undefined)
  assert.deepEqual(rule.messagePatterns, ['upstream temporarily unavailable'])
  assert.equal(rule.action, 'retry')
})
