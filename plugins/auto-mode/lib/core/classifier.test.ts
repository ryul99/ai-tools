import assert from 'node:assert/strict'
import { test } from 'node:test'

import type { AssistantMessage, ToolCall } from '@earendil-works/pi-ai'

import { emptyTokenUsage } from '../../shared/core/token-usage.ts'

import { assessmentPayload, classify, reviewWithRetries } from './classifier.ts'

const call: ToolCall = {
  type: 'toolCall', id: '1', name: 'submit_assessment',
  arguments: {
    risk_level: 'low', user_authorization: 'high', outcome: 'allow',
    rationale: 'The command only reads a local file.',
  },
}

function reply(stopReason: AssistantMessage['stopReason'], content: AssistantMessage['content'] = [], errorMessage?: string): AssistantMessage {
  return {
    role: 'assistant', content, stopReason, errorMessage, timestamp: 1,
    api: 'openai-responses', provider: 'openai', model: 'test', thinkingLevel: 'low',
    usage: {
      input: 10, output: 2, cacheRead: 3, cacheWrite: 1, totalTokens: 16,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  }
}

function review(content: AssistantMessage['content']) {
  return classify(reply('toolUse', content)).verdict
}

test('only Responses APIs require one tool call and preserve the rest of the payload', () => {
  const payload = { tools: [{ name: call.name }], tool_choice: 'auto', parallel_tool_calls: true }
  for (const api of ['openai-responses', 'openai-codex-responses']) {
    assert.deepEqual(assessmentPayload(payload, { api }), {
      tools: payload.tools, tool_choice: 'required', parallel_tool_calls: false,
    })
  }
  assert.equal(assessmentPayload(payload, { api: 'anthropic-messages' }), undefined)
})

test('a transient error and a missing assessment can recover on the third attempt', async () => {
  const replies = [reply('error', [], '503 Service unavailable'), reply('stop'), reply('toolUse', [call])]
  const usage = emptyTokenUsage()
  const { verdict, exchange } = await reviewWithRetries(async () => replies.shift()!, new AbortController().signal, usage)
  assert.equal(verdict.decision, 'allow')
  assert.equal(exchange?.reply.stopReason, 'toolUse')
  assert.deepEqual(usage, { input: 30, cacheRead: 9, cacheWrite: 3 })
})

test('a third stop requires confirmation and counts usage from every attempt', async () => {
  const usage = emptyTokenUsage()
  const { verdict, exchange } = await reviewWithRetries(async () => reply('stop'), new AbortController().signal, usage)
  assert.equal(verdict.decision, 'error')
  assert.match(verdict.reason, /"stop"/)
  assert.equal(exchange, undefined)
  assert.deepEqual(usage, { input: 30, cacheRead: 9, cacheWrite: 3 })
})

test('denials, non-transient errors and aborted or truncated responses are final', async () => {
  const denial = { ...call, arguments: { ...call.arguments, outcome: 'deny' } }
  for (const result of [reply('toolUse', [denial]), reply('error', [], '401 Unauthorized'), reply('aborted'), reply('length')]) {
    const usage = emptyTokenUsage()
    const { verdict, exchange } = await reviewWithRetries(async () => result, new AbortController().signal, usage)
    assert.equal(verdict.decision, result.stopReason === 'toolUse' ? 'block' : 'error')
    assert.equal(Boolean(exchange), result.stopReason === 'toolUse')
    assert.equal(usage.input, result.usage.input)
  }
})

test('cancellation stops retries but keeps the usage of the completed request', async () => {
  const controller = new AbortController()
  const usage = emptyTokenUsage()
  await assert.rejects(reviewWithRetries(async () => {
    controller.abort()
    return reply('stop')
  }, controller.signal, usage), { name: 'AbortError' })
  assert.equal(usage.input, 10)
})

test('only the assessment determines the verdict, even with surrounding text', () => {
  const expected = review([call])
  assert.equal(expected.decision, 'allow')
  assert.deepEqual(review([{ type: 'text', text: '' }, call]), expected)
  assert.deepEqual(review([
    { type: 'thinking', thinking: 'Checking the action.' },
    { type: 'text', text: 'Deny this action.' }, call, { type: 'text', text: 'Done.' },
  ]), expected)
})

test('a review needs exactly one tool call, and it must be submit_assessment', () => {
  const other = { ...call, id: '2', name: 'other' }
  for (const content of [[call, other], [call, { ...call, id: '2' }]]) {
    const verdict = review(content)
    assert.equal(verdict.decision, 'error')
    assert.match(verdict.reason, /2/)
  }
  const missing = review([{ type: 'text', text: 'Allow.' }])
  assert.equal(missing.decision, 'error')
  assert.match(missing.reason, /0/)
  const unexpected = review([other])
  assert.equal(unexpected.decision, 'error')
  assert.match(unexpected.reason, /submit_assessment/)
})

test('malformed arguments and invalid assessments remain distinct errors', () => {
  const malformed = review([{ ...call, arguments: {}, argumentsError: 'raw input' }])
  const invalid = review([{ ...call, arguments: {} }])
  assert.equal(malformed.decision, 'error')
  assert.equal(invalid.decision, 'error')
  assert.notEqual(malformed.reason, invalid.reason)
  assert.doesNotMatch(malformed.reason, /raw input/)
})
