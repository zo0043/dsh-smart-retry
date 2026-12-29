import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

function loadClientModule() {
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
  return registration.factory((id) => {
    if (id === 'react') return react
    throw new Error(`unexpected require: ${id}`)
  })
}

/**
 * Create a simulated browser Cordis host for a specific DSH remote-commands mode:
 * - '0.3': provides only `remote.commands`
 * - '0.4': provides only `remote:commands`
 * - '0.4-p19': normalizes `.` -> `:` so both `remote:commands` and `remote.commands` callbacks fire
 */
function createClientHost({ mode = '0.4', handleKind = 'function' } = {}) {
  const registrations = []
  const calls = []
  const injectedDeps = []
  const pendingInjects = []
  const effectDisposers = []
  let slotDisposeCount = 0

  const supports = (dep) => {
    if (dep === 'slots' || dep === 'locale' || dep === 'remote') return true
    if (mode === '0.3') return dep === 'remote.commands'
    if (mode === '0.4') return dep === 'remote:commands'
    if (mode === '0.4-p19') return dep === 'remote:commands' || dep === 'remote.commands'
    return false
  }

  const makeScope = () => {
    const scopeDisposers = []
    const scope = {
      locale: { bind: () => (key) => key, register: () => () => {} },
      remote: {
        commands: {
          async execute(...args) {
            calls.push(args)
            return { ok: true, value: { result: { kind: 'success' } } }
          },
        },
      },
      slots: {
        inject: (_key, callback) => {
          const remove = callback()
          if (handleKind === 'fiber') {
            return {
              dispose() {
                slotDisposeCount += 1
                remove()
              },
            }
          }
          return () => {
            slotDisposeCount += 1
            remove()
          }
        },
        register: (options, render) => {
          const entry = { ...options, render }
          registrations.push(entry)
          return () => {
            const idx = registrations.indexOf(entry)
            if (idx >= 0) registrations.splice(idx, 1)
          }
        },
      },
      effect: (callback) => {
        const disposer = callback()
        if (typeof disposer === 'function') {
          scopeDisposers.push(disposer)
          effectDisposers.push(disposer)
        }
        return disposer
      },
      inject: (deps, callback) => {
        injectedDeps.push(deps)
        if (Array.isArray(deps) && deps.every(supports)) {
          const child = makeScope()
          callback(child)
          return {
            dispose() {
              for (const fn of child._disposers.splice(0)) fn()
            },
          }
        }
        pendingInjects.push({ deps, callback })
        return { dispose() {} }
      },
      _disposers: scopeDisposers,
    }
    return scope
  }

  return {
    registrations,
    calls,
    injectedDeps,
    pendingInjects,
    makeScope,
    get slotDisposeCount() {
      return slotDisposeCount
    },
    disposeAll() {
      for (const fn of effectDisposers.splice(0)) fn()
    },
    remountMatching() {
      const active = pendingInjects.slice()
      for (const { deps, callback } of active) {
        if (deps.every(supports)) callback(makeScope())
      }
    },
  }
}

async function assertCaptureButtonWorks(registrations, calls) {
  const captures = registrations.filter(row => row.name === 'conversation.chat.turnTail')
  assert.equal(captures.length, 1, 'smart-retry-capture must be registered exactly once')
  const capture = captures[0]
  assert.equal(capture.id, 'smart-retry-capture')

  const chat = {
    timeline: { turnOrder: [1] },
    locations: { getTurn: () => ['error'] },
    nodes: new Map([['error', { kind: 'turn-error', data: { code: 'AUTH', message: '', seq: 9 } }]]),
  }
  const props = {
    turn: { turn: 1 },
    useChat: select => select(chat),
    useAccess: () => true,
    ...capture.inject('session-one'),
  }
  const button = capture.render(props).children[0]
  assert.equal(button.tag, 'button')
  await button.props.onClick()
  assert.deepEqual(calls, [['session-one', '/smart-retry-capture 9', []]])
  assert.equal(capture.render({ ...props, useAccess: () => false }), null)
  assert.equal(capture.render({ ...props, turn: { turn: 0 } }), null)
  chat.nodes.get('error').data = { code: 'INTERRUPTED', message: 'Interrupted', seq: 9 }
  assert.equal(capture.render(props), null)
}

