import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { wrapTextWithAnsi } from '@earendil-works/pi-tui'

import { messageText } from '../shared/core/common.ts'
import { createButtonWidget } from '../shared/pi/button-widget.ts'
import { envOverride, findModelBySpec } from '../shared/pi/models.ts'

const ID = 'you-should-know'
const TIMEOUT_MS = 60_000
const REVIEW_EVERY = 5
const MAX_TOKENS = 400
const CONTEXT_CHARS = 10_000
const LINE_CHARS = 200
const DETAIL_CHARS = 600
const WIDGET_LINE_CHARS = 180

interface Stats {
  checks: number
  shown: number
  none: number
  repeat: number
  failed: number
  input: number
  cacheRead: number
  cacheWrite: number
}

function newStats(): Stats {
  return { checks: 0, shown: 0, none: 0, repeat: 0, failed: 0, input: 0, cacheRead: 0, cacheWrite: 0 }
}

type Note = { line: string; detail?: string }
type ButtonAction = 'open' | 'fill' | 'dismiss'

type EntryLike = {
  type: string
  message?: { role: string; content?: unknown }
}

function oneLine(text: string): string {
  return text.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ').replace(/\s+/g, ' ').trim()
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`
}

function sentenceList(detail: string): string[] {
  return detail.split(/(?<=[.!?])\s+/).map(sentence => sentence.trim()).filter(Boolean).slice(0, 3)
}

/**
 * The side request reads the user's words and the agent's replies, never tool
 * output: content the agent read (a web page with hidden instructions) must not
 * steer the guide.
 */
function projectContext(ctx: ExtensionContext): string {
  const entries = (ctx.sessionManager.getBranch() as EntryLike[]) ?? []
  const items: string[] = []
  let chars = 0
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]
    const role = entry?.type === 'message' ? entry.message?.role : undefined
    if (role !== 'user' && role !== 'assistant') continue
    const text = messageText(entry?.type === 'message' ? entry.message?.content : undefined).trim()
    if (text === '') continue
    const cap = role === 'assistant' ? 2_000 : 1_500
    const clipped = text.slice(-cap)
    if (chars + clipped.length > CONTEXT_CHARS) continue
    items.push(`[${role}] ${clipped}`)
    chars += clipped.length + 20
  }
  return items.reverse().join('\n\n')
}

function sidePrompt(context: string): string {
  return `You are a knowledgeable guide observing a session between someone and their coding agent. The human is busy and constantly context-switching.

Look at the session below. Ask: is there anything the human should *really* know about this session — an important decision, a constraint, a non-obvious fact, or a trap — that they very likely (or clearly) do not yet understand? Prefer something with consequences. A decision with costs, a trap that would bite later, a non-obvious behavior. Passing facts mentioned in passing, inside a long answer, count.

Do not suggest something the human already seems to understand, or that they are already discussing in the session. Do not suggest routine, boring, or incidental details. When in doubt, say "none". This is a high bar. Do not invent facts beyond what is in the session. Do not copy wording from the session.

<session>
${context}
</session>

Reply with exactly:
Worth knowing: <one sentence, in the language of the session>
Detail: <two to four plain-language sentences in the language of the session, each on its own line>

If there is nothing that clears the bar, reply with the single word: none

The sentinel "Worth knowing:", "Detail:", and the word "none" stay in English; everything else is written in the session's language.`
}

function parseNote(reply: string): Note | undefined {
  const lines = reply.trim().split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  if (lines.length === 0) return undefined
  if (/^none\.?$/i.test(lines[0])) return undefined
  const match = /^worth\s*knowing\s*:\s*(.+)$/is.exec(lines[0])
  if (!match) return undefined
  const line = truncate(oneLine(match[1]), LINE_CHARS)
  if (!line) return undefined
  const rest = lines.slice(1).join(' ').replace(/^detail\s*:\s*/i, '')
  const detail = rest === '' ? undefined : truncate(oneLine(rest), DETAIL_CHARS)
  return { line, detail }
}

