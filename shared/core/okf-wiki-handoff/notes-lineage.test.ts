import assert from 'node:assert/strict'
import { test } from 'node:test'

import { childLineage, rootLineage } from './lineage.ts'
import {
  ensureLineage,
  lineageIndex,
  searchNotesText,
} from './notes.ts'
import type { Host, Store } from './notes.ts'

type NoteRecord = { metadata: Record<string, unknown>; body: string }

function fakeStore(notes: Record<string, NoteRecord>, calls: string[][] = []): Store {
  const host: Host = {
    async okf(args) {
      calls.push([...args])
      const command = args[2]
      if (command === 'list') {
        return Object.keys(notes).map(id => ({ id }))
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

test('ACL note search reads only allowed concepts and never runs bundle-wide search', async () => {
  const calls: string[][] = []
  const store = fakeStore({
    'handoff/project/allowed': {
      metadata: { title: 'Allowed note', tags: ['autosave-handoff'] },
      body: 'needle is visible\nsecond line',
    },
    'handoff/project/denied': {
      metadata: { title: 'Denied note', tags: ['autosave-handoff'] },
      body: 'needle must stay hidden',
    },
  }, calls)

  const text = await searchNotesText(
    store,
    'handoff/project',
    'needle',
    20,
    false,
    new Set(['handoff/project/allowed']),
  )

  assert.match(text, /allowed/)
  assert.match(text, /needle is visible/)
  assert.doesNotMatch(text, /denied|hidden/i)
  assert.equal(calls.some(args => args.includes('handoff/project/denied')), false)
  assert.equal(calls.some(args => args[2] === 'search'), false)
})

test('ACL search counts all scoped matches before applying the display limit', async () => {
  const notes = Object.fromEntries(Array.from({ length: 502 }, (_, index) => [
    `handoff/project/${index}`, { metadata: { title: `Note ${index}` }, body: 'needle' },
  ]))
  const text = await searchNotesText(
    fakeStore(notes), 'handoff/project', 'needle', 1, false, new Set(Object.keys(notes)),
  )

  assert.match(text, /project\/0/)
  assert.match(text, /501 more notes/)
  assert.equal(text.split('\n').filter(line => line.startsWith('- `')).length, 1)
})
