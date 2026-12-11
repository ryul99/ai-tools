import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { envOverride, findModelBySpec, modelStatusLine, resolveModel } from './models.ts'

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

const sessionModel = { provider: 'anthropic', id: 'session' }
const registry = { find: (provider: string, modelId: string) => (provider === 'openai' && modelId === 'gpt' ? { provider, id: modelId } : undefined) }

test('resolveModel uses the session model when the environment names none', () => {
  delete process.env.RYUL99_TEST_MODEL
  assert.deepEqual(resolveModel({ model: sessionModel, modelRegistry: registry }, 'RYUL99_TEST_MODEL'), { model: sessionModel })
})

test('resolveModel looks up the model the environment names', () => {
  process.env.RYUL99_TEST_MODEL = 'openai/gpt'
  assert.deepEqual(resolveModel({ model: sessionModel, modelRegistry: registry }, 'RYUL99_TEST_MODEL'), {
    model: { provider: 'openai', id: 'gpt' },
    configured: { spec: 'openai/gpt' },
  })

  process.env.RYUL99_TEST_MODEL = 'openai/missing'
  assert.deepEqual(resolveModel({ model: sessionModel, modelRegistry: registry }, 'RYUL99_TEST_MODEL'), {
    model: undefined,
    configured: { spec: 'openai/missing' },
  })
})

test('modelStatusLine names the model and where it came from', () => {
  assert.equal(modelStatusLine('Side model', 'X_MODEL', { model: sessionModel }, 'low'), 'Side model: anthropic/session (session model) (effort: low)')
  assert.equal(
    modelStatusLine('Side model', 'X_MODEL', { model: { provider: 'openai', id: 'gpt' }, configured: { spec: 'openai/gpt' } }, 'low'),
    'Side model: openai/gpt (X_MODEL) (effort: low)',
  )
})

test('modelStatusLine explains an unavailable model', () => {
  assert.equal(modelStatusLine('Side model', 'X_MODEL', { model: undefined, configured: { spec: 'openai/missing' } }, 'low'), 'Side model: unavailable (X_MODEL=openai/missing not found)')
  assert.equal(modelStatusLine('Side model', 'X_MODEL', { model: undefined }, 'low'), 'Side model: unavailable')
})
