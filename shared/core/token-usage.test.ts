import assert from 'node:assert/strict'
import { test } from 'node:test'

import { addTokenUsage, emptyTokenUsage, formatTokenUsage } from './token-usage.ts'

test('addTokenUsage accumulates counts and treats missing ones as zero', () => {
  const total = emptyTokenUsage()
  addTokenUsage(total, { input: 10, cacheRead: 3, cacheWrite: 2 })
  addTokenUsage(total, { input: 5 })
  addTokenUsage(total, undefined)
  assert.deepEqual(total, { input: 15, cacheRead: 3, cacheWrite: 2 })
})

test('addTokenUsage updates the counters of a larger stats object', () => {
  const stats = { shown: 1, ...emptyTokenUsage() }
  addTokenUsage(stats, { input: 7, cacheRead: 1, cacheWrite: 0 })
  assert.deepEqual(stats, { shown: 1, input: 7, cacheRead: 1, cacheWrite: 0 })
})

test('formatTokenUsage lists input, cache read and cache write', () => {
  assert.equal(formatTokenUsage({ input: 12, cacheRead: 4, cacheWrite: 1 }), '12 input, 4 cache read, 1 cache write')
})
