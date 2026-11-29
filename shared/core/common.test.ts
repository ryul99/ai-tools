import assert from 'node:assert/strict'
import { test } from 'node:test'

import { errorText, isRecord, messageText } from './common.ts'

test('isRecord accepts plain objects only', () => {
  assert.equal(isRecord({}), true)
  assert.equal(isRecord({ a: 1 }), true)
  assert.equal(isRecord([]), false)
  assert.equal(isRecord(null), false)
  assert.equal(isRecord('x'), false)
  assert.equal(isRecord(3), false)
  assert.equal(isRecord(undefined), false)
})

test('errorText unwraps Error messages and stringifies anything else', () => {
  assert.equal(errorText(new Error('boom')), 'boom')
  assert.equal(errorText('plain'), 'plain')
  assert.equal(errorText(42), '42')
})

test('messageText passes a plain string through', () => {
  assert.equal(messageText('hello'), 'hello')
})

test('messageText returns empty string for non-string non-array content', () => {
  assert.equal(messageText(undefined), '')
  assert.equal(messageText(null), '')
  assert.equal(messageText(42), '')
})

test('messageText joins text blocks and marks images', () => {
  const content = [
    { type: 'text', text: 'first' },
    { type: 'image' },
    { type: 'text', text: 'second' },
    { type: 'tool_use', name: 'read' },
  ]
  assert.equal(messageText(content), 'first\n[image]\nsecond')
})

test('messageText tolerates string blocks and malformed blocks', () => {
  assert.equal(messageText(['a', { type: 'text', text: 7 }, null, 'b']), 'a\nb')
})
