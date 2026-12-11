import { randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'

import { convertToLlm, getAgentDir } from '@earendil-works/pi-coding-agent'
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import type { Usage } from '@earendil-works/pi-ai'
import { wrapTextWithAnsi } from '@earendil-works/pi-tui'

import { NoteHistory } from './history.ts'
import { buildReview, extendSnapshot, extendsProjection, fingerprint, isRepeat, lastAssistant, MODEL_ENV, parseNote, reviewModel, reviewOptions, reviewPolicy, truncate } from './review.ts'
import type { ContextSnapshot, Feedback, Note, NoteRecord } from './review.ts'
import { addTokenUsage, emptyTokenUsage, formatTokenUsage } from '../shared/core/token-usage.ts'
import type { TokenUsage } from '../shared/core/token-usage.ts'
import { createButtonWidget } from '../shared/pi/button-widget.ts'
import { modelStatusLine } from '../shared/pi/models.ts'
import { registerSubcommands } from '../shared/pi/subcommands.ts'

const ID = 'you-should-know'
const TIMEOUT_MS = 120_000
const WIDGET_LINE_CHARS = 180

interface Stats extends TokenUsage {
  checks: number
  shown: number
  none: number
  repeat: number
  failed: number
  skipped: number
  storageFailed: number
}

function newStats(): Stats {
  return { checks: 0, shown: 0, none: 0, repeat: 0, failed: 0, skipped: 0, storageFailed: 0, ...emptyTokenUsage() }
}

type ButtonAction = 'open' | 'fill' | 'dismiss'

function sentenceList(detail: string): string[] {
  return detail.split(/(?<=[.!?])\s+/).map(sentence => sentence.trim()).filter(Boolean).slice(0, 3)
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
  let note: NoteRecord | undefined
  let expanded = false
  let stats = newStats()
  let history: NoteHistory | undefined
  let snapshot: ContextSnapshot | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let turns = 0
  let lastCheckAt = Date.now()
  let lastChecked: string | undefined
  let policy = { intervalMs: 60_000, minTurns: 5 }
  let configurationError: string | undefined
  let pending: ContextSnapshot | undefined
  let lastSelection: ReturnType<typeof reviewModel> | undefined

  function recordOutcome(kind: 'shown' | 'none' | 'repeat' | 'failed') {
    stats.checks += 1
    stats[kind] += 1
  }

  function updateStatus(ctx: ExtensionContext) {
    ctx.ui.setStatus(ID, enabled ? 'you should know' : undefined)
  }

  function cancelCheck() {
    latest?.abort()
    latest = undefined
    if (timer) clearTimeout(timer)
    timer = undefined
    pending = undefined
  }

  function clearNote(ctx: ExtensionContext) {
    note = undefined
    expanded = false
    ctx.ui.setWidget(ID, undefined)
  }

  function feedback(kind: Feedback) {
    if (!note || !history) return
    note = { ...note, feedback: kind, updatedAt: Date.now() }
    const currentStats = stats
    void history.save(note).catch(() => { currentStats.storageFailed += 1 })
  }

  function openNote(ctx: ExtensionContext) {
    if (!note || expanded) return
    feedback('opened')
    expanded = true
    renderWidget(ctx)
  }

  function handleWidgetAction(ctx: ExtensionContext, action: ButtonAction) {
    if (action === 'open') {
      openNote(ctx)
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
    feedback('known')
    cancelCheck()
    clearNote(ctx)
    updateStatus(ctx)
  }

  function fillNote(ctx: ExtensionContext) {
    if (!note) return
    const draft = ctx.ui.getEditorText() ?? ''
    if (draft.trim() !== '') {
      ctx.ui.notify('The prompt box has text in it. Clear it, then click Fill again.', 'warning')
      return
    }
    ctx.ui.setEditorText(quoteText(note))
    feedback('useful')
    clearNote(ctx)
  }

  function projection(ctx: ExtensionContext) {
    return convertToLlm(ctx.sessionManager.buildSessionProjection().messages)
  }

  async function runSideRequest(ctx: ExtensionContext, request: AbortController, input: ContextSnapshot, store: NoteHistory) {
    const sessionId = ctx.sessionManager.getSessionId()
    const selection = reviewModel(ctx, lastAssistant(input.messages))
    lastSelection = selection
    const current = () => latest === request && !request.signal.aborted &&
      ctx.sessionManager.getSessionId() === sessionId && extendsProjection(projection(ctx), input.projection)
    try {
      const recent = await store.load()
      if (!current()) return
      if (!selection.model) throw new Error('Side model unavailable')
      const settings = pi.getSettings()
      const signals = [request.signal, AbortSignal.timeout(TIMEOUT_MS)]
      if (ctx.signal) signals.push(ctx.signal)
      const signal = AbortSignal.any(signals)
      const options = reviewOptions(selection, settings, sessionId, signal)
      const review = buildReview(input.messages, recent, selection.model, options, settings)
      if (!review) {
        stats.skipped += 1
        return
      }
      const response = await ctx.modelRegistry.streamSimple(selection.model, { messages: review.messages }, options).result()
      if (!current()) return
      addTokenUsage(stats, response.usage)
      const accounting = pi as ExtensionAPI & { appendUsage?: (record: { kind: string; provider: string; model: string; usage: Usage }) => void }
      accounting.appendUsage?.({ kind: ID, provider: response.provider, model: response.model, usage: response.usage })
      if (signal.aborted) {
        recordOutcome('failed')
        return
      }
      if (response.stopReason !== 'stop' || response.content.some(block => block.type === 'toolCall')) throw new Error('Invalid side response')
      const text = response.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n')
      const parsed = parseNote(text, review.evidenceContext)
      if (!parsed) {
        recordOutcome('none')
        return
      }
      // Another session may have dismissed this topic while the model was reviewing it.
      const updated = await store.load()
      if (!current()) return
      if (isRepeat(parsed, updated)) {
        recordOutcome('repeat')
        return
      }
      const now = Date.now()
      note = { ...parsed, id: randomUUID(), sessionId, createdAt: now, updatedAt: now, feedback: 'shown' }
      expanded = false
      feedback('shown')
      renderWidget(ctx)
      recordOutcome('shown')
    } catch {
      // Background failures stay out of the conversation; status retains their count.
      if (latest === request && !request.signal.aborted) recordOutcome('failed')
    }
  }

  function maybeCheck(ctx: ExtensionContext) {
    if (!enabled || !ctx.hasUI || configurationError || !history || !pending || note || latest || turns < policy.minTurns) return
    const wait = policy.intervalMs - (Date.now() - lastCheckAt)
    if (wait > 0) {
      if (!timer) timer = setTimeout(() => { timer = undefined; maybeCheck(ctx) }, wait).unref()
      return
    }
    const input = pending
    const key = fingerprint(input.messages)
    if (key === lastChecked) return
    if (timer) clearTimeout(timer)
    timer = undefined
    lastChecked = key
    lastCheckAt = Date.now()
    turns = 0
    pending = undefined
    const request = new AbortController()
    latest = request
    ctx.ui.setStatus(ID, 'you should know · checking…')
    void runSideRequest(ctx, request, input, history).finally(() => {
      if (latest !== request) return
      latest = undefined
      updateStatus(ctx)
      maybeCheck(ctx)
    })
  }

  function resetContext(ctx: ExtensionContext) {
    cancelCheck()
    snapshot = undefined
    turns = 0
    lastChecked = undefined
    lastSelection = undefined
    lastCheckAt = Date.now()
    clearNote(ctx)
    updateStatus(ctx)
  }

  pi.on('session_start', (_event, ctx) => {
    stats = newStats()
    resetContext(ctx)
    try {
      policy = reviewPolicy()
      history = new NoteHistory(getAgentDir(), realpathSync(ctx.cwd))
      configurationError = undefined
    } catch {
      history = undefined
      configurationError = 'Invalid review configuration or unavailable project directory'
    }
  })

  pi.on('context_with_system', (event, ctx) => {
    if (!enabled || !ctx.hasUI) return
    snapshot = { messages: structuredClone(convertToLlm(event.messages)), projection: structuredClone(projection(ctx)) }
  })

  pi.on('turn_end', (event, ctx) => {
    if (!enabled || !ctx.hasUI || event.outcome !== 'completed' || !snapshot) return
    const messages = extendSnapshot(snapshot, event.context.llmMessages)
    if (!messages) { pending = undefined; return }
    turns += 1
    pending = { messages, projection: structuredClone(event.context.llmMessages) }
    maybeCheck(ctx)
  })

  pi.on('before_agent_start', (_event, ctx) => {
    cancelCheck()
    snapshot = undefined
    updateStatus(ctx)
  })
  pi.on('session_tree', (_event, ctx) => resetContext(ctx))
  pi.on('session_compact', (_event, ctx) => resetContext(ctx))
  pi.on('model_select', (_event, ctx) => resetContext(ctx))
  pi.on('thinking_level_select', (_event, ctx) => resetContext(ctx))
  pi.on('agent_settled', (event, ctx) => {
    if (event.aborted) { cancelCheck(); updateStatus(ctx) }
  })
  pi.on('session_shutdown', async () => {
    cancelCheck()
    snapshot = undefined
    await history?.flush().catch(() => { stats.storageFailed += 1 })
  })

  registerSubcommands(pi, ID, {
    description: 'Turn the note on or off, or interact with it',
    handlers: {
      on: ctx => {
        enabled = true
        updateStatus(ctx)
        ctx.ui.notify('You should know: on', 'info')
      },
      off: ctx => {
        enabled = false
        cancelCheck()
        snapshot = undefined
        clearNote(ctx)
        updateStatus(ctx)
        ctx.ui.notify('You should know: off', 'info')
      },
      status: ctx => {
        const selection = lastSelection ?? reviewModel(ctx)
        ctx.ui.notify([
          `You should know: ${enabled ? 'on' : 'off'}`,
          modelStatusLine('Side model', MODEL_ENV, selection, selection.effort),
          `Checks: ${stats.checks} (${stats.shown} shown, ${stats.none} none, ${stats.repeat} repeat, ${stats.failed} failed)`,
          `Skipped: ${stats.skipped}; history write failures: ${stats.storageFailed}`,
          `Schedule: ${policy.minTurns} new turns and ${policy.intervalMs / 1_000}s between checks`,
          `Tokens: ${formatTokenUsage(stats)}`,
          ...(configurationError ? [configurationError] : []),
        ].join('\n'), 'info')
      },
      more: openNote,
      fill: ctx => {
        if (!note || !expanded) {
          ctx.ui.notify('Open the note first (click Open or run /you-should-know more).', 'info')
          return
        }
        fillNote(ctx)
      },
      dismiss: hideNote,
    },
  })
}
