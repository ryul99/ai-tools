import assert from 'node:assert/strict'
import { test } from 'node:test'

import { normalizeContext, toToolDeclaration } from '@earendil-works/pi-ai'
import type { Model, Tool } from '@earendil-works/pi-ai'
import { streamSimple } from '@earendil-works/pi-ai/api/openai-responses'

import handoff from './okf-wiki-handoff.ts'

type Declaration = { name: string; strict?: boolean }
type Payload = { tools?: Declaration[]; input: { tools?: Declaration[] }[] }

async function declarations(tools: Tool[], inline: boolean, supportsStrictMode: boolean) {
  const model: Model<'openai-responses'> = {
    provider: 'openai', api: 'openai-responses', id: 'test', name: 'Test',
    baseUrl: 'https://example.invalid', reasoning: true, input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 100_000, maxTokens: 8_192,
    compat: { supportsStrictMode, supportsMidConvoSystemMessages: inline, supportsAdditionalTools: inline },
  }
  const context = normalizeContext({ messages: [
    { role: 'system', content: 'Session', toolsAdded: tools, timestamp: 1 },
    { role: 'user', content: 'Continue', timestamp: 2 },
  ] })
  let payload: Payload | undefined
  await streamSimple(model, context, {
    apiKey: 'test-only-key',
    fetch: async () => { throw new Error('Network disabled in payload tests') },
    onPayload(body) {
      payload = body as Payload
      throw new Error('Stop after serialization')
    },
  }).result()
  assert.ok(payload)
  return [...(payload.tools ?? []), ...payload.input.flatMap(item => item.tools ?? [])]
}

test('every handoff tool requests strict arguments when supported, including inline declarations', async () => {
  const tools: Tool[] = []
  handoff({
    on: () => () => {},
    registerTool(tool) { tools.push(toToolDeclaration(tool)) },
    getActiveTools: () => tools.map(tool => tool.name),
  })
  const names = tools.map(tool => tool.name).sort()
  assert.ok(names.includes('handoff_edit'))

  for (const inline of [false, true]) {
    const declared = await declarations(tools, inline, true)
    assert.deepEqual(declared.map(tool => tool.name).sort(), names)
    for (const tool of declared) assert.equal(tool.strict, true, tool.name)
  }

  const fallback = await declarations(tools, false, false)
  assert.deepEqual(fallback.map(tool => tool.name).sort(), names)
  for (const tool of fallback) assert.notEqual(tool.strict, true, tool.name)
})
