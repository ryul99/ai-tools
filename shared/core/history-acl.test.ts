import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  historyListText,
  historyReadText,
  historySearchText,
} from '../../plugins/okf-wiki-handoff/lib/core/history.ts'
import type { Locator } from '../../plugins/okf-wiki-handoff/lib/core/history.ts'
import { canReadLineage, childLineage, rootLineage } from '../../plugins/okf-wiki-handoff/lib/core/lineage.ts'
import type { Host } from '../../plugins/okf-wiki-handoff/lib/core/notes.ts'

const transcripts: Record<string, string[]> = {
  '/sessions/root.jsonl': [JSON.stringify({ type: 'message', message: { role: 'user', content: 'root secret needle' } })],
  '/sessions/child.jsonl': [JSON.stringify({ type: 'message', message: { role: 'user', content: 'child visible needle' } })],
  '/sessions/sibling.jsonl': [JSON.stringify({ type: 'message', message: { role: 'user', content: 'sibling secret needle' } })],
  '/sessions/other-root.jsonl': [JSON.stringify({ type: 'message', message: { role: 'user', content: 'other root visible needle' } })],
  '/sessions/other-child.jsonl': [JSON.stringify({ type: 'message', message: { role: 'user', content: 'other child visible needle' } })],
}

const host: Host = {
  async okf() { return undefined },
  async exists(path) { return path === '/sessions' || transcripts[path] !== undefined },
  async mtimeMs() { return undefined },
  async list() { return [] },
  async readText(path) { return transcripts[path]?.join('\n') },
  async readLines(path, from, to) { return (transcripts[path] ?? []).slice(from - 1, to) },
  async lineCount(path) { return transcripts[path]?.length ?? 0 },
  async grep(path, needle, limit) {
    return (transcripts[path] ?? [])
      .map((text, index) => ({ number: index + 1, text }))
      .filter(hit => hit.text.toLowerCase().includes(needle.toLowerCase()))
      .slice(0, limit)
  },
}

function childLocator(): Locator {
  const root = rootLineage('pi', 'root')
  const child = childLineage(root, 'child', { kind: 'pi', session_id: 'child' })
  const sibling = childLineage(root, 'sibling', { kind: 'pi', session_id: 'sibling' })
  const otherRoot = rootLineage('pi', 'other-root')
  const otherChild = childLineage(otherRoot, 'other-child', { kind: 'pi', session_id: 'other-child' })
  const bySession = new Map([
    ['root', root],
    ['child', child],
    ['sibling', sibling],
    ['other-root', otherRoot],
    ['other-child', otherChild],
  ])

  return {
    kind: 'pi',
    root: '/sessions',
    key: 'project',
    sessionId: 'child',
    canRead(sessionId) {
      const target = bySession.get(sessionId)

      return target !== undefined && canReadLineage(child, target)
    },
    async listSessions() {
      return [
        { id: 'root', path: '/sessions/root.jsonl', mtimeMs: 5, key: 'project', project: '/project' },
        { id: 'child', path: '/sessions/child.jsonl', mtimeMs: 4, key: 'project', project: '/project' },
        { id: 'sibling', path: '/sessions/sibling.jsonl', mtimeMs: 3, key: 'project', project: '/project' },
        { id: 'other-root', path: '/sessions/other-root.jsonl', mtimeMs: 2, key: 'project', project: '/project' },
        { id: 'other-child', path: '/sessions/other-child.jsonl', mtimeMs: 1, key: 'project', project: '/project' },
      ]
    },
  }
}

test('history ACL hides same-graph ancestors and siblings but lists other graphs', async () => {
  const text = await historyListText(host, childLocator(), {
    session: 'all',
    limit: 20,
    titleOf: async () => '',
  })

  assert.match(text, /`child`/)
  assert.match(text, /`other-root`/)
  assert.match(text, /`other-child`/)
  assert.doesNotMatch(text, /`root`|`sibling`/)
})

test('history ACL searches self and other graphs only', async () => {
  const text = await historySearchText(host, childLocator(), {
    query: 'needle',
    session: 'all',
    limit: 20,
  })

  assert.match(text, /child visible needle/)
  assert.match(text, /other root visible needle/)
  assert.match(text, /other child visible needle/)
  assert.doesNotMatch(text, /root secret|sibling secret/)
})

test('history ACL reads a named session from another graph', async () => {
  const text = await historyReadText(host, childLocator(), {
    session: 'other-root',
    detail: 'brief',
  })

  assert.match(text, /other root visible needle/)
})

test('history ACL makes an unreadable named ancestor undiscoverable', async () => {
  const text = await historyReadText(host, childLocator(), {
    session: 'root',
    detail: 'brief',
  })

  assert.match(text, /No session `root` was found/)
  assert.doesNotMatch(text, /root secret/)
})
