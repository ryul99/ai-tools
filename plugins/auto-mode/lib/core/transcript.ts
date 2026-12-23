import { messageText } from '../../shared/core/common.ts'

export interface EntryLike {
  id: string
  type: string
  message?: {
    role: string
    content?: unknown
    toolCallId?: string
    toolName?: string
    isError?: boolean
  }
}

export interface TranscriptCursor {
  length: number
  leafId?: string
  batch?: { index: number, offset: number }
}

const FIELD_LIMIT = 4_000
const ASSISTANT_LIMIT = 2_000
const RESULT_LIMIT = 4_000
export const TRANSCRIPT_LIMIT = 48_000
const TRIM_BATCH = 8_000
// Reserve room for review exchanges and deltas. User restrictions take precedence over this target.
const FULL_TARGET = TRANSCRIPT_LIMIT - 2 * TRIM_BATCH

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

export function actionRecord(callId: string, tool: string, input: unknown, description?: ReturnType<typeof describeTool>): string {
  return JSON.stringify({ role: 'agent', callId, tool, arguments: input, description })
}

function resultRecord(result: NonNullable<EntryLike['message']>): string {
  return JSON.stringify({
    role: 'tool_result', callId: result.toolCallId, tool: result.toolName,
    isError: result.isError, content: clip(messageText(result.content), RESULT_LIMIT),
  })
}

export function projectTranscript(
  entries: EntryLike[],
  currentCallId: string,
  descriptions: ReadonlyMap<string, ReturnType<typeof describeTool>>,
  previous?: { cursor: TranscriptCursor, reviewed: ReadonlySet<string> },
) {
  const items: string[] = []
  const users = new Set<number>()
  const cursor: TranscriptCursor = { length: entries.length, leafId: entries.at(-1)?.id }
  const start = previous?.cursor.length ?? 0
  const batch = previous?.cursor.batch
  for (let i = batch?.index ?? start; i < entries.length; i++) {
    if (i < start && i !== batch?.index) continue
    const entry = entries[i]
    const message = entry.type === 'message' ? entry.message : undefined
    if (message?.role === 'user') {
      const text = messageText(message.content).trim()
      if (text !== '') {
        users.add(items.length)
        items.push(JSON.stringify({ role: 'user', text }))
      }
    } else if (message?.role === 'toolResult') {
      items.push(resultRecord(message))
    } else if (message?.role === 'assistant' && Array.isArray(message.content)) {
      // Pi records the entire batch before reviewing its first call. Nested reviews
      // must stop at the same parent, even when its own review already committed.
      const blocks = message.content
      const stop = blocks.findIndex(block => block?.type === 'toolCall' && block.id === currentCallId)
      const offset = i === batch?.index ? batch.offset : 0
      if (stop >= 0 && stop + 1 < blocks.length) {
        cursor.batch = { index: i, offset: Math.max(offset, stop + 1) }
      }
      for (const block of blocks.slice(offset, stop < 0 ? blocks.length : stop)) {
        if (block?.type === 'text' && block.text?.trim()) {
          items.push(JSON.stringify({ role: 'assistant', text: clip(block.text, ASSISTANT_LIMIT) }))
        } else if (block?.type === 'toolCall' && !previous?.reviewed.has(block.id)) {
          items.push(actionRecord(block.id, block.name, clipValues(block.arguments), descriptions.get(block.id)))
        }
      }
    }
  }

  // A delta must fit in full. Otherwise the caller rebuilds from the whole branch.
  return { records: previous ? items : windowTranscript(items, users), cursor }
}

function windowTranscript(items: string[], users: Set<number>): string[] {
  let total = items.reduce((sum, item) => sum + item.length + 1, 0)
  if (total <= FULL_TARGET || (users.size === items.length && total <= TRANSCRIPT_LIMIT)) return items

  const retained: string[] = []
  total += JSON.stringify({ omitted: items.length, omittedUsers: users.size }).length + 1
  let start = 0
  while (total > FULL_TARGET && start < items.length) {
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

export function describeTool(tool?: ToolDescription) {
  if (!tool?.text.trim()) return undefined
  return {
    source: tool.source,
    trust: tool.trusted ? 'extension' : 'untrusted',
    text: clip(tool.text.trim(), DESCRIPTION_LIMIT),
  }
}
