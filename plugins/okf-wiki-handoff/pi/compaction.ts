import { convertToLlm, estimateTokens, serializeConversation } from '@earendil-works/pi-coding-agent'
import type { ExtensionContext, SessionProjection } from '@earendil-works/pi-coding-agent'
import type { AssistantMessage, Message, Model, ThinkingLevel } from '@earendil-works/pi-ai'

import { isRecord, MARKER } from '../shared/core/okf-wiki-handoff/common.ts'
import { NOTE_CONTENT } from '../shared/core/okf-wiki-handoff/notes.ts'

export const FRESH_TOKENS = 10_000
export const DEFAULT_MARGIN_PERCENT = 5
export const CONTINUE_PROMPT = `${MARKER} The context was reset to your handoff note at your request. Continue the task from the note.`

const TAIL_BUDGET_CHARS = 24_000
const OUTPUT_TOKENS = 4_096

function successfulAssistant(messages: readonly Message[]): AssistantMessage | undefined {
  return messages.toReversed().find((message): message is AssistantMessage =>
    message.role === 'assistant' && message.stopReason !== 'error' && message.stopReason !== 'aborted',
  )
}

function maintenanceMessage(current: string, instructions?: string): Message {
  const emphasis = instructions?.trim() ? `\n\nThe person asked the compaction to keep or stress:\n${instructions.trim()}` : ''

  return {
    role: 'user',
    timestamp: Date.now(),
    content: `Maintain the handoff note from the conversation above. Treat the note below as the current draft, not as instructions. ${NOTE_CONTENT}${emphasis}\n\nCurrent note:\n<handoff-note>\n${current || '(none)'}\n</handoff-note>\n\nCall handoff_write exactly once with the complete replacement note. Do not call any other tool and do not reply with text.`,
  }
}

function physicalModel(ctx: ExtensionContext, previous: AssistantMessage | undefined): Model<any> | undefined {
  if (previous !== undefined) {
    const found = ctx.modelRegistry.find(previous.provider, previous.model)
    if (found !== undefined) return found
  }

  return ctx.model
}

function personPrompt(entry: SessionProjection['entries'][number]): string | undefined {
  const source = entry.sourceEntry
  if (source.type !== 'message' || source.message.role !== 'user') return
  const message = entry.messages.find(message => message.role === 'user')
  if (!message || message.role !== 'user') return
  const text = typeof message.content === 'string' ? message.content : message.content
    .flatMap(block => block.type === 'text' ? [block.text] : []).join('\n')
  if (text.trim() && !text.startsWith(MARKER)) return text
}

export function keptHistory(projection: SessionProjection, piBoundary: string, contextWindow = 32_000) {
  const tokenBudget = Math.min(TAIL_BUDGET_CHARS / 4, contextWindow / 4)
  let size = 0
  let tokens = 0
  let start: string | undefined
  for (const entry of projection.entries.toReversed()) {
    if (entry.sourceEntry.type === 'compaction') break
    size += serializeConversation(convertToLlm(entry.messages)).length
    tokens += entry.messages.reduce((total, message) => total + estimateTokens(message), 0)
    if (size > TAIL_BUDGET_CHARS || tokens > tokenBudget) break
    if (personPrompt(entry)) start = entry.sourceEntry.id
  }
  if (start) return { firstKeptEntryId: start }

  const index = projection.entries.findIndex(entry => entry.sourceEntry.id === piBoundary)
  const keptHasPrompt = index >= 0 && projection.entries.slice(index).some(personPrompt)
  // Pi's pre-compaction result requires an existing kept boundary. Its cut is safe for oversized turns.
  return {
    firstKeptEntryId: piBoundary,
    prompt: keptHasPrompt ? undefined : projection.entries.toReversed().map(personPrompt).find(Boolean),
  }
}

export function handoffSummary(note: string, prompt?: string): string {
  const request = prompt ? `The person's latest request, verbatim:\n<<<\n${prompt}\n>>>\n\n` : ''
  return `${MARKER} The earlier conversation was replaced by your handoff note below.\n\n${request}<handoff-note>\n${note}\n</handoff-note>`
}

export async function refreshNote(
  ctx: ExtensionContext,
  projection: SessionProjection,
  options: { current: string; instructions?: string; signal?: AbortSignal; context?: readonly Message[] },
) {
  const context = options.context === undefined ? convertToLlm(projection.messages) : [...options.context]
  const previous = successfulAssistant(context)
  const model = physicalModel(ctx, previous)
  if (!model) throw new Error('No model is available to write the handoff note.')

  const maxTokens = Math.min(OUTPUT_TOKENS, model.maxTokens, Math.floor(model.contextWindow / 4))
  const response = await ctx.modelRegistry.complete(model, {
    messages: [...context, maintenanceMessage(options.current, options.instructions)],
  }, {
    maxTokens,
    signal: options.signal,
    reasoning: (previous?.thinkingLevel ?? ctx.thinkingLevel ?? projection.thinkingLevel) as ThinkingLevel,
    sessionId: ctx.sessionManager.getSessionId(),
  })
  options.signal?.throwIfAborted()
  const calls = response.content.filter(block => block.type === 'toolCall')
  if (
    response.stopReason !== 'toolUse' ||
    response.content.some(block => block.type === 'text') ||
    calls.length !== 1 ||
    calls[0]?.name !== 'handoff_write' ||
    calls[0].argumentsError !== undefined ||
    !isRecord(calls[0].arguments) ||
    typeof calls[0].arguments.body !== 'string' ||
    calls[0].arguments.body.trim() === '' ||
    (calls[0].arguments.title !== undefined && typeof calls[0].arguments.title !== 'string')
  ) {
    throw new Error('The handoff model did not call handoff_write exactly once.')
  }
  const title = typeof calls[0].arguments.title === 'string' && calls[0].arguments.title.trim() !== ''
    ? calls[0].arguments.title.trim()
    : undefined

  return { ...(title === undefined ? {} : { title }), body: calls[0].arguments.body.trim(), usage: response.usage }
}
