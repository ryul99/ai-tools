import type { EngineInterface, ModelCompleteInput, ModelCompleteResult, SessionMessage } from 'claude-code'

import { MARKER } from '../shared/core/okf-wiki-handoff/common.ts'
import { HANDOFF_OUTPUT_TOKENS, handoffInput, handoffPrompt } from '../shared/core/okf-wiki-handoff/notes.ts'
import { TOOL, toolId } from './handoff'

type Message = NonNullable<ModelCompleteInput['promptMessages']>[number]
const WRITE = toolId(TOOL.write)
const MAX_ROWS = 4_096

export type RequestBoundary = { uuid: string; pending: boolean }

function hasPendingServerCall(messages: readonly Message[]): boolean {
  const pending = new Set<string>()
  for (const message of messages) {
    if (message.role !== 'assistant') continue
    for (const block of message.content) {
      if (block.type === 'server_tool_use' || block.type === 'mcp_tool_use') {
        if (typeof block.id !== 'string') return true
        pending.add(block.id)
      } else if (block.type.endsWith('_tool_result') && typeof block.tool_use_id === 'string') {
        pending.delete(block.tool_use_id)
      }
    }
  }

  return pending.size > 0
}

/** API reads merge adjacent rows and have no UUIDs. Only replay the suffix whose calls and results match the ranged read. */
export function requestTail(rows: readonly SessionMessage[], messages: readonly Message[]): Message[] | undefined {
  if (hasPendingServerCall(messages)) return undefined
  if (rows.length === 0) return []

  const callIds = rows.flatMap(row => row.toolUses.map(call => call.tool_use_id))
  const resultIds = rows.flatMap(row => (row.toolResults ?? []).map(result => result.tool_use_id))
  const calls = new Set(callIds)
  const results = new Set(resultIds)
  if (calls.size !== callIds.length || results.size !== resultIds.length) return undefined

  // Claude Code may store parallel calls as alternating call/result rows but send a single API pair.
  const roles = rows.filter((row, index) => row.role !== rows[index - 1]?.role).map(row => row.role)
  const parallel = roles.length > 2 && calls.size > 1 &&
    rows.every(row => row.role === 'assistant' ? row.toolUses.length > 0 : !!row.toolResults?.length) &&
    messages.at(-2)?.content.filter(block => block.type === 'tool_use').length === calls.size
  const expected = parallel ? ['assistant', 'user'] : roles
  const tail = messages.slice(-expected.length)
  if (expected.some((role, index) => role !== tail[index]?.role)) return undefined

  const open = new Set<string>()
  for (const message of tail) {
    for (const block of message.content) {
      if (block.type === 'tool_use') {
        if (message.role !== 'assistant' || typeof block.id !== 'string' || !calls.delete(block.id)) return undefined
        open.add(block.id)
      } else if (block.type === 'tool_result') {
        const id = block.tool_use_id
        if (message.role !== 'user' || typeof id !== 'string' || !results.delete(id) || !open.delete(id)) return undefined
      } else if (message.role === 'user' && open.size) {
        return undefined
      }
    }
    if (message.role === 'user' && open.size) return undefined
  }

  return calls.size || results.size || open.size ? undefined : tail
}

export async function pendingMessages($: EngineInterface, agentId: string | undefined, boundary: RequestBoundary) {
  if (boundary.pending) return undefined
  const rows = await $.session.messages({ agentId, after: boundary.uuid })
  // A full page may have more results beyond the API read limit.
  if ('deny' in rows || rows.length >= MAX_ROWS) throw new Error('Cannot locate the last model request.')
  const messages = await $.session.messages({ agentId, as: 'api', last: Math.max(1, rows.length) })
  if ('deny' in messages) throw new Error('Cannot read the conversation being compacted.')

  return requestTail(rows, messages)
}

function user(text: string): Message {
  return { role: 'user', content: [{ type: 'text', text: `${MARKER} ${text}` }] }
}

function maintenanceMessages(tail: readonly Message[], current: string, options: { instructions?: string; isChild: boolean }): Message[] {
  // Claude Code requires a user message at both ends, even when continuing a cached request.
  const lead = tail[0]?.role === 'assistant' ? [user('The latest work follows.')] : []
  return [...lead, ...tail, user(handoffPrompt(WRITE, current, options))]
}

export function parseHandoff(reply: ModelCompleteResult) {
  if (!reply.isAnswered || reply.text) return undefined
  const blocks = reply.content?.filter(block => block.type !== 'thinking' && block.type !== 'redacted_thinking')
  const call = blocks?.[0]
  if (blocks?.length !== 1 || call?.type !== 'tool_use' || call.name !== WRITE) return undefined

  return handoffInput(call.input)
}

export async function refreshNote(
  $: EngineInterface,
  agentId: string | undefined,
  tail: readonly Message[],
  current: string,
  instructions?: string,
) {
  // A fork can dispatch plugin tool handlers. A completion only returns the requested call as data.
  const reply = await $.model.complete({
    from: { agentId },
    prompt: maintenanceMessages(tail, current, { instructions, isChild: agentId !== undefined }),
    maxTokens: HANDOFF_OUTPUT_TOKENS,
  })
  const note = parseHandoff(reply)
  if (!note) throw new Error(reply.isAnswered ? `Expected one ${WRITE} call.` : `Handoff request ended with ${reply.reason}.`)

  return note
}
