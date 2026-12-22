import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { TestContext } from 'node:test'

import { getCurrentSystemMessage } from '@earendil-works/pi-ai'
import type { Message, ModelThinkingLevel } from '@earendil-works/pi-ai'
import { convertToLlm, SessionManager } from '@earendil-works/pi-coding-agent'
import type { ExtensionContext } from '@earendil-works/pi-coding-agent'

import { buildReview, extendSnapshot, fingerprint, isRepeat, observerPrompt, parseNote, reviewModel, reviewOptions, reviewPolicy } from './review.ts'
import type { NoteRecord } from './review.ts'
import { assistant, conversation, evidenceText, model, reply } from './fixtures.ts'

function overrideModel(t: TestContext, value?: string) {
  const previous = process.env.YSN_PI_MODEL
  if (value === undefined) delete process.env.YSN_PI_MODEL
  else process.env.YSN_PI_MODEL = value
  t.after(() => {
    if (previous === undefined) delete process.env.YSN_PI_MODEL
    else process.env.YSN_PI_MODEL = previous
  })
}

function context(effort: ModelThinkingLevel = 'high'): ExtensionContext {
  return {
    model, thinkingLevel: effort,
    modelRegistry: { find: (provider: string, id: string) => ({ ...model, provider, id }) },
  } as unknown as ExtensionContext
}

function record(overrides: Partial<NoteRecord> = {}): NoteRecord {
  return {
    ...parseNote(reply, conversation())!,
    id: 'record', sessionId: 'session', createdAt: 1, updatedAt: 1, feedback: 'shown', ...overrides,
  }
}

test('same-model reviews inherit every effort, including an explicit identical model override', t => {
  overrideModel(t)
  for (const effort of ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const) {
    for (const override of [undefined, `${model.provider}/${model.id}`]) {
      if (override) process.env.YSN_PI_MODEL = override
      else delete process.env.YSN_PI_MODEL
      const selection = reviewModel(context(effort))
      const budgets = { high: 24_000, low: 3_000 }
      const options = reviewOptions(selection, { thinkingBudgets: budgets }, 'session', new AbortController().signal)
      assert.equal(selection.effort, effort)
      assert.equal(options.reasoning, effort === 'off' ? undefined : effort)
      assert.deepEqual(options.thinkingBudgets, budgets)
      assert.equal(options.maxTokens, undefined, 'a small output cap must not clamp the thinking budget')
      assert.equal(options.toolChoice, undefined, 'changing tool choice must not change the cached prefix')
      assert.notEqual(options.cacheRetention, 'none')
      assert.equal(options.sessionId, 'session')
      assert.equal(options.disableContinuation, true)
      assert.equal(options.transport, 'sse')
    }
  }
})

test('a routed model keeps the physical model and effort that produced the observed turn', t => {
  overrideModel(t)
  const ctx = context('medium')
  ctx.model = { ...model, provider: 'router', id: 'virtual' }
  const selection = reviewModel(ctx, assistant({ thinkingLevel: 'xhigh' }))
  assert.equal(selection.model?.provider, model.provider)
  assert.equal(selection.model?.id, model.id)
  assert.equal(selection.effort, 'xhigh')
  assert.equal(selection.inheritBudgets, true)
})

test('a different model or provider always uses medium effort without inherited token budgets', t => {
  overrideModel(t)
  for (const [provider, id] of [[model.provider, 'another-model'], ['other-provider', model.id], ['other-provider', 'side-model']]) {
    process.env.YSN_PI_MODEL = `${provider}/${id}`
    for (const effort of ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const) {
      const selection = reviewModel(context(effort), assistant({ thinkingLevel: effort }))
      const options = reviewOptions(selection, { thinkingBudgets: { medium: 3_000, high: 24_000 } }, 'session', new AbortController().signal)
      assert.equal(selection.model?.provider, provider)
      assert.equal(selection.model?.id, id)
      assert.equal(options.reasoning, 'medium')
      assert.equal(options.thinkingBudgets, undefined)
    }
  }
})

