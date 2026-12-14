import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { convertToLlm, getAgentDir, SessionManager, SettingsManager, truncateHead, withFileMutationQueue } from '@earendil-works/pi-coding-agent'
import type { ExtensionAPI, ExtensionContext, SessionProjection } from '@earendil-works/pi-coding-agent'
import type { Message } from '@earendil-works/pi-ai'
import { Type } from 'typebox'

import { BUNDLE_NAME, DEFAULT_REMIND_TOKENS, errorText, HANDOFF_DIR, isRecord, MARKER, nameConcept, noteConcept, noteName, parsePositive, projectKey, SLUG_PATTERN } from '../shared/core/okf-wiki-handoff/common.ts'
import { HISTORY_TOOLS, historyNoteIndex, runHistoryTool } from '../shared/core/okf-wiki-handoff/history.ts'
import type { HistoryToolName, Locator } from '../shared/core/okf-wiki-handoff/history.ts'
import { childLineage, rootLineage, sameLineage } from '../shared/core/okf-wiki-handoff/lineage.ts'
import type { HandoffLineage } from '../shared/core/okf-wiki-handoff/lineage.ts'
import { EDITS_PROPERTY, editNote, ensureNote, lineageIndex, MAX_SEARCH_RESULTS, NOTE_CONTENT, NOTE_UPKEEP, noteText, parseEdits, readNote, readNoteMetadata, savedText, searchNotesText, writeNote } from '../shared/core/okf-wiki-handoff/notes.ts'
import type { LineageIndex, Store } from '../shared/core/okf-wiki-handoff/notes.ts'
import { locateOkf, OKF_MIN_VERSION, OKF_SOURCE } from '../shared/core/okf-wiki-handoff/okf_cli.ts'
import type { OkfCommand } from '../shared/core/okf-wiki-handoff/okf_cli.ts'
import { createNodeHost, runCommand } from '../lib/node-host.ts'

import { CONTINUE_PROMPT, DEFAULT_MARGIN_PERCENT, FRESH_TOKENS, handoffSummary, keptHistory, refreshNote } from './compaction.ts'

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

  return fallback ? { id: fallback } : undefined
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

