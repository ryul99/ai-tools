import type { ExtensionAPI, ExtensionContext, Theme } from '@earendil-works/pi-coding-agent'
import { wrapTextWithAnsi } from '@earendil-works/pi-tui'

import { lessonPrompt, parseLesson } from '../lib/core/lesson.ts'
import type { Lesson } from '../lib/core/lesson.ts'
import { createButtonWidget } from '../shared/pi/button-widget.ts'
import { envOverride, findModelBySpec } from '../shared/pi/models.ts'

const ID = 'english-lecturer'
const TIMEOUT_MS = 60_000
const CLOSE_LABEL = '[ Close ]'

interface Stats {
  shown: number
  failed: number
  input: number
  cacheRead: number
  cacheWrite: number
}

function newStats(): Stats {
  return { shown: 0, failed: 0, input: 0, cacheRead: 0, cacheWrite: 0 }
}

function lessonModel(ctx: ExtensionContext) {
  const override = envOverride('ENGLISH_LECTURER_PI_MODEL')
  if (!override) {
    return { model: ctx.model, configured: undefined as { spec: string } | undefined }
  }

  const model = findModelBySpec(ctx.modelRegistry, override)
  return { model, configured: { spec: override } as { spec: string } | undefined }
}

function displayLine(text: string): string {
  return text.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ').trim().slice(0, 300)
}

type ContentLine = { text: string; indent: number }

function buildContentLines(lesson: Lesson | undefined, theme: Theme): ContentLine[] {
  if (!lesson) {
    return [{ text: `${theme.fg('accent', 'English lecturer')}${theme.fg('dim', ' · reviewing your prompt...')}`, indent: 0 }]
  }
  const count = lesson.hasCorrections ? lesson.corrections.length : 0
  const header = `${theme.fg('accent', 'English lecturer')}${theme.fg('dim', count > 0 ? ` · ${count} correction${count === 1 ? '' : 's'}` : ' · no corrections')}`
  if (count === 0) {
    return [
      { text: header, indent: 0 },
      { text: `${theme.fg('dim', 'Tip: ')}${displayLine(lesson.tip)}`, indent: 0 },
    ]
  }
  return [
    { text: header, indent: 0 },
    { text: displayLine(lesson.enhancedPrompt), indent: 0 },
    { text: '', indent: 0 },
    ...lesson.corrections.map(item => ({
      indent: 2,
      text:
        `${theme.fg('dim', `[${item.category}]`)} ` +
        `${theme.fg('error', displayLine(item.original))}` +
        `${theme.fg('dim', ' → ')}` +
        `${theme.fg('success', displayLine(item.suggestion))}` +
        `${theme.fg('dim', ' · ')}${theme.fg('dim', displayLine(item.explanation))}`,
    })),
    { text: `${theme.fg('dim', 'Tip: ')}${displayLine(lesson.tip)}`, indent: 0 },
  ]
}

function createLessonWidget(lesson: Lesson | undefined, theme: Theme, onClose: () => void) {
  return createButtonWidget<'close'>({
    theme,
    buttons: [{ action: 'close', label: CLOSE_LABEL }],
    renderBody: (contentWidth, bodyTheme) => {
      const lines: string[] = []
      for (const { text, indent } of buildContentLines(lesson, bodyTheme)) {
        const indentText = ' '.repeat(indent)
        for (const wrapped of wrapTextWithAnsi(text, Math.max(1, contentWidth - indent))) {
          lines.push(`${indentText}${wrapped}`)
        }
      }
      return lines
    },
    onAction: () => onClose(),
  })
}

