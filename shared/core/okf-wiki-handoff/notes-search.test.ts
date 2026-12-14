import assert from 'node:assert/strict'
import { test } from 'node:test'

import { searchNotesText } from './notes.ts'
import type { Store } from './notes.ts'

function storeWithSearch(results: unknown): Store {
  return {
    root: '/bundle', generatedBy: 'test',
    host: {
      async okf() {
        return Array.isArray(results) ? { items: results, has_more: false, next_offset: null } : results
      },
      async exists() { return true },
      async mtimeMs() { return undefined },
      async list() { return [] },
      async readText() { return undefined },
      async readLines() { return [] },
      async lineCount() { return 0 },
      async grep() { return [] },
    },
  }
}

const item = {
  id: 'handoff/project/session', meta: { title: 'Search task' }, match_count: 2,
  matches: [
    { field: 'title', excerpt: 'Search task', line: null },
    { field: 'body', excerpt: 'needle in the note', line: 12 },
  ],
}

test('renders unpaginated search results and preserves project scope', async () => {
  const store = storeWithSearch([item, { ...item, id: 'handoff/other/session', meta: { title: 'Other project' } }])
  const text = await searchNotesText(store, 'handoff/project', 'needle', 20)

  assert.match(text, /project\/session.*Search task/)
  assert.match(text, /L12: needle in the note/)
  assert.doesNotMatch(text, /Other project|No handoff/)
  const all = await searchNotesText(store, 'handoff/project', 'needle', 20, true)
  assert.match(all, /Other project/)
})

test('reports an empty result as no matches', async () => {
  assert.equal(await searchNotesText(storeWithSearch([]), 'handoff/project', 'needle', 20),
    'No handoff note of this project matches "needle".')
})

test('applies the display limit after project filtering and counts remaining scoped notes', async () => {
  const store = storeWithSearch([
    { ...item, id: 'handoff/other/session', meta: { title: 'Other project' } },
    item,
    { ...item, id: 'handoff/project/second', meta: { title: 'Second note' } },
  ])
  const text = await searchNotesText(store, 'handoff/project', 'needle', 1)

  assert.match(text, /Search task/)
  assert.doesNotMatch(text, /Other project|Second note/)
  assert.match(text, /1 more notes/)
})

for (const [name, results] of [
  ['incomplete page', { items: [item], has_more: true, next_offset: 1 }],
  ['missing result', undefined],
  ['invalid item', [{ id: item.id }]],
  ['invalid ID', [{ ...item, id: 1 }]],
] as const) {
  test(`rejects ${name} rather than hiding it as no matches`, async () => {
    await assert.rejects(searchNotesText(storeWithSearch(results), 'handoff/project', 'needle', 20), /invalid result/)
  })
}
