import type { ModelCompleteInput, On, SessionMessage } from 'claude-code'
import type { Engine } from 'claude-code/testing'
import { describe, expect, test } from 'claude-code/testing'

import { RESET_INSTRUCTIONS, TOOL } from './handoff'

type ApiMessage = NonNullable<ModelCompleteInput['promptMessages']>[number]
type StoredNote = { metadata: Record<string, unknown>; body: string; identity: string }

type ProcessInput = { argv: string[]; init?: { stdin?: string }; stdin?: string; options?: { stdin?: string } }

function fakeHost(on: On, version = '0.4.0') {
  const notes = new Map<string, StoredNote>()
  const store = new Map<string, unknown>()
  const toasts: string[] = []
  const calls: string[][] = []
  const history = {
    after: [] as SessionMessage[],
    api: [{ role: 'user', content: [{ type: 'text', text: 'request' }] }] as ApiMessage[],
    paused: false,
  }
  on('session.messages', ($, e) => {
    if (e.as === 'api') return { value: history.api }
    const uuid = e.agentId ?? 'main'
    if (e.after) return { value: e.after === uuid ? history.after : { deny: 'wrong owner' } }
    return { value: [{ role: 'user', uuid, text: 'request', toolUses: [] }] }
  })
  on('turn.step', async function* ($, e) {
    return {
      turnId: e.turnId, index: e.index, answer: '', toolUses: [], usage: null,
      stopReason: history.paused ? 'pause_turn' : 'end_turn',
    }
  })
  const home = '/home/test'
  const bundle = `${home}/.claude/okf-handoff`

  const schemas = new Map<string, Record<string, unknown>>()
  on('tool.register', ($, e) => {
    schemas.set(e.name, e.inputSchema)
    return { value: { tool: e.name } }
  })
  on('session.root', () => ({ value: '/work' }))
  on('session.id', () => ({ value: 'session-1' }))
  on('session.usage', () => ({ value: { context: { tokens: 100, window: 100_000 } } } as never))
  on('env.get', ($, e) => ({ value: e.name === 'HOME' ? home : e.name === 'PATH' ? '/usr/bin' : undefined }))
  on('env.set', () => ({ value: {} }))
  on('store.get', ($, e) => ({ value: store.get(e.key) }))
  on('store.set', ($, e) => {
    store.set(e.key, e.value)
    return { value: undefined }
  })
  on('ui.status', () => ({ value: undefined }))
  on('ui.toast', ($, e) => {
    toasts.push(e.text)
    return { value: undefined }
  })
  on('fs.list', () => ({ value: [] }))
  on('fs.exists', ($, e) => {
    if (e.path === `${bundle}/index.md`) return { value: true }
    if (e.path.startsWith(`${bundle}/`) && e.path.endsWith('.md')) {
      return { value: notes.has(e.path.slice(bundle.length + 1, -3)) }
    }
    return { value: [...notes.keys()].some(id => `${bundle}/${id}`.startsWith(`${e.path}/`)) }
  })
  const output = { isStdoutTruncated: false, isStderrTruncated: false }
  on('process.run', ($, raw) => {
    const e = raw as unknown as ProcessInput
    const argv = e.argv
    if (argv[0] === 'where') {
      return { value: { ...output, exitCode: 0, stdout: '/usr/bin/okf\n', stderr: '' } }
    }
    if (argv[0] !== '/usr/bin/okf') {
      return { value: { ...output, exitCode: 1, stdout: '', stderr: 'unsupported process' } }
    }
    if (argv[1] === '--version') {
      return { value: { ...output, exitCode: 0, stdout: `okf ${version}\n`, stderr: '' } }
    }
    const rawArgs = argv.slice(3)
    const args = rawArgs[0] === '--root' ? rawArgs.slice(2) : rawArgs
    const stdin = e.init?.stdin ?? e.stdin ?? e.options?.stdin ?? ''
    const input = args.includes('--input') ? JSON.parse(stdin) : {}
    const success = (value: unknown) => ({ value: { ...output, exitCode: 0, stdout: JSON.stringify(value), stderr: '' } })
    const error = { value: { ...output, exitCode: 3, stdout: '', stderr: 'missing note or stale identity' } }
    const page = (items: unknown[]) => success({ items, has_more: false, next_offset: null })
    const command = args[0]
    const id = String(args[1])
    if (command === 'get' && input.items) {
      const targets = input.items as { id: string; identity: string }[]
      calls.push([...args, ...targets.map(item => item.id)])
      if (targets.some(item => notes.get(item.id)?.identity !== item.identity)) return error

      return page(targets.map(item => ({ ...item, body: notes.get(item.id)!.body })))
    }
    calls.push(args)
    if (command === 'list') {
      return page([...notes].filter(([key, note]) =>
        key.startsWith(`${id}/`) && (note.metadata.tags as string[] | undefined)?.includes('autosave-handoff'),
      ).map(([key, note]) => ({ id: key, meta: note.metadata, identity: note.identity })))
    }
    if (command === 'create') {
      notes.set(id, {
        metadata: {
          type: args[args.indexOf('--type') + 1],
          title: args[args.indexOf('--title') + 1],
          tags: [args[args.indexOf('--tag') + 1]],
          handoff: { lineage: input.set['handoff.lineage'] },
        },
        body: input.body,
        identity: `identity-${id}`,
      })

      return success({ id, identity: notes.get(id)!.identity, changed: true })
    }
    const note = notes.get(id)
    if (!note) return error
    if (command === 'get') return page([{ id, meta: note.metadata, identity: note.identity }])
    if (command === 'update') {
      const identity = input.if_match ?? args[args.indexOf('--if-match') + 1]
      if (identity !== note.identity) {
        return { value: { ...output, exitCode: 3, stdout: '', stderr: JSON.stringify({ error: { code: 'IDENTITY_MISMATCH', id } }) } }
      }
      if (input.set?.title) note.metadata.title = input.set.title
      note.body = input.body ?? stdin
      note.identity += '-next'

      return success({ id, identity: note.identity, changed: true })
    }
    return { value: { ...output, exitCode: 1, stdout: '', stderr: `unsupported okf: ${args.join(' ')}` } }
  })

  return { notes, toasts, calls, history, schemas }
}

