import { test } from 'node:test'
import assert from 'node:assert/strict'

import { readUpstreamFacts, ruleMatches, DEFAULT_RULES } from '../lib/index.js'

const terminal = DEFAULT_RULES.find(rule => rule.label?.startsWith('invalid-credential'))
const noChannel = DEFAULT_RULES.find(rule => rule.label?.startsWith('no-upstream-channel'))
const overloaded = DEFAULT_RULES.find(rule => rule.label?.startsWith('upstream-overloaded'))
const quota = DEFAULT_RULES.find(rule => rule.label?.startsWith('quota-exhausted'))
const noPlan = DEFAULT_RULES.find(rule => rule.label?.startsWith('no-plan-subscription'))

test('fixtures exist', () => {
  for (const rule of [terminal, noChannel, overloaded, quota, noPlan]) {
    assert.ok(rule, 'expected default rule present')
  }
})

// A real 401 from api.zero43.top, rendered the way pi-ai formats it.
const badKey = {
  code: 'AUTH',
  status: 401,
  message: 'openai API error (401): {"code":"invalid_access_key","message":"Invalid access key."}',
}

// A real 503 with a *valid* key: the upstream simply had no channel.
const noChannel503 = {
  code: 'SERVER',
  status: 503,
  message: 'openai API error (503): {"code":"no_available_candidate","message":"No available upstream candidate."}',
}

// A real 503 whose body uses the nested new_api_error shape.
const noChannelNested = {
  code: 'SERVER',
  status: 503,
  message: 'openai API error (503): {"error":{"message":"No available channel for model deepseek-ai/DeepSeek-V4.1-Flash under group auto","type":"new_api_error"}}',
}

test('reads the machine code out of the rendered body', () => {
  assert.equal(readUpstreamFacts(badKey).upstreamCode, 'invalid_access_key')
  assert.equal(readUpstreamFacts(badKey).status, 401)
})

test('a genuine bad key is terminal', () => {
  const facts = readUpstreamFacts(badKey)
  assert.equal(ruleMatches(terminal, badKey, facts), true)
  assert.equal(ruleMatches(noChannel, badKey, facts), false)
})

test('no available candidate is retried even though it is a 5xx', () => {
  const facts = readUpstreamFacts(noChannel503)
  assert.equal(ruleMatches(noChannel, noChannel503, facts), true)
  assert.equal(ruleMatches(terminal, noChannel503, facts), false)
})

test('nested new_api_error body is classified without a top-level code', () => {
  const facts = readUpstreamFacts(noChannelNested)
  assert.equal(facts.upstreamCode, 'new_api_error')
  // No rule names new_api_error by code, but the body's message states that no
  // channel is available; the transient pattern now catches that case.
  assert.equal(ruleMatches(noChannel, noChannelNested, facts), true)
})

test('upstream overload codes are retried', () => {
  const failure = {
    code: 'SERVER',
    status: 502,
    message: 'openai API error (502): {"code":"upstream_error","message":"bad" }',
  }
  assert.equal(ruleMatches(overloaded, failure, readUpstreamFacts(failure)), true)
})

test('quota exhaustion is terminal', () => {
  const failure = {
    code: 'QUOTA',
    status: 429,
    message: 'openai API error (429): {"code":"insufficient_quota","message":"no balance"}',
  }
  assert.equal(ruleMatches(quota, failure, readUpstreamFacts(failure)), true)
})

test('a plan-subscription refusal is terminal', () => {
  const failure = {
    code: 'INVALID_REQUEST',
    status: 400,
    message: 'openai API error (400): {"message":"you have no active step plan subscription"}',
  }
  assert.equal(ruleMatches(noPlan, failure, readUpstreamFacts(failure)), true)
})

test('a rule with no fingerprint never matches everything', () => {
  const empty = { action: 'retry' }
  const facts = readUpstreamFacts(badKey)
  assert.equal(ruleMatches(empty, badKey, facts), false)
})

test('codes dimension narrows a rule', () => {
  const narrow = { ...terminal, action: 'retry', label: 'narrow', codes: ['SERVER'] }
  assert.equal(ruleMatches(narrow, badKey, readUpstreamFacts(badKey)), false)
})

test('statuses dimension narrows a rule', () => {
  const narrow = { ...noChannel, statuses: [500], label: 'narrow' }
  assert.equal(ruleMatches(narrow, noChannel503, readUpstreamFacts(noChannel503)), false)
})

test('an unknown body matches nothing and is delegated', () => {
  const weird = { code: 'PI_AI_ERROR', message: 'something completely unexpected happened' }
  for (const rule of DEFAULT_RULES) {
    assert.equal(ruleMatches(rule, weird, readUpstreamFacts(weird)), false)
  }
})

test('status is parsed from the message when the adapter reports none', () => {
  const failure = { code: 'SERVER', message: 'openai API error (503): {"code":"no_available_candidate"}' }
  assert.equal(readUpstreamFacts(failure).status, 503)
})
