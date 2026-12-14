import type { SessionMessage } from 'claude-code'

import { MARKER, isRecord } from '../shared/core/okf-wiki-handoff/common.ts'
import { handoffPrompt, NOTE_CONTENT, NOTE_STEWARDSHIP, NOTE_UPKEEP } from '../shared/core/okf-wiki-handoff/notes.ts'

export const PLUGIN = 'okf-wiki-handoff-mod'
export const SECTION_ID = `${PLUGIN}:handoff`

export const TOOL = {
  read: 'handoff_read',
  write: 'handoff_write',
  edit: 'handoff_edit',
  search: 'handoff_search',
  remaining: 'context_remaining',
  newContext: 'new_context',
  historyList: 'history_list',
  historySearch: 'history_search',
  historyRead: 'history_read',
} as const

export function toolId<Name extends string>(name: Name): `mcp__${typeof PLUGIN}__${Name}` {
  return `mcp__${PLUGIN}__${name}`
}

const TAIL_BUDGET_CHARS = 24_000

export type Plan = { title: string; handoff: string }

export const RESET_INSTRUCTIONS = `${MARKER} new_context`

export const CONTINUE_PROMPT = `${MARKER} The context was reset to your handoff note at your request. Continue the task from the note.`

export function guidanceSection(options: { note: string }): string {
  return `# Context management

After compaction, you resume from \`${options.note}\`. The original messages stay in the transcript. Each subagent resumes from its own note.

- Keep the note in the conversation's language. ${NOTE_UPKEEP} ${NOTE_STEWARDSHIP}
- ${NOTE_CONTENT}
- Check \`${toolId(TOOL.remaining)}\` before long steps. When space runs low, update the note at a good stopping point. Then call \`${toolId(TOOL.newContext)}\` in the main session. Subagents keep working until automatic compaction.`
}

/** Given to a subagent once its work runs long, after its note was already created at first use. */
export function agentGuidance(options: { note: string; agentId: string }): string {
  return `${MARKER} Keep your own handoff note, \`${options.note}\`, current with \`${toolId(TOOL.write)}\` and \`${toolId(TOOL.edit)}\`. Write in the conversation's language. Only this note carries over after compaction. ${NOTE_UPKEEP} ${NOTE_CONTENT} Treat the parent agent as the user and send it your final answer. Read past messages with \`${toolId(TOOL.historyRead)}\` and agent "${options.agentId}". Subagents cannot call \`${toolId(TOOL.newContext)}\`.`
}

export function plannerPrompt(options: {
  current: string
  instructions: string | undefined
  recentResults: string | undefined
}): string {
  return [
    `${MARKER} ${handoffPrompt(options.current, options.instructions)}`,
    options.recentResults && `Latest tool results:\n<recent-tool-results>\n${options.recentResults}\n</recent-tool-results>`,
    'Return only JSON with two string fields: "title" (short task title) and "handoff" (full note).',
  ].filter(Boolean).join('\n\n')
}

export function parsePlan(reply: string): Plan | undefined {
  const start = reply.indexOf('{')
  const end = reply.lastIndexOf('}')
  if (start === -1 || end <= start) {
    return undefined
  }
  let value: unknown
  try {
    value = JSON.parse(reply.slice(start, end + 1))
  } catch {
    return undefined
  }
  if (!isRecord(value)) {
    return undefined
  }
  const { title, handoff } = value
  if (typeof title !== 'string' || title.trim() === '' || typeof handoff !== 'string' || handoff.trim() === '') {
    return undefined
  }

  return { title: title.trim(), handoff: handoff.trim() }
}

function isPrompt(message: SessionMessage): boolean {
  return (
    message.role === 'user' &&
    (message.toolResults?.length ?? 0) === 0 &&
    message.text.trim() !== '' &&
    !message.text.startsWith(MARKER)
  )
}

function messageSize(message: SessionMessage): number {
  return (
    message.text.length +
    JSON.stringify(message.toolUses).length +
    JSON.stringify(message.toolResults ?? []).length
  )
}

/**
 * The newest whole turns that fit the budget, opening on a person's prompt so a
 * kept tool result never loses the tool call it answers.
 */
