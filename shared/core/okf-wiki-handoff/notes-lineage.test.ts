import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'

import { HANDOFF_TAG } from './common.ts'
import { childLineage, rootLineage } from './lineage.ts'
import { historyNoteIndex } from './history.ts'
import {
  ensureLineage,
  lineageIndex,
  noteText,
  readNoteMetadata,
  searchNotesText,
} from './notes.ts'
import type { Host, Store } from './notes.ts'
import { OKF_CONCURRENCY } from './okf_cli.ts'

type NoteRecord = { metadata: Record<string, unknown>; body: string }

function fakeStore(notes: Record<string, NoteRecord>, calls: string[][] = []): Store {
  for (const note of Object.values(notes)) {
    note.metadata = { tags: [HANDOFF_TAG], ...note.metadata }
  }
  const host: Host = {
    async okf(args) {
      calls.push([...args])
      const command = args[2]
      if (command === 'list') {
        return Object.entries(notes)
          .filter(([id, note]) => id.startsWith(`${args[3]}/`) && (note.metadata.tags as string[]).includes(HANDOFF_TAG))
          .map(([id]) => ({ id }))
      }
      if (command === 'meta' && args[3] === 'get') {
        const note = notes[String(args[4])]
        if (note === undefined) throw new Error('missing concept')
        const key = args[5]
        if (key === undefined) return note.metadata
        const value = note.metadata[String(key)]
        if (value === undefined) throw new Error('missing metadata')
        return value
      }
      if (command === 'meta' && args[3] === 'set') {
        const note = notes[String(args[4])]
        if (note === undefined) throw new Error('missing concept')
        const key = String(args[5])
        if (key === 'handoff.lineage') {
          note.metadata.handoff = { lineage: JSON.parse(String(args[6])) }
        } else {
          note.metadata[key] = JSON.parse(String(args[6]))
        }
        return { changed: true }
      }
      if (command === 'body' && args[3] === 'get') {
        const note = notes[String(args[4])]
        if (note === undefined) throw new Error('missing concept')
        return { identity: `identity-${String(args[4])}`, body: note.body }
      }
      if (command === 'search') {
        throw new Error('ACL searches must not run a bundle-wide search')
      }
      throw new Error(`unexpected okf call: ${args.join(' ')}`)
    },
    async exists() { return true },
    async mtimeMs() { return undefined },
    async list() { return [] },
    async readText() { return undefined },
    async readLines() { return [] },
    async lineCount() { return 0 },
    async grep() { return [] },
  }

  return { host, root: '/bundle', generatedBy: 'test' }
}

test('lineageIndex keeps same-graph isolation while exposing other graphs', async () => {
  const root = rootLineage('pi', 'root')
  const child = childLineage(root, 'child', { kind: 'pi', session_id: 'child' })
  const sibling = childLineage(root, 'sibling', { kind: 'pi', session_id: 'sibling' })
  const otherRoot = rootLineage('pi', 'other-root')
  const otherChild = childLineage(otherRoot, 'other-child', { kind: 'pi', session_id: 'other-child' })
  const store = fakeStore({
    'handoff/project/root': { metadata: { handoff: { lineage: root } }, body: '' },
    'handoff/project/child': { metadata: { handoff: { lineage: child } }, body: '' },
    'handoff/project/sibling': { metadata: { handoff: { lineage: sibling } }, body: '' },
    'handoff/project/other-root': { metadata: { handoff: { lineage: otherRoot } }, body: '' },
    'handoff/project/other-child': { metadata: { handoff: { lineage: otherChild } }, body: '' },
  })

  const index = await lineageIndex(store)

  assert.deepEqual([...index.readableConcepts(root)].sort(), [
    'handoff/project/child',
    'handoff/project/other-child',
    'handoff/project/other-root',
    'handoff/project/root',
    'handoff/project/sibling',
  ])
  assert.deepEqual([...index.readableConcepts(child)].sort(), [
    'handoff/project/child',
    'handoff/project/other-child',
    'handoff/project/other-root',
  ])
  assert.equal(index.canReadTranscript(child, 'child'), true)
  assert.equal(index.canReadTranscript(child, 'root'), false)
  assert.equal(index.canReadTranscript(child, 'sibling'), false)
  assert.equal(index.canReadTranscript(child, 'other-root'), true)
  assert.equal(index.canReadTranscript(child, 'other-child'), true)
})

