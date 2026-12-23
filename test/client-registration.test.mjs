import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

test('browser half registers its configuration page', () => {
  const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  let registration
  const window = { __ModuleLoader__: { load(value) { registration = value } } }
  new Function('window', source)(window)

  const react = {
    createElement: () => null,
    useState: (value) => [value, () => {}],
    useEffect: () => {},
  }
  const module = registration.factory((id) => {
    if (id === 'react') return react
    throw new Error(`unexpected require: ${id}`)
  })

  const registrations = []
  const makeScope = () => ({
    locale: { bind: () => (key) => key, register: () => () => {} },
    slots: {
      inject: (_key, callback) => callback(),
      register: (options) => {
        registrations.push(options)
        return () => {}
      },
    },
    effect: (callback) => callback(),
    inject: (_deps, callback) => callback(makeScope()),
  })

  module.apply(makeScope())

  assert.equal(registrations.length, 1)
  assert.equal(registrations[0].name, 'plugins.row.config')
  assert.equal(registrations[0].key, 'dsh-smart-retry#smart-retry')
})
