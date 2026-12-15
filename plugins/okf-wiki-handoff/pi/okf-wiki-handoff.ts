import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { convertToLlm, getAgentDir, SessionManager, SettingsManager, truncateHead, withFileMutationQueue } from '@earendil-works/pi-coding-agent'
import type { ExtensionAPI, ExtensionContext, SessionProjection } from '@earendil-works/pi-coding-agent'
import type { Message } from '@earendil-works/pi-ai'
import { Type } from 'typebox'

import { BUNDLE_NAME, DEFAULT_REMIND_TOKENS, errorText, HANDOFF_DIR, isFreshForReset, isRecord, MARKER, nameConcept, noteConcept, noteName, parsePositive, projectKey, SLUG_PATTERN } from '../shared/core/okf-wiki-handoff/common.ts'
import { HISTORY_TOOLS, historyNoteIndex, runHistoryTool } from '../shared/core/okf-wiki-handoff/history.ts'
import type { HistoryToolName, Locator } from '../shared/core/okf-wiki-handoff/history.ts'
import { childLineage, rootLineage } from '../shared/core/okf-wiki-handoff/lineage.ts'
import type { HandoffLineage } from '../shared/core/okf-wiki-handoff/lineage.ts'
import { EDITS_PROPERTY, editNote, ensureNote, lineageIndex, MAX_SEARCH_RESULTS, NOTE_UPKEEP, noteText, ownedNote, ownNoteText, parseEdits, readNoteMetadata, savedText, searchNotesText, writeNote } from '../shared/core/okf-wiki-handoff/notes.ts'
import type { LineageIndex, NoteObservations, Store } from '../shared/core/okf-wiki-handoff/notes.ts'
import { locateOkf, OKF_MIN_VERSION, OKF_SOURCE } from '../shared/core/okf-wiki-handoff/okf_cli.ts'
import type { OkfCommand } from '../shared/core/okf-wiki-handoff/okf_cli.ts'
import { registerTool } from '../shared/pi/tools.ts'
import { createNodeHost, runCommand } from '../lib/node-host.ts'

import { CONTINUE_PROMPT, DEFAULT_MARGIN_PERCENT, WRITE_TOOL, handoffSummary, keptHistory, refreshNote } from './compaction.ts'

const ID = 'okf-wiki-handoff'
const MISSING_OKF = `Install okf ${OKF_MIN_VERSION} or newer with \`uv tool install ${OKF_SOURCE}\`, then reload Pi to enable handoff notes.`

function hash(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 16)
}

function piProjectKey(cwd: string): string {
  return `${projectKey(cwd).slice(0, 96)}-${hash(cwd)}`
}

function piSessionSlug(id: string): string {
  return SLUG_PATTERN.test(id) ? id : `session-${hash(id)}`
}

function conceptFor(key: string, id: string): string {
  return noteConcept(`${HANDOFF_DIR}/${key}`, piSessionSlug(id))
}

function currentConcept(ctx: ExtensionContext): string {
  if (!ctx.sessionManager.getSessionFile()) {
    throw new Error('The current Pi session is not persisted, so it has no handoff note.')
  }

  return conceptFor(piProjectKey(ctx.cwd), ctx.sessionManager.getSessionId())
}

function locatorFor(ctx: ExtensionContext, index: LineageIndex, principal: HandoffLineage, signal?: AbortSignal): Locator {
  const sm = ctx.sessionManager
  const root = join(getAgentDir(), 'sessions')

  return {
    kind: 'pi', root, key: piProjectKey(ctx.cwd), sessionId: sm.getSessionId(),
    canRead: (sessionId, agentId) => index.canReadTranscript(principal, sessionId, agentId),
    async listSessions(scope) {
      const sessions = scope === 'all'
        ? await SessionManager.listAll(undefined, signal)
        : await SessionManager.list(ctx.cwd, sm.getSessionDir(), undefined, signal)
      const found = sessions.filter(info => scope === 'all' || info.cwd === ctx.cwd).map(info => ({
        id: info.id, path: info.path, mtimeMs: info.modified.getTime(),
        key: piProjectKey(info.cwd), project: info.cwd,
      }))
      const path = sm.getSessionFile()
      const mtimeMs = path ? await host.mtimeMs(path) : undefined
      if (path && mtimeMs !== undefined && !found.some(info => info.path === path)) {
        found.push({ id: sm.getSessionId(), path, mtimeMs, key: piProjectKey(ctx.cwd), project: ctx.cwd })
      }

      return found
    },
  }
}