test('ensureLineage refuses to overwrite an existing different identity', async () => {
  const root = rootLineage('pi', 'root')
  const other = rootLineage('pi', 'other')
  const calls: string[][] = []
  const store = fakeStore({
    'handoff/project/root': { metadata: { handoff: { lineage: other } }, body: '' },
  }, calls)

  await assert.rejects(ensureLineage(store, 'handoff/project/root', root), /different handoff lineage/)
  assert.equal(calls.some(args => args[2] === 'meta' && args[3] === 'set'), false)
})

test('ensureLineage does not overwrite metadata when reading it fails', async () => {
  const calls: string[][] = []
  const base = fakeStore({}, calls)
  const store: Store = {
    ...base,
    host: {
      ...base.host,
      async okf(args) {
        calls.push([...args])
        if (args[2] === 'meta' && args[3] === 'get') throw new Error('metadata read failed')
        throw new Error('unexpected mutation')
      },
    },
  }

  await assert.rejects(ensureLineage(store, 'handoff/project/root', rootLineage('pi', 'root')), /metadata read failed/)
  assert.equal(calls.some(args => args[2] === 'meta' && args[3] === 'set'), false)
})

test('ACL note search reads only allowed bodies and reuses scoped metadata', async () => {
  const calls: string[][] = []
  const parent = rootLineage('pi', 'parent')
  const child = childLineage(parent, 'child', { kind: 'pi', session_id: 'child' })
  const store = fakeStore({
    'handoff/project/allowed': {
      metadata: { title: 'Allowed note', handoff: { lineage: child } },
      body: 'needle is visible\nsecond line',
    },
    'handoff/project/denied': {
      metadata: { title: 'Denied note', handoff: { lineage: parent } },
      body: 'needle must stay hidden',
    },
    'handoff/elsewhere/other': {
      metadata: { title: 'Other project', handoff: { lineage: parent } },
      body: 'needle outside the scope',
    },
  }, calls)

  const text = await searchNotesText(
    store,
    'handoff/project',
    'needle',
    20,
    false,
    child,
  )

  assert.match(text, /allowed/)
  assert.match(text, /needle is visible/)
  assert.doesNotMatch(text, /denied|hidden/i)
  assert.equal(calls.some(args => args[2] === 'body' && args.includes('handoff/project/denied')), false)
  assert.equal(calls.some(args => args.includes('handoff/elsewhere/other')), false)
  assert.equal(calls.filter(args => args[2] === 'meta' && args.includes('handoff/project/allowed')).length, 1)
  assert.equal(calls.some(args => args[2] === 'search'), false)
})

test('ACL search counts all scoped matches before applying the display limit', async () => {
  const lineage = rootLineage('pi', 'root')
  const notes = Object.fromEntries(Array.from({ length: 502 }, (_, index) => [
    `handoff/project/${index}`, { metadata: { title: `Note ${index}`, handoff: { lineage } }, body: 'needle' },
  ]))
  const text = await searchNotesText(
    fakeStore(notes), 'handoff/project', 'needle', 1, false, lineage,
  )

  assert.match(text, /project\/0/)
  assert.match(text, /501 more notes/)
  assert.equal(text.split('\n').filter(line => line.startsWith('- `')).length, 1)
})

