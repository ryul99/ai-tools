import assert from 'node:assert/strict'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { TestContext } from 'node:test'

import type { AssistantMessage, Message, SimpleStreamOptions } from '@earendil-works/pi-ai'
import { convertToLlm, SessionManager } from '@earendil-works/pi-coding-agent'
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'

import extension from './you-should-know.ts'
import { NoteHistory } from './history.ts'
import { assistant, conversation, evidenceText, model, reply } from './fixtures.ts'

async function until(check: () => boolean | Promise<boolean>) {
  const deadline = performance.now() + 5_000
  while (!(await check())) {
    if (performance.now() > deadline) assert.fail('Timed out waiting for the background review')
    await new Promise<void>(resolve => setImmediate(resolve))
  }
}

async function setup(t: TestContext, respond: () => Promise<AssistantMessage> = async () => assistant({ content: [{ type: 'text', text: reply }] })) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'ysn-extension-')))
  const original = { ...process.env }
  process.env.PI_CODING_AGENT_DIR = directory
  process.env.YSN_PI_MIN_TURNS = '2'
  process.env.YSN_PI_INTERVAL_SECONDS = '10'
  delete process.env.YSN_PI_MODEL
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  const handlers = new Map<string, (event: any, ctx: ExtensionContext) => unknown>()
  let command: (args: string, ctx: any) => Promise<void>
  let widget: { render(width: number): string[] } | undefined
  let draft = ''
  let footer = ''
  const notices: string[] = []
  const requests: { messages: Message[]; options: SimpleStreamOptions }[] = []
  const session = SessionManager.inMemory(directory)
  session.appendMessage(conversation()[0])
  session.appendMessage(conversation()[1])
  const projection = () => convertToLlm(session.buildSessionProjection().messages)
  let sequence = 10
  const ctx = {
    cwd: directory, hasUI: true, model, thinkingLevel: 'high', sessionManager: session,
    modelRegistry: {
      find: () => model,
      streamSimple(_model: unknown, context: { messages: Message[] }, options: SimpleStreamOptions) {
        requests.push({ messages: structuredClone(context.messages), options })
        return { result: respond }
      },
    },
    ui: {
      setWidget(_id: string, value: any) {
        const theme = { fg: (_: string, text: string) => text, bold: (text: string) => text, inverse: (text: string) => text }
        widget = typeof value === 'function' ? value({}, theme) : undefined
      },
      setStatus(_id: string, text: string) { footer = text },
      getEditorText: () => draft,
      setEditorText(text: string) { draft = text },
      notify(text: string) { notices.push(text) },
    },
  } as unknown as ExtensionContext
  const pi = {
    on(name: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) { handlers.set(name, handler) },
    registerCommand(_name: string, definition: { handler: typeof command }) { command = definition.handler },
    getSettings: () => ({ thinkingBudgets: { high: 20_000 } }),
  } as unknown as ExtensionAPI
  extension(pi)
  const emit = async (name: string, event: unknown = {}) => { await handlers.get(name)?.(event, ctx) }
  await emit('session_start')
  t.after(async () => {
    await emit('session_shutdown')
    for (const key of ['PI_CODING_AGENT_DIR', 'YSN_PI_MIN_TURNS', 'YSN_PI_INTERVAL_SECONDS', 'YSN_PI_MODEL']) {
      if (original[key] === undefined) delete process.env[key]
      else process.env[key] = original[key]
    }
    await rm(directory, { recursive: true, force: true })
  })
  return {
    ctx, session, requests, notices, emit, projection,
    history: new NoteHistory(directory, directory),
    command: (name: string) => command(name, ctx),
    advance: (ms: number) => t.mock.timers.tick(ms),
    rendered: (width = 80) => widget?.render(width).join('\n') ?? '',
    draft: () => draft,
    setDraft: (text: string) => { draft = text },
    footer: () => footer,
    async turn() {
      await emit('context_with_system', { messages: projection() })
      const message = assistant({ timestamp: sequence++, content: [{ type: 'text', text: evidenceText }] })
      const id = session.appendMessage(message)
      await emit('turn_end', { outcome: 'completed', turnIndex: 0, message, messageEntryId: id, toolResults: [], context: { llmMessages: projection() } })
    },
  }
}

test('checks require both elapsed time and new turns, and an unchanged context is not checked again', async t => {
  const harness = await setup(t, async () => assistant({ content: [{ type: 'text', text: 'none' }] }))
  await harness.turn()
  harness.advance(10_000)
  assert.equal(harness.requests.length, 0)
  await harness.turn()
  await until(() => harness.requests.length === 1 && !harness.footer().includes('checking'))
  harness.advance(60_000)
  assert.equal(harness.requests.length, 1)
  await harness.turn()
  assert.equal(harness.requests.length, 1)
  await harness.turn()
  await until(() => harness.requests.length === 2 && !harness.footer().includes('checking'))
})

test('a deferred check uses the latest complete context and the same effort and budget', async t => {
  const harness = await setup(t)
  await harness.turn()
  await harness.turn()
  assert.equal(harness.requests.length, 0)
  await harness.turn()
  const main = structuredClone(harness.projection())
  harness.advance(10_000)
  await until(() => harness.rendered().includes('[ Open ]'))
  assert.deepEqual(harness.requests[0].messages.slice(0, -1), main)
  assert.equal(harness.requests[0].options.reasoning, 'high')
  assert.deepEqual(harness.requests[0].options.thinkingBudgets, { high: 20_000 })
  assert.deepEqual(harness.projection(), main, 'the side note must not enter the main conversation')
  for (const width of [40, 80, 120]) {
    assert.match(harness.rendered(width), /Worth knowing/)
    assert.match(harness.rendered(width), /\[ Open \]/)
    assert.match(harness.rendered(width), /\[ Dismiss \]/)
  }
  for (let i = 0; i < 4; i += 1) await harness.turn()
  harness.advance(60_000)
  assert.equal(harness.requests.length, 1, 'visible notes pause checks')
})

