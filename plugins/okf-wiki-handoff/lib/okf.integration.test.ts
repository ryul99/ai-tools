import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { after, before, test } from 'node:test'
import type { TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'

import { HANDOFF_TAG } from '../shared/core/okf-wiki-handoff/common.ts'
import { runHistoryTool } from '../shared/core/okf-wiki-handoff/history.ts'
import { rootLineage } from '../shared/core/okf-wiki-handoff/lineage.ts'
import { noteText, readNoteMetadata, searchNotesText, writeNote } from '../shared/core/okf-wiki-handoff/notes.ts'
import type { Store } from '../shared/core/okf-wiki-handoff/notes.ts'
import { locateOkf } from '../shared/core/okf-wiki-handoff/okf_cli.ts'
import { createNodeHost, runCommand } from './node-host.ts'

let root: string | undefined
let store: Store

before(async () => {
  const command = await locateOkf(runCommand)
  assert.ok(command, 'Install the pinned okf CLI release before running test:okf.')
  const host = createNodeHost(async () => command)
  root = await mkdtemp(join(tmpdir(), 'okf-handoff-integration-'))
  store = { host, root, generatedBy: 'test' }
  await host.okf(['init', root])
  for (const project of ['other', 'current']) {
    await mkdir(join(root, 'handoff', project), { recursive: true })
  }
  const frontmatter = `---\ntype: Note\ntags: [${HANDOFF_TAG}]\n`
  await Promise.all(Array.from({ length: 500 }, (_, index) => writeFile(
    join(root!, 'handoff', 'other', `${index}.md`),
    `${frontmatter}title: needle\n---\nHigher ranked result from another project.\n`,
  )))
  for (const name of ['a', 'b']) {
    await writeFile(join(root, 'handoff', 'current', `${name}.md`),
      `${frontmatter}title: Current ${name}\n---\nA needle in this project.\n`)
  }
  await writeFile(join(root, 'handoff', 'current', 'untagged.md'),
    '---\ntype: Note\ntitle: needle\n---\nNot a handoff note.\n')
})

after(async () => {
  if (root !== undefined) await rm(root, { recursive: true, force: true })
})

test('real CLI uses the same envelope for full and paginated searches', async () => {
  const full = await store.host.okf(['--root', store.root, 'search', 'needle', '--tag', HANDOFF_TAG, '--fields', 'id,matches'])
  assert.ok(full !== null && typeof full === 'object' && 'items' in full && Array.isArray(full.items))
  assert.equal(full.items.length, 502)
  const page = await store.host.okf(['--root', store.root, 'search', 'needle', '--tag', HANDOFF_TAG, '--limit', '1'])
  assert.ok(page !== null && typeof page === 'object' && 'items' in page && Array.isArray(page.items))
  assert.equal(page.items.length, 1)
  assert.equal('has_more' in page && page.has_more, true)
  assert.equal('next_offset' in page && page.next_offset, 1)
})

test('finds project notes beyond the first 500 global hits, then limits output', async () => {
  const text = await searchNotesText(store, 'handoff/current', 'needle', 1)

  assert.match(text, /current\/a.*Current a/)
  assert.match(text, /A needle in this project/)
  assert.match(text, /1 more notes/)
  assert.doesNotMatch(text, /other\/|Current b|untagged|No handoff/)
})

test('counts all remaining results for an all-project lookup', async () => {
  const text = await searchNotesText(store, 'handoff/current', 'needle', 1, true)

  assert.match(text, /other\//)
  assert.match(text, /501 more notes/)
})

test('reports no matches from the real CLI', async () => {
  const text = await searchNotesText(store, 'handoff/current', 'no-such-search-term', 20)

  assert.equal(text, 'No handoff note of this project matches "no-such-search-term".')
})

test('history lists titles across projects in one CLI call and skips missing notes', async () => {
  const transcripts = join(store.root, 'transcripts')
  const locator = { kind: 'claude', root: transcripts, key: 'empty', sessionId: 'a' } as const
  for (const key of ['current', 'other', 'empty']) {
    await mkdir(join(transcripts, key), { recursive: true })
    await writeFile(join(transcripts, key, 'a.jsonl'), '{}\n')
  }
  await writeNote(store, 'handoff/other/a', { title: 'Other a', body: 'Another project' })
  let calls = 0
  const host = {
    ...store.host,
    okf: (...args: Parameters<typeof store.host.okf>) => {
      calls++
      return store.host.okf(...args)
    },
  }
  const list = (input: Record<string, unknown>) => runHistoryTool('history_list', host, locator, input, { ...store, host })

  assert.doesNotMatch(await list({ session: 'all' }), /note:/)
  assert.equal(calls, 0)
  const text = await list({ all_projects: true })
  assert.match(text, /project: current\n  note: Current a/)
  assert.match(text, /project: other\n  note: Other a/)
  assert.doesNotMatch(text, /project: empty\n  note:/)
  assert.equal(calls, 1)
  await list({ session: 'a' })
  assert.equal(calls, 1)
})

function mcpClient(t: TestContext, dir: string, host: 'claude' | 'codex') {
  const script = fileURLToPath(new URL('../scripts/okf_handoff.ts', import.meta.url))
  const child = spawn(process.execPath, [script, 'mcp', '--host', host], {
    env: { ...process.env, CLAUDE_CONFIG_DIR: dir, CODEX_HOME: dir },
    timeout: 30_000,
  })
  const closed = once(child, 'close')
  t.after(async () => {
    child.stdin.end()
    await closed
  })
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  let id = 0

  return async (name: string, args: Record<string, unknown> = {}): Promise<string> => {
    const params = { name, arguments: { note: 'project/session', ...args } }
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params }) + '\n')
    const line = await lines.next()
    assert.ok(!line.done, 'MCP closed before responding')
    const { result } = JSON.parse(line.value)
    const text = result.content[0].text
    if (result.isError) throw new Error(text)

    return text
  }
}

