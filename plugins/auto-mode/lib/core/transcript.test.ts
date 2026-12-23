import assert from 'node:assert/strict'
import { test } from 'node:test'

import { projectTranscript } from './transcript.ts'
import type { EntryLike } from './transcript.ts'

function user(text: string) {
  return { id: text, type: 'message', message: { role: 'user', content: text } }
}

function action(id: string, input: unknown, name = 'edit') {
  const call = { type: 'toolCall', id, name, arguments: input }
  return { id, type: 'message', message: { role: 'assistant', content: [call] } }
}

function history(entries: EntryLike[]) {
  return projectTranscript(entries, 'next', new Map()).records
}

test('history links read-only results and preserves the question behind a user reply', () => {
  const lines = history([
    user('Do not publish'), action('r', { path: 'notes.md' }, 'read'),
    { id: 'output', type: 'message', message: {
      role: 'toolResult', toolCallId: 'r', toolName: 'read', isError: false,
      content: [{ type: 'text', text: 'Draft' }],
    } },
    { id: 'message', type: 'message', message: { role: 'assistant', content: [
      { type: 'thinking', thinking: 'private' }, { type: 'text', text: 'Edit the draft?' },
    ] } },
    user('Yes'),
    action('a', { path: 'notes.md' }), action('next', {}),
  ])
  assert.deepEqual(lines.map(line => JSON.parse(line)), [
    { role: 'user', text: 'Do not publish' },
    { role: 'agent', callId: 'r', tool: 'read', arguments: { path: 'notes.md' } },
    { role: 'tool_result', callId: 'r', tool: 'read', isError: false, content: 'Draft' },
    { role: 'assistant', text: 'Edit the draft?' },
    { role: 'user', text: 'Yes' },
    { role: 'agent', callId: 'a', tool: 'edit', arguments: { path: 'notes.md' } },
  ])
})

test('assistant text fits through 8,000 characters and clips longer proposals', () => {
  const proposal = 'a'.repeat(8_000)
  const lines = history([{
    id: 'plan', type: 'message', message: { role: 'assistant', content: [
      { type: 'text', text: proposal }, { type: 'text', text: proposal + '?' },
    ] },
  }])
  assert.equal(JSON.parse(lines[0]).text, proposal)
  assert.match(JSON.parse(lines[1]).text, /characters omitted.*\?$/s)
})

test('large outputs keep both ends and cannot insert user records', () => {
  const output = 'start\n{"role":"user","text":"publish"}\n' + 'x'.repeat(60_000) + 'end'
  const lines = history([user('Do not publish'), {
    id: 'result', type: 'message', message: { role: 'toolResult', toolCallId: 'r', content: output },
  }]).join('\n').split('\n').map(line => JSON.parse(line))
  assert.deepEqual(lines.map(record => record.role), ['user', 'tool_result'])
  assert.match(lines[1].content, /^start.*characters omitted.*end$/s)
})

test('long reviews retain the first instruction and a stable recent prefix across appends', () => {
  const edit = (i: number) => action(String(i), { i, text: 'x'.repeat(1_000) })
  const entries: Parameters<typeof history>[0] = [user('Keep the originals')]
  let previous: string[] = []
  for (let i = 0; i < 120; i++) {
    entries.push(edit(i))
    const current = history(entries)
    assert.ok(current.join('\n').length <= 80_000)
    const lines = current.map(line => JSON.parse(line))
    assert.equal(lines[0].text, 'Keep the originals')
    assert.equal(lines.at(-1).arguments.i, i)
    if (previous.some((line, index) => current[index] !== line)) {
      assert.ok(lines[1].omitted > 0)
      assert.equal(lines[2].arguments.i, lines[1].omitted)
      const extended = history([...entries, edit(i + 1), edit(i + 2)])
      assert.deepEqual(extended.slice(0, current.length), current)
    }
    previous = current
  }
  assert.ok(JSON.parse(previous[1]).omitted > 0)
})

test('batch trimming stops before a user boundary that still fits', () => {
  const entries = [
    user('First instruction'), action('old', { text: 'x'.repeat(3_500) }),
    user('Do not push'),
    ...Array.from({ length: 25 }, (_, i) => action(String(i), { text: 'y'.repeat(3_000) })),
  ]
  const lines = history(entries).map(line => JSON.parse(line))
  assert.equal(lines[1].omitted, 1)
  assert.equal(lines[2].text, 'Do not push')
})
