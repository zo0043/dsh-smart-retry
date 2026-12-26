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

// A real Cloudflare Error 1033 body (api.zero43.top tunnel down). The machine
// name is in `error_name`, and there is no `message` field at all.
const CLOUDFLARE = {
  code: 'SERVER',
  status: 530,
  message: '530 {"type":"https://developers.cloudflare.com/support/troubleshooting/http-status-codes/cloudflare-1xxx-errors/error-1033/","title":"Error 1033: Cloudflare Tunnel error","status":530,"detail":"The host is configured as a Cloudflare Tunnel, but Cloudflare is currently unable to reach it.","error_code":1033,"error_name":"tunnel_error","error_category":"config","retryable":true,"retry_after":120,"timestamp":"2026-12-25T19:13:55Z"}',
}

test('Cloudflare error_name is captured as a safe upstream code', async () => {
  const { deriveCapturedRule, readUpstreamFacts, ruleMatches } = await import('../lib/index.js')
  const rule = deriveCapturedRule(CLOUDFLARE)
  assert.ok(rule, 'a rule is derived from the Cloudflare body')
  assert.deepEqual(rule.upstreamCodes, ['tunnel_error'])
  assert.equal(rule.messagePatterns, undefined)
  assert.deepEqual(rule.codes, ['SERVER'])
  assert.deepEqual(rule.statuses, [530])
  assert.equal(ruleMatches(rule, CLOUDFLARE, readUpstreamFacts(CLOUDFLARE)), true)
})

test('the upstream error_name is visible to rule matching', async () => {
  const { readUpstreamFacts } = await import('../lib/index.js')
  assert.ok(readUpstreamFacts(CLOUDFLARE).upstreamCodes.includes('tunnel_error'))
})

test('a JSON error without message falls back to its title', async () => {
  const { deriveCapturedRule } = await import('../lib/index.js')
  const rule = deriveCapturedRule({
    code: 'SERVER',
    message: '{"title":"Upstream temporarily unavailable","error_code":503}',
  })
  assert.ok(rule)
  assert.equal(rule.upstreamCodes, undefined)
  assert.deepEqual(rule.messagePatterns, ['Upstream temporarily unavailable'])
})

test('an existing retry rule covering the error sends go on without editing the profile', async () => {
  const ctx = new Context()
  ctx.logger = { info() {}, warn() {} }
  const goOn = []
  const agent = { id: 's5', session: { id: 's5' }, followup(message) { goOn.push(message) } }
  const config = {
    rules: [{
      label: 'network-timeout (retry)',
      messagePatterns: ['Cloudflare Tunnel error'],
      action: 'retry',
    }],
  }
  const { run } = setup(ctx, agent, {
    entries() { assert.fail('must not look up an editor entry') },
    async edit() { assert.fail('must not write the profile') },
  }, config, CLOUDFLARE)
  const result = await run()
  assert.equal(result.kind, 'success')
  assert.match(result.text, /already covers/)
  assert.equal(goOn.length, 1)
  assert.equal(goOn[0].content[0].text, 'go on')
  assert.deepEqual(config.rules.map(rule => rule.label), ['network-timeout (retry)'])
})

test('an existing terminal rule also blocks a fingerprint-less error', async () => {
  const ctx = new Context()
  ctx.logger = { info() {}, warn() {} }
  const agent = { id: 's6', session: {}, followup() { assert.fail('must not continue') } }
  const config = {
    rules: [{
      label: 'tunnel terminal',
      messagePatterns: ['Cloudflare Tunnel error'],
      action: 'fail',
    }],
  }
  const { run } = setup(ctx, agent, {
    entries() { assert.fail('must not look up an editor entry') },
    async edit() { assert.fail('must not write the profile') },
  }, config, CLOUDFLARE)
  const result = await run()
  assert.equal(result.kind, 'error')
  assert.match(result.text, /terminal rule/)
})
