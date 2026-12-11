import assert from 'node:assert/strict'
import { test } from 'node:test'

import { normalizeContext } from '@earendil-works/pi-ai'
import type { Message, Model, SimpleStreamOptions } from '@earendil-works/pi-ai'
import { streamSimple as anthropicStream } from '@earendil-works/pi-ai/api/anthropic-messages'
import { streamSimple as openaiStream } from '@earendil-works/pi-ai/api/openai-responses'

import { buildReview, reviewOptions } from './review.ts'
import { conversation, model } from './fixtures.ts'

async function payload(apiModel: Model<any>, messages: Message[], options: SimpleStreamOptions) {
  let captured: Record<string, any> | undefined
  let networkAttempted = false
  const captureOptions: SimpleStreamOptions = {
    ...options,
    apiKey: 'test-only-key',
    fetch: async () => { networkAttempted = true; throw new Error('Network disabled in payload contract tests') },
    onPayload(body) {
      captured = structuredClone(body) as Record<string, any>
      throw new Error('Stop after serialization; no network request')
    },
  }
  const context = normalizeContext({ messages })
  const stream = apiModel.api === 'anthropic-messages'
    ? anthropicStream(apiModel, context, captureOptions)
    : openaiStream(apiModel, context, captureOptions)
  await stream.result()
  assert.equal(networkAttempted, false)
  assert.ok(captured)
  return captured
}

function withoutCacheMarkers(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutCacheMarkers)
  if (value && typeof value === 'object') return Object.fromEntries(
    Object.entries(value).filter(([key]) => key !== 'cache_control').map(([key, item]) => [key, withoutCacheMarkers(item)]),
  )
  return value
}

test('Anthropic serialization retains the main prefix, tool choice, and actual thinking-token budget', async () => {
  const messages = conversation()
  const settings = { thinkingBudgets: { high: 20_000 } }
  const mainOptions: SimpleStreamOptions = { reasoning: 'high', thinkingBudgets: settings.thinkingBudgets, sessionId: 'cache-contract' }
  const sideOptions = reviewOptions({ model, effort: 'high', inheritBudgets: true }, settings, 'cache-contract', new AbortController().signal)
  const side = buildReview(messages, [], model, sideOptions, settings)!
  const mainBody = await payload(model, messages, mainOptions)
  const sideBody = await payload(model, side.messages, sideOptions)
  assert.deepEqual(sideBody.system, mainBody.system)
  assert.deepEqual(sideBody.tools, mainBody.tools)
  assert.deepEqual(sideBody.thinking, mainBody.thinking)
  assert.equal(sideBody.thinking.budget_tokens, 20_000)
  assert.deepEqual(sideBody.tool_choice, mainBody.tool_choice)
  assert.equal(sideBody.max_tokens, mainBody.max_tokens)
  assert.deepEqual(withoutCacheMarkers(sideBody.messages.slice(0, mainBody.messages.length)), withoutCacheMarkers(mainBody.messages))
})

test('OpenAI serialization retains effort, cache routing, instructions, tools, and the existing input', async () => {
  const apiModel = { ...model, api: 'openai-responses', provider: 'openai' } as Model<'openai-responses'>
  const messages = conversation().map(message => message.role === 'assistant'
    ? { ...message, api: apiModel.api, provider: apiModel.provider, content: message.content.filter(block => block.type !== 'thinking') }
    : message)
  const mainOptions: SimpleStreamOptions = { reasoning: 'high', sessionId: 'cache-contract' }
  const sideOptions = reviewOptions({ model: apiModel, effort: 'high', inheritBudgets: true }, {}, 'cache-contract', new AbortController().signal)
  const side = buildReview(messages, [], apiModel, sideOptions, {})!
  const mainBody = await payload(apiModel, messages, mainOptions)
  const sideBody = await payload(apiModel, side.messages, sideOptions)
  assert.deepEqual(sideBody.reasoning, mainBody.reasoning)
  assert.equal(sideBody.reasoning.effort, 'high')
  assert.equal(sideBody.prompt_cache_key, mainBody.prompt_cache_key)
  assert.equal(sideBody.prompt_cache_key, 'cache-contract')
  assert.deepEqual(sideBody.tools, mainBody.tools)
  assert.deepEqual(sideBody.instructions, mainBody.instructions)
  assert.deepEqual(sideBody.input.slice(0, mainBody.input.length), mainBody.input)
})
