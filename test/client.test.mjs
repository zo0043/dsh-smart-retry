import { test } from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { readFileSync } from 'node:fs'

/**
 * Load the shipped client bundle against a minimal React stand-in.
 *
 * `useState` keeps real state so a click handler re-renders the tree the way
 * React does; a stand-in that ignores updates would let broken pages look fine.
 */
function browser() {
  const hooks = []
  let states = []
  let cursor = 0
  let latest
  let render
  const react = {
    createElement: (tag, props, ...children) => ({ tag, props, children }),
    useState(start) {
      hooks.push('useState')
      const slot = cursor++
      if (!(slot in states)) states[slot] = start
      return [states[slot], next => {
        states[slot] = typeof next === 'function' ? next(states[slot]) : next
        render()
      }]
    },
  }
  let plugin
  const window = { __ModuleLoader__: { load: ({ factory }) => { plugin = factory(() => react) } } }
  vm.runInNewContext(readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8'),
    { window, AbortSignal, AbortController, setTimeout, clearTimeout, Promise, JSON, Object, Array, Number, String })
  return {
    ...plugin,
    hooks,
    mount(props) {
      states = []
      render = () => { cursor = 0; latest = plugin.SectionView(props) }
      render()
      return () => latest
    },
  }
}

/** Walk a rendered tree, expanding function components as React would. */
function collect(node, out = []) {
  if (Array.isArray(node)) { node.forEach(child => collect(child, out)); return out }
  if (node && typeof node === 'object' && 'props' in node) {
    if (typeof node.tag === 'function') { collect(node.tag(node.props), out); return out }
    out.push(node)
    collect(node.children, out)
    collect(node.props?.children, out)
  }
  return out
}

/** The text a person reads for a node. */
function textOf(node) {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (node && typeof node === 'object') {
    if (typeof node.tag === 'function') return textOf(node.tag(node.props))
    return textOf(node.children ?? [])
  }
  return ''
}

/**
 * A Host-owned config form with the real contract: `state` is a snapshot, and
 * `mutate` is fenced on a revision. Every accepted write bumps the revision and
 * updates the value, so the page can be re-rendered against fresh state.
 */
function hostForm(initial, options = {}) {
  const written = []
  let refuse = options.refuse === true
  let state = {
    status: 'ready', value: initial, base: undefined, user: {}, revision: 0, writable: true,
  }
  const form = {
    get state() { return state },
    async mutate(ops, revision) {
      written.push(JSON.parse(JSON.stringify({ ops, revision })))
      if (refuse) return false
      const next = structuredClone(state.value)
      for (const op of ops) {
        assert.equal(op.op, 'set', 'this page only sets fields')
        assert.equal(op.path.length, 1, 'this page only writes top-level fields')
        next[op.path[0]] = structuredClone(op.value)
      }
      state = { ...state, value: next, revision: state.revision + 1 }
      return true
    },
  }
  return {
    form, written,
    get state() { return state },
    setRefuse(value) { refuse = value },
  }
}

const BASE = {
  enabled: true, mode: 'supplement', providers: [], emitRetryEvents: true,
  maxRetries: 8, initialDelayMs: 2000, maxDelayMs: 60000,
  jitterRatio: 0.2, respectRetryAfter: true,
  rules: [{ label: 'busy', upstreamCodes: ['busy'], messagePatterns: [], codes: [], statuses: [], action: 'retry' }],
}

async function fixture(overrides = {}, options = {}) {
  const api = browser()
  const host = hostForm({ ...structuredClone(BASE), ...overrides }, options)
  const mounted = api.mount({ t: k => k, view: 'page', form: host.form })
  const form = () => {
    const nodes = collect(mounted())
    const byKey = key => nodes.filter(n => n.props?.key === key)
    return {
      nodes,
      text: () => textOf(nodes),
      save: () => byKey('save')[0].props.onClick(),
      revert: () => byKey('reset')[0].props.onClick(),
      addRule: () => byKey('add')[0].props.onClick(),
      ruleAreas: () => byKey('t').filter(n => n.tag === 'textarea'),
      control: id => nodes.find(n => n.props?.id === id),
      byName: name => nodes.filter(n => n.props?.name === name),
      select: name => nodes.find(n => n.tag === 'select' && n.props?.name === name),
      number: id => nodes.find(n => n.tag === 'input' && n.props?.id === id),
    }
  }
  return { api, host, mounted, form }
}