export default function (pi: ExtensionAPI) {
  let okf: OkfCommand | undefined
  let okfError = MISSING_OKF
  const observedIdentities = new Map<string, string>()
  const store: Store = {
    observedIdentities,
    host: createNodeHost(async () => okf),
    root: join(getAgentDir(), BUNDLE_NAME),
    generatedBy: `process:${ID}`,
  }
  let resetRequested = false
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
    return !!okf && !!ctx.sessionManager.getSessionFile() && pi.getActiveTools().includes('handoff_write')
  }

  function startWindow() {
    resetRequested = false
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

  async function ownedMetadata(concept: string, lineage: HandoffLineage) {
    const checked = await readNoteMetadata(store, concept)
    if (!checked || !sameLineage(lineage, checked.lineage)) throw new Error('This session does not own its handoff note.')

    return checked
  }

  async function ownedNote(concept: string, lineage: HandoffLineage) {
    const checked = await ownedMetadata(concept, lineage)
    const note = await readNote(store, concept, checked)
    if (!note) throw new Error('The handoff note was deleted.')

    return { checked, body: note.body.trim() }
  }

  async function noteForCompaction(
    ctx: ExtensionContext,
    projection: SessionProjection,
    options: { tokens?: number; instructions?: string; signal?: AbortSignal },
  ) {
    const concept = currentConcept(ctx)
    const lineage = await establishLineage(ctx)
    const { checked, body: current } = await ownedNote(concept, lineage)
    const fresh = options.tokens !== undefined && noteBaseline !== undefined && options.tokens - noteBaseline < FRESH_TOKENS
    if (current && fresh && !options.instructions?.trim()) return { body: current, usage: undefined }

    try {
      const plan = await refreshNote(ctx, projection, { ...options, current, context: maintenanceContext })
      await save(concept, { ...plan, lineage, checked })
      return plan
    } catch (error) {
      if (options.signal?.aborted) throw error
      // The note or its owner may have changed while the model was working.
      const latest = await ownedNote(concept, lineage)
      if (!latest.body) throw error
      const reason = latest.checked.identity === checked.identity ? errorText(error) : 'The note changed during compaction.'
      ctx.ui.notify(`${MARKER} Using the latest saved note: ${reason}`, 'warning')
      return { body: latest.body, usage: undefined }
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
    observedIdentities.clear()
    currentLineage = undefined
    okf = undefined
    okfError = MISSING_OKF
    try {
      okf = await locateOkf(runCommand)
    } catch (error) {
      okfError = errorText(error)
    }
    if (!okf && ctx.hasUI && pi.getActiveTools().includes('handoff_write')) {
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
    observedIdentities.clear()
    currentLineage = undefined
    maintenanceContext = undefined
    startWindow()
  })
  pi.on('session_compact', () => {
    maintenanceContext = undefined
    startWindow()
  })
  pi.on('context_with_system', (event) => {
    maintenanceContext = convertToLlm(event.messages)
  })
  pi.on('message_end', (event) => {
    if (maintenanceContext !== undefined) {
      maintenanceContext.push(...convertToLlm([event.message]))
    }
  })
  pi.on('agent_settled', () => { resetRequested = false })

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
      `Keep this session's handoff note (\`${noteName(currentConcept(ctx))}\`) current in the language of the conversation. Use handoff_write to replace it, handoff_edit to change parts of it, and handoff_read to review it. Compaction uses the note in place of Pi's default summary when possible. The original messages stay in the transcript. ${NOTE_UPKEEP}`,
      NOTE_CONTENT,
    ]
    if (tools.includes('context_remaining')) guidance.push('Use context_remaining to plan long steps against the remaining context budget.')
    if (tools.includes('new_context')) guidance.push('When little context remains or at a natural checkpoint late in the window, bring the note up to date, call new_context, and end with a one-line status. Work resumes automatically from the note.')
    event.systemPromptOptions.sections[ID] = `# Context management\n\n${guidance.join('\n\n')}`
  })

  pi.on('session_before_compact', async (event, ctx) => {
    if (!enabled(ctx)) return
    try {
      const projection = ctx.sessionManager.buildSessionProjection()
      const { tokensBefore, firstKeptEntryId } = event.preparation
      const note = await noteForCompaction(ctx, projection, {
        tokens: tokensBefore, instructions: event.customInstructions, signal: event.signal,
      })
      event.signal.throwIfAborted()
      const kept = keptHistory(projection, firstKeptEntryId, ctx.model?.contextWindow)
      return { compaction: {
        summary: handoffSummary(note.body, kept.prompt), firstKeptEntryId: kept.firstKeptEntryId,
        tokensBefore, usage: note.usage, details: { handoff: ID },
      } }
    } catch (error) {
      if (!event.signal.aborted) ctx.ui.notify(`${MARKER} Using Pi's default compaction: ${errorText(error)}`, 'warning')
    }
  })

  pi.on('agent_before_settle', async (event, ctx) => {
    if (!resetRequested) return
    resetRequested = false
    if (event.outcome !== 'completed' || !enabled(ctx)) return
    try {
      const signal = ctx.signal
      const note = await noteForCompaction(ctx, ctx.sessionManager.buildSessionProjection(), {
        tokens: ctx.getContextUsage()?.tokens ?? undefined, signal,
      })
      signal?.throwIfAborted()
      startWindow()
      return { entries: [...event.entries, {
        type: 'compaction', firstKeptEntryId: null, summary: handoffSummary(note.body), usage: note.usage,
        details: { handoff: ID },
      }, {
        type: 'custom_message', customType: ID, display: false, content: CONTINUE_PROMPT,
      }], continue: true }
    } catch (error) {
      ctx.ui.notify(`${MARKER} Could not start a fresh context: ${errorText(error)}`, 'warning')
    }
  })

  pi.on('turn_end', (event, ctx) => {
    if (event.outcome !== 'completed' || !enabled(ctx) || resetRequested) return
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

  pi.registerTool({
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

  pi.registerTool({
    name: 'new_context', label: 'Start fresh context',
    description: 'Continue from the handoff note in a fresh context after the current run settles. Update the note first, then end with a one-line status.',
    parameters: Type.Object({}),
    async execute(_id, _params, _signal, _update, ctx) {
      requireOkf()
      currentConcept(ctx)
      if (!enabled(ctx)) throw new Error('Enable handoff_write to start a fresh context.')
      await establishLineage(ctx)
      resetRequested = true
      return toolText('A fresh context is scheduled. Once the note is current, end this run with a one-line status.')
    },
  })

  pi.registerTool({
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

      return toolText(await noteText(store, concept, principal))
    },
  })

  pi.registerTool({
    name: 'handoff_write', label: 'Write handoff note',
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

  pi.registerTool({
    name: 'handoff_edit', label: 'Edit handoff note',
    description: 'Replace exact text in the current Pi session note. Each old_text must appear exactly once in the note.',
    parameters: Type.Object({ edits: Type.Unsafe<{ old_text: string; new_text: string }[]>(EDITS_PROPERTY) }),
    async execute(_id, params, _signal, _update, ctx) {
      requireOkf()
      const concept = currentConcept(ctx)
      const principal = await establishLineage(ctx)
      const edits = parseEdits(params.edits)
      const chars = await mutate(async () => {
        const target = await ownedMetadata(concept, principal)

        return editNote(store, concept, edits, target)
      })
      noteUpdated(ctx)

      return toolText(savedText(concept, { isEdit: true, chars }))
    },
  })

  pi.registerTool({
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
    pi.registerTool({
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