export default function (pi: ExtensionAPI) {
  let latest: AbortController | undefined
  let enabled = true
  let stats = newStats()

  function showStatus(ctx: ExtensionContext) {
    const { model, configured } = lessonModel(ctx)
    const source = configured ? 'ENGLISH_LECTURER_PI_MODEL' : 'session model'
    const modelLine = model
      ? `Lesson model: ${model.provider}/${model.id} (${source}) (effort: low)`
      : configured
        ? `Lesson model: unavailable (ENGLISH_LECTURER_PI_MODEL=${configured.spec} not found)`
        : 'Lesson model: unavailable'
    ctx.ui.notify([
      `English lecturer: ${enabled ? 'on' : 'off'}`,
      modelLine,
      `Lessons: ${stats.shown + stats.failed} (${stats.shown} shown, ${stats.failed} failed)`,
      `Tokens: ${stats.input} input, ${stats.cacheRead} cache read, ${stats.cacheWrite} cache write`,
    ].join('\n'), 'info')
  }

  function closeWidget(ctx: ExtensionContext) {
    latest?.abort()
    latest = undefined
    ctx.ui.setWidget(ID, undefined)
  }

  function showWidget(ctx: ExtensionContext, lesson: Lesson | undefined) {
    ctx.ui.setWidget(ID, (_tui, theme) => createLessonWidget(lesson, theme, () => closeWidget(ctx)))
  }

  function setEnabled(value: boolean, ctx: ExtensionContext) {
    enabled = value
    if (!value) {
      closeWidget(ctx)
      ctx.ui.notify('English lecturer: off', 'info')
    } else {
      ctx.ui.notify('English lecturer: on', 'info')
    }
  }

  pi.registerCommand('english-lecturer', {
    description: '/english-lecturer (on/off/status/close)',
    getArgumentCompletions: prefix => ['on', 'off', 'status', 'close']
      .filter(item => item.startsWith(prefix.toLowerCase()))
      .map(item => ({ value: item, label: item })),
    handler: async (args, ctx) => {
      const subcommand = args.trim().split(/\s+/)[0]?.toLowerCase() || 'status'
      if (subcommand === 'on') {
        setEnabled(true, ctx)
      } else if (subcommand === 'off') {
        setEnabled(false, ctx)
      } else if (subcommand === 'close') {
        closeWidget(ctx)
      } else if (subcommand === 'status') {
        showStatus(ctx)
      } else {
        ctx.ui.notify('Usage: /english-lecturer on|off|status|close', 'warning')
      }
    },
  })

  async function teach(ctx: ExtensionContext, text: string, request: AbortController) {
    try {
      const { model } = lessonModel(ctx)
      if (!model) {
        throw new Error('No lesson model available. Check the session model or ENGLISH_LECTURER_PI_MODEL (provider/model-id).')
      }
      const signal = AbortSignal.any([request.signal, AbortSignal.timeout(TIMEOUT_MS)])
      const response = await ctx.modelRegistry.streamSimple(model, {
        messages: [{ role: 'user', content: lessonPrompt(text, 'text'), timestamp: Date.now() }],
      }, { signal, maxTokens: 2_048, reasoning: 'low', cacheRetention: 'none' }).result()
      if (signal.aborted || response.stopReason !== 'stop') {
        throw new Error('The lesson request did not complete.')
      }
      const usage = (response as { usage?: { input?: number, cacheRead?: number, cacheWrite?: number } }).usage
      if (usage) {
        stats.input += usage.input ?? 0
        stats.cacheRead += usage.cacheRead ?? 0
        stats.cacheWrite += usage.cacheWrite ?? 0
      }
      const lesson = parseLesson(response.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n'))
      if (!lesson) {
        throw new Error('The model did not return a lesson.')
      }
      if (latest === request) {
        stats.shown += 1
        showWidget(ctx, lesson)
      }
    } catch (error) {
      if (latest === request) {
        stats.failed += 1
        ctx.ui.setWidget(ID, undefined)
        ctx.ui.notify(`English lecturer: ${error instanceof Error ? error.message : 'Lesson unavailable.'}`, 'warning')
      }
    } finally {
      if (latest === request) {
        latest = undefined
      }
    }
  }

  pi.on('input', (event, ctx) => {
    const text = event.text.trim()
    if (!enabled || !ctx.hasUI || event.source === 'extension' || text === '' || text.startsWith('/')) {
      return
    }
    latest?.abort()
    const request = new AbortController()
    latest = request
    showWidget(ctx, undefined)
    void teach(ctx, text, request)
  })

  pi.on('session_start', () => {
    stats = newStats()
  })

  pi.on('session_shutdown', () => {
    const request = latest
    latest = undefined
    request?.abort()
  })
}
