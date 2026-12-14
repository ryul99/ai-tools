import assert from 'node:assert/strict'
import { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { SessionManager } from '@earendil-works/pi-coding-agent'
import type { CompactionResult, ExtensionAPI, ExtensionContext, ToolDefinition } from '@earendil-works/pi-coding-agent'

import handoff from '../pi/okf-wiki-handoff.ts'
import { HANDOFF_TAG } from '../shared/core/okf-wiki-handoff/common.ts'
import { locateOkf } from '../shared/core/okf-wiki-handoff/okf_cli.ts'
import { createNodeHost, runCommand } from './node-host.ts'

function agent(cwd: string, id: string, sessionFile: string, parentSession?: string) {
  const tools = new Map<string, ToolDefinition<any>>()
  const events = new Map<string, (...args: any[]) => unknown>()
  const history = SessionManager.inMemory(cwd)
  const ctx = {
    cwd,
    hasUI: false,
    sessionManager: {
      getSessionId: () => id,
      getSessionFile: () => sessionFile,
      getHeader: () => ({ parentSession }),
    },
    getContextUsage: () => ({ tokens: 100 }),
  } as unknown as ExtensionContext
  handoff({
    on: (name, handler) => { events.set(name, handler) },
    registerTool: tool => { tools.set(tool.name, tool as unknown as ToolDefinition<any>) },
    getActiveTools: () => [...tools.keys()],
  } as ExtensionAPI)

  return {
    start: () => events.get('session_start')!({}, ctx),
    history,
    async compact(reason: 'threshold' | 'manual' | 'new_context', duringRefresh?: () => Promise<unknown>) {
      const firstKeptEntryId = history.appendMessage({ role: 'user', content: 'Latest request', timestamp: 1 })
      const compactCtx = {
        ...ctx,
        sessionManager: { ...ctx.sessionManager, buildSessionProjection: () => history.buildSessionProjection() },
        ui: { notify() {} },
        model: { maxTokens: 4096, contextWindow: 32000 },
        modelRegistry: {
          async complete() {
            await duringRefresh?.()

            return {
              stopReason: 'toolUse',
              content: [{ type: 'toolCall', name: 'handoff_write', arguments: { body: 'Proposed summary' } }],
            }
          },
        },
      }
      if (reason === 'new_context') {
        await this.call('new_context')
        const result = await events.get('agent_before_settle')!({ outcome: 'completed', entries: [] }, compactCtx) as
          { entries: { summary?: string }[] } | undefined
        return result?.entries[0]?.summary
      }
      const result = await events.get('session_before_compact')!({
        reason,
        preparation: { tokensBefore: 100, firstKeptEntryId },
        signal: new AbortController().signal,
      }, compactCtx) as { compaction: CompactionResult } | undefined
      if (!result) return undefined
      const { summary, firstKeptEntryId: boundary, tokensBefore } = result.compaction
      history.appendCompaction(summary, boundary, tokensBefore)

      return summary
    },
    async call(name: string, input: Record<string, unknown> = {}) {
      const result = await tools.get(name)!.execute(
        'test', input, new AbortController().signal, undefined,
        ctx as Parameters<ToolDefinition<any>['execute']>[4],
      )

      return result.content.filter(block => block.type === 'text').map(block => block.text).join('\n')
    },
  }
}

async function withPiBundle(run: (directory: string) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), 'okf-pi-integration-'))
  const previous = process.env.PI_CODING_AGENT_DIR
  process.env.PI_CODING_AGENT_DIR = directory
  try {
    await run(directory)
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = previous
    await rm(directory, { recursive: true, force: true })
  }
}

test('Pi rejects stale replacements across instances of one session', () => withPiBundle(async directory => {
  const file = join(directory, 'session.jsonl')
  const a = agent('/project', 'session', file)
  const b = agent('/project', 'session', file)
  await a.start()
  await a.call('handoff_write', { body: 'Original' })
  await b.start()
  await assert.rejects(b.call('handoff_write', { body: 'Unseen' }), /handoff_read/)
  assert.match(await b.call('handoff_read'), /Original$/)
  await a.call('handoff_write', { body: 'Original plus A' })
  await assert.rejects(b.call('handoff_write', { body: 'Stale' }), /IDENTITY_MISMATCH.*handoff_read/)
  await b.call('handoff_edit', { edits: [{ old_text: 'Original', new_text: 'Updated' }] })
  await assert.rejects(b.call('handoff_write', { body: 'Updated' }), /handoff_read/)
  assert.match(await b.call('handoff_read'), /Updated plus A$/)
  await b.call('handoff_write', { body: 'Updated plus A and B' })
  assert.match(await a.call('handoff_read'), /Updated plus A and B$/)
}))