/** Let queued microtasks (the save promise) settle, then repaint. */
async function settle() {
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
}

test('summary and page run the same hooks so the view can switch in place', async () => {
  const { api, host } = await fixture()
  api.hooks.length = 0
  api.SectionView({ t: k => k, view: 'summary', form: host.form })
  const summaryHooks = api.hooks.splice(0)
  api.SectionView({ t: k => k, view: 'page', form: host.form })
  assert.deepEqual(summaryHooks, api.hooks.splice(0), 'both views run the same hooks in the same order')
})

test('a page opened after the Host already answered still renders the form', async () => {
  const { form } = await fixture()
  const page = form()
  assert.ok(page.nodes.length > 0, 'the form must render from ready state')
  assert.ok(page.control('smart-retry-maxRetries'), 'controls are present')
  assert.equal(page.number('smart-retry-maxRetries').props.value, 8)
})

test('a Host that has not answered yet shows loading, not a blank page', async () => {
  const api = browser()
  const host = hostForm(structuredClone(BASE))
  host.state.status = 'loading'
  const mounted = api.mount({ t: k => k, view: 'page', form: host.form })
  const text = textOf(collect(mounted()))
  assert.equal(text, 'loading')
})

test('a namespace the Host does not expose says so', async () => {
  const api = browser()
  const host = hostForm(structuredClone(BASE))
  host.state.status = 'unavailable'
  const mounted = api.mount({ t: k => k, view: 'page', form: host.form })
  const text = textOf(collect(mounted()))
  assert.match(text, /loadFailed.*notExposed/)
})

test('saving one scalar writes only that field, fenced on the read revision', async () => {
  const { form, host } = await fixture()
  form().number('smart-retry-maxRetries').props.onChange({ target: { value: '4' } })
  await settle()
  form().save()
  await settle()
  assert.deepEqual(host.written, [{ ops: [{ op: 'set', path: ['maxRetries'], value: 4 }], revision: 0 }])
})

test('an untouched form sends nothing at all', async () => {
  const { form, host } = await fixture()
  form().save()
  await settle()
  assert.deepEqual(host.written, [], 'no ops means no write')
})

test('untouched default rules are never written into the profile', async () => {
  const { form, host } = await fixture({ rules: [] })
  form().number('smart-retry-maxRetries').props.onChange({ target: { value: '5' } })
  await settle()
  form().save()
  await settle()
  const fields = host.written[0].ops.map(op => op.path[0])
  assert.deepEqual(fields, ['maxRetries'], 'the rules field must not be materialised')
})

test('editing a rule writes the whole rules array in Host shape', async () => {
  const { form, host } = await fixture()
  form().ruleAreas()[0].props.onChange({ target: { value: 'busy\nslow' } })
  await settle()
  form().save()
  await settle()
  const op = host.written[0].ops.find(entry => entry.path[0] === 'rules')
  assert.ok(op, 'the rules array is written')
  assert.equal(op.value[0].upstreamCodes.length, 2)
  assert.deepEqual([...op.value[0].upstreamCodes], ['busy', 'slow'])
  assert.equal(typeof op.value[0].action, 'string')
})

test('a checkbox toggle writes the boolean it shows', async () => {
  const { form, host } = await fixture()
  form().byName('emitRetryEvents')[0].props.onChange({ target: { checked: false } })
  await settle()
  form().save()
  await settle()
  assert.deepEqual(host.written[0].ops, [{ op: 'set', path: ['emitRetryEvents'], value: false }])
})

test('choosing takeover writes the mode and warns about its consequence', async () => {
  const { form, host } = await fixture()
  assert.doesNotMatch(form().text(), /exclusiveWarning/)
  form().select('mode').props.onChange({ target: { value: 'exclusive' } })
  await settle()
  assert.match(form().text(), /exclusiveWarning/)
  form().save()
  await settle()
  assert.deepEqual(host.written[0].ops, [{ op: 'set', path: ['mode'], value: 'exclusive' }])
})

