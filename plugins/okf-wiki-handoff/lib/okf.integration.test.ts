import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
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

test('MCP creates, edits, replaces and finds a note in a temporary Claude bundle', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'okf-mcp-'))
  try {
    const requests = [
      ['handoff_write', { title: 'Original', body: 'First state' }],
      ['handoff_edit', { edits: [{ old_text: 'First', new_text: 'Second' }] }],
      ['handoff_read', {}],
      ['handoff_write', { title: 'Revised', body: 'Final state' }],
      ['handoff_search', { query: 'Final' }],
    ] as const
    const input = requests.map(([name, params], id) => JSON.stringify({
      jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: { note: 'project/session', ...params } },
    })).join('\n')
    const script = fileURLToPath(new URL('../scripts/okf_handoff.ts', import.meta.url))
    const child = spawnSync(process.execPath, [script, 'mcp', '--host', 'claude'], {
      env: { ...process.env, CLAUDE_CONFIG_DIR: dir }, input, encoding: 'utf8', timeout: 30_000,
    })
    assert.equal(child.status, 0, child.stderr)
    const responses = child.stdout.trim().split('\n').map(line => JSON.parse(line).result)
    assert.equal(responses.length, requests.length)
    for (const result of responses) assert.ok(!result.isError, result.content[0].text)
    assert.match(responses[2].content[0].text, /Original\)\n\nSecond state/)
    assert.match(responses[4].content[0].text, /Revised[\s\S]*Final state/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a stale permission check cannot expose or replace a later revision', async () => {
  const concept = 'handoff/guard/session'
  const lineage = rootLineage('pi', 'session')
  await writeNote(store, concept, { body: 'Before', lineage })
  const checked = await readNoteMetadata(store, concept)
  assert.ok(checked)
  await writeNote(store, concept, { body: 'After', lineage })
  await assert.rejects(noteText(store, concept, lineage, checked), /IDENTITY_MISMATCH/)
  await assert.rejects(writeNote(store, concept, { body: 'Lost update', lineage, checked }), /IDENTITY_MISMATCH/)
  assert.match(await noteText(store, concept, lineage), /After/)
})
