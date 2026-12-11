import type { ExtensionAPI, ExtensionContext, Theme } from '@earendil-works/pi-coding-agent'
import { wrapTextWithAnsi } from '@earendil-works/pi-tui'

import { lessonPrompt, parseLesson } from '../shared/core/english-lecturer/lesson.ts'
import type { Lesson } from '../shared/core/english-lecturer/lesson.ts'
import { createButtonWidget } from '../shared/pi/button-widget.ts'
import { addTokenUsage, emptyTokenUsage, formatTokenUsage } from '../shared/core/token-usage.ts'
import type { TokenUsage } from '../shared/core/token-usage.ts'
import { modelStatusLine, resolveModel } from '../shared/pi/models.ts'
import { registerSubcommands } from '../shared/pi/subcommands.ts'

const ID = 'english-lecturer'
const MODEL_ENV = 'ENGLISH_LECTURER_PI_MODEL'
const TIMEOUT_MS = 60_000
const CLOSE_LABEL = '[ Close ]'

interface Stats extends TokenUsage {
  shown: number
  failed: number
}

function newStats(): Stats {
  return { shown: 0, failed: 0, ...emptyTokenUsage() }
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
    ctx.ui.notify([
      `English lecturer: ${enabled ? 'on' : 'off'}`,
      modelStatusLine('Lesson model', MODEL_ENV, resolveModel(ctx, MODEL_ENV), 'low'),
      `Lessons: ${stats.shown + stats.failed} (${stats.shown} shown, ${stats.failed} failed)`,
      `Tokens: ${formatTokenUsage(stats)}`,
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

  registerSubcommands(pi, ID, {
    description: '/english-lecturer (on/off/status/close)',
    handlers: {
      on: ctx => setEnabled(true, ctx),
      off: ctx => setEnabled(false, ctx),
      status: showStatus,
      close: closeWidget,
    },
  })

  async function teach(ctx: ExtensionContext, text: string, request: AbortController) {
    try {
      const { model } = resolveModel(ctx, MODEL_ENV)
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
      addTokenUsage(stats, (response as { usage?: Partial<TokenUsage> }).usage)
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