test('a single-note read ignores unrelated notes and reads its metadata once', async () => {
  const lineage = rootLineage('pi', 'current')
  const calls: string[][] = []
  const notes = Object.fromEntries(Array.from({ length: 500 }, (_, index) => [
    `handoff/elsewhere/${index}`, { metadata: {}, body: 'unrelated' },
  ]))
  notes['handoff/project/current'] = { metadata: { title: 'Task', handoff: { lineage } }, body: 'Current state.' }
  const store = fakeStore(notes, calls)

  assert.equal(await noteText(store, 'handoff/project/current', lineage), 'project/current (Task)\n\nCurrent state.')
  assert.equal(calls.length, 2)
  assert.ok(calls.every(args => args[4] === 'handoff/project/current'))
})

test('direct note reads keep lineage isolation and never read denied bodies', async () => {
  const root = rootLineage('pi', 'root')
  const child = childLineage(root, 'child', { kind: 'pi', session_id: 'child' })
  const sibling = childLineage(root, 'sibling', { kind: 'pi', session_id: 'sibling' })
  const grandchild = childLineage(child, 'grandchild', { kind: 'pi', session_id: 'grandchild' })
  const other = rootLineage('pi', 'other')
  const calls: string[][] = []
  const store = fakeStore(Object.fromEntries([root, child, sibling, grandchild, other].map(lineage => [
    `handoff/project/${lineage.session_id}`, { metadata: { handoff: { lineage } }, body: lineage.session_id },
  ])), calls)

  for (const lineage of [child, grandchild, other]) {
    assert.match(await noteText(store, `handoff/project/${lineage.session_id}`, child), new RegExp(lineage.session_id))
  }
  for (const lineage of [root, sibling]) {
    await assert.rejects(noteText(store, `handoff/project/${lineage.session_id}`, child), /not readable/)
    assert.equal(calls.some(args => args[2] === 'body' && args[4] === `handoff/project/${lineage.session_id}`), false)
  }
})

test('missing, malformed, untagged and unreadable metadata cannot authorize a body read', async () => {
  const lineage = rootLineage('pi', 'root')
  const calls: string[][] = []
  const store = fakeStore({
    'handoff/project/missing-lineage': { metadata: {}, body: 'private' },
    'handoff/project/malformed': { metadata: { handoff: { lineage: { version: 99 } } }, body: 'private' },
    'handoff/project/untagged': { metadata: { tags: [], handoff: { lineage } }, body: 'private' },
  }, calls)

  for (const slug of ['missing-lineage', 'malformed', 'untagged', 'absent']) {
    await assert.rejects(noteText(store, `handoff/project/${slug}`, lineage), /not readable/)
  }
  assert.equal(calls.some(args => args[2] === 'body'), false)
})

test('a later read observes changed metadata rather than a cached permission', async () => {
  const root = rootLineage('pi', 'root')
  const child = childLineage(root, 'child', { kind: 'pi', session_id: 'child' })
  const note = { metadata: { handoff: { lineage: child } }, body: 'Visible' }
  const store = fakeStore({ 'handoff/project/note': note })

  assert.match(await noteText(store, 'handoff/project/note', child), /Visible/)
  note.metadata.handoff.lineage = root
  await assert.rejects(noteText(store, 'handoff/project/note', child), /not readable/)
})

test('search denies invalid metadata and ranks all-project matches before limiting', async () => {
  const lineage = rootLineage('pi', 'root')
  const calls: string[][] = []
  const store = fakeStore({
    'handoff/project/root': { metadata: { handoff: { lineage } }, body: 'needle' },
    'handoff/other/top': { metadata: { title: 'needle', handoff: { lineage } }, body: 'needle' },
    'handoff/project/missing': { metadata: {}, body: 'needle must not be read' },
    'handoff/project/broken': { metadata: { handoff: { lineage: {} } }, body: 'needle must not be read' },
  }, calls)

  const text = await searchNotesText(store, 'handoff/project', 'needle', 1, true, lineage)
  assert.match(text, /other\/top/)
  assert.match(text, /1 more notes/)
  assert.doesNotMatch(text, /missing|broken|must not be read/)
  assert.equal(calls.some(args => args[2] === 'body' && ['handoff/project/missing', 'handoff/project/broken'].includes(args[4])), false)
})