test('a refused write is reported and keeps the last good view', async () => {
  const { form } = await fixture({}, { refuse: true })
  form().number('smart-retry-maxRetries').props.onChange({ target: { value: '4' } })
  await settle()
  form().save()
  await settle()
  assert.match(form().text(), /saveFailed/, 'the refusal is visible')
  assert.equal(form().number('smart-retry-maxRetries').props.value, 4, 'the edit is kept for retry')
})

test('two edits in one tick both survive and are written together', async () => {
  const { form, host } = await fixture()
  form().number('smart-retry-maxRetries').props.onChange({ target: { value: '3' } })
  form().number('smart-retry-initialDelayMs').props.onChange({ target: { value: '100' } })
  await settle()
  form().save()
  await settle()
  const paths = host.written[0].ops.map(op => op.path[0]).sort()
  assert.deepEqual(paths, ['initialDelayMs', 'maxRetries'])
})

test('an empty rule blocks the write and says which one', async () => {
  const { form, host } = await fixture()
  form().addRule()
  await settle()
  assert.match(form().text(), /invalidRule/)
  assert.equal(form().nodes.find(n => n.props?.key === 'save').props.disabled, true)
  form().save()
  await settle()
  assert.deepEqual(host.written, [], 'the Host never sees a rule it would reject')
})

test('reverting restores the Host baseline and drops local edits', async () => {
  const { form } = await fixture()
  form().number('smart-retry-maxRetries').props.onChange({ target: { value: '1' } })
  await settle()
  assert.equal(form().number('smart-retry-maxRetries').props.value, 1)
  form().revert()
  await settle()
  assert.equal(form().number('smart-retry-maxRetries').props.value, 8)
})

test('a fresh Host snapshot replaces the baseline', async () => {
  const { api, host } = await fixture()
  const mounted = api.mount({ t: k => k, view: 'page', form: host.form })
  assert.equal(collect(mounted()).find(n => n.props?.id === 'smart-retry-maxRetries').props.value, 8)
  await host.form.mutate([{ op: 'set', path: ['maxRetries'], value: 2 }], 0)
  // A new value object is what the Host hands the page after a write.
  const repaint = collect(api.SectionView({ t: k => k, view: 'page', form: host.form }))
  assert.equal(repaint.find(n => n.props?.id === 'smart-retry-maxRetries').props.value, 2)
})

test('every labelled control is paired with a real label element', async () => {
  const { form } = await fixture()
  const nodes = form().nodes
  const labelled = nodes.filter(n => ['input', 'select', 'textarea'].includes(n.tag) && n.props?.id !== undefined)
  assert.ok(labelled.length >= 8, `every row control carries an id, saw ${labelled.length}`)
  const ids = labelled.map(n => n.props.id)
  assert.equal(new Set(ids).size, ids.length, 'ids are unique across the form')
  const targets = nodes.filter(n => n.tag === 'label').map(n => n.props.htmlFor).filter(Boolean)
  for (const id of ids) {
    const control = labelled.find(n => n.props.id === id)
    const named = targets.includes(id) || typeof control.props['aria-label'] === 'string'
    assert.ok(named, `control ${id} has neither a label nor an aria-label`)
  }
})

function activateLabel(nodes, label) {
  if (typeof label.props?.onClick === 'function') {
    let prevented = false
    label.props.onClick({ preventDefault: () => { prevented = true } })
    if (prevented) return { ok: false, reason: 'label cancelled the click' }
  }
  const id = label.props?.htmlFor
  const nested = collect(label.children ?? []).find(n => ['input', 'select', 'textarea'].includes(n?.tag))
  const control = nodes.find(n => n.props?.id === id) ?? nested
  if (!control) return { ok: false, reason: `label -> ${String(id)} resolves to nothing` }
  if (control.props.disabled) return { ok: false, reason: `${String(control.props.id)} is disabled` }
  if (control.props.type === 'checkbox') {
    control.props.onChange({ target: { checked: !control.props.checked } })
    return { ok: true, toggled: control }
  }
  return { ok: true, focused: control }
}