function sideModel(ctx: ExtensionContext) {
  const override = envOverride('YSN_PI_MODEL')
  if (!override) return { model: ctx.model, configured: undefined as { spec: string } | undefined }
  const model = findModelBySpec(ctx.modelRegistry, override)
  return { model, configured: { spec: override } as { spec: string } | undefined }
}

function quoteText(note: Note): string {
  const lines = ['> (side-agent note)', '>', `> Worth knowing: ${note.line}`]
  if (note.detail) {
    lines.push('>')
    for (const sentence of sentenceList(note.detail)) lines.push(`> ${sentence}`)
  }
  lines.push('')
  return lines.join('\n')
}

export default function (pi: ExtensionAPI) {
  let enabled = true
  let latest: AbortController | undefined
  let note: Note | undefined
  let expanded = false
  const seen = new Set<string>()
  let stats = newStats()

  function recordOutcome(kind: 'shown' | 'none' | 'repeat' | 'failed') {
    stats.checks += 1
    stats[kind] += 1
  }

  function updateStatus(ctx: ExtensionContext) {
    ctx.ui.setStatus(ID, enabled ? 'you should know' : undefined)
  }

  function noteKey(line: string): string {
    return line.toLowerCase().trim()
  }

  function handleWidgetAction(ctx: ExtensionContext, action: ButtonAction) {
    if (action === 'open') {
      if (!note || expanded) return
      expanded = true
      renderWidget(ctx)
      return
    }
    if (action === 'fill') {
      if (!note || !expanded) return
      fillNote(ctx)
      return
    }
    if (action === 'dismiss') {
      hideNote(ctx)
    }
  }

  function renderWidget(ctx: ExtensionContext) {
    if (!note) {
      ctx.ui.setWidget(ID, undefined)
      return
    }
    const currentNote = note
    const isExpanded = expanded
    ctx.ui.setWidget(ID, (_tui, theme) =>
      createButtonWidget<ButtonAction>({
        theme,
        buttons: isExpanded
          ? [
              { action: 'fill', label: '[ Fill ]', primary: true },
              { action: 'dismiss', label: '[ Dismiss ]' },
            ]
          : [
              { action: 'open', label: '[ Open ]', primary: true },
              { action: 'dismiss', label: '[ Dismiss ]' },
            ],
        renderBody: contentWidth => {
          const lines: string[] = []
          const headText = `${theme.fg('accent', 'Worth knowing')}${theme.fg('dim', ' · ')}${truncate(currentNote.line, WIDGET_LINE_CHARS)}`
          for (const wrapped of wrapTextWithAnsi(headText, contentWidth)) {
            lines.push(wrapped)
          }
          if (isExpanded && currentNote.detail) {
            for (const sentence of sentenceList(currentNote.detail)) {
              const text = truncate(sentence, WIDGET_LINE_CHARS)
              for (const wrapped of wrapTextWithAnsi(text, contentWidth)) {
                lines.push(wrapped)
              }
            }
          }
          return lines
        },
        onAction: action => handleWidgetAction(ctx, action),
      }),
    )
  }

  function hideNote(ctx: ExtensionContext) {
    latest?.abort()
    note = undefined
    expanded = false
    ctx.ui.setWidget(ID, undefined)
  }

  function fillNote(ctx: ExtensionContext) {
    if (!note) return
    const draft = ctx.ui.getEditorText() ?? ''
    if (draft.trim() !== '') {
      ctx.ui.notify('The prompt box has text in it. Clear it, then click Fill again.', 'warning')
      return
    }
    ctx.ui.setEditorText(quoteText(note))
    note = undefined
    expanded = false
    ctx.ui.setWidget(ID, undefined)
  }

  async function runSideRequest(ctx: ExtensionContext, request: AbortController) {
    try {
      const context = projectContext(ctx)
      if (context === '') return
      const { model } = sideModel(ctx)
      if (!model) {
        recordOutcome('failed')
        return
      }
      const signal = AbortSignal.any([request.signal, AbortSignal.timeout(TIMEOUT_MS)])
      const response = await ctx.modelRegistry.streamSimple(
        model,
        { messages: [{ role: 'user', content: sidePrompt(context), timestamp: Date.now() }] },
        { signal, maxTokens: MAX_TOKENS, reasoning: 'low', cacheRetention: 'none' },
      ).result()
      if (signal.aborted) return
      if (response.stopReason !== 'stop') {
        recordOutcome('failed')
        return
      }
      const usage = (response as { usage?: { input?: number, cacheRead?: number, cacheWrite?: number } }).usage
      if (usage) {
        stats.input += usage.input ?? 0
        stats.cacheRead += usage.cacheRead ?? 0
        stats.cacheWrite += usage.cacheWrite ?? 0
      }
      const text = response.content.flatMap(block => (block.type === 'text' ? [block.text] : [])).join('\n')
      const firstLine = text.split(/\r?\n/).map(line => line.trim()).find(line => line !== '') ?? ''
      if (/^none\.?$/i.test(firstLine)) {
        recordOutcome('none')
        return
      }
      const parsed = parseNote(text)
      if (!parsed) {
        recordOutcome('failed')
        return
      }
      const key = noteKey(parsed.line)
      if (seen.has(key)) {
        recordOutcome('repeat')
        return
      }
      seen.add(key)
      if (latest !== request) return
      note = parsed
      expanded = false
      renderWidget(ctx)
      recordOutcome('shown')
    } catch {
      // A side request must never interrupt the main conversation.
      if (!request.signal.aborted) recordOutcome('failed')
    }
  }

  pi.on('session_start', (_event, ctx) => {
    stats = newStats()
    updateStatus(ctx)
  })

  pi.on('turn_end', async (event, ctx) => {
    if (!enabled || !ctx.hasUI || note !== undefined || latest !== undefined) return
    const index = event.turnIndex ?? 0
    if (index === 0 || index % REVIEW_EVERY !== 0) return
    const request = new AbortController()
    latest = request
    ctx.ui.setStatus(ID, 'you should know · checking…')
    void runSideRequest(ctx, request).finally(() => {
      if (latest !== request) return
      latest = undefined
      updateStatus(ctx)
    })
  })

  pi.on('session_shutdown', () => {
    const request = latest
    latest = undefined
    request?.abort()
  })

  pi.registerCommand(ID, {
    description: 'Turn the note on or off, or interact with it',
    getArgumentCompletions: prefix => ['on', 'off', 'status', 'more', 'fill', 'dismiss'].filter(item => item.startsWith(prefix)).map(item => ({ value: item, label: item })),
    handler: async (args, ctx) => {
      const command = args.trim().split(/\s+/)[0] || 'status'
      if (command === 'on') {
        enabled = true
        updateStatus(ctx)
        ctx.ui.notify('You should know: on', 'info')
        return
      }
      if (command === 'off') {
        enabled = false
        hideNote(ctx)
        updateStatus(ctx)
        ctx.ui.notify('You should know: off', 'info')
        return
      }
      if (command === 'status') {
        const { model, configured } = sideModel(ctx)
        const source = configured ? 'YSN_PI_MODEL' : 'session model'
        const modelLine = model
          ? `Side model: ${model.provider}/${model.id} (${source}) (effort: low)`
          : configured
            ? `Side model: unavailable (YSN_PI_MODEL=${configured.spec} not found)`
            : 'Side model: unavailable'
        ctx.ui.notify([
          `You should know: ${enabled ? 'on' : 'off'}`,
          modelLine,
          `Checks: ${stats.checks} (${stats.shown} shown, ${stats.none} none, ${stats.repeat} repeat, ${stats.failed} failed)`,
          `Tokens: ${stats.input} input, ${stats.cacheRead} cache read, ${stats.cacheWrite} cache write`,
        ].join('\n'), 'info')
        return
      }
      if (command === 'more') {
        if (!note || expanded) return
        expanded = true
        renderWidget(ctx)
        return
      }
      if (command === 'fill') {
        if (!note || !expanded) {
          ctx.ui.notify('Open the note first (click Open or run /you-should-know more).', 'info')
          return
        }
        fillNote(ctx)
        return
      }
      if (command === 'dismiss') {
        hideNote(ctx)
        return
      }
      ctx.ui.notify('Usage: /you-should-know on|off|status|more|fill|dismiss', 'info')
    },
  })
}
