import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

test('browser half registers its configuration page', () => {
  const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  let registration
  const window = { __ModuleLoader__: { load(value) { registration = value } } }
  new Function('window', source)(window)

  const react = {
    createElement: (tag, props, ...children) => ({ tag, props, children }),
    useState: (value) => [value, () => {}],
    useRef: (current) => ({ current }),
    useEffect: () => {},
  }
  const module = registration.factory((id) => {
    if (id === 'react') return react
    throw new Error(`unexpected require: ${id}`)
  })

  const registrations = []
  const calls = []
  const injectedDeps = []
  const makeScope = () => ({
    locale: { bind: () => (key) => key, register: () => () => {} },
    remote: { commands: {
      async execute(...args) {
        calls.push(args)
        return { ok: true, value: { result: { kind: 'success' } } }
      },
    } },
    slots: {
      inject: (_key, callback) => callback(),
      register: (options, render) => {
        registrations.push({ ...options, render })
        return () => {}
      },
    },
    effect: (callback) => callback(),
    inject: (deps, callback) => {
      injectedDeps.push(deps)
      return callback(makeScope())
    },
  })

  module.apply(makeScope())

  assert.ok(injectedDeps.some(deps => Array.isArray(deps) && deps.includes('remote:commands')), 'uses DSH 0.4 remote:commands service key')
  assert.equal(registrations.find(row => row.name === 'plugins.row.config')?.key, 'dsh-smart-retry#smart-retry')
  const capture = registrations.find(row => row.name === 'conversation.chat.turnTail')
  assert.ok(capture, 'contributes beside the failed turn')
  const chat = {
    timeline: { turnOrder: [1] },
    locations: { getTurn: () => ['error'] },
    nodes: new Map([['error', { kind: 'turn-error', data: { code: 'AUTH', message: '', seq: 9 } }]]),
  }
  const props = {
    turn: { turn: 1 }, useChat: select => select(chat), useAccess: () => true,
    ...capture.inject('session-one'),
  }
  const button = capture.render(props).children[0]
  assert.equal(button.tag, 'button')
  return button.props.onClick().then(() => {
    assert.deepEqual(calls, [['session-one', '/smart-retry-capture 9', []]])
    assert.equal(capture.render({ ...props, useAccess: () => false }), null)
    assert.equal(capture.render({ ...props, turn: { turn: 0 } }), null)
    chat.nodes.get('error').data = { code: 'INTERRUPTED', message: 'Interrupted', seq: 9 }
    assert.equal(capture.render(props), null)
  })
})