test('overlapping searches share the CLI limit across stores', async () => {
  const lineage = rootLineage('pi', 'root')
  const base = fakeStore(Object.fromEntries(Array.from({ length: OKF_CONCURRENCY * 2 }, (_, index) => [
    `handoff/project/${index}`, { metadata: { handoff: { lineage } }, body: 'needle' },
  ])))
  let active = 0
  let peak = 0
  const host: Host = {
    ...base.host,
    async okf(args, stdin) {
      active += 1
      peak = Math.max(peak, active)
      try {
        await setImmediate()
        return await base.host.okf(args, stdin)
      } finally {
        active -= 1
      }
    },
  }
  const results = await Promise.all(['/one', '/two'].map(root =>
    searchNotesText({ ...base, root, host }, 'handoff/project', 'needle', 50, false, lineage),
  ))

  assert.equal(active, 0)
  assert.ok(peak > 1 && peak <= OKF_CONCURRENCY)
  for (const text of results) {
    assert.equal(text.split('\n').filter(line => line.startsWith('- `')).length, OKF_CONCURRENCY * 2)
  }
})

test('history indexes only the requested session family or project', async () => {
  const root = rootLineage('claude', 'root')
  const child = childLineage(root, 'root:agent:child', { kind: 'claude', session_id: 'root', agent_id: 'child' })
  const other = rootLineage('claude', 'other')
  const calls: string[][] = []
  const store = fakeStore({
    'handoff/project/root': { metadata: { handoff: { lineage: root } }, body: '' },
    'handoff/project/root/agent-child': { metadata: { handoff: { lineage: child } }, body: '' },
    'handoff/elsewhere/other': { metadata: { handoff: { lineage: other } }, body: '' },
  }, calls)

  const own = await historyNoteIndex(store, 'handoff/project', 'root', 'history_read', {})
  assert.equal(own.canReadTranscript(root, 'root'), true)
  assert.equal(own.canReadTranscript(root, 'root', 'child'), true)
  assert.equal(own.canReadTranscript(root, 'other'), false)
  assert.equal(calls.some(args => args.includes('handoff/elsewhere/other')), false)

  calls.length = 0
  const named = await historyNoteIndex(store, 'handoff/project', 'root', 'history_read', { session: 'other' })
  assert.equal(named.canReadTranscript(root, 'other'), true)
  assert.equal(calls.some(args => args[2] === 'meta' && args[4].startsWith('handoff/project/')), false)

  calls.length = 0
  const project = await historyNoteIndex(store, 'handoff/project', 'root', 'history_list', { session: 'all' })
  assert.equal(project.byConcept.size, 2)
  assert.ok(calls.some(args => args[2] === 'list' && args[3] === 'handoff/project'))
  assert.equal(calls.some(args => args.includes('handoff/elsewhere/other')), false)

  const all = await historyNoteIndex(store, 'handoff/project', 'root', 'history_search', { all_projects: true })
  assert.equal(all.byConcept.size, 3)
  const read = await historyNoteIndex(store, 'handoff/project', 'root', 'history_read', { all_projects: true })
  assert.equal(read.byConcept.size, 2)
  const alias = await historyNoteIndex(store, 'handoff/project', 'root', 'history_read', { session: 'OTHER' }, () => 'hashed-alias')
  assert.equal(alias.canReadTranscript(root, 'other'), true)
})

test('history lookup supports host-specific session note names', async () => {
  const lineage = rootLineage('pi', 'ID with spaces')
  const store = fakeStore({
    'handoff/project/session-hash': { metadata: { handoff: { lineage } }, body: '' },
  })
  const index = await historyNoteIndex(store, 'handoff/project', lineage.session_id, 'history_read', {}, () => 'session-hash')

  assert.equal(index.canReadTranscript(lineage, lineage.session_id), true)
  assert.deepEqual((await readNoteMetadata(store, 'handoff/project/session-hash'))?.lineage, lineage)
})
