import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { envOverride, findModelBySpec } from './models.ts'

const ORIGINAL = process.env.RYUL99_TEST_MODEL

afterEach(() => {
  if (ORIGINAL === undefined) {
    delete process.env.RYUL99_TEST_MODEL
  } else {
    process.env.RYUL99_TEST_MODEL = ORIGINAL
  }
})

test('envOverride trims and rejects missing or empty values', () => {
  delete process.env.RYUL99_TEST_MODEL
  assert.equal(envOverride('RYUL99_TEST_MODEL'), undefined)

  process.env.RYUL99_TEST_MODEL = '   '
  assert.equal(envOverride('RYUL99_TEST_MODEL'), undefined)

  process.env.RYUL99_TEST_MODEL = '  anthropic/claude-opus-4-8  '
  assert.equal(envOverride('RYUL99_TEST_MODEL'), 'anthropic/claude-opus-4-8')
})

test('findModelBySpec splits on the first slash', () => {
  const seen: string[] = []
  const registry = {
    find(provider: string, modelId: string) {
      seen.push(`${provider}/${modelId}`)
      return `${provider}:${modelId}`
    },
  }

  assert.equal(findModelBySpec(registry, 'openrouter/deepseek/deepseek-chat'), 'openrouter:deepseek/deepseek-chat')
  assert.deepEqual(seen, ['openrouter/deepseek/deepseek-chat'])
})

test('findModelBySpec rejects malformed specs', () => {
  const registry = { find: () => 'unused' }
  assert.equal(findModelBySpec(registry, 'no-slash'), undefined)
  assert.equal(findModelBySpec(registry, '/leading-slash'), undefined)
  assert.equal(findModelBySpec(registry, ''), undefined)
})