export function keptTail(messages: readonly SessionMessage[]): SessionMessage[] {
  let total = 0
  let start = messages.length
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message === undefined) {
      break
    }
    total += messageSize(message)
    if (total > TAIL_BUDGET_CHARS) {
      break
    }
    if (isPrompt(message)) {
      start = index
    }
  }

  return messages.slice(start)
}

export function latestPrompt(messages: readonly SessionMessage[]): string | undefined {
  return messages.findLast(isPrompt)?.text
}

export function recentToolResults(messages: readonly SessionMessage[]): string | undefined {
  const results = messages.at(-1)?.toolResults ?? []
  if (results.length === 0) {
    return undefined
  }

  return results
    .map(result => `[${result.isError ? 'error' : 'result'}] ${result.text}`)
    .join('\n')
}

/** The session guidance, always in the system prompt, already names the note and how to keep it and look behind it. */
export function handoffMessage(options: { handoff: string; prompt: string | undefined; window: number }): string {
  const prompt =
    options.prompt === undefined
      ? ''
      : `The person's latest request, verbatim:\n<<<\n${options.prompt}\n>>>\n\n`
  const note = options.handoff === '' ? '(The note is empty.)' : options.handoff

  return `${MARKER} This is context window #${options.window}. The earlier conversation was replaced by your handoff note below.

${prompt}<handoff-note>
${note}
</handoff-note>`
}

export function periodicReminder(since: number): string {
  return `${MARKER} About ${since.toLocaleString('en-US')} tokens of work have passed since the handoff note was last updated. Bring it up to date at the next good point.`
}

export function urgentReminder(options: { tokens: number; compactAt: number; isTurnHeld: boolean }): string {
  const left = Math.max(options.compactAt - options.tokens, 0).toLocaleString('en-US')
  const remaining = `${MARKER} About ${left} tokens remain before automatic compaction.`

  return options.isTurnHeld
    ? `${remaining} Make sure the note is current. ${heldTurnText()}`
    : `${remaining} Make sure the note is current, then call ${toolId(TOOL.newContext)}.`
}

/**
 * What the model is told once a Stop hook, such as `/goal`'s, kept the turn
 * going after `new_context`: the reset waits for the turn to end, which the
 * hook does not let happen, so ending the turn again only loops.
 */
export function heldTurnText(): string {
  return `A Stop hook (such as /goal's) keeps this turn going, so ${toolId(TOOL.newContext)} cannot take effect in it. Keep working and keep the note current. Do not end the turn to wait, and do not call ${toolId(TOOL.newContext)} again: when the context fills up, automatic compaction replaces the conversation with the note all the same.`
}

export function heldTurnNotice(): string {
  return `${MARKER} new_context was cancelled. ${heldTurnText()}`
}

export function remainingText(options: {
  tokens: number | undefined
  window: number
  compactAt: number | undefined
}): string {
  if (options.tokens === undefined) {
    return `The context window holds ${options.window.toLocaleString('en-US')} tokens; its fill is unknown until the next response.`
  }
  const used = `${options.tokens.toLocaleString('en-US')} of ${options.window.toLocaleString('en-US')} tokens are in use (${Math.round((options.tokens / options.window) * 100)}%).`
  if (options.compactAt === undefined) {
    return `${used} Automatic compaction is off.`
  }
  const left = Math.max(options.compactAt - options.tokens, 0).toLocaleString('en-US')

  return `${used} Automatic compaction runs at ${options.compactAt.toLocaleString('en-US')} tokens, so about ${left} tokens remain.`
}

/** A subagent's context as its transcript reports it; the session's window and threshold are the main agent's. */
export function agentRemainingText(tokens: number | undefined): string {
  const fill =
    tokens === undefined
      ? "Your context's fill as a subagent is unknown until your next response."
      : `About ${tokens.toLocaleString('en-US')} tokens are in use in your context as a subagent.`

  return `${fill} Claude Code does not expose the subagent's exact compaction threshold here and cannot proactively target a subagent conversation with ${toolId(TOOL.newContext)}. Keep the note current for automatic compaction.`
}
