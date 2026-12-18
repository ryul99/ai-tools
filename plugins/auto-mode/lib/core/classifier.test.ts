import assert from 'node:assert/strict'
import { test } from 'node:test'

import type { AssistantMessage, ToolCall } from '@earendil-works/pi-ai'

import { classify } from './classifier.ts'

const call: ToolCall = {
  type: 'toolCall', id: '1', name: 'submit_assessment',
  arguments: {
    risk_level: 'low', user_authorization: 'high', outcome: 'allow',
    rationale: 'The command only reads a local file.',
  },
}

function review(content: AssistantMessage['content']) {
  return classify({
    role: 'assistant', content, stopReason: 'toolUse', timestamp: 1,
    api: 'openai-responses', provider: 'openai', model: 'test', thinkingLevel: 'low',
    usage: {
      input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  })
}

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
