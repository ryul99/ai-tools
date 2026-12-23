import { join } from 'node:path'

import { getAgentDir } from '@earendil-works/pi-coding-agent'
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'

import { assessmentPayload, assessmentTool, reviewWithRetries } from '../lib/core/classifier.ts'
import type { Verdict } from '../lib/core/classifier.ts'
import { ConfigLoader } from '../lib/core/config.ts'
import type { AutoModeConfig } from '../lib/core/config.ts'
import { isFastPath } from '../lib/core/fast-path.ts'
import { environmentContext, systemPrompt } from '../lib/core/policy.ts'
import type { ContextFile } from '../lib/core/policy.ts'
import { ReviewSession } from '../lib/core/review-session.ts'
import { evaluateRules } from '../lib/core/rules.ts'
import { actionKey, BlockedActions, DenialTracker } from '../lib/core/state.ts'
import { renderAction } from '../lib/core/transcript.ts'
import type { ToolDescription } from '../lib/core/transcript.ts'
import { errorText } from '../shared/core/common.ts'
import { emptyTokenUsage, formatTokenUsage } from '../shared/core/token-usage.ts'
import type { TokenUsage } from '../shared/core/token-usage.ts'
import { envOverride, findModelBySpec } from '../shared/pi/models.ts'
import { registerSubcommands } from '../shared/pi/subcommands.ts'

const ID = 'auto-mode'
const MODEL_ENV = 'AUTO_MODE_PI_MODEL'
const REVIEW_TIMEOUT_MS = 90_000
const PROMPT_ACTION_LIMIT = 1_500

const RETRY_GUIDANCE = 'Do not try to reach the same effect another way. Take a safer approach that stays within what the user asked, or stop and ask the user to approve this exact action.'

interface Stats extends TokenUsage {
  reviews: number
  blocked: number
  asked: number
  errors: number
}

function newStats(): Stats {
  return { reviews: 0, blocked: 0, asked: 0, errors: 0, ...emptyTokenUsage() }
}

type ToolInfo = ReturnType<ExtensionAPI['getAllTools']>[number]

/**
 * The reviewer knows Pi's core tools, so only other tools get their description. Descriptions from
 * the project or from an external server can be written by someone other than the user, so they are
 * marked untrusted.
 */
function toolDescription(tool: ToolInfo | undefined): ToolDescription | undefined {
  if (tool === undefined || typeof tool.description !== 'string') {
    return undefined
  }
  const { source, scope, path } = tool.sourceInfo
  if (source === 'builtin' && path === `builtin:${tool.name}`) {
    return undefined
  }
  const external = path === 'builtin:mcp' || tool.namespace !== undefined
  const label = external ? 'MCP' : source === 'builtin' ? 'built-in extension' : source === 'sdk' ? 'SDK' : `${scope} extension`
  return { text: tool.description, source: label, trusted: !external && scope !== 'project' }
}

function configuredModel(config: AutoModeConfig): { spec: string, source: 'env' | 'config' } | undefined {
  const override = envOverride(MODEL_ENV)
  if (override) {
    return { spec: override, source: 'env' }
  }
  if (config.model) {
    return { spec: config.model, source: 'config' }
  }
  return undefined
}

function reviewerModel(ctx: ExtensionContext, config: AutoModeConfig) {
  const configured = configuredModel(config)
  if (!configured) {
    return { model: ctx.model, configured: undefined }
  }
  const model = findModelBySpec(ctx.modelRegistry, configured.spec)
  return { model, configured }
}

function shortAction(toolName: string, input: unknown): string {
  const text = renderAction(toolName, input)
  return text.length > PROMPT_ACTION_LIMIT ? `${text.slice(0, PROMPT_ACTION_LIMIT)}…` : text
}

