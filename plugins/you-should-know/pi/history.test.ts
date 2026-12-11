import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { TestContext } from 'node:test'

import { NoteHistory } from './history.ts'
import { parseNote } from './review.ts'
import type { NoteRecord } from './review.ts'
import { conversation, reply } from './fixtures.ts'

async function setup(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'ysn-history-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  return { directory, history: new NoteHistory(directory, '/project') }
}

function record(overrides: Partial<NoteRecord> = {}): NoteRecord {
  return {
    ...parseNote(reply, conversation())!,
    id: randomUUID(), sessionId: 'session', feedback: 'shown', createdAt: Date.now(), updatedAt: Date.now(), ...overrides,
  }
}

test('history survives a new instance without crossing project boundaries', async t => {
  const { directory, history } = await setup(t)
  const note = record({ feedback: 'known' })
  await history.save(note)
  assert.deepEqual(await new NoteHistory(directory, '/project').load(), [note])
  assert.deepEqual(await new NoteHistory(directory, '/another-project').load(), [])
  const files = await readdir(history.directory)
  const contents = await readFile(join(history.directory, files[0]), 'utf8')
  assert.ok(!contents.includes('private reasoning'))
  assert.equal((await stat(join(history.directory, files[0]))).mode & 0o777, 0o600)
})

test('concurrent sessions preserve independent notes and final feedback', async t => {
  const { directory, history } = await setup(t)
  const other = new NoteHistory(directory, '/project')
  const first = record({ sessionId: 'first' })
  const second = record({ sessionId: 'second' })
  await Promise.all([
    history.save(first), other.save(second),
    history.save({ ...first, feedback: 'opened' }),
    history.save({ ...first, feedback: 'known' }),
    other.save({ ...second, feedback: 'useful' }),
  ])
  const notes = await history.load()
  assert.equal(notes.length, 2)
  assert.equal(notes.find(note => note.id === first.id)?.feedback, 'known')
  assert.equal(notes.find(note => note.id === second.id)?.feedback, 'useful')
  assert.equal((await readdir(history.directory)).length, 2)
})

test('concurrent reads and feedback writes cannot prune newly written feedback', async t => {
  const { directory, history } = await setup(t)
  const other = new NoteHistory(directory, '/project')
  const note = record()
  await history.save(note)
  await Promise.all([history.load(), other.save({ ...note, feedback: 'known', updatedAt: note.updatedAt + 1 })])
  assert.equal((await history.load())[0].feedback, 'known')
})

test('history expires after 30 days and retains at most 50 recent notes', async t => {
  const { history } = await setup(t)
  const now = Date.now()
  await history.save(record({ updatedAt: now - 31 * 24 * 60 * 60 * 1_000 }))
  for (let index = 0; index < 55; index += 1) await history.save(record({ line: `Note ${index}`, updatedAt: now + index }))
  const notes = await history.load(now + 55)
  assert.equal(notes.length, 50)
  assert.equal(notes[0].line, 'Note 54')
  assert.equal(notes.at(-1)?.line, 'Note 5')
  assert.equal((await readdir(history.directory)).length, 50)
})

test('malformed history fails explicitly rather than resetting known-topic suppression', async t => {
  const { history } = await setup(t)
  await history.save(record())
  const file = (await readdir(history.directory))[0]
  await writeFile(join(history.directory, file), '{invalid')
  await assert.rejects(history.load())
})
