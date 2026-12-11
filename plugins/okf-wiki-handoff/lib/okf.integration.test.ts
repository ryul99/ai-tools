import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'

import { HANDOFF_TAG } from '../shared/core/okf-wiki-handoff/common.ts'
import { searchNotesText } from '../shared/core/okf-wiki-handoff/notes.ts'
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

test('real CLI keeps full-search arrays and paginated envelopes distinct', async () => {
  const full = await store.host.okf(['--root', store.root, 'search', 'needle', '--tag', HANDOFF_TAG, '--with-matches'])
  assert.ok(Array.isArray(full))
  assert.equal(full.length, 502)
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