test('an invalid explicit override does not silently send context to the session provider', t => {
  overrideModel(t, 'invalid')
  assert.equal(reviewModel(context(), assistant()).model, undefined)
})

test('the untrimmed request preserves system, tools, images, signatures, and the full message prefix', () => {
  const messages = conversation()
  const user = messages[1]
  assert.equal(user.role, 'user')
  user.content = [{ type: 'text', text: 'Beginning of a long request. ' + 'content '.repeat(2_000) }, { type: 'image', mimeType: 'image/png', data: 'image-data' }]
  const before = structuredClone(messages)
  const request = buildReview(messages, [record({ feedback: 'known' })], model, { reasoning: 'high' }, {})!
  assert.ok(request)
  assert.equal(request.shortened, false)
  assert.deepEqual(request.messages.slice(0, -1), before)
  assert.deepEqual(messages, before)
  assert.match(String(request.messages.at(-1)?.content), /"feedback":"known"/)
  assert.equal(request.messages.length, messages.length + 1)
})

test('snapshot extension preserves request-hook changes and includes the latest tool results', () => {
  const raw = conversation().slice(0, 2)
  const hooked = [...raw, { role: 'user', content: 'An extension-provided constraint.', timestamp: 2 } as Message]
  const extended = extendSnapshot({ messages: hooked, projection: raw }, conversation())!
  assert.deepEqual(extended, [...hooked, ...conversation().slice(2)])
  assert.ok(extended.some(message => message.role === 'toolResult'))
})

test('context edits, compaction, and branching cannot resurrect an old request snapshot', () => {
  const session = SessionManager.inMemory()
  const messages = conversation()
  const ids = messages.map(message => session.appendMessage(message))
  const projected = () => convertToLlm(session.buildSessionProjection().messages)
  const before = projected()
  const snapshot = { messages: before, projection: before }
  session.appendContextEdit(ids[3], { content: 'Corrected tool output.' })
  assert.equal(extendSnapshot(snapshot, projected()), undefined)
  assert.ok(JSON.stringify(projected()).includes('Corrected tool output.'))
  session.appendCompaction('Earlier work was summarized.', ids[4], 100)
  assert.equal(extendSnapshot(snapshot, projected()), undefined)
  assert.ok(!JSON.stringify(projected()).includes(evidenceText))
  session.branch(ids[1])
  assert.equal(extendSnapshot(snapshot, projected()), undefined)
  assert.ok(!JSON.stringify(projected()).includes(evidenceText))
})

test('budget trimming drops whole old spans, folds prompt patches, and retains tool-call pairs', () => {
  const recent = conversation().slice(1)
  const messages: Message[] = [
    conversation()[0],
    { role: 'user', content: 'older material '.repeat(15_000), timestamp: 0 },
    assistant({ usage: { ...assistant().usage, input: 60_000, totalTokens: 60_000 } }),
    { role: 'system', content: '', sections: { policy: 'Keep the current policy.' }, timestamp: 1 },
    ...recent,
  ]
  const before = structuredClone(messages)
  const request = buildReview(messages, [], { ...model, contextWindow: 24_000 }, { reasoning: 'low' }, { compaction: { reserveTokens: 4_000 } })!
  assert.ok(request?.shortened)
  assert.ok(!JSON.stringify(request.messages).includes('older material'))
  assert.deepEqual(getCurrentSystemMessage(request.messages)?.toolsAdded, getCurrentSystemMessage(messages)?.toolsAdded)
  assert.match(JSON.stringify(getCurrentSystemMessage(request.messages)), /Keep the current policy/)
  assert.ok(request.messages.some(message => message.role === 'toolResult' && message.toolCallId === 'read-1'))
  assert.ok(request.messages.some(message => message.role === 'assistant' && message.content.some(block => block.type === 'toolCall' && block.id === 'read-1')))
  assert.deepEqual(messages, before)
})

