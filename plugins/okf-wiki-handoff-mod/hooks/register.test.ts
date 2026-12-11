import { describe, expect, test } from 'claude-code/testing'

type StoredNote = { metadata: Record<string, unknown>; body: string; identity: string }

type ProcessInput = { argv: string[]; init?: { stdin?: string }; stdin?: string; options?: { stdin?: string } }

function fakeHost(on: Parameters<Parameters<typeof test>[1]>[1], version = '0.3.0') {
  const notes = new Map<string, StoredNote>()
  const store = new Map<string, unknown>()
  const toasts: string[] = []
  const home = '/home/test'
  const bundle = `${home}/.claude/okf-handoff`

  on('tool.register', ($, e) => ({ value: { tool: e.name } }))
  on('session.root', () => ({ value: '/work' }))
  on('session.id', () => ({ value: 'session-1' }))
  on('env.get', ($, e) => ({ value: e.name === 'HOME' ? home : e.name === 'PATH' ? '/usr/bin' : undefined }))
  on('env.set', () => ({ value: undefined }))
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
    return { value: false }
  })
  on('process.run', ($, raw) => {
    const e = raw as unknown as ProcessInput
    const argv = e.argv
    if (argv[0] === 'where') {
      return { value: { exitCode: 0, stdout: '/usr/bin/okf\n', stderr: '' } }
    }
    if (argv[0] !== '/usr/bin/okf') {
      return { value: { exitCode: 1, stdout: '', stderr: 'unsupported process' } }
    }
    if (argv[1] === '--version') {
      return { value: { exitCode: 0, stdout: `okf ${version}\n`, stderr: '' } }
    }
    const rawArgs = argv.slice(3)
    const args = rawArgs[0] === '--root' ? rawArgs.slice(2) : rawArgs
    const command = args[0]
    if (command === 'list') {
      return { value: { exitCode: 0, stdout: JSON.stringify([...notes.keys()].map(id => ({ id }))), stderr: '' } }
    }
    if (command === 'new') {
      const id = String(args[1])
      notes.set(id, {
        metadata: {
          type: String(args[args.indexOf('--type') + 1]),
          title: String(args[args.indexOf('--title') + 1]),
          tags: [String(args[args.indexOf('--tag') + 1])],
        },
        body: '',
        identity: `identity-${id}`,
      })
      return { value: { exitCode: 0, stdout: JSON.stringify({ changed: true, id }), stderr: '' } }
    }
    if (command === 'meta' && args[1] === 'get') {
      const note = notes.get(String(args[2]))
      const key = args[3]
      const value = key === undefined
        ? note?.metadata
        : key === 'handoff.lineage'
          ? (note?.metadata.handoff as { lineage?: unknown } | undefined)?.lineage
          : note?.metadata[String(key)]
      return value === undefined
        ? { value: { exitCode: 3, stdout: '', stderr: 'missing metadata' } }
        : { value: { exitCode: 0, stdout: JSON.stringify(value), stderr: '' } }
    }
    if (command === 'meta' && args[1] === 'set') {
      const note = notes.get(String(args[2]))
      if (note === undefined) return { value: { exitCode: 3, stdout: '', stderr: 'missing note' } }
      const key = String(args[3])
      const value = args.includes('--type') && args[args.indexOf('--type') + 1] === 'json'
        ? JSON.parse(String(args[4]))
        : args[4]
      if (key === 'handoff.lineage') {
        note.metadata.handoff = { lineage: value }
      } else {
        note.metadata[key] = value
      }
      return { value: { exitCode: 0, stdout: JSON.stringify({ changed: true }), stderr: '' } }
    }
    if (command === 'body' && args[1] === 'get') {
      const id = String(args[2])
      const note = notes.get(id)
      return note === undefined
        ? { value: { exitCode: 3, stdout: '', stderr: 'missing note' } }
        : { value: { exitCode: 0, stdout: JSON.stringify({ id, identity: note.identity, body: note.body }), stderr: '' } }
    }
    if (command === 'body' && args[1] === 'set') {
      const id = String(args[2])
      const note = notes.get(id)
      if (note === undefined) return { value: { exitCode: 3, stdout: '', stderr: 'missing note' } }
      note.body = e.init?.stdin ?? e.stdin ?? e.options?.stdin ?? ''
      note.identity = `${note.identity}-next`
      return { value: { exitCode: 0, stdout: JSON.stringify({ changed: true }), stderr: '' } }
    }

    return { value: { exitCode: 1, stdout: '', stderr: `unsupported okf: ${args.join(' ')}` } }
  })

  return { notes, toasts }
}

const READ_TOOL = 'mcp__okf-wiki-handoff-mod__handoff_read'
const WRITE_TOOL = 'mcp__okf-wiki-handoff-mod__handoff_write'
const NEW_CONTEXT_TOOL = 'mcp__okf-wiki-handoff-mod__new_context'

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
    expect(result.result).toContain('0.3.0 or newer')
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
    on('model.fork', () => ({
      value: {
        isAnswered: true,
        text: '{"title":"Child task","handoff":"# Child state\\n\\nContinue the delegated task."}',
      },
    }))

    await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })
    await $.turn.start({ turnId: 'agent-turn', agentId: 'child', text: 'task' } as never)

    const result = await $.session.compact({
      agentId: 'child',
      trigger: 'automatic',
      messages: [{ role: 'user', text: 'delegated request', toolUses: [] }],
    } as never)

    expect(result.messages?.[0]?.text).toContain('# Child state')
    expect(result.messages?.[0]?.text).toContain('context window #2')
    expect(result.messages?.some(message => message.text.includes('delegated request'))).toBe(true)
  })
})