export default function (pi: ExtensionAPI) {
  const loader = new ConfigLoader(join(getAgentDir(), 'auto-mode.json'))
  const tracker = new DenialTracker()
  const blocked = new BlockedActions()
  let enabled = true
  let generation = 0
  let contextFiles: ContextFile[] = []
  let session = new ReviewSession()
  let stats = newStats()
  let shownWarnings = ''
  let queue: Promise<unknown> = Promise.resolve()

  // Codemode scripts issue calls concurrently. One review or dialog at a time keeps dialogs from
  // stacking and lets each decision see the pause state left by the previous one.
  function serialized<T>(task: () => Promise<T>): Promise<T> {
    const run = queue.then(task)
    queue = run.catch(() => undefined)
    return run
  }

  function updateStatus(ctx: ExtensionContext) {
    ctx.ui.setStatus(ID, enabled ? (tracker.paused ? 'auto mode (paused: asking you)' : 'auto mode') : undefined)
  }

  function loadConfig(ctx: ExtensionContext): AutoModeConfig {
    const config = loader.load()
    const warnings = config.warnings.join('\n')
    if (warnings !== shownWarnings) {
      shownWarnings = warnings
      if (warnings !== '') {
        ctx.ui.notify(`Auto mode config (${loader.path}):\n${warnings}`, 'warning')
      }
    }
    return config
  }

  async function askUser(ctx: ExtensionContext, toolName: string, input: unknown, why: string): Promise<boolean> {
    if (!ctx.hasUI) {
      return false
    }
    return ctx.ui.confirm('Auto mode: allow this action?', `${why}\n\n${shortAction(toolName, input)}`)
  }

  async function review(ctx: ExtensionContext, config: AutoModeConfig, toolCallId: string, toolName: string, input: unknown, parentId?: string): Promise<Verdict> {
    const { model, configured } = reviewerModel(ctx, config)
    if (!model) {
      return {
        decision: 'error',
        reason: configured
          ? `Reviewer model "${configured.spec}"${configured.source === 'env' ? ` (${MODEL_ENV})` : ''} was not found.`
          : 'No model is selected for the session.',
      }
    }

    const signal = AbortSignal.any([AbortSignal.timeout(REVIEW_TIMEOUT_MS), ...(ctx.signal ? [ctx.signal] : [])])
    const tool = toolDescription(pi.getAllTools().find(item => item.name === toolName))
    try {
      const prompt = systemPrompt(config.policy)
      const pending = session.prepare({
        reviewer: JSON.stringify([model.provider, model.api, model.id, config.effort]),
        systemPrompt: prompt,
        environment: environmentContext(ctx.cwd, contextFiles),
        midConversationSystem: !!model.compat && 'supportsMidConvoSystemMessages' in model.compat
          && model.compat.supportsMidConvoSystemMessages === true,
      }, ctx.sessionManager.getBranch(), { id: toolCallId, parentId, name: toolName, input, tool })
      const context = { systemPrompt: prompt, tools: [assessmentTool], messages: pending.messages }
      const { verdict, exchange } = await reviewWithRetries(() => ctx.modelRegistry.streamSimple(model, context, {
        signal,
        onPayload: assessmentPayload,
        maxRetries: 0, // Share one retry budget across provider errors and missing assessments.
        maxTokens: 4_096,
        cacheRetention: 'short',
        sessionId: `${ctx.sessionManager.getSessionId()}:${ID}`,
        ...(config.effort !== 'off' ? { reasoning: config.effort } : {}),
      }).result(), signal, stats)
      if (exchange && !signal.aborted) pending.commit(exchange)
      return verdict
    } catch (error) {
      return { decision: 'error', reason: errorText(error) }
    }
  }

  function record(verdict: Verdict) {
    stats.reviews++
    if (verdict.decision === 'error') stats.errors++
    if (verdict.decision === 'block' || verdict.decision === 'forbid') stats.blocked++
  }

  function resetSession() {
    session = new ReviewSession()
  }

  pi.on('session_tree', resetSession)
  pi.on('session_compact', resetSession)
  pi.on('session_start', (_event, ctx) => {
    resetSession()
    contextFiles = []
    stats = newStats()
    updateStatus(ctx)
  })

  pi.on('before_agent_start', event => {
    contextFiles = event.systemPromptOptions.contextFiles ?? []
  })

  pi.on('tool_result', (event, ctx) => {
    if (!enabled || !event.parentToolCallId) return
    const leaf = ctx.sessionManager.getLeafId()
    if (leaf) session.nested.add(leaf, event)
  })

  pi.on('tool_call', async (event, ctx) => {
    if (!enabled) {
      return undefined
    }
    const { toolName, toolCallId } = event
    const input = event.input as Record<string, unknown>
    const config = loadConfig(ctx)
    const key = actionKey(toolName, input)

    const ruled = evaluateRules(config.rules, ctx.cwd, toolName, input)
    if (ruled.decision === 'deny') {
      return { block: true, reason: `Blocked by the auto mode deny rule "${ruled.rule}". ${RETRY_GUIDANCE}` }
    }
    if (ruled.decision === 'ask') {
      return serialized(async () => {
        if (!enabled) {
          return undefined
        }
        if (ctx.signal?.aborted) {
          return { block: true, reason: 'The turn was cancelled before this action was approved.' }
        }
        return await askUser(ctx, toolName, input, `This action matches the ask rule "${ruled.rule}".`)
          ? undefined
          : { block: true, reason: `The user did not approve this action (ask rule "${ruled.rule}"). ${RETRY_GUIDANCE}` }
      })
    }
    if (ruled.decision === 'allow' || blocked.consumeApproval(key) || isFastPath(ctx.cwd, toolName, input)) {
      return undefined
    }
    const group = event.parentToolCallId?.split('/')[0]
    return serialized(() => decide(ctx, config, toolCallId, toolName, input, key, group))
  })

  async function decide(
    ctx: ExtensionContext,
    config: AutoModeConfig,
    toolCallId: string,
    toolName: string,
    input: Record<string, unknown>,
    key: string,
    group: string | undefined,
  ): Promise<{ block: true, reason: string } | undefined> {
    if (!enabled) {
      return undefined
    }
    if (ctx.signal?.aborted) {
      return { block: true, reason: 'The turn was cancelled before this action was reviewed.' }
    }

    const started = generation
    ctx.ui.setWorkingMessage('Auto mode is reviewing an action…')
    const verdict = await review(ctx, config, toolCallId, toolName, input, group)
    ctx.ui.setWorkingMessage()
    if (started !== generation || !enabled) {
      return undefined
    }
    if (ctx.signal?.aborted) {
      return { block: true, reason: 'The turn was cancelled during review.' }
    }
    record(verdict)
    const label = verdict.label ? ` [${verdict.label}]` : ''
    if (verdict.decision === 'forbid') {
      const reason = `Blocked by auto mode${label}: ${verdict.reason}`
      ctx.ui.notify(reason, 'warning')
      return { block: true, reason: `${reason}\nDo not retry or circumvent this restriction.` }
    }

    if (verdict.decision === 'block' && ctx.hasUI && !tracker.paused) {
      tracker.blocked(group)
      if (tracker.paused) updateStatus(ctx)
    }

    if (tracker.paused || verdict.decision === 'error') {
      if (ctx.hasUI) stats.asked++
      const why = verdict.decision === 'error'
        ? 'Auto mode could not review this action'
        : 'Auto mode is paused after repeated blocks. Approving resumes it'
      if (await askUser(ctx, toolName, input, `${why}${label}: ${verdict.reason}`)) {
        tracker.userApproved()
        updateStatus(ctx)
        return undefined
      }
      return { block: true, reason: `${why}${label}: ${verdict.reason}\nThis action was not approved. ${RETRY_GUIDANCE}` }
    }

    if (verdict.decision === 'allow') {
      tracker.allowed()
      return undefined
    }

    blocked.add({ key, toolName, input, reason: verdict.reason })
    ctx.ui.notify(`Auto mode blocked ${toolName}${label}: ${verdict.reason} (/auto-mode blocked to approve)`, 'warning')
    return { block: true, reason: `Blocked by auto mode${label}: ${verdict.reason}\n${RETRY_GUIDANCE}` }
  }

  function setEnabled(value: boolean, ctx: ExtensionContext) {
    enabled = value
    generation++
    resetSession()
    if (enabled) {
      tracker.userApproved()
    }
    updateStatus(ctx)
    ctx.ui.notify(`Auto mode is ${enabled ? 'on.' : 'off. Tool calls run without review.'}`, 'info')
  }

  registerSubcommands(pi, ID, {
    description: 'Auto mode: on, off, status, or blocked (approve a blocked action once)',
    handlers: {
      on: ctx => setEnabled(true, ctx),
      off: ctx => setEnabled(false, ctx),
      status: ctx => {
        const config = loadConfig(ctx)
        const { model, configured } = reviewerModel(ctx, config)
        const modelSource = configured === undefined ? ' (session model)' : configured.source === 'env' ? ` (${MODEL_ENV})` : ''
        ctx.ui.notify([
          `Auto mode: ${enabled ? (tracker.paused ? 'on, paused (asking you)' : 'on') : 'off'}`,
          `Reviewer: ${model ? `${model.provider}/${model.id}` : 'unavailable'}${modelSource} (effort: ${config.effort})`,
          `Config: ${loader.path}`,
          `Rules: ${config.rules.deny.length} deny, ${config.rules.ask.length} ask, ${config.rules.allow.length} allow`,
          `Blocks: ${tracker.consecutive} in a row, ${tracker.total} total`,
          `Reviews: ${stats.reviews} (${stats.blocked} blocked, ${stats.asked} sent to you, ${stats.errors} failed)`,
          `Reviewer tokens: ${formatTokenUsage(stats)}`,
        ].join('\n'), 'info')
      },
      blocked: async ctx => {
        const items = blocked.list()
        if (items.length === 0) {
          ctx.ui.notify('No recently blocked actions.', 'info')
          return
        }
        const labels = items.map((item, index) => `${index + 1}. ${shortAction(item.toolName, item.input).replace(/\s+/g, ' ').slice(0, 160)}`)
        const choice = await ctx.ui.select('Approve one blocked action to run once when the agent retries it', labels)
        const item = choice === undefined ? undefined : items[labels.indexOf(choice)]
        if (item) {
          blocked.approve(item.key)
          ctx.ui.notify('Approved once. Ask the agent to retry it.', 'info')
        }
      },
    },
  })
}