test('an oversized latest span or an orphan tool result skips the review instead of splitting messages', () => {
  const oversized = conversation()
  oversized[1] = { role: 'user', content: 'large '.repeat(30_000), timestamp: 1 }
  const small = { ...model, contextWindow: 8_000, maxTokens: 2_000 }
  assert.equal(buildReview(oversized, [], small, {}, { compaction: { reserveTokens: 2_000 } }), undefined)
  assert.equal(buildReview([conversation()[0], conversation()[3]], [], model, {}, {}), undefined)
})

test('notes accept unmatched evidence as hashes while retaining format validation', () => {
  for (const quote of [evidenceText, 'This quote was never in the conversation.']) {
    const parsed = parseNote(JSON.stringify({ ...JSON.parse(reply), evidence: [quote] }), conversation())!
    assert.equal(parsed.line, JSON.parse(reply).line)
    assert.equal(parsed.evidence.length, 1)
    assert.match(parsed.evidence[0], /^[0-9a-f]{64}$/)
    assert.ok(!JSON.stringify(parsed).includes(quote), 'store fingerprints, not copied evidence')
  }
  for (const evidence of [['short'], []]) {
    assert.throws(() => parseNote(JSON.stringify({ ...JSON.parse(reply), evidence }), conversation()))
  }
  assert.throws(() => parseNote('not JSON', conversation()))
  assert.throws(() => parseNote(JSON.stringify({ ...JSON.parse(reply), line: '\u001b'.repeat(20) }), conversation()))
  assert.throws(() => parseNote(JSON.stringify({ ...JSON.parse(reply), evidence: ['\u001b'.repeat(20)] }), conversation()))
  assert.throws(() => parseNote(JSON.stringify({ ...JSON.parse(reply), line: 'a'.repeat(201) }), conversation()))
  assert.equal(parseNote('none', conversation()), undefined)
})

test('known topics stay suppressed even with new evidence; useful topics can return with changed evidence', () => {
  const previous = record()
  const updated = { ...previous, line: 'A newly observed consequence.', evidence: [fingerprint('new evidence')] }
  assert.equal(isRepeat(updated, [{ ...previous, feedback: 'known' }]), true)
  assert.equal(isRepeat(updated, [{ ...previous, feedback: 'useful' }]), false)
  assert.equal(isRepeat({ ...updated, evidence: previous.evidence }, [previous]), true)
  assert.equal(isRepeat({ ...updated, line: previous.line }, [previous]), true)
  assert.match(observerPrompt([{ ...previous, feedback: 'known' }], false), /already knows the topic/)
})

test('unmatched evidence supports deduplication without treating every same-topic note as a repeat', () => {
  const parse = (quote: string) => parseNote(JSON.stringify({ ...JSON.parse(reply), evidence: [quote] }), conversation())!
  const first = parse('An unmatched quote about the cache settings.')
  const previous = record(first)
  const repeated = { ...parse('An unmatched quote  about the cache settings.'), line: 'The same consequence in different words.' }
  const changed = { ...parse('A different unmatched quote about the cache settings.'), line: repeated.line }
  assert.equal(isRepeat(repeated, [previous]), true)
  assert.equal(isRepeat(changed, [previous]), false)
})

test('review cadence is configurable and rejects invalid values', () => {
  assert.deepEqual(reviewPolicy({}), { intervalMs: 60_000, minTurns: 5 })
  assert.deepEqual(reviewPolicy({ YSN_PI_INTERVAL_SECONDS: '120', YSN_PI_MIN_TURNS: '3' }), { intervalMs: 120_000, minTurns: 3 })
  for (const value of ['0', '-1', 'NaN', '1.5']) assert.throws(() => reviewPolicy({ YSN_PI_MIN_TURNS: value }))
  assert.throws(() => reviewPolicy({ YSN_PI_INTERVAL_SECONDS: '2147484' }))
})
