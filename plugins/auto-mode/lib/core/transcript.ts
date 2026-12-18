import type { UserMessage } from '@earendil-works/pi-ai'

import { messageText } from '../../shared/core/common.ts'

import { READ_ONLY_TOOLS } from './fast-path.ts'

interface EntryLike {
  type: string
  message?: {
    role: string
    content?: unknown
  }
}

const FIELD_LIMIT = 4_000
const TRANSCRIPT_LIMIT = 48_000
const TRIM_BATCH = 8_000

function clip(text: string, limit: number): string {
  if (text.length <= limit) {
    return text
  }
  const head = Math.floor(limit * 0.75)
  const tail = limit - head
  return `${text.slice(0, head)}\n…[${text.length - limit} characters omitted]…\n${text.slice(text.length - tail)}`
}

function clipValues(value: unknown): unknown {
  if (typeof value === 'string') {
    return clip(value, FIELD_LIMIT)
  }
  if (Array.isArray(value)) {
    return value.map(clipValues)
  }
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, clipValues(item)]))
  }
  return value
}

export function renderAction(toolName: string, input: unknown): string {
  return `${toolName} ${JSON.stringify(clipValues(input), null, 1)}`
}

function actionRecord(tool: string, input: unknown, description?: ReturnType<typeof describeTool>): string {
  return JSON.stringify({ role: 'agent', tool, arguments: input, description })
}

/**
 * The classifier's view of the session: the user's messages and the agent's actions, without the
 * agent's prose, its reasoning, or any tool output, so that neither the agent nor content it read
 * can argue with the reviewer. Read-only lookups are left out as noise.
 */
function projectTranscript(
  entries: EntryLike[],
  currentCallId: string,
  descriptions: ReadonlyMap<string, ReturnType<typeof describeTool>>,
): string[] {
  const items: string[] = []
  const users = new Set<number>()
  for (const entry of entries) {
    const message = entry.type === 'message' ? entry.message : undefined
    if (message?.role === 'user') {
      const text = messageText(message.content).trim()
      if (text !== '') {
        users.add(items.length)
        items.push(JSON.stringify({ role: 'user', text }))
      }
    } else if (message?.role === 'assistant' && Array.isArray(message.content)) {
      for (const block of message.content) {
        if (block?.type === 'toolCall' && block.id !== currentCallId && !READ_ONLY_TOOLS.has(block.name)) {
          items.push(actionRecord(block.name, clipValues(block.arguments), descriptions.get(block.id)))
        }
      }
    }
  }

  return windowTranscript(items, users)
}

function windowTranscript(items: string[], users: Set<number>): string[] {
  let total = items.reduce((sum, item) => sum + item.length + 1, 0)
  if (total <= TRANSCRIPT_LIMIT) return items

  // Evict old calls in batches for prefix caching, but keep instructions in order.
  const retained: string[] = []
  total += JSON.stringify({ omitted: items.length, omittedUsers: users.size }).length + 1
  let start = 0
  while (total > TRANSCRIPT_LIMIT && start < items.length) {
    const target = total - TRIM_BATCH
    do {
      if (users.has(start)) retained.push(items[start])
      else total -= items[start].length + 1
      start++
    } while (total > target && start < items.length && !users.has(start))
  }

  // Never truncate a restriction into a partial grant. Only drop whole instructions
  // when the user messages alone exceed the budget, keeping the newest ones.
  let omittedUsers = 0
  while (total > TRANSCRIPT_LIMIT && omittedUsers < retained.length) {
    total -= retained[omittedUsers++].length + 1
  }
  const marker = JSON.stringify({ omitted: start - retained.length, omittedUsers: omittedUsers || undefined })
  return [...retained.slice(omittedUsers), marker, ...items.slice(start)]
}

const DESCRIPTION_LIMIT = 1_500

export interface ToolDescription {
  text: string
  /** Where the tool comes from, such as `user extension` or `MCP`. */
  source: string
  trusted: boolean
}

function describeTool(tool?: ToolDescription) {
  if (!tool?.text.trim()) return undefined
  return {
    source: tool.source,
    trust: tool.trusted ? 'extension' : 'untrusted',
    text: clip(tool.text.trim(), DESCRIPTION_LIMIT),
  }
}

export class ReviewTranscript {
  // Session entries omit tool descriptions. Keep the one actually reviewed, not a later registry version.
  private readonly descriptions = new Map<string, ReturnType<typeof describeTool>>()

  messages(entries: EntryLike[], callId: string, toolName: string, input: unknown, tool?: ToolDescription): UserMessage[] {
    const description = describeTool(tool)
    if (description) this.descriptions.set(callId, description)
    const records = projectTranscript(entries, callId, this.descriptions)
    records.push(actionRecord(toolName, input, description))
    const timestamp = Date.now()
    return records.map(content => ({ role: 'user', content, timestamp }))
  }
}
