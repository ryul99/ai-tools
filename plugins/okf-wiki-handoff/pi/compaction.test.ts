import assert from 'node:assert/strict'
import { test } from 'node:test'

import type { ExtensionContext, SessionProjection } from '@earendil-works/pi-coding-agent'
import type { AssistantMessage, Message, Model, Usage } from '@earendil-works/pi-ai'

import { refreshNote } from './compaction.ts'

const usage: Usage = {
  input: 1,
  output: 1,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 2,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
}

const physical = {
  provider: 'provider',
  id: 'physical',
  maxTokens: 16_384,
  contextWindow: 100_000,
} as Model<any>

const previous: AssistantMessage = {
  role: 'assistant',
  content: [{ type: 'text', text: 'working result' }],
  api: 'openai-responses',
  provider: 'provider',
  model: 'physical',
  thinkingLevel: 'high',
  usage,
  stopReason: 'stop',
  timestamp: 1,
}

const prefix = [
  {
    role: 'system',
    content: 'system prompt',
    toolsAdded: [{ name: 'handoff_write', description: 'write', parameters: { type: 'object' } }],
    timestamp: 1,
  },
  { role: 'user', content: 'request', timestamp: 1 },
  previous,
] as Message[]

const projection = {
  entries: [],
  messages: [],
  thinkingLevel: 'low',
  model: null,
} as SessionProjection

function contextWith(response: AssistantMessage, capture: { model?: Model<any>; context?: { messages: Message[] }; options?: Record<string, unknown> }): ExtensionContext {
  return {
    model: { provider: 'virtual', id: 'selected', maxTokens: 4_000, contextWindow: 50_000 } as Model<any>,
    thinkingLevel: 'medium',
    modelRegistry: {
      find(provider: string, model: string) {
        return provider === 'provider' && model === 'physical' ? physical : undefined
      },
      async complete(model: Model<any>, context: { messages: Message[] }, options: Record<string, unknown>) {
        capture.model = model
        capture.context = context
        capture.options = options
        return response
      },
    },
    sessionManager: { getSessionId: () => 'session-1' },
  } as unknown as ExtensionContext
}

test('refreshNote preserves the projected prefix and requests exactly one handoff tool call', async () => {
  const capture: { model?: Model<any>; context?: { messages: Message[] }; options?: Record<string, unknown> } = {}
  const response: AssistantMessage = {
    ...previous,
    content: [{ type: 'thinking', thinking: 'update the handoff' }, {
      type: 'toolCall',
      id: 'call-1',
      name: 'handoff_write',
      arguments: { title: 'Current task', body: '# State\n\nContinue here.' },
    }],
    stopReason: 'toolUse',
  }

  const result = await refreshNote(contextWith(response, capture), projection, {
    current: 'old note',
    context: prefix,
  })

  assert.equal(capture.model, physical)
  assert.deepEqual(capture.context?.messages.slice(0, prefix.length), prefix)
  assert.equal(capture.context?.messages.length, prefix.length + 1)
  assert.match(String(capture.context?.messages.at(-1)?.content), /Call handoff_write exactly once/)
  assert.deepEqual(capture.options, {
    maxTokens: 8_192,
    signal: undefined,
    reasoning: 'high',
    sessionId: 'session-1',
  })
  assert.deepEqual(result, { title: 'Current task', body: '# State\n\nContinue here.', usage })
})

test('refreshNote treats a strict tool call with a null title as an untitled note', async () => {
  const result = await refreshNote(contextWith({
    ...previous, stopReason: 'toolUse',
    content: [{ type: 'toolCall', name: 'handoff_write', id: 'note', arguments: { body: 'Progress', title: null } }],
  }, {}), projection, { current: '', context: prefix })

  assert.deepEqual(result, { body: 'Progress', usage })
})

test('child compaction asks the model to preserve the delegated task', async () => {
  const capture: { context?: { messages: Message[] } } = {}
  const result = await refreshNote(contextWith({
    ...previous, stopReason: 'toolUse',
    content: [{ type: 'toolCall', name: 'handoff_write', id: 'note', arguments: { body: 'Child task' } }],
  }, capture), projection, { current: '', context: prefix, isChild: true })

  assert.equal(result.body, 'Child task')
  assert.ok(capture.context)
  assert.deepEqual(capture.context.messages.slice(0, -1), prefix)
  assert.match(String(capture.context.messages.at(-1)?.content), /delegated task/)
})

test('refreshNote rejects text or additional content beside the tool call', async () => {
  const response: AssistantMessage = {
    ...previous,
    content: [
      { type: 'text', text: 'done' },
      { type: 'toolCall', id: 'call-1', name: 'handoff_write', arguments: { body: 'note' } },
    ],
    stopReason: 'toolUse',
  }

  await assert.rejects(
    refreshNote(contextWith(response, {}), projection, { current: '', context: prefix }),
    /did not call handoff_write exactly once/,
  )
})