test('clicking a row label acts on exactly the control that row shows', async () => {
  const captions = {
    enabled: '启用智能重试', maxRetries: '每步最多重试次数', initialDelayMs: '首次退避（毫秒）',
    maxDelayMs: '单次退避上限（毫秒）', jitterRatio: '抖动比例（0–1）',
    respectRetryAfter: '尊重上游 Retry-After', emitRetryEvents: 'emitRetryEvents',
  }
  const { form } = await fixture()
  for (const key of ['enabled', 'respectRetryAfter', 'emitRetryEvents', 'maxRetries', 'initialDelayMs', 'jitterRatio']) {
    const label = form().nodes.find(n => n.tag === 'label' && n.props?.htmlFor === `smart-retry-${key}`)
    assert.ok(label, `${key} has a label pointing at it`)
    assert.equal(textOf(label), captions[key], `label text for ${key} matches its setting`)
    const control = () => form().nodes.find(n => n.props?.id === `smart-retry-${key}`)
    const initial = control().props.checked
    const result = activateLabel(form().nodes, label)
    assert.ok(result.ok, result.reason)
    if (control().props.type === 'checkbox') {
      assert.equal(control().props.checked, !initial, `${key} toggles itself`)
    } else {
      assert.equal(result.focused?.props.id, `smart-retry-${key}`, `${key} focuses itself`)
    }
  }
})

test('a label wired to the wrong row is detected', async () => {
  const { form } = await fixture()
  const labels = form().nodes.filter(n => n.tag === 'label' && n.props?.htmlFor)
  const numbers = form().nodes.filter(n => n.tag === 'input' && n.props?.type === 'number')
  assert.ok(labels.length > 0 && numbers.length >= 2)
  const miswired = { ...labels[0], props: { ...labels[0].props, htmlFor: numbers[1].props.id } }
  const result = activateLabel(form().nodes, miswired)
  assert.notEqual(result.focused?.props.id, labels[0].props.htmlFor,
    'a mis-wired label lands elsewhere, so the check above can catch it')
})

test('rule controls name their rule, so identical rows stay distinguishable', async () => {
  const { form } = await fixture({
    rules: [
      { label: 'one', upstreamCodes: ['code_a'], messagePatterns: [], codes: [], statuses: [], action: 'retry' },
      { label: 'two', upstreamCodes: ['code_b'], messagePatterns: [], codes: [], statuses: [], action: 'fail' },
    ],
  })
  const names = form().nodes
    .filter(n => n.props?.['aria-label'] || (n.tag === 'label' && n.props?.htmlFor?.includes('rule-')))
    .map(n => n.props['aria-label'] ?? textOf(n))
  assert.ok(names.length >= 6, `rule controls carry accessible names, got ${names.length}`)
  assert.equal(new Set(names).size, names.length, `names are unique: ${JSON.stringify(names)}`)
  assert.ok(names.some(n => /1/.test(n)) && names.some(n => /2/.test(n)), 'names mention the rule number')
})

test('arrow keys on a focused number field do not silently change the setting', async () => {
  const { form } = await fixture()
  const input = form().number('smart-retry-maxRetries')
  assert.equal(typeof input.props.onKeyDown, 'function')
  let prevented = false
  input.props.onKeyDown({ key: 'ArrowDown', preventDefault: () => { prevented = true } })
  assert.equal(prevented, true)
})

test('number fields still accept ordinary typing', async () => {
  const { form, host } = await fixture()
  const input = form().number('smart-retry-maxRetries')
  let prevented = false
  input.props.onKeyDown({ key: '5', preventDefault: () => { prevented = true } })
  assert.equal(prevented, false)
  input.props.onChange({ target: { value: '3' } })
  await settle()
  form().save()
  await settle()
  assert.deepEqual(host.written[0].ops, [{ op: 'set', path: ['maxRetries'], value: 3 }])
})

test('only a label that actually focuses a control looks clickable', async () => {
  const { form } = await fixture()
  // A heading is not clickable, so it must not borrow the pointer cursor the
  // controls and buttons legitimately use.
  const headings = form().nodes.filter(n => ['div', 'h2', 'p', 'span'].includes(n.tag)
    && n.props?.style?.cursor === 'pointer')
  assert.deepEqual(headings.map(n => textOf(n)), [], 'a heading must not claim to be clickable')
})

test('the page never renders the raw Host value of an unset field as undefined', async () => {
  const { form } = await fixture({ maxRetries: undefined })
  assert.equal(form().number('smart-retry-maxRetries').props.value, 8, 'a missing value falls back to the default')
})