test('DSH 0.4 (remote:commands only): registers config page and single capture slot with clean teardown', async () => {
  const module = loadClientModule()
  const host = createClientHost({ mode: '0.4', handleKind: 'function' })

  module.apply(host.makeScope())

  assert.ok(host.injectedDeps.some(deps => Array.isArray(deps) && deps.includes('remote:commands')))
  assert.ok(host.injectedDeps.some(deps => Array.isArray(deps) && deps.includes('remote.commands')))
  assert.equal(host.registrations.find(row => row.name === 'plugins.row.config')?.key, 'dsh-smart-retry#smart-retry')

  await assertCaptureButtonWorks(host.registrations, host.calls)

  host.disposeAll()
  assert.equal(host.slotDisposeCount, 1)
  assert.equal(host.registrations.filter(row => row.id === 'smart-retry-capture').length, 0)
})

test('DSH 0.3 (remote.commands only): registers single capture slot and cleans up on disposal', async () => {
  const module = loadClientModule()
  const host = createClientHost({ mode: '0.3', handleKind: 'function' })

  module.apply(host.makeScope())

  assert.equal(host.registrations.find(row => row.name === 'plugins.row.config')?.key, 'dsh-smart-retry#smart-retry')
  await assertCaptureButtonWorks(host.registrations, host.calls)

  host.disposeAll()
  assert.equal(host.slotDisposeCount, 1)
  assert.equal(host.registrations.filter(row => row.id === 'smart-retry-capture').length, 0)
})

test('DSH 0.4 with P19 (. -> :) normalization: both callbacks fire but slot registers once and disposes cleanly', async () => {
  for (const handleKind of ['function', 'fiber']) {
    const module = loadClientModule()
    const host = createClientHost({ mode: '0.4-p19', handleKind })
    let remoteCallbackInvocations = 0
    const rootScope = host.makeScope()
    const baseInject = rootScope.inject
    const wrapScope = (scope) => {
      const origInject = scope.inject
      scope.inject = (deps, callback) => {
        const wrappedCb = (child) => {
          if (Array.isArray(deps) && (deps.includes('remote:commands') || deps.includes('remote.commands'))) {
            remoteCallbackInvocations += 1
          }
          return callback(wrapScope(child))
        }
        return origInject(deps, wrappedCb)
      }
      return scope
    }
    wrapScope(rootScope)
    rootScope.inject = (deps, cb) => baseInject(deps, child => cb(wrapScope(child)))

    module.apply(rootScope)

    assert.equal(remoteCallbackInvocations, 2, `both remote:commands and remote.commands callbacks should fire (${handleKind})`)
    await assertCaptureButtonWorks(host.registrations, host.calls)

    // Dispose cleans up the slot handle once (supports both function disposer and Cordis Fiber { dispose() })
    host.disposeAll()
    assert.equal(host.slotDisposeCount, 1, `expected single slot disposal for ${handleKind}`)
    assert.equal(host.registrations.filter(row => row.id === 'smart-retry-capture').length, 0)

    // Calling dispose again is idempotent
    host.disposeAll()
    assert.equal(host.slotDisposeCount, 1)
  }
})

test('capture slot resets mounted flag on disposal so a subsequent reconnect can re-mount cleanly', () => {
  const module = loadClientModule()
  const registrations = []
  let disposeCount = 0
  let mountCallback = null
  const effects = []

  const makeCommandScope = () => ({
    remote: { commands: { execute: async () => ({ ok: true, value: { result: { kind: 'success' } } }) } },
    effect: (fn) => {
      const disposer = fn()
      effects.push(disposer)
      return disposer
    },
  })

  const scope = {
    locale: { bind: () => (key) => key, register: () => () => {} },
    slots: {
      inject: (_key, callback) => {
        const unregister = callback()
        return {
          dispose() {
            disposeCount += 1
            unregister()
          },
        }
      },
      register: (options, render) => {
        const entry = { ...options, render }
        registrations.push(entry)
        return () => {
          const i = registrations.indexOf(entry)
          if (i >= 0) registrations.splice(i, 1)
        }
      },
    },
    effect: (fn) => fn(),
    inject: (deps, cb) => {
      if (deps.includes('slots')) return cb(scope)
      if (deps.includes('remote:commands')) {
        mountCallback = cb
        cb(makeCommandScope())
      }
    },
  }

  module.apply(scope)
  assert.equal(registrations.filter(r => r.id === 'smart-retry-capture').length, 1)

  // Dispose the first commands fiber; mounted must reset to false
  effects.pop()()
  assert.equal(disposeCount, 1)
  assert.equal(registrations.filter(r => r.id === 'smart-retry-capture').length, 0)

  // Reconnect triggers mountCallback again and cleanly re-registers the slot
  mountCallback(makeCommandScope())
  assert.equal(registrations.filter(r => r.id === 'smart-retry-capture').length, 1)
})
