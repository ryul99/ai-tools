import assert from 'node:assert/strict'
import { test } from 'node:test'

import type { ExtensionCommandContext, RegisteredCommand } from '@earendil-works/pi-coding-agent'

import { registerSubcommands } from './subcommands.ts'
import type { SubcommandOptions } from './subcommands.ts'

type Command = Omit<RegisteredCommand, 'name' | 'sourceInfo'>

function setup(options: Omit<SubcommandOptions, 'handlers'> & { names: string[] }) {
  const ran: string[] = []
  const notices: Array<[string, string | undefined]> = []
  const handlers = Object.fromEntries(options.names.map(name => [name, () => { ran.push(name) }]))
  let registered: { name: string, command: Command } | undefined
  registerSubcommands({ registerCommand: (name, command) => { registered = { name, command } } }, 'demo', { ...options, handlers })
  const ctx = { ui: { notify: (message: string, type?: string) => notices.push([message, type]) } } as unknown as ExtensionCommandContext
  assert.ok(registered)
  return { ran, notices, ctx, ...registered }
}

test('registers the command under the given name and description', () => {
  const { name, command } = setup({ description: 'Demo: on, off, status', names: ['on', 'off', 'status'] })
  assert.equal(name, 'demo')
  assert.equal(command.description, 'Demo: on, off, status')
})

test('runs the fallback when no argument is given', async () => {
  const { ran, command, ctx } = setup({ description: '', names: ['on', 'status'] })
  await command.handler('   ', ctx)
  assert.deepEqual(ran, ['status'])
})

test('honors a custom fallback', async () => {
  const { ran, command, ctx } = setup({ description: '', names: ['on', 'show'], fallback: 'show' })
  await command.handler('', ctx)
  assert.deepEqual(ran, ['show'])
})

test('matches the first word case-insensitively and ignores the rest', async () => {
  const { ran, command, ctx } = setup({ description: '', names: ['on', 'off', 'status'] })
  await command.handler('  ON now please', ctx)
  assert.deepEqual(ran, ['on'])
})

test('warns with the usage on an unknown subcommand', async () => {
  const { ran, notices, command, ctx } = setup({ description: '', names: ['on', 'off', 'status'] })
  await command.handler('bogus', ctx)
  await command.handler('constructor', ctx)
  assert.deepEqual(ran, [])
  assert.deepEqual(notices, [
    ['Usage: /demo on|off|status', 'warning'],
    ['Usage: /demo on|off|status', 'warning'],
  ])
})

test('completes subcommands by case-insensitive prefix in declared order', async () => {
  const { command } = setup({ description: '', names: ['on', 'off', 'status'] })
  assert.deepEqual(await command.getArgumentCompletions?.('O'), [
    { value: 'on', label: 'on' },
    { value: 'off', label: 'off' },
  ])
  assert.deepEqual((await command.getArgumentCompletions?.(''))?.map(item => item.value), ['on', 'off', 'status'])
})