const host = createNodeHost()

type ChildExtensionRegistration = { dispose(): void }
type RegisterRequiredChildExtensions = (input: {
  sessionId: string
  extensions: readonly { id: string; path: string }[]
  requireForAllRunners?: boolean
}) => ChildExtensionRegistration

async function childExtensionRegistrar(): Promise<RegisterRequiredChildExtensions | undefined> {
  let moduleUrl: string | undefined
  try {
    moduleUrl = import.meta.resolve('pi-subagents/required-child-extensions')
  } catch {
    const packageEntry = join(getAgentDir(), 'npm', 'node_modules', 'pi-subagents', 'bundle', 'required-child-extensions.js')
    if (existsSync(packageEntry)) {
      moduleUrl = pathToFileURL(packageEntry).href
    }
  }
  if (moduleUrl === undefined) {
    return undefined
  }
  const module: unknown = await import(moduleUrl)
  if (!isRecord(module) || typeof module.registerRequiredChildExtensions !== 'function') {
    return undefined
  }

  return module.registerRequiredChildExtensions as RegisterRequiredChildExtensions
}

async function parentSession(ctx: ExtensionContext): Promise<{ id: string; cwd?: string } | undefined> {
  const parentPath = ctx.sessionManager.getHeader()?.parentSession
  if (parentPath !== undefined) {
    const line = (await host.readLines(parentPath, 1, 1))[0]
    if (line !== undefined) {
      try {
        const header: unknown = JSON.parse(line)
        if (isRecord(header) && header.type === 'session' && typeof header.id === 'string' && header.id.trim() !== '') {
          return {
            id: header.id,
            ...(typeof header.cwd === 'string' && header.cwd !== '' ? { cwd: header.cwd } : {}),
          }
        }
      } catch {
        // The environment fallback below is available to detached native children.
      }
    }
  }
  const fallback = process.env.PI_SUBAGENT_PARENT_SESSION?.trim()

  if (fallback) return { id: fallback }
  if (parentPath !== undefined) throw new Error('Cannot identify the parent Pi session.')
  return undefined
}

function toolText(text: string) {
  return { content: [{ type: 'text' as const, text }], details: undefined }
}

function limitedText(text: string) {
  const truncated = truncateHead(text)

  return toolText(truncated.truncated ? `${truncated.content}\n[Output truncated; narrow your request.]` : text)
}

function noteBody(text: string | undefined): string {
  if (text === undefined || text.trim() === '') {
    throw new Error('The note text must not be blank.')
  }

  return text
}