async function step($: Engine, agentId?: string) {
  const stream = $.turn.step({ turnId: 'turn', index: 0, messageCount: 1, model: 'model', agentId })
  await stream.next()
}

const usage = { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }

function answered(body: string) {
  return { value: {
    isAnswered: true as const, text: '', usage,
    content: [{ type: 'tool_use', id: 'note', name: WRITE_TOOL, input: { body } }],
  } }
}

const READ_TOOL = 'mcp__okf-wiki-handoff-mod__handoff_read'
const WRITE_TOOL = 'mcp__okf-wiki-handoff-mod__handoff_write'
const EDIT_TOOL = 'mcp__okf-wiki-handoff-mod__handoff_edit'
const SEARCH_TOOL = 'mcp__okf-wiki-handoff-mod__handoff_search'
const NEW_CONTEXT_TOOL = 'mcp__okf-wiki-handoff-mod__new_context'

test('all handoff tools disallow undeclared top-level arguments', async ($, on) => {
  const { schemas } = fakeHost(on)
  on('session.start', ($, e) => ({ cwd: e.cwd }))

  await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })

  for (const name of Object.values(TOOL)) {
    expect(schemas.get(name)?.additionalProperties).toBe(false)
  }
})

describe('lineage lifecycle', () => {
  test('an incompatible CLI cannot create or write notes', async ($, on) => {
    const { notes, toasts } = fakeHost(on, '0.2.0')
    on('session.start', ($, e) => ({ cwd: e.cwd }))
    on('turn.start', ($, e) => ({ turnId: e.turnId }))

    await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })
    await $.turn.start({ turnId: 'turn', text: 'task' } as never)
    const result = await $.tool.call({ tool: WRITE_TOOL, body: 'must not be saved' } as never)

    expect(notes.size).toBe(0)
    expect(toasts.some(text => text.includes('found 0.2.0'))).toBe(true)
    expect(result.result).toContain('0.4.0 or newer')
  })

  test('a prompt composed while the session is starting still carries the note guidance', async ($, on) => {
    const { notes, toasts } = fakeHost(on)
    on('session.start', ($, e) => ({ cwd: e.cwd }))
    on('prompt.compose', () => ({ sections: [] }))

    const [, composed] = await Promise.all([
      $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' }),
      $.prompt.compose({
        model: 'model',
        promptModel: 'model',
        surfaces: ['terminal'],
        tools: [],
        outputStyle: null,
        traits: [],
      }),
    ])

    expect(toasts).toEqual([])
    expect(notes.size).toBe(1)
    const note = [...notes.keys()][0]?.slice('handoff/'.length) ?? 'missing note'
    expect(composed.sections.some(section => section.text.includes(note))).toBe(true)
  })

  test('session start and first subagent turn eagerly create authoritative lineage metadata', async ($, on) => {
    const { notes, toasts } = fakeHost(on)
    on('session.start', ($, e) => ({ cwd: e.cwd }))
    on('turn.start', ($, e) => ({ turnId: e.turnId }))

    await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })
    await $.turn.start({ turnId: 'agent-turn', agentId: 'child', text: 'task' } as never)

    const lineages = [...notes.values()].map(note =>
      (note.metadata.handoff as { lineage: Record<string, unknown> }).lineage,
    )
    expect(lineages.length).toBe(2)
    expect(toasts).toEqual([])
    expect(lineages.find(lineage => lineage.parent_session_id === undefined)?.host).toBe('claude')
    expect(lineages.find(lineage => lineage.parent_session_id !== undefined)?.transcript).toEqual({
      kind: 'claude',
      session_id: expect.any(String),
      agent_id: 'child',
    })
  })

  test('a child cannot read its parent while the parent can read the child note', async ($, on) => {
    const { notes } = fakeHost(on)
    on('session.start', ($, e) => ({ cwd: e.cwd }))
    on('turn.start', ($, e) => ({ turnId: e.turnId }))

    await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })
    await $.turn.start({ turnId: 'agent-turn', agentId: 'child', text: 'task' } as never)

    await $.tool.call({ tool: WRITE_TOOL, agentId: 'child', body: 'child state' } as never)
    const concepts = [...notes.keys()]
    const main = concepts.find(concept => !concept.includes('/agent-'))
    const child = concepts.find(concept => concept.includes('/agent-'))
    expect(main).not.toBe(undefined)
    expect(child).not.toBe(undefined)

    const childReadsMain = await $.tool.call({
      tool: READ_TOOL,
      agentId: 'child',
      handoff: main?.slice('handoff/'.length),
    } as never)
    expect(childReadsMain.result).toContain('not readable')

    const parentReadsChild = await $.tool.call({
      tool: READ_TOOL,
      handoff: child?.slice('handoff/'.length),
    } as never)
    expect(parentReadsChild.result).toContain('child state')
  })

  test('read, write and edit do not scan unrelated notes', async ($, on) => {
    const { notes, calls } = fakeHost(on)
    on('session.start', ($, e) => ({ cwd: e.cwd }))
    await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })
    const own = [...notes.keys()][0]!
    for (let index = 0; index < 500; index += 1) {
      notes.set(`handoff/elsewhere/${index}`, { metadata: {}, body: 'unrelated', identity: String(index) })
    }
    calls.length = 0

    await $.tool.call({ tool: WRITE_TOOL, body: 'First state' } as never)
    await $.tool.call({ tool: EDIT_TOOL, edits: [{ old_text: 'First', new_text: 'Updated' }] } as never)
    const result = await $.tool.call({ tool: READ_TOOL } as never)

    expect(result.result).toContain('Updated state')
    expect(notes.get(own)?.body.trim()).toBe('Updated state')
    expect(calls.some(args => args[0] === 'list')).toBe(false)
    expect(calls.every(args => args.includes(own))).toBe(true)
  })

  test('project search excludes other projects before reading metadata or bodies', async ($, on) => {
    const { notes, calls } = fakeHost(on)
    on('session.start', ($, e) => ({ cwd: e.cwd }))
    await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })
    const own = [...notes.keys()][0]!
    const metadata = notes.get(own)!.metadata
    notes.get(own)!.body = 'needle here'
    notes.set('handoff/elsewhere/other', { metadata, body: 'needle elsewhere', identity: 'other' })
    calls.length = 0

    const result = await $.tool.call({ tool: SEARCH_TOOL, query: 'needle' } as never)

    expect(result.result).toContain('needle here')
    expect(result.result).not.toContain('needle elsewhere')
    expect(calls.some(args => args.includes('handoff/elsewhere/other'))).toBe(false)
    expect(calls.some(args => args[0] === 'list' && args[1] === 'handoff/-work')).toBe(true)
  })

  test('unreadable target metadata never allows a body read', async ($, on) => {
    const { notes, calls } = fakeHost(on)
    on('session.start', ($, e) => ({ cwd: e.cwd }))
    await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })
    notes.set('handoff/-work/broken', {
      metadata: { tags: ['autosave-handoff'], handoff: { lineage: {} } }, body: 'private', identity: 'broken',
    })
    calls.length = 0

    const result = await $.tool.call({ tool: READ_TOOL, handoff: '-work/broken' } as never)

    expect(result.result).toContain('not readable')
    expect(calls.some(args => args[1] === '--input' && args.includes('handoff/-work/broken'))).toBe(false)
  })

  test('a stale read cannot replace newer work, even after an exact edit', async ($, on) => {
    const { notes } = fakeHost(on)
    on('session.start', ($, e) => ({ cwd: e.cwd }))
    await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })
    const own = [...notes.values()][0]!
    await $.tool.call({ tool: WRITE_TOOL, body: 'Original' } as never)
    await $.tool.call({ tool: READ_TOOL } as never)
    own.body = 'Original plus other work'
    own.identity += '-external'

    for (const body of ['Stale', 'Blind retry']) {
      const write = await $.tool.call({ tool: WRITE_TOOL, body } as never)
      expect(write.result).toContain('IDENTITY_MISMATCH')
      expect(own.body).toBe('Original plus other work')
    }
    await $.tool.call({ tool: EDIT_TOOL, edits: [{ old_text: 'Original', new_text: 'Edited' }] } as never)
    const unseen = await $.tool.call({ tool: WRITE_TOOL, body: 'Edited' } as never)
    expect(unseen.result).toContain('handoff_read')
    expect(own.body.trim()).toBe('Edited plus other work')
    await $.tool.call({ tool: READ_TOOL } as never)
    await $.tool.call({ tool: WRITE_TOOL, body: 'Merged' } as never)
    await $.tool.call({ tool: EDIT_TOOL, edits: [{ old_text: 'Merged', new_text: 'Updated' }] } as never)
    await $.tool.call({ tool: WRITE_TOOL, body: 'Final' } as never)
    expect(own.body.trim()).toBe('Final')
  })

  test('a parent read cannot authorize a stale child replacement', async ($, on) => {
    const { notes } = fakeHost(on)
    on('session.start', ($, e) => ({ cwd: e.cwd }))
    on('turn.start', ($, e) => ({ turnId: e.turnId }))
    await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })
    await $.turn.start({ turnId: 'agent-turn', agentId: 'child', text: 'task' } as never)
    const child = [...notes.keys()].find(id => id.includes('/agent-'))!
    const note = notes.get(child)!
    await $.tool.call({ tool: WRITE_TOOL, agentId: 'child', body: 'Child' } as never)
    note.body = 'Other work'
    note.identity += '-external'
    const read = await $.tool.call({ tool: READ_TOOL, handoff: child.slice('handoff/'.length) } as never)
    expect(read.result).toContain('Other work')
    const stale = await $.tool.call({ tool: WRITE_TOOL, agentId: 'child', body: 'Stale' } as never)
    expect(stale.result).toContain('handoff_read')
    expect(note.body).toBe('Other work')
    await $.tool.call({ tool: WRITE_TOOL, body: 'Parent' } as never)
    expect([...notes.values()][0]!.body.trim()).toBe('Parent')
  })

  for (const trigger of ['auto', 'manual', 'new_context']) {
    test(`${trigger} ${trigger === 'new_context' ? 'reuses' : 'refreshes'} a recently written note`, async ($, on) => {
      const { notes } = fakeHost(on)
      on('session.start', ($, e) => ({ cwd: e.cwd }))
      on('session.compact', ($, e) => ({ messages: e.messages }))
      on('model.complete', () => answered('Updated note'))
      await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })
      await step($)
      await $.tool.call({ tool: WRITE_TOOL, body: 'Recent note' } as never)
      const reset = trigger === 'new_context'
      if (reset) await $.tool.call({ tool: NEW_CONTEXT_TOOL } as never)

      const result = await $.session.compact({
        trigger: reset ? 'manual' : trigger,
        instructions: reset ? RESET_INSTRUCTIONS : undefined,
        messages: [{ role: 'user', text: 'request', toolUses: [] }],
      } as never)

      const expected = reset ? 'Recent note' : 'Updated note'
      expect(result.messages?.length).toBe(1)
      expect(result.messages?.[0]?.text).toContain(expected)
      expect(result.messages?.[0]?.text).not.toContain('request')
      expect([...notes.values()][0]!.body.trim()).toBe(expected)
    })
  }

  test('auto compaction preserves both parallel results and puts instructions in a separate user message', async ($, on) => {
    const { history } = fakeHost(on)
    on('session.start', ($, e) => ({ cwd: e.cwd }))
    const log = 'Test passed\n'.repeat(1_000) + 'End of log'
    const calls = ['a', 'b'].map(id => ({ type: 'tool_use', id, name: 'Read', input: {} }))
    const results = [log, 'Last test failed'].map((content, i) => ({
      type: 'tool_result', tool_use_id: calls[i]!.id, content, is_error: i === 1,
    }))
    history.after = [
      ...calls.map(call => ({
        role: 'assistant' as const, text: '', toolUses: [{ tool_use_id: call.id, tool: call.name, input: call.input }],
      })),
      ...results.map(r => ({
        role: 'user' as const, text: '', toolUses: [], toolResults: [{ tool_use_id: r.tool_use_id, text: r.content, isError: r.is_error }],
      })),
    ]
    const exchange: ApiMessage[] = [{ role: 'assistant', content: calls }, { role: 'user', content: results }]
    history.api.push(...exchange)
    let prompt: ModelCompleteInput['promptMessages'] = []
    on('model.complete', ($, e) => {
      prompt = e.promptMessages ?? []
      return answered('Fix the failing test.')
    })
    await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })
    await step($)
    const result = await $.session.compact({ trigger: 'auto', messages: history.after } as never)

    expect(prompt.slice(1, -1)).toEqual(exchange)
    expect(prompt[0]).toEqual(expect.objectContaining({ role: 'user' }))
    expect(prompt.at(-1)).toEqual(expect.objectContaining({ role: 'user' }))
    expect(prompt.at(-1)?.content[0]?.text).toContain(WRITE_TOOL)
    expect(prompt.at(-1)?.content[0]?.text).not.toContain('Last test failed')
    expect(result.messages?.length).toBe(1)
    expect(result.messages?.[0]?.text).toContain('Fix the failing test.')
    expect(result.messages?.[0]?.text).not.toContain('Last test failed')
  })

  test('manual compaction preserves the last answer and forwards the requested focus', async ($, on) => {
    const { history } = fakeHost(on)
    on('session.start', ($, e) => ({ cwd: e.cwd }))
    const answer = { role: 'assistant' as const, content: [{ type: 'text', text: 'Build succeeded' }] }
    history.api.push(answer)
    history.after.push({ role: 'assistant', text: 'Build succeeded', toolUses: [] })
    let prompt: ModelCompleteInput['promptMessages'] = []
    on('model.complete', ($, e) => {
      prompt = e.promptMessages ?? []
      return answered('Ready to deploy')
    })
    await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })
    await step($)
    const result = await $.session.compact({
      trigger: 'manual', instructions: 'deployment status', messages: history.after,
    })

    expect(result.messages?.[0]?.text).toContain('Ready to deploy')
    expect(prompt.slice(1, -1)).toEqual([answer])
    expect(prompt.at(-1)?.content[0]?.text).toContain('deployment status')
  })

  test('an unresolved server call leaves automatic compaction to the host even with a saved note', async ($, on) => {
    const { history } = fakeHost(on)
    on('session.start', ($, e) => ({ cwd: e.cwd }))
    on('session.compact', () => ({ messages: [{ role: 'user', text: 'Host summary', toolUses: [] }] }))
    on('model.complete', () => answered('Unexpected update'))
    history.api.push({ role: 'assistant', content: [{ type: 'server_tool_use', id: 'server' }] })
    await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })
    await $.tool.call({ tool: WRITE_TOOL, body: 'Saved note' } as never)
    await step($)
    const result = await $.session.compact({ trigger: 'auto', messages: [] })

    expect(result.messages?.[0]?.text).toBe('Host summary')
    expect((await $.tool.call({ tool: READ_TOOL } as never)).result).toContain('Saved note')
  })

  test('new_context waits through a paused step and uses the next complete request', async ($, on) => {
    const { history } = fakeHost(on)
    on('session.start', ($, e) => ({ cwd: e.cwd }))
    on('model.complete', () => answered('Finished work'))
    await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })
    const reset = () => $.session.compact({ trigger: 'manual', instructions: RESET_INSTRUCTIONS, messages: [] })
    await $.tool.call({ tool: NEW_CONTEXT_TOOL } as never)
    history.paused = true
    await step($)
    expect((await reset()).skip).toContain('wait')
    history.paused = false
    await step($)
    expect((await reset()).messages?.[0]?.text).toContain('Finished work')
  })

  test('failed refresh keeps recent messages with the saved note or uses normal compaction without one', async ($, on) => {
    fakeHost(on)
    on('session.start', ($, e) => ({ cwd: e.cwd }))
    on('session.compact', ($, e) => ({ messages: e.messages }))
    on('model.complete', () => ({ value: { isAnswered: true, text: 'unexpected text', usage } }))
    await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })
    await step($)
    const compact = () => $.session.compact({
      trigger: 'auto',
      messages: [{ role: 'user', text: 'Latest request', toolUses: [] }],
    } as never)

    expect((await compact()).messages?.[0]?.text).toBe('Latest request')
    await step($)
    await $.tool.call({ tool: WRITE_TOOL, body: 'Saved note' } as never)
    const result = await compact()
    expect(result.messages?.[0]?.text).toContain('Saved note')
    expect(result.messages?.[1]?.text).toBe('Latest request')
  })

  test('compaction uses the latest owned note after a conflicting save', async ($, on) => {
    const { notes } = fakeHost(on)
    on('session.start', ($, e) => ({ cwd: e.cwd }))
    on('session.compact', ($, e) => ({ messages: e.messages }))
    on('model.complete', () => {
      const own = [...notes.values()][0]!
      own.body = 'Newer work'
      own.identity += '-external'
      return answered('Stale plan')
    })
    await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })
    await step($)
    const result = await $.session.compact({
      trigger: 'auto',
      messages: [{ role: 'user', text: 'request', toolUses: [] }],
    } as never)

    expect(result.messages?.[0]?.text).toContain('Newer work')
    expect(result.messages?.[1]?.text).toBe('request')
    expect([...notes.values()][0]!.body).toBe('Newer work')
  })

  test('compaction falls back when note ownership changes', async ($, on) => {
    const { notes } = fakeHost(on)
    on('session.start', ($, e) => ({ cwd: e.cwd }))
    on('session.compact', ($, e) => ({ messages: e.messages }))
    on('model.complete', () => {
      const own = [...notes.values()][0]!
      const lineage = (own.metadata.handoff as { lineage: Record<string, unknown> }).lineage
      lineage.session_id = 'new-owner'
      lineage.root_session_id = 'new-owner'
      own.body = 'Private'
      own.identity += '-external'
      return answered('Stale plan')
    })
    await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })
    await step($)
    const result = await $.session.compact({
      trigger: 'auto',
      messages: [{ role: 'user', text: 'request', toolUses: [] }],
    } as never)

    expect(result.messages?.[0]?.text).toBe('request')
    expect([...notes.values()][0]!.body).toBe('Private')
  })

  test('write and edit reject a note whose owner changed', async ($, on) => {
    const { notes } = fakeHost(on)
    on('session.start', ($, e) => ({ cwd: e.cwd }))
    await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })
    await $.tool.call({ tool: WRITE_TOOL, body: 'Original state' } as never)
    const own = [...notes.values()][0]!
    const lineage = (own.metadata.handoff as { lineage: Record<string, unknown> }).lineage
    lineage.session_id = 'different-owner'
    lineage.root_session_id = 'different-owner'

    const write = await $.tool.call({ tool: WRITE_TOOL, body: 'Wrong state' } as never)
    const edit = await $.tool.call({ tool: EDIT_TOOL, edits: [{ old_text: 'Original', new_text: 'Wrong' }] } as never)

    expect(write.result).toContain('different handoff lineage')
    expect(edit.result).toContain('does not own')
    expect(own.body.trim()).toBe('Original state')
  })

  test('a new turn initializes a missing note without a read', async ($, on) => {
    const { notes } = fakeHost(on)
    on('session.start', ($, e) => ({ cwd: e.cwd }))
    on('turn.start', ($, e) => ({ turnId: e.turnId }))
    await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })
    await $.tool.call({ tool: WRITE_TOOL, body: 'Original' } as never)
    const own = [...notes.keys()][0]!
    notes.delete(own)

    await $.turn.start({ turnId: 'next', text: 'task' } as never)
    expect(notes.has(own)).toBe(true)
    await $.tool.call({ tool: WRITE_TOOL, body: 'Recreated' } as never)
    expect(notes.get(own)?.body.trim()).toBe('Recreated')
  })

  test('subagent new_context fails closed because the host compact API is not agent-scoped', async ($, on) => {
    fakeHost(on)
    on('session.start', ($, e) => ({ cwd: e.cwd }))
    on('turn.start', ($, e) => ({ turnId: e.turnId }))

    await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })
    await $.turn.start({ turnId: 'agent-turn', agentId: 'child', text: 'task' } as never)
    const result = await $.tool.call({ tool: NEW_CONTEXT_TOOL, agentId: 'child' } as never)

    expect(result.deny).toContain('cannot target session.compact at a subagent conversation')
  })

  test('automatic subagent compaction replaces the summary with the child note', async ($, on) => {
    fakeHost(on)
    on('session.start', ($, e) => ({ cwd: e.cwd }))
    on('turn.start', ($, e) => ({ turnId: e.turnId }))
    let owner: string | undefined
    let prompt: ModelCompleteInput['promptMessages']
    on('model.complete', ($, e) => {
      owner = e.from?.agentId
      prompt = e.promptMessages
      return answered('# Child state\n\nContinue the delegated task.')
    })

    await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })
    await $.turn.start({ turnId: 'agent-turn', agentId: 'child', text: 'task' } as never)
    await $.tool.call({ tool: WRITE_TOOL, body: 'Private parent task' } as never)
    await step($, 'child')
    await step($)

    const result = await $.session.compact({
      agentId: 'child',
      trigger: 'auto',
      messages: [{ role: 'user', text: 'delegated request', toolUses: [] }],
    } as never)

    expect(owner).toBe('child')
    expect(prompt?.at(-1)?.content[0]?.text).toContain('delegated task')
    expect(JSON.stringify(prompt)).not.toContain('Private parent task')
    expect((await $.tool.call({ tool: READ_TOOL } as never)).result).toContain('Private parent task')
    expect((await $.tool.call({ tool: READ_TOOL, agentId: 'child' } as never)).result).toContain('# Child state')
    expect(result.messages?.[0]?.text).toContain('# Child state')
    expect(result.messages?.[0]?.text).toContain('context window #2')
    expect(result.messages?.length).toBe(1)
    expect(result.messages?.[0]?.text).not.toContain('delegated request')
  })
})