test('Pi writes a missing note without a prior read', () => withPiBundle(async directory => {
  const session = agent('/project', 'session', join(directory, 'session.jsonl'))
  await session.start()
  await session.call('handoff_write', { body: 'Original' })
  const name = (await session.call('handoff_read')).split(' ')[0]
  const file = join(directory, 'okf-handoff', 'handoff', name + '.md')
  await rm(file)
  await session.call('handoff_write', { body: 'Recreated' })
  assert.match(await session.call('handoff_read'), /Recreated$/)
}))

test('Pi preserves the observed revision when the note path is inaccessible', {
  skip: process.platform === 'win32',
}, () => withPiBundle(async directory => {
  const session = agent('/project', 'session', join(directory, 'session.jsonl'))
  await session.start()
  await session.call('handoff_write', { body: 'Original' })
  const project = (await session.call('handoff_read')).split('/')[0]
  const folder = join(directory, 'okf-handoff', 'handoff', project)
  await rename(folder, folder + '.saved')
  await writeFile(folder, 'Not a directory')
  await assert.rejects(session.call('handoff_read'), /ENOTDIR/)
  await rm(folder)
  await rename(folder + '.saved', folder)
  await session.call('handoff_write', { body: 'Updated' })
  assert.match(await session.call('handoff_read'), /Updated$/)
}))

test('Pi returns the entire handoff note beyond the usual tool output limits', () => withPiBundle(async directory => {
  const session = agent('/project', 'session', join(directory, 'session.jsonl'))
  await session.start()
  const body = 'Keep this part of the handoff.\n'.repeat(2_100) + 'Final instruction.'
  await session.call('handoff_write', { body })
  const text = await session.call('handoff_read')
  assert.ok(text.endsWith(body))
}))

for (const reason of ['threshold', 'manual', 'new_context'] as const) {
  test(`Pi ${reason} ${reason === 'new_context' ? 'reuses' : 'refreshes'} a recently written note`, () => withPiBundle(async directory => {
    const session = agent('/project', 'session', join(directory, 'session.jsonl'))
    await session.start()
    await session.call('handoff_write', { body: 'Recent note' })

    const summary = await session.compact(reason)
    const expected = reason === 'new_context' ? 'Recent note' : 'Proposed summary'
    assert.ok(summary)
    assert.ok(summary.includes(expected))
    assert.ok((await session.call('handoff_read')).endsWith(expected))
    if (reason !== 'new_context') {
      assert.doesNotMatch(summary, /Latest request|Recent note/)
      assert.deepEqual(session.history.buildSessionProjection().messages.map(m => m.role), ['compactionSummary'])
    }
  }))
}

test('Pi keeps recent messages on refresh failure and defers to Pi without a note', () => withPiBundle(async directory => {
  const session = agent('/project', 'session', join(directory, 'session.jsonl'))
  await session.start()
  const fail = async () => { throw new Error('Model unavailable') }
  assert.equal(await session.compact('manual', fail), undefined)

  await session.call('handoff_write', { body: 'Saved note' })
  const summary = await session.compact('threshold', fail)
  assert.ok(summary)
  assert.match(summary, /Saved note/)
  assert.ok(session.history.buildSessionProjection().messages.some(m => m.role === 'user' && m.content === 'Latest request'))
}))