export default function (pi: Pick<ExtensionAPI, 'on' | 'registerTool' | 'getActiveTools'>) {
  let okf: OkfCommand | undefined
  let okfError = MISSING_OKF
  const observations: NoteObservations = new Map()
  const store: Store = {
    observations,
    host: createNodeHost(async () => okf),
    root: join(getAgentDir(), BUNDLE_NAME),
    generatedBy: `process:${ID}`,
  }
  let reset: 'requested' | 'compacted' | undefined
  let currentLineage: HandoffLineage | undefined
  let maintenanceContext: Message[] | undefined
  let childExtensionRegistration: ChildExtensionRegistration | undefined
  let noteBaseline: number | undefined
  let remindedAt: number | undefined
  let urgentSent = false
  const reminderInterval = parsePositive(process.env.OKF_HANDOFF_REMIND_TOKENS, DEFAULT_REMIND_TOKENS)
  const margin = parsePositive(process.env.OKF_HANDOFF_MARGIN_PERCENT, DEFAULT_MARGIN_PERCENT)
  const marginPercent = margin < 100 ? margin : DEFAULT_MARGIN_PERCENT

  function requireOkf() {
    if (!okf) {
      throw new Error(okfError)
    }
  }

  function enabled(ctx: ExtensionContext) {
    return !!okf && !!ctx.sessionManager.getSessionFile() && pi.getActiveTools().includes(WRITE_TOOL)
  }

  function startWindow() {
    maintenanceContext = undefined
    noteBaseline = undefined
    remindedAt = undefined
    urgentSent = false
  }

  function mutate<T>(change: () => Promise<T>) {
    return withFileMutationQueue(join(store.root, 'index.md'), change)
  }

  function save(concept: string, options: Parameters<typeof writeNote>[2]) {
    return mutate(() => writeNote(store, concept, options))
  }

  async function establishLineage(ctx: ExtensionContext): Promise<HandoffLineage> {
    requireOkf()
    const sessionId = ctx.sessionManager.getSessionId()
    if (currentLineage?.session_id === sessionId) {
      return currentLineage
    }
    const parentInfo = await parentSession(ctx)
    let expected: HandoffLineage
    if (parentInfo === undefined) {
      expected = rootLineage('pi', sessionId)
    } else {
      const candidates = parentInfo.cwd === undefined
        ? [...(await lineageIndex(store, { sessionSlugs: [piSessionSlug(parentInfo.id)] })).byConcept.values()].filter(candidate =>
            candidate.host === 'pi' &&
            candidate.session_id === parentInfo.id &&
            candidate.transcript.kind === 'pi' &&
            candidate.transcript.session_id === parentInfo.id,
          )
        : [(await readNoteMetadata(store, conceptFor(piProjectKey(parentInfo.cwd), parentInfo.id)).catch(() => undefined))?.lineage].filter(
            (candidate): candidate is HandoffLineage => candidate !== undefined,
          )
      const parent = candidates.length === 1 ? candidates[0] : undefined
      if (
        parent === undefined ||
        parent.host !== 'pi' ||
        parent.session_id !== parentInfo.id ||
        parent.transcript.kind !== 'pi' ||
        parent.transcript.session_id !== parentInfo.id
      ) {
        throw new Error(`The parent Pi session ${parentInfo.id} has no unique valid handoff lineage.`)
      }
      expected = childLineage(parent, sessionId, { kind: 'pi', session_id: sessionId })
    }
    const concept = currentConcept(ctx)
    await mutate(() => ensureNote(store, concept, { lineage: expected }))
    currentLineage = expected

    return expected
  }

  function noteUpdated(ctx: ExtensionContext) {
    noteBaseline = ctx.getContextUsage()?.tokens ?? noteBaseline
    remindedAt = undefined
    urgentSent = false
  }

  async function noteForCompaction(
    ctx: ExtensionContext,
    projection: SessionProjection,
    options: { isReset: boolean; instructions?: string; signal?: AbortSignal },
  ) {
    const concept = currentConcept(ctx)
    const lineage = await establishLineage(ctx)
    const { checked, body: current } = await ownedNote(store, concept, lineage)
    if (options.isReset && current && isFreshForReset(ctx.getContextUsage()?.tokens ?? undefined, noteBaseline)) {
      return { body: current, usage: undefined, fallback: false }
    }

    try {
      const plan = await refreshNote(ctx, projection, {
        ...options, current, context: maintenanceContext, isChild: lineage.parent_session_id !== undefined,
      })
      await save(concept, { ...plan, lineage, checked })
      return { ...plan, fallback: false }
    } catch (error) {
      if (options.signal?.aborted) throw error
      // The note or its owner may have changed while the model was working.
      const latest = await ownedNote(store, concept, lineage)
      if (!latest.body) throw error
      const reason = latest.checked.identity === checked.identity ? errorText(error) : 'The note changed during compaction.'
      ctx.ui.notify(`${MARKER} Using the latest saved note: ${reason}`, 'warning')
      return { body: latest.body, usage: undefined, fallback: true }
    }
  }

  function contextLimits(ctx: ExtensionContext) {
    const usage = ctx.getContextUsage()
    if (!usage) return undefined
    const { enabled, reserveTokens } = SettingsManager.create(ctx.cwd, getAgentDir(), {
      projectTrusted: ctx.isProjectTrusted(),
    }).getCompactionSettings(ctx.model)
    return { ...usage, compactAt: enabled ? usage.contextWindow - reserveTokens : undefined }
  }

  pi.on('session_start', async (_event, ctx) => {
    observations.clear()
    currentLineage = undefined
    reset = undefined
    startWindow()
    okf = undefined
    okfError = MISSING_OKF
    try {
      okf = await locateOkf(runCommand)
    } catch (error) {
      okfError = errorText(error)
    }
    if (!okf && ctx.hasUI && pi.getActiveTools().includes(WRITE_TOOL)) {
      ctx.ui.notify(`${MARKER} ${okfError}`, 'warning')
    }
    childExtensionRegistration?.dispose()
    childExtensionRegistration = undefined
    try {
      const register = await childExtensionRegistrar()
      if (register !== undefined) {
        childExtensionRegistration = register({
          sessionId: ctx.sessionManager.getSessionId(),
          extensions: [{ id: ID, path: fileURLToPath(import.meta.url) }],
          requireForAllRunners: false,
        })
      }
    } catch (error) {
      if (ctx.hasUI) ctx.ui.notify(`${MARKER} Could not require handoff support in native child sessions: ${errorText(error)}`, 'warning')
    }
    if (okf && ctx.sessionManager.getSessionFile()) {
      try {
        await establishLineage(ctx)
      } catch (error) {
        if (ctx.hasUI) ctx.ui.notify(`${MARKER} Could not establish this session's handoff lineage: ${errorText(error)}`, 'warning')
      }
    }
  })

  pi.on('session_shutdown', () => {
    childExtensionRegistration?.dispose()
    childExtensionRegistration = undefined
  })
  pi.on('session_tree', () => {
    observations.clear()
    currentLineage = undefined
    reset = undefined
    startWindow()
  })
  pi.on('session_compact', event => {
    // Threshold compaction can run after the status line, before agent_before_settle.
    reset = reset && event.reason !== 'manual' ? 'compacted' : undefined
    startWindow()
  })
  pi.on('context_with_system', (event, ctx) => {
    maintenanceContext = enabled(ctx) ? convertToLlm(event.messages) : undefined
  })
  pi.on('message_end', (event, ctx) => {
    // Between tool turns Pi already continues in the compacted window.
    if (reset === 'compacted' && event.message.role === 'assistant') reset = undefined
    if (maintenanceContext === undefined) return
    if (!enabled(ctx)) {
      maintenanceContext = undefined
      return
    }
    maintenanceContext.push(...convertToLlm([event.message]))
  })
  pi.on('agent_settled', () => { reset = undefined })

  pi.on('before_agent_start', async (event, ctx) => {
    if (!enabled(ctx)) return
    try {
      await establishLineage(ctx)
    } catch (error) {
      ctx.ui.notify(`${MARKER} Handoff access is disabled because lineage validation failed: ${errorText(error)}`, 'warning')
      return
    }
    const tools = pi.getActiveTools()
    const guidance = [
      `After compaction, you resume from \`${noteName(currentConcept(ctx))}\`. The original messages stay in the transcript.`,
    ]
    if (currentLineage?.parent_session_id) guidance.push('Continue the delegated task after compaction. Send the final result to your parent agent.')
    guidance.push(`Keep the note current in the conversation's language with handoff_write. ${NOTE_UPKEEP}`)
    if (tools.includes('handoff_edit')) guidance.push('Use handoff_edit to revise the note.')
    if (tools.includes('handoff_read')) guidance.push('Use handoff_read to review the note.')
    if (tools.includes('context_remaining')) guidance.push('Check context_remaining before long steps.')
    if (tools.includes('new_context')) {
      guidance.push('When space runs low, stop at a good point. Update the note, call new_context, and end with a one-line status. Work resumes automatically.')
    }
    event.systemPromptOptions.sections[ID] = `# Context management\n\n${guidance.join('\n\n')}`
  })

  pi.on('session_before_compact', async (event, ctx) => {
    if (!enabled(ctx)) return
    try {
      const projection = ctx.sessionManager.buildSessionProjection()
      const { tokensBefore, firstKeptEntryId } = event.preparation
      const note = await noteForCompaction(ctx, projection, {
        isReset: false, instructions: event.customInstructions, signal: event.signal,
      })
      event.signal.throwIfAborted()
      const kept = note.fallback ? keptHistory(projection, firstKeptEntryId, ctx.model?.contextWindow) : undefined
      return { compaction: {
        summary: handoffSummary(note.body, kept?.prompt),
        // Pi forwards this to appendCompaction, where null keeps no history despite the hook's string-only type.
        firstKeptEntryId: (kept?.firstKeptEntryId ?? null) as string,
        tokensBefore, usage: note.usage, details: { handoff: ID },
      } }
    } catch (error) {
      if (!event.signal.aborted) ctx.ui.notify(`${MARKER} Using Pi's default compaction: ${errorText(error)}`, 'warning')
    }
  })

  pi.on('agent_before_settle', async (event, ctx) => {
    if (!reset) return
    const compacted = reset === 'compacted'
    reset = undefined
    if (event.outcome !== 'completed' || ctx.signal?.aborted || !enabled(ctx)) return
    const resume = {
      type: 'custom_message' as const, customType: ID, display: false,
      content: compacted ? `${MARKER} The context has already been compacted. Continue the task without another reset.` : CONTINUE_PROMPT,
    }
    if (compacted) return { entries: [...event.entries, resume], continue: true }
    try {
      const signal = ctx.signal
      const note = await noteForCompaction(ctx, ctx.sessionManager.buildSessionProjection(), {
        isReset: true, signal,
      })
      signal?.throwIfAborted()
      startWindow()
      return { entries: [...event.entries, {
        type: 'compaction', firstKeptEntryId: null, summary: handoffSummary(note.body), usage: note.usage,
        details: { handoff: ID },
      }, resume], continue: true }
    } catch (error) {
      ctx.ui.notify(`${MARKER} Could not start a fresh context: ${errorText(error)}`, 'warning')
      if (currentLineage?.parent_session_id && !ctx.signal?.aborted) {
        // A child's one-line status must not become the result of the delegated task.
        return { entries: [...event.entries, {
          ...resume,
          content: `${MARKER} The reset failed. Continue in this context and return the final result to your parent agent. Do not retry the reset.`,
        }], continue: true }
      }
    }
  })

  pi.on('turn_end', (event, ctx) => {
    if (event.outcome !== 'completed' || !enabled(ctx) || reset) return
    const tokens = ctx.getContextUsage()?.tokens
    if (tokens == null) return
    noteBaseline = Math.min(noteBaseline ?? tokens, tokens)
    if (remindedAt !== undefined && tokens < remindedAt) remindedAt = undefined

    let content: string | undefined
    if (!urgentSent && pi.getActiveTools().includes('new_context')) {
      const limits = contextLimits(ctx)
      if (limits?.compactAt !== undefined && tokens >= limits.compactAt * (1 - marginPercent / 100)) {
        urgentSent = true
        const remaining = Math.max(0, limits.compactAt - tokens).toLocaleString('en-US')
        content = `About ${remaining} tokens remain before automatic compaction. Update the note, call new_context, and end with a one-line status.`
      }
    }
    if (!content && tokens - noteBaseline >= reminderInterval && (remindedAt === undefined || tokens - remindedAt >= reminderInterval)) {
      remindedAt = tokens
      content = 'Bring the session handoff note up to date with handoff_write at the next useful point.'
    }
    if (content) return { entries: [...event.entries, {
      type: 'custom_message', customType: ID, display: false, content: `${MARKER} ${content}`,
    }] }
  })

  registerTool(pi, {
    name: 'context_remaining', label: 'Context remaining',
    description: 'Report the current context usage and remaining tokens before Pi automatic compaction.',
    parameters: Type.Object({}),
    async execute(_id, _params, _signal, _update, ctx) {
      const limits = contextLimits(ctx)
      if (!limits || limits.tokens == null) return toolText('Context usage is not available yet.')
      const { tokens, contextWindow, compactAt } = limits
      const format = (value: number) => value.toLocaleString('en-US')
      const used = `Context used: ${format(tokens)} of ${format(contextWindow)} tokens.`
      return toolText(compactAt === undefined ? `${used} Automatic compaction is off.`
        : `${used} Automatic compaction runs above ${format(compactAt)} tokens; about ${format(Math.max(0, compactAt - tokens))} tokens remain.`)
    },
  })

  registerTool(pi, {
    name: 'new_context', label: 'Start fresh context',
    description: 'Continue from the handoff note in a fresh context after the current run settles. Update the note first, then end with a one-line status.',
    parameters: Type.Object({}),
    async execute(_id, _params, _signal, _update, ctx) {
      requireOkf()
      currentConcept(ctx)
      if (!enabled(ctx)) throw new Error('Enable handoff_write to start a fresh context.')
      await establishLineage(ctx)
      reset = 'requested'
      return toolText('A fresh context is scheduled. Once the note is current, end this run with a one-line status.')
    },
  })

  registerTool(pi, {
    name: 'handoff_read', label: 'Read handoff note',
    description: "Read the current Pi session's note, or another note by the name returned by handoff_search.",
    parameters: Type.Object({ note: Type.Optional(Type.String()) }),
    async execute(_id, { note }, _signal, _update, ctx) {
      requireOkf()
      const concept = note === undefined ? currentConcept(ctx) : nameConcept(note)
      if (!concept) {
        throw new Error('Pass a handoff note name as <project-key>/<slug>.')
      }
      const principal = await establishLineage(ctx)

      return toolText(concept === currentConcept(ctx)
        ? await ownNoteText(store, concept, principal)
        : await noteText(store, concept, principal))
    },
  })

  registerTool(pi, {
    name: WRITE_TOOL, label: 'Write handoff note',
    description: 'Replace the current session note. Use handoff_read first if you have not read or saved it.',
    parameters: Type.Object({ body: Type.String(), title: Type.Optional(Type.String()) }),
    async execute(_id, params, _signal, _update, ctx) {
      requireOkf()
      const concept = currentConcept(ctx)
      const lineage = await establishLineage(ctx)
      const chars = await save(concept, { body: noteBody(params.body), title: params.title?.trim() || undefined, lineage })
      noteUpdated(ctx)

      return toolText(savedText(concept, { isEdit: false, chars }))
    },
  })

  registerTool(pi, {
    name: 'handoff_edit', label: 'Edit handoff note',
    description: 'Replace exact text in the current Pi session note. Each old_text must appear exactly once in the note.',
    parameters: Type.Object({ edits: Type.Unsafe<{ old_text: string; new_text: string }[]>(EDITS_PROPERTY) }),
    async execute(_id, params, _signal, _update, ctx) {
      requireOkf()
      const concept = currentConcept(ctx)
      const principal = await establishLineage(ctx)
      const edits = parseEdits(params.edits)
      const chars = await mutate(() => editNote(store, concept, edits, principal))
      noteUpdated(ctx)

      return toolText(savedText(concept, { isEdit: true, chars }))
    },
  })

  registerTool(pi, {
    name: 'handoff_search', label: 'Search handoff notes',
    description: 'Find handoff notes in the current Pi project, or across every Pi project when all_projects is true.',
    parameters: Type.Object({
      query: Type.String(), all_projects: Type.Optional(Type.Boolean()),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_SEARCH_RESULTS })),
    }),
    async execute(_id, { query, all_projects, limit }, _signal, _update, ctx) {
      requireOkf()
      if (query.trim() === '') {
        throw new Error('Pass the text to find as query.')
      }

      const principal = await establishLineage(ctx)
      return limitedText(await searchNotesText(
        store,
        `${HANDOFF_DIR}/${piProjectKey(ctx.cwd)}`,
        query,
        limit ?? 20,
        all_projects,
        principal,
      ))
    },
  })

  const descriptions: Record<HistoryToolName, string> = {
    history_list: 'Show the context windows of a Pi session, or list the sessions of a project.',
    history_search: 'Search original Pi prompts, replies, tool calls, and tool results by literal text, including compacted messages. Searches this project by default.',
    history_read: 'Read a page of the original Pi transcript around a line from history_search or history_list.',
  }
  for (const name of Object.keys(HISTORY_TOOLS) as HistoryToolName[]) {
    const spec = HISTORY_TOOLS[name]
    const properties: Record<string, unknown> = { ...spec.properties }
    delete properties.agent
    properties.session = {
      type: 'string',
      description: `A Pi session ID${name === 'history_read' ? '' : ', or "all" for every session in the selected scope'}. Defaults to ${name === 'history_search' ? '"all"' : 'the current session'}.`,
    }
    registerTool(pi, {
      name, label: name.replace('_', ' '), description: descriptions[name],
      parameters: Type.Unsafe<Record<string, unknown>>({ type: 'object', properties, required: spec.required, additionalProperties: false }),
      async execute(_id, params, signal, _update, ctx) {
        const input = name === 'history_search' ? { session: 'all', ...params } : params
        const principal = await establishLineage(ctx)
        const index = await historyNoteIndex(store, `${HANDOFF_DIR}/${piProjectKey(ctx.cwd)}`, ctx.sessionManager.getSessionId(), name, input, piSessionSlug)

        return limitedText(await runHistoryTool(name, host, locatorFor(ctx, index, principal, signal), input, id => index.titleOf(principal, id)))
      },
    })
  }
}