async function mcpClients(t: TestContext, ...hosts: ('claude' | 'codex')[]) {
  const dir = await mkdtemp(join(tmpdir(), 'okf-mcp-'))
  const clients = hosts.map(host => mcpClient(t, dir, host))
  t.after(() => rm(dir, { recursive: true, force: true }))

  return clients
}

test('MCP remembers its own creates, edits and replacements', async t => {
  const [call] = await mcpClients(t, 'claude')

  await call('handoff_write', { title: 'Original', body: 'First state' })
  await call('handoff_write', { body: 'First draft' })
  await call('handoff_edit', { edits: [{ old_text: 'First', new_text: 'Second' }] })
  assert.match(await call('handoff_search', { query: 'Second' }), /Second draft/)
  await call('handoff_write', { body: 'Second state' })
  assert.match(await call('handoff_read'), /Original\)\n\nSecond state/)
  await call('handoff_write', { title: 'Revised', body: 'Final state' })
  assert.match(await call('handoff_search', { query: 'Final' }), /Revised[\s\S]*Final state/)
})

test('MCP requires a known revision and rejects stale replacements until a fresh read', async t => {
  const [a, b] = await mcpClients(t, 'claude', 'codex')

  await a('handoff_write', { body: 'Original' })
  await assert.rejects(b('handoff_write', { body: 'Blind replacement' }), /handoff_read/)
  assert.match(await b('handoff_read'), /Original$/)
  await a('handoff_write', { body: 'Original plus A' })
  await b('handoff_write', { note: 'project/other', body: 'Independent' })
  for (const body of ['Stale', 'Blind retry']) {
    await assert.rejects(b('handoff_write', { body }), /IDENTITY_MISMATCH.*handoff_read/)
  }
  assert.match(await b('handoff_read'), /Original plus A$/)
  await b('handoff_write', { body: 'Original plus A and B' })
  assert.match(await a('handoff_read'), /Original plus A and B$/)
})

test('snippets and exact edits cannot authorize replacing an unseen note', async t => {
  const [a, b] = await mcpClients(t, 'claude', 'claude')

  await a('handoff_write', { body: 'First line\nOther work' })
  assert.match(await b('handoff_search', { query: 'First' }), /First line/)
  await b('handoff_edit', { edits: [{ old_text: 'First', new_text: 'Updated' }] })
  await assert.rejects(b('handoff_write', { body: 'Missing other work' }), /handoff_read/)
  assert.match(await a('handoff_read'), /Updated line\nOther work$/)
})

test('an edit on a newer revision requires a fresh read before replacement', async t => {
  const [a, b] = await mcpClients(t, 'claude', 'claude')

  await a('handoff_write', { body: 'First line' })
  assert.match(await b('handoff_read'), /First line$/)
  await a('handoff_write', { body: 'First line\nAdded by A' })
  await b('handoff_edit', { edits: [{ old_text: 'First', new_text: 'Updated' }] })
  await assert.rejects(b('handoff_write', { body: 'Updated line' }), /handoff_read/)
  assert.match(await b('handoff_read'), /Updated line\nAdded by A$/)
  await b('handoff_write', { body: 'Updated line\nAdded by A and B' })
  assert.match(await a('handoff_read'), /Added by A and B$/)
})

test('MCP does not treat denied access as confirmation of deletion', {
  skip: process.platform === 'win32' || process.getuid?.() === 0,
}, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'okf-mcp-'))
  const project = join(dir, 'okf-handoff', 'handoff', 'project')
  const call = mcpClient(t, dir, 'claude')
  t.after(() => rm(dir, { recursive: true, force: true }))

  await call('handoff_write', { body: 'Original' })
  await chmod(project, 0o000)
  try {
    await assert.rejects(call('handoff_read'), /EACCES/)
  } finally {
    await chmod(project, 0o700)
  }
  await rm(join(project, 'session.md'))
  await assert.rejects(call('handoff_write', { body: 'Stale' }), /handoff_read/)
})

test('MCP requires a read after deletion before recreating a note', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'okf-mcp-'))
  const file = join(dir, 'okf-handoff', 'handoff', 'project', 'session.md')
  const call = mcpClient(t, dir, 'claude')
  t.after(() => rm(dir, { recursive: true, force: true }))

  await call('handoff_write', { body: 'Original' })
  await rm(file)
  await assert.rejects(call('handoff_edit', { edits: [{ old_text: 'Original', new_text: 'Edited' }] }), /handoff_read/)
  await assert.rejects(call('handoff_write', { body: 'Stale' }), /handoff_read/)
  assert.match(await call('handoff_read'), /missing/)
  await call('handoff_write', { body: 'Recreated' })
  assert.match(await call('handoff_read'), /Recreated$/)
})

test('a stale permission check cannot expose or replace a later revision', async () => {
  const concept = 'handoff/guard/session'
  const lineage = rootLineage('pi', 'session')
  await writeNote(store, concept, { body: 'Before', lineage })
  const checked = await readNoteMetadata(store, concept)
  assert.ok(checked)
  await writeNote(store, concept, { body: 'After', lineage, checked })
  await assert.rejects(noteText(store, concept, lineage, checked), /IDENTITY_MISMATCH.*[Rr]etry/)
  await assert.rejects(writeNote(store, concept, { body: 'Lost update', lineage, checked }), /IDENTITY_MISMATCH.*handoff_read.*merge/)
  assert.match(await noteText(store, concept, lineage), /After/)
})
