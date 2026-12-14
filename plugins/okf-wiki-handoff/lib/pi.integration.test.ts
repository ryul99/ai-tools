import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import type { ExtensionAPI, ExtensionContext, ToolDefinition } from '@earendil-works/pi-coding-agent'

import handoff from '../pi/okf-wiki-handoff.ts'
import { HANDOFF_TAG } from '../shared/core/okf-wiki-handoff/common.ts'
import { locateOkf } from '../shared/core/okf-wiki-handoff/okf_cli.ts'
import { createNodeHost, runCommand } from './node-host.ts'

function agent(cwd: string, id: string, sessionFile: string, parentSession?: string) {
  const tools = new Map<string, ToolDefinition<any>>()
  const events = new Map<string, (...args: any[]) => unknown>()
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
    async call(name: string, input: Record<string, unknown> = {}) {
      const result = await tools.get(name)!.execute(
        'test', input, new AbortController().signal, undefined,
        ctx as Parameters<ToolDefinition<any>['execute']>[4],
      )

      return result.content.filter(block => block.type === 'text').map(block => block.text).join('\n')
    },
  }
}

test('Pi tools preserve ownership, scoped search and note updates with the real CLI', async () => {
  const executable = await locateOkf(runCommand)
  assert.ok(executable, 'Install the pinned okf CLI release before running test:okf.')
  const directory = await mkdtemp(join(tmpdir(), 'okf-pi-integration-'))
  const previous = process.env.PI_CODING_AGENT_DIR
  process.env.PI_CODING_AGENT_DIR = directory
  try {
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
    await host.okf(['--root', root, 'update', concept('child'), '--input', '-'],
      JSON.stringify({ set: { 'handoff.lineage': parentMeta.items[0].meta.handoff.lineage } }))
    const changed = await readFile(childPath, 'utf8')
    await assert.rejects(child.call('handoff_edit', { edits: [{ old_text: 'Child', new_text: 'Wrong' }] }), /does not own/)
    await assert.rejects(child.call('handoff_write', { body: 'Wrong owner' }), /different handoff lineage/)
    assert.equal(await readFile(childPath, 'utf8'), changed)
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = previous
    await rm(directory, { recursive: true, force: true })
  }
})