test('Open alone is not useful; Fill respects the draft and records useful', async t => {
  const harness = await setup(t)
  await harness.turn()
  await harness.turn()
  harness.advance(10_000)
  await until(() => harness.rendered().includes('[ Open ]'))
  await harness.command('more')
  assert.match(harness.rendered(), /\[ Fill \]/)
  await until(async () => (await harness.history.load())[0]?.feedback === 'opened')
  harness.setDraft('My unfinished question')
  await harness.command('fill')
  assert.equal(harness.draft(), 'My unfinished question')
  assert.equal((await harness.history.load())[0].feedback, 'opened')
  harness.setDraft('')
  await harness.command('fill')
  await until(async () => (await harness.history.load())[0]?.feedback === 'useful')
  assert.match(harness.draft(), /^> \(side-agent note\)/)
  assert.equal(harness.rendered(), '')
  assert.equal((await harness.history.load())[0].feedback, 'useful')
})

test('dismissed topics survive reload and block a reworded note with fresh evidence', async t => {
  let output = reply
  const harness = await setup(t, async () => assistant({ content: [{ type: 'text', text: output }] }))
  await harness.turn()
  await harness.turn()
  harness.advance(10_000)
  await until(() => harness.rendered().includes('[ Open ]'))
  await harness.command('dismiss')
  await harness.emit('session_shutdown')
  assert.equal((await harness.history.load())[0].feedback, 'known')
  output = JSON.stringify({ ...JSON.parse(reply), line: 'This change has a different consequence for cache reuse.' })
  await harness.emit('session_start')
  await harness.turn()
  await harness.turn()
  harness.advance(10_000)
  await until(() => harness.requests.length === 2 && !harness.footer().includes('checking'))
  assert.match(String(harness.requests[1].messages.at(-1)?.content), /"feedback":"known"/)
  assert.equal(harness.rendered(), '')
  await harness.command('status')
  assert.match(harness.notices.at(-1)!, /1 repeat/)
})

for (const event of ['session_tree', 'session_compact', 'model_select', 'thinking_level_select', 'session_shutdown', 'before_agent_start']) {
  test(`${event} cancels the old request and ignores its eventual reply`, async t => {
    let resolve!: (message: AssistantMessage) => void
    const delayed = new Promise<AssistantMessage>(done => { resolve = done })
    const harness = await setup(t, () => delayed)
    await harness.turn()
    await harness.turn()
    harness.advance(10_000)
    await until(() => harness.requests.length === 1)
    await harness.emit(event)
    assert.equal(harness.requests[0].options.signal?.aborted, true)
    resolve(assistant({ content: [{ type: 'text', text: reply }] }))
    await new Promise<void>(done => setImmediate(done))
    assert.equal(harness.rendered(), '')
    assert.deepEqual(await harness.history.load(), [])
  })
}

test('turns while a review runs cannot launch overlapping requests; off aborts and clears the widget', async t => {
  let resolve!: (message: AssistantMessage) => void
  const harness = await setup(t, () => new Promise(done => { resolve = done }))
  await harness.turn()
  await harness.turn()
  harness.advance(10_000)
  await until(() => harness.requests.length === 1)
  await harness.turn()
  await harness.turn()
  harness.advance(30_000)
  assert.equal(harness.requests.length, 1)
  await harness.command('off')
  assert.ok(harness.requests[0].options.signal?.aborted)
  resolve(assistant({ content: [{ type: 'text', text: reply }] }))
  await new Promise<void>(done => setImmediate(done))
  assert.equal(harness.rendered(), '')
  assert.equal(harness.footer(), undefined)
})

test('a context edit while checking prevents the outdated result from being displayed', async t => {
  let resolve!: (message: AssistantMessage) => void
  const harness = await setup(t, () => new Promise(done => { resolve = done }))
  await harness.turn()
  await harness.turn()
  harness.advance(10_000)
  await until(() => harness.requests.length === 1)
  harness.session.appendContextEdit(harness.session.getLeafId()!, { content: 'The earlier result was incorrect.' })
  resolve(assistant({ content: [{ type: 'text', text: reply }] }))
  await until(() => !harness.footer().includes('checking'))
  assert.equal(harness.rendered(), '')
})

test('tool-call output is rejected without changing the main conversation', async t => {
  const response = assistant({ content: [{ type: 'toolCall', name: 'write', id: 'unexpected', arguments: { path: '/should-not-exist' } }], stopReason: 'toolUse' })
  const harness = await setup(t, async () => response)
  await harness.turn()
  await harness.turn()
  const main = structuredClone(harness.projection())
  harness.advance(10_000)
  await until(() => harness.requests.length === 1 && !harness.footer().includes('checking'))
  assert.equal(harness.rendered(), '')
  assert.deepEqual(harness.projection(), main)
  await harness.command('status')
  assert.match(harness.notices.at(-1)!, /1 failed/)
})

test('notes with unmatched evidence are displayed and persisted', async t => {
  const output = JSON.stringify({ ...JSON.parse(reply), evidence: ['An unmatched source about the cache settings.'] })
  const harness = await setup(t, async () => assistant({ content: [{ type: 'text', text: output }] }))
  await harness.turn()
  await harness.turn()
  harness.advance(10_000)
  await until(() => harness.rendered(120).includes(JSON.parse(reply).line))
  await until(async () => (await harness.history.load())[0]?.line === JSON.parse(reply).line)
})
