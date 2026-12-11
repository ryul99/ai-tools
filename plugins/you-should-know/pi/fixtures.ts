import type { AssistantMessage, Message, Model, Usage } from '@earendil-works/pi-ai'

export const usage: Usage = {
  input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
}

export const model: Model<'anthropic-messages'> = {
  provider: 'anthropic', id: 'test-model', name: 'Test model', api: 'anthropic-messages',
  baseUrl: 'https://example.invalid', reasoning: true, input: ['text', 'image'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 200_000, maxTokens: 32_000,
}

export function assistant(overrides: Partial<AssistantMessage> = {}): AssistantMessage {
  return {
    role: 'assistant', content: [{ type: 'text', text: 'The change is ready.' }],
    api: model.api, provider: model.provider, model: model.id, thinkingLevel: 'high',
    timestamp: 1, usage: structuredClone(usage), stopReason: 'stop', ...overrides,
  }
}

export const evidenceText = 'Changing this setting invalidates the existing prompt cache.'
export const reply = JSON.stringify({
  topic: 'Prompt cache invalidation',
  line: 'Changing this setting prevents reuse of the existing prompt cache.',
  detail: 'The current setting changes the request prefix. Keep it stable if cache reuse matters.',
  evidence: [evidenceText],
})

export function conversation(): Message[] {
  return [
    {
      role: 'system', content: 'Follow the project instructions.', timestamp: 1,
      toolsAdded: [{ name: 'read', description: 'Read a file', parameters: { type: 'object' } }],
    },
    { role: 'user', content: 'Please inspect the cache settings.', timestamp: 2 },
    assistant({
      content: [
        { type: 'thinking', thinking: 'private reasoning should not be quoted', thinkingSignature: 'opaque-signature' },
        { type: 'toolCall', id: 'read-1', name: 'read', arguments: { path: 'settings.md' } },
      ],
      stopReason: 'toolUse', timestamp: 3,
    }),
    { role: 'toolResult', toolCallId: 'read-1', toolName: 'read', content: [{ type: 'text', text: evidenceText }], isError: false, timestamp: 4 },
    assistant({ timestamp: 5 }),
  ]
}