test('Pi compaction uses the latest authorized note after a conflicting save', () => withPiBundle(async directory => {
  const file = join(directory, 'session.jsonl')
  const a = agent('/project', 'session', file)
  const b = agent('/project', 'session', file)
  await a.start()
  await a.call('handoff_write', { body: 'Previous note' })
  await b.start()
  await b.call('handoff_read')

  const summary = await a.compact('threshold', () => b.call('handoff_write', { body: 'Latest note' }))
  assert.ok(summary)
  assert.match(summary, /Latest note/)
  assert.ok(a.history.buildSessionProjection().messages.some(m => m.role === 'user' && m.content === 'Latest request'))
  assert.doesNotMatch(summary, /Previous note|Proposed summary/)
  assert.match(await b.call('handoff_read'), /Latest note$/)
}))

test('Pi tools preserve ownership, scoped search and note updates with the real CLI', () => withPiBundle(async directory => {
  const executable = await locateOkf(runCommand)
  assert.ok(executable, 'Install the pinned okf CLI release before running test:okf.')
  const host = createNodeHost(async () => executable)
  const root = join(directory, 'okf-handoff')
  const parentFile = join(directory, 'parent.jsonl')
  await writeFile(parentFile, `${JSON.stringify({ type: 'session', id: 'parent', cwd: '/project' })}\n`)
  const parent = agent('/project', 'parent', parentFile)
  const child = agent('/project', 'child', join(directory, 'child.jsonl'), parentFile)
  const sibling = agent('/project', 'sibling', join(directory, 'sibling.jsonl'), parentFile)
  const other = agent('/other-project', 'other', join(directory, 'other.jsonl'))
  for (const session of [parent, child, sibling, other]) await session.start()

  await parent.call('handoff_write', { title: 'Task', body: 'Parent needle state.' })
  await parent.call('handoff_edit', { edits: [{ old_text: 'Parent', new_text: 'Updated parent' }] })
  await child.call('handoff_write', { body: 'Child needle state.' })
  await sibling.call('handoff_write', { body: 'Sibling needle state.' })
  await other.call('handoff_write', { body: 'Other needle state.' })

  const listed = await host.okf(['--root', root, 'list', 'handoff', '--tag', HANDOFF_TAG]) as { items: { id: string }[] }
  const concept = (id: string) => listed.items.find(note => note.id.endsWith(`/${id}`))!.id
  const name = (id: string) => concept(id).slice('handoff/'.length)
  assert.match(await parent.call('handoff_read'), /Task\)\n\nUpdated parent needle state\./)
  assert.match(await parent.call('handoff_read', { note: name('child') }), /Child needle state/)
  assert.match(await child.call('handoff_read', { note: name('other') }), /Other needle state/)
  await assert.rejects(child.call('handoff_read', { note: name('parent') }), /not readable/)
  await assert.rejects(child.call('handoff_read', { note: name('sibling') }), /not readable/)

  const scoped = await child.call('handoff_search', { query: 'needle' })
  assert.match(scoped, /Child needle state/)
  assert.doesNotMatch(scoped, /parent needle|Sibling needle|Other needle/)
  const all = await child.call('handoff_search', { query: 'needle', all_projects: true })
  assert.match(all, /Other needle state/)
  assert.doesNotMatch(all, /parent needle|Sibling needle/)

  const childPath = join(root, `${concept('child')}.md`)
  const before = await readFile(childPath, 'utf8')
  await assert.rejects(child.call('handoff_edit', { edits: [{ old_text: 'not in note', new_text: 'wrong' }] }), /does not appear/)
  assert.equal(await readFile(childPath, 'utf8'), before)

  const parentMeta = await host.okf(['--root', root, 'get', concept('parent'), '--fields', 'meta.handoff']) as { items: { meta: { handoff: { lineage: unknown } } }[] }
  const summary = await child.compact('threshold', () => host.okf(['--root', root, 'update', concept('child'), '--input', '-'],
    JSON.stringify({ set: { 'handoff.lineage': parentMeta.items[0].meta.handoff.lineage }, body: 'Private' })))
  assert.equal(summary, undefined)
  const changed = await readFile(childPath, 'utf8')
  await assert.rejects(child.call('handoff_edit', { edits: [{ old_text: 'Child', new_text: 'Wrong' }] }), /does not own/)
  await assert.rejects(child.call('handoff_write', { body: 'Wrong owner' }), /different handoff lineage/)
  assert.equal(await readFile(childPath, 'utf8'), changed)
}))
