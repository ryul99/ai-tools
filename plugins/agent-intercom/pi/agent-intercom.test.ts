import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { TestContext } from 'node:test'

import type { BeforeAgentStartEvent, BeforeAgentStartEventResult, ExtensionAPI } from '@earendil-works/pi-coding-agent'

import agentIntercom from './agent-intercom.ts'

function setup(t: TestContext, onWake?: (content: string) => void) {
  const home = mkdtempSync(join(tmpdir(), 'intercom-'))
  const inbox = join(home, 'inbox', 'local')
  const original = process.env.INTERCOM_HOME
  process.env.INTERCOM_HOME = home
  t.after(() => {
    emit('session_shutdown')
    if (original === undefined) delete process.env.INTERCOM_HOME
    else process.env.INTERCOM_HOME = original
    rmSync(home, { recursive: true, force: true })
  })
  mkdirSync(join(home, 'sessions'))
  mkdirSync(inbox, { recursive: true })
  writeFileSync(join(home, 'sessions', 'local.json'), JSON.stringify({ id: 'local', pid: process.pid }))

  type Handler = (event: unknown, ctx: unknown) => BeforeAgentStartEventResult | void
  const hooks = new Map<string, Handler>()
  const emit = (name: string, event: unknown = {}) => hooks.get(name)?.(event, { ui: {} })
  agentIntercom({
    registerMcpServer() {},
    registerCommand() {},
    on(name: string, handler: Handler) { hooks.set(name, handler) },
    sendMessage(message: { content: string }) { onWake?.(message.content) },
  } as unknown as ExtensionAPI)
  const sections = { existing: 'keep this' }
  const event: BeforeAgentStartEvent = {
    type: 'before_agent_start', messageType: 'user', prompt: 'hello', systemPrompt: 'keep this',
    systemPromptOptions: {
      sections, cwd: home, selectedTools: [], hiddenTools: [], toolSnippets: {}, toolGuidelines: {},
      promptGuidelines: [], appendSystemPrompt: '', contextFiles: [], skills: [],
    },
  }
  return {
    emit, sections,
    prompt: () => emit('before_agent_start', event),
    add(id: string) {
      writeFileSync(join(inbox, id + '.json'), JSON.stringify({
        id, fromLabel: 'sender', fromTool: 'pi', createdAt: '2026-01-01', body: 'private body',
      }))
    },
    read(id: string) { rmSync(join(inbox, id + '.json')) },
  }
}

test('prompts announce each unread ID once without changing the system prompt', t => {
  const { prompt, add, read, sections } = setup(t)
  assert.equal(prompt(), undefined)
  add('mail-1')
  const result = prompt()
  assert.equal(result?.systemPrompt, undefined)
  assert.deepEqual(sections, { existing: 'keep this' })
  const message = result?.message
  assert.ok(message && typeof message.content === 'string')
  assert.equal(message.customType, 'agent-intercom')
  assert.equal(message.display, false)
  assert.match(message.content, /mail-1 from sender \(pi\) at 2026-01-01/)
  assert.doesNotMatch(message.content, /private body/)
  assert.equal(prompt(), undefined)

  add('mail-2')
  const second = String(prompt()?.message?.content)
  assert.match(second, /Unread messages: 1/)
  assert.match(second, /mail-2/)
  assert.doesNotMatch(second, /mail-1/)
  read('mail-1')
  assert.equal(prompt(), undefined)
  read('mail-2')
  assert.equal(prompt(), undefined)
  add('mail-2')
  assert.equal(prompt()?.message?.content, second)
})

test('a new session, branch or compacted context receives outstanding mail once', t => {
  const { add, emit, prompt } = setup(t)
  add('mail-1')
  const initial = prompt()
  assert.ok(initial?.message)
  for (const event of ['session_tree', 'session_compact', 'session_start']) {
    emit(event)
    assert.deepEqual(prompt(), initial)
    assert.equal(prompt(), undefined)
  }
})

function watchInbox(t: TestContext) {
  let deliver: (content: string) => void
  const wake = new Promise<string>(resolve => { deliver = resolve })
  const { add, emit, prompt } = setup(t, content => deliver(content))
  add('existing')
  t.mock.timers.enable({ apis: ['setTimeout'] })
  emit('session_start')
  t.mock.timers.runAll()
  t.mock.timers.reset()
  const timeout = setTimeout(() => deliver('timed out waiting for the watcher'), 5_000)
  t.after(() => clearTimeout(timeout))
  return { add, emit, prompt, wake }
}

test('a wake before the first prompt leaves only pre-existing mail for that prompt', async t => {
  const { add, prompt, wake } = watchInbox(t)
  add('arrival')
  const content = await wake
  assert.match(content, /arrival/)
  assert.doesNotMatch(content, /existing/)
  const first = String(prompt()?.message?.content)
  assert.match(first, /existing/)
  assert.doesNotMatch(first, /arrival/)
  assert.equal(prompt(), undefined)
})

test('a prompt and a watcher wake do not repeat each other’s notifications', async t => {
  const { add, emit, prompt, wake } = watchInbox(t)
  assert.match(String(prompt()?.message?.content), /existing/)
  add('prompt-first')
  assert.match(String(prompt()?.message?.content), /prompt-first/)
  add('watcher-first')
  const content = await wake
  assert.match(content, /watcher-first/)
  assert.doesNotMatch(content, /existing|prompt-first/)
  assert.equal(emit('before_agent_start', {
    messageType: 'custom', message: { customType: 'agent-intercom', content },
  }), undefined)
  assert.equal(prompt(), undefined)
})
