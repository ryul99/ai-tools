import type {
  EngineInterface,
  Register,
  SessionCompactInput,
  SessionCompactResult,
  ToolCallResult,
} from 'claude-code'

import {
  BUNDLE_NAME,
  DEFAULT_REMIND_TOKENS,
  agentConcept,
  errorText,
  handoffFolder,
  isFreshForReset,
  isRecord,
  nameConcept,
  noteConcept,
  noteName,
  parsePositive,
  projectKey,
} from '../shared/core/okf-wiki-handoff/common.ts'
import { childLineage, rootLineage } from '../shared/core/okf-wiki-handoff/lineage.ts'
import type { HandoffLineage } from '../shared/core/okf-wiki-handoff/lineage.ts'
import { HISTORY_TOOLS, claudeAgentTranscript, historyNoteIndex, runHistoryTool } from '../shared/core/okf-wiki-handoff/history.ts'
import type { HistoryToolName, Locator } from '../shared/core/okf-wiki-handoff/history.ts'
import { latestUsage, parseItems } from '../shared/core/okf-wiki-handoff/transcript.ts'
import {
  EDITS_PROPERTY,
  MAX_SEARCH_RESULTS,
  editNote,
  ensureBundle,
  ensureNote,
  noteText,
  ownedMetadata,
  ownedNote,
  ownNoteText,
  parseEdits,
  savedText,
  searchNotesText,
  writeNote,
} from '../shared/core/okf-wiki-handoff/notes.ts'
import type { DirEntry, Host, LineageIndex, NoteObservations, Store } from '../shared/core/okf-wiki-handoff/notes.ts'
import { ensureOkf, okfFailure, okfFolder } from '../shared/core/okf-wiki-handoff/okf_cli.ts'
import { pendingMessages, refreshNote } from './compaction'
import type { RequestBoundary } from './compaction'
import {
  CONTINUE_PROMPT,
  PLUGIN,
  RESET_INSTRUCTIONS,
  SECTION_ID,
  TOOL,
  agentGuidance,
  agentRemainingText,
  guidanceSection,
  handoffMessage,
  heldTurnNotice,
  heldTurnText,
  keptTail,
  latestPrompt,
  periodicReminder,
  remainingText,
  toolId,
  urgentReminder,
} from './handoff'

const OKF_TIMEOUT_MS = 30_000
const GENERATED_BY = `process:${PLUGIN}`
const DEFAULT_MARGIN_PERCENT = 5
const RESET_ATTEMPTS = 50
const RESET_RETRY_MS = 200
const DEFAULT_NOTE_SEARCH_LIMIT = 20
const USAGE_TAIL_BYTES = 1_000_000
const USAGE_WIDE_TAIL_BYTES = 16_000_000

type Place = { store: Store; folder: string }

type HandoffRecord = {
  /** The context size when the note last changed; absent until the next reading. */
  noteTokens?: number
  remindedTokens?: number
  /** The note version (`writes`) the last urgent reminder was given for. */
  urgedWrites?: number
  writes?: number
  isResetPending?: boolean
  /** The turn a Stop hook kept going after `new_context`, in which no fresh window can start. */
  heldTurnId?: string
  window?: number
  isGuided?: boolean
}

type SessionRecord = HandoffRecord

type AgentRecord = HandoffRecord

type Owner = {
  concept: string
  lineage: HandoffLineage
}

type Limits = { window: number; compactAt: number | undefined }

const NOTE_SCHEMA = {
  type: 'object',
  properties: {
    handoff: {
      type: 'string',
      description: "A handoff note's name, <project-key>/<slug>, as handoff_search gives it; omit it for this session's own note.",
    },
  },
}

const TITLE_PROPERTY = { type: 'string', description: 'A short title for the task.' }

const WRITE_SCHEMA = {
  type: 'object',
  properties: {
    body: { type: 'string', description: 'The whole note in Markdown.' },
    title: TITLE_PROPERTY,
  },
  required: ['body'],
}

const EDIT_SCHEMA = {
  type: 'object',
  properties: { edits: EDITS_PROPERTY },
  required: ['edits'],
}

const SEARCH_SCHEMA = {
  type: 'object',
  properties: {
    query: { type: 'string', description: 'The text to find.' },
    all_projects: {
      type: 'boolean',
      description: 'Cover the notes of every project instead of this one.',
    },
    limit: {
      type: 'integer',
      minimum: 1,
      maximum: MAX_SEARCH_RESULTS,
      description: `How many notes to return; ${DEFAULT_NOTE_SEARCH_LIMIT} by default.`,
    },
  },
  required: ['query'],
}

const HISTORY_TOOL_NAMES = [
  TOOL.historyList,
  TOOL.historySearch,
  TOOL.historyRead,
] as const satisfies readonly HistoryToolName[]

const TOOLS = [
  {
    name: TOOL.read,
    description: "Read this session's handoff note, or another handoff note of any project by its name.",
    inputSchema: NOTE_SCHEMA,
  },
  {
    name: TOOL.write,
    description:
      'Replace your whole note and optionally set its title. Use handoff_read first if you have not read or saved it.',
    inputSchema: WRITE_SCHEMA,
  },
  {
    name: TOOL.edit,
    description:
      "Replace exact text in this session's existing handoff note to change, add to, or remove part of it. Each old_text must appear exactly once in the note.",
    inputSchema: EDIT_SCHEMA,
  },
  {
    name: TOOL.search,
    description:
      "Find the handoff notes of this project, or of every project, that mention a text, most relevant first, with their best matching lines. When the person continues an earlier task, find that task's note here and carry what still holds into your own.",
    inputSchema: SEARCH_SCHEMA,
  },
  {
    name: TOOL.remaining,
    description: 'Report how much of the context window is in use and how many tokens remain before automatic compaction.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: TOOL.newContext,
    description:
      'Start a fresh main-session context window when this turn ends, where the work continues on its own. Claude Code cannot proactively target a subagent conversation. End the turn with a one-line status.',
    inputSchema: { type: 'object', properties: {} },
  },
  ...HISTORY_TOOL_NAMES.map(name => ({
    name,
    description: HISTORY_TOOLS[name].description,
    inputSchema: { type: 'object', properties: HISTORY_TOOLS[name].properties, required: [...HISTORY_TOOLS[name].required] },
  })),
]

function engineHost($: EngineInterface): Host {
  return {
    async okf(args, stdin) {
      if (runtime.okf === undefined) {
        throw new Error(runtime.okfError ?? 'okf is not available; restart the host after installing it.')
      }
      const ran = await $.process.run([runtime.okf, '--format', 'json', ...args], { stdin, timeoutMs: OKF_TIMEOUT_MS })
      if (ran.exitCode !== 0) throw okfFailure(args, ran)

      return ran.stdout.trim() === '' ? undefined : JSON.parse(ran.stdout)
    },
    exists: path => $.fs.exists(path),
    mtimeMs: path => $.fs.stat(path).then(
      stat => stat.mtimeMs,
      () => undefined,
    ),
    async list(path) {
      const entries = await $.fs.list(path).catch(() => [])
      const listed: DirEntry[] = []
      for (const entry of entries) {
        // A link is listed as itself, so what it leads to decides its kind.
        const target = entry.isLink ? await $.fs.stat(`${path}/${entry.name}`).catch(() => undefined) : entry
        listed.push({ name: entry.name, kind: target?.kind ?? 'other', mtimeMs: target?.mtimeMs ?? 0 })
      }

      return listed
    },
    readText: path => $.fs.read(path).catch(() => undefined),
    async lineCount(path) {
      const ran = await $.process.run(['wc', '-l', path], { timeoutMs: OKF_TIMEOUT_MS })
      const count = Number.parseInt(ran.stdout.trim(), 10)
      if (ran.exitCode !== 0 || !Number.isFinite(count)) {
        throw new Error(`cannot count the lines of ${path}: ${ran.stderr.trim() || `exit ${ran.exitCode}`}`)
      }

      return count
    },
    async grep(path, needle, limit) {
      const ran = await $.process.run(['grep', '-n', '-i', '-F', '-m', String(limit), '--', needle, path], {
        timeoutMs: OKF_TIMEOUT_MS,
      })
      // grep exits 1 when nothing matches.
      if (ran.exitCode > 1) {
        throw new Error(`cannot search ${path}: ${ran.stderr.trim() || `exit ${ran.exitCode}`}`)
      }
      const lines = ran.stdout.split('\n')
      // A truncated output ends mid-line, and the final newline leaves an empty piece.
      lines.pop()

      return lines.flatMap(line => {
        const colon = line.indexOf(':')
        const number = Number.parseInt(line.slice(0, colon), 10)

        return colon > 0 && Number.isFinite(number) ? [{ number, text: line.slice(colon + 1) }] : []
      })
    },
    async readLines(path, from, to) {
      const ran = await $.process.run(['sed', '-n', `${from},${to}p;${to}q`, path], { timeoutMs: OKF_TIMEOUT_MS })
      if (ran.exitCode !== 0) {
        throw new Error(`cannot read ${path}: ${ran.stderr.trim() || `exit ${ran.exitCode}`}`)
      }
      const lines = ran.stdout.split('\n')
      // A truncated read ends mid-line, and the final newline leaves an empty piece.
      lines.pop()

      return lines
    },
  }
}

async function claudeDirectory($: EngineInterface): Promise<string> {
  const home = (await $.env.get('HOME'))?.trim() ?? ''
  const configured = (await $.env.get('CLAUDE_CONFIG_DIR'))?.trim()
  if (configured) {
    return configured.startsWith('~/') ? `${home}${configured.slice(1)}` : configured
  }
  if (home === '') {
    throw new Error('HOME is not set')
  }

  return `${home}/.claude`
}

async function handoffPlace($: EngineInterface, isCreating: boolean): Promise<Place | undefined> {
  const store: Store = {
    host: engineHost($),
    root: `${await claudeDirectory($)}/${BUNDLE_NAME}`,
    generatedBy: GENERATED_BY,
  }
  if (!(await $.fs.exists(`${store.root}/index.md`))) {
    if (!isCreating) {
      return undefined
    }
    await ensureBundle(store)
  }

  return { store, folder: handoffFolder(await $.session.root()) }
}

async function sessionKey($: EngineInterface): Promise<string> {
  return `session:${await $.session.id()}`
}

async function sessionRecord($: EngineInterface): Promise<SessionRecord> {
  const stored = await $.store.get(await sessionKey($))

  return isRecord(stored) ? (stored as SessionRecord) : {}
}

async function saveRecord($: EngineInterface, record: SessionRecord): Promise<void> {
  await $.store.set(await sessionKey($), record)
}

async function agentKey($: EngineInterface, agentId: string): Promise<string> {
  return `${await sessionKey($)}:agent:${agentId}`
}

async function agentRecord($: EngineInterface, agentId: string): Promise<AgentRecord> {
  const stored = await $.store.get(await agentKey($, agentId))

  return isRecord(stored) ? (stored as AgentRecord) : {}
}

async function saveAgentRecord($: EngineInterface, agentId: string, record: AgentRecord): Promise<void> {
  await $.store.set(await agentKey($, agentId), record)
}

function agentNote(place: Place, sessionId: string, agentId: string): string {
  return agentConcept(noteConcept(place.folder, sessionId), agentId)
}

function ownerTurnKey(agentId: string | undefined): string {
  return agentId === undefined ? 'session' : `agent:${agentId}`
}

async function ownerRecord($: EngineInterface, agentId: string | undefined): Promise<HandoffRecord> {
  return agentId === undefined ? sessionRecord($) : agentRecord($, agentId)
}

async function saveOwnerRecord($: EngineInterface, agentId: string | undefined, record: HandoffRecord): Promise<void> {
  if (agentId === undefined) {
    await saveRecord($, record)
  } else {
    await saveAgentRecord($, agentId, record)
  }
}

async function accessState(
  $: EngineInterface,
  observations: NoteObservations,
  agentId: string | undefined,
  mode: 'initialize' | 'inspect' | 'read' | 'write',
): Promise<{ place: Place; owner: Owner } | undefined> {
  const place = await handoffPlace($, mode === 'initialize' || mode === 'write')
  if (!place) return undefined
  place.store.observations = observations
  const sessionId = await $.session.id()
  const mainConcept = noteConcept(place.folder, sessionId)
  const mainLineage = rootLineage('claude', sessionId)
  let concept = mainConcept
  let lineage = mainLineage
  if (agentId !== undefined) {
    await ensureNote(place.store, mainConcept, { lineage: mainLineage })
    concept = agentNote(place, sessionId, agentId)
    lineage = childLineage(mainLineage, `${sessionId}:agent:${agentId}`, {
      kind: 'claude', session_id: sessionId, agent_id: agentId,
    })
  }
  if (mode === 'initialize') await ensureNote(place.store, concept, { lineage })
  if (mode === 'inspect') await ownedMetadata(place.store, concept, lineage)

  return { place, owner: { concept, lineage } }
}

/**
 * A subagent's context size from its transcript's last response, since
 * `$.session.usage()` measures the main conversation alone.
 */
async function agentTokens($: EngineInterface, agentId: string): Promise<number | undefined> {
  const path = await claudeAgentTranscript(engineHost($), await transcriptLocator($), agentId)
  if (path === undefined) {
    return undefined
  }
  for (const bytes of [USAGE_TAIL_BYTES, USAGE_WIDE_TAIL_BYTES]) {
    const ran = await $.process.run(['tail', '-c', String(bytes), path], { timeoutMs: OKF_TIMEOUT_MS })
    const usage = ran.exitCode === 0 ? latestUsage(parseItems(ran.stdout.split('\n')), true) : undefined
    if (usage !== undefined) {
      return usage.tokens
    }
  }

  return undefined
}

/** What the hooks share; a reload starts it over, while `$.store` keeps the session record. */
const runtime: {
  limits: Limits | undefined
  guidance: { sessionId: string; text: string } | undefined
  remindTokens: number
  marginPercent: number
  /** Running turns by owner; `session.append` does not name the turn. */
  turnIds: Map<string, string>
  /** The okf command, a full path when uv put it off the PATH. */
  okf: string | undefined
  okfError: string | undefined
  /** `session.start`'s setup; the engine may compose the first prompt before it ends. */
  setup: Promise<void> | undefined
} = {
  limits: undefined,
  guidance: undefined,
  remindTokens: DEFAULT_REMIND_TOKENS,
  marginPercent: DEFAULT_MARGIN_PERCENT,
  turnIds: new Map(),
  okf: undefined,
  okfError: undefined,
  setup: undefined,
}

async function setUpOkf($: EngineInterface): Promise<void> {
  runtime.okf = undefined
  runtime.okfError = undefined
  const setup = await ensureOkf(
    (argv, timeoutMs) => $.process.run(argv, { timeoutMs }),
    () => $.ui.status('okf handoff: installing okf'),
  ).finally(() => $.ui.status(undefined))
  if ('error' in setup) {
    runtime.okfError = setup.error
    $.ui.toast(`okf handoff: ${setup.error}, so no handoff note is kept`)

    return
  }
  runtime.okf = setup.path
  if (setup.isInstalled) {
    $.ui.toast(`okf handoff: installed okf at ${setup.path}`)
  }
  if (!setup.isOnPath) {
    // For the agent's shells, and so the okf-wiki skill; the engine's environment is what they inherit.
    await $.env.set('PATH', `${okfFolder(setup.path)}:${(await $.env.get('PATH')) ?? ''}`)
  }
}

function isTurnHeld(record: HandoffRecord, agentId: string | undefined): boolean {
  return record.heldTurnId !== undefined && record.heldTurnId === runtime.turnIds.get(ownerTurnKey(agentId))
}

/** The engine's row for a Stop hook's reason to keep the turn going, whatever hook gave it (a command, `/goal`). */
function isStopFeedback(message: { type: string; isMeta?: true; content: readonly unknown[] }): boolean {
  const first = message.content[0]

  return (
    message.type === 'user' &&
    message.isMeta === true &&
    isRecord(first) &&
    first.type === 'text' &&
    typeof first.text === 'string' &&
    first.text.startsWith('Stop hook feedback:')
  )
}

async function refreshLimits($: EngineInterface): Promise<Limits> {
  const { context } = await $.session.usage({ breakdown: 'summary' })
  const breakdown = context.breakdown
  runtime.limits = {
    window: context.window,
    compactAt: breakdown?.isAutoCompactEnabled === true ? breakdown.autoCompactThreshold : undefined,
  }

  return runtime.limits
}

/**
 * Built for the session id the prompt is composed under, the one the tools
 * resolve the note by: `session.start` does not fire on `/clear`, and its id
 * can differ from the transcript's after a reload.
 */
async function guidanceFor($: EngineInterface, observations: NoteObservations): Promise<string | undefined> {
  const sessionId = await $.session.id()
  if (runtime.guidance?.sessionId !== sessionId) {
    const state = await accessState($, observations, undefined, 'initialize')
    if (!state) return undefined
    const text = guidanceSection({ note: noteName(state.owner.concept) })
    runtime.guidance = { sessionId, text }
  }

  return runtime.guidance.text
}

async function dueReminder($: EngineInterface): Promise<string | undefined> {
  const { context } = await $.session.usage()
  const tokens = context.tokens
  if (tokens === undefined) {
    return undefined
  }
  const record = await sessionRecord($)
  if (record.isResetPending) return undefined
  if (record.noteTokens === undefined) {
    // A fresh or just-compacted context starts even with its note.
    await saveRecord($, { ...record, noteTokens: tokens })

    return undefined
  }
  const since = tokens - record.noteTokens
  const current = runtime.limits?.window === context.window ? runtime.limits : await refreshLimits($)
  const writes = record.writes ?? 0
  let text: string | undefined
  if (
    current.compactAt !== undefined &&
    tokens >= current.compactAt * (1 - runtime.marginPercent / 100) &&
    record.urgedWrites !== writes
  ) {
    record.urgedWrites = writes
    text = urgentReminder({ tokens, compactAt: current.compactAt, isTurnHeld: isTurnHeld(record, undefined) })
  } else if (
    since >= runtime.remindTokens &&
    (record.remindedTokens === undefined || tokens - record.remindedTokens >= runtime.remindTokens)
  ) {
    record.remindedTokens = tokens
    text = periodicReminder(since)
  }
  if (text !== undefined) {
    await saveRecord($, record)
  }

  return text
}

/**
 * A subagent's reminder: its first one, once its work has run long, gives it
 * its note. A subagent cannot start a fresh window, so none is urgent.
 */
async function dueAgentReminder($: EngineInterface, agentId: string): Promise<string | undefined> {
  const tokens = await agentTokens($, agentId)
  if (tokens === undefined) {
    return undefined
  }
  const record = await agentRecord($, agentId)
  if (record.noteTokens === undefined) {
    // A subagent is first seen at its first tool call, holding only its task.
    await saveAgentRecord($, agentId, { ...record, noteTokens: tokens })

    return undefined
  }
  const since = tokens - record.noteTokens
  if (
    since < runtime.remindTokens ||
    (record.remindedTokens !== undefined && tokens - record.remindedTokens < runtime.remindTokens)
  ) {
    return undefined
  }
  let text = periodicReminder(since)
  if (record.isGuided !== true) {
    const place = await handoffPlace($, true)
    if (place === undefined) {
      return undefined
    }
    const sessionId = await $.session.id()
    text = agentGuidance({
      note: noteName(agentNote(place, sessionId, agentId)),
      agentId,
    })
  }
  await saveAgentRecord($, agentId, { ...record, remindedTokens: tokens, isGuided: true })

  return text
}

async function replaceWithHandoff(
  $: EngineInterface,
  observations: NoteObservations,
  e: SessionCompactInput,
  isReset: boolean,
  boundary: RequestBoundary,
): Promise<SessionCompactResult> {
  const suffix = await pendingMessages($, e.agentId, boundary)
  if (!suffix) {
    if (!isReset) throw new Error('The latest tool exchange is incomplete.')
    boundary.pending = true
    return { skip: 'The context reset will wait for the tool exchange to finish.' }
  }

  const state = await accessState($, observations, e.agentId, 'read')
  if (state === undefined) {
    throw new Error('the handoff bundle could not be created')
  }
  const { place, owner } = state
  const record = await ownerRecord($, e.agentId)
  const { checked, body: current } = await ownedNote(place.store, owner.concept, owner.lineage)
  const reuse = isReset && current !== '' && isFreshForReset((await $.session.usage()).context.tokens, record.noteTokens)

  let handoff = current
  let refreshed = false
  if (!reuse) {
    try {
      const note = await refreshNote($, e.agentId, suffix, current, isReset ? undefined : e.instructions)
      await writeNote(place.store, owner.concept, { ...note, lineage: owner.lineage, checked })
      handoff = note.body
      refreshed = true
    } catch (error) {
      const latest = await ownedNote(place.store, owner.concept, owner.lineage)
      if (!latest.body) throw error
      handoff = latest.body
      $.ui.toast('okf handoff: could not update the note; using the latest saved note')
    }
  }
  const window = (record.window ?? 1) + 1
  await saveOwnerRecord($, e.agentId, {
    writes: (record.writes ?? 0) + (refreshed ? 1 : 0),
    window,
    isGuided: record.isGuided,
    // A compaction inside a held turn leaves it held: its end still does not come.
    heldTurnId: record.heldTurnId,
  })

  const keepRecent = !isReset && !refreshed
  const tail = keepRecent ? keptTail(e.messages) : []
  const text = handoffMessage({
    handoff,
    prompt: keepRecent && tail.length === 0 ? latestPrompt(e.messages) : undefined,
    window,
  })
  $.ui.toast(`okf handoff: context window #${window} starts from ${noteName(owner.concept)}`)

  return { messages: [{ role: 'user', text, toolUses: [] }, ...tail] }
}

async function resetContext($: EngineInterface, boundary: RequestBoundary | undefined): Promise<void> {
  const agentId = undefined
  for (let attempt = 0; attempt < RESET_ATTEMPTS; attempt += 1) {
    const before = await ownerRecord($, agentId)
    if (boundary?.pending || !before.isResetPending) {
      return
    }
    try {
      await $.command.run({ command: 'compact', args: RESET_INSTRUCTIONS })
    } catch {
      // The command is refused while the turn that asked for the reset still runs.
      await $.clock.sleep(RESET_RETRY_MS)
      continue
    }
    if (boundary?.pending) return
    const after = await ownerRecord($, agentId)
    // Default compaction also clears the flag but does not install a handoff note.
    if (after.window === before.window) {
      $.ui.toast('okf handoff: new_context did not replace the conversation')
      await saveOwnerRecord($, agentId, { ...after, isResetPending: false })

      return
    }
    await $.prompt.submit({ text: CONTINUE_PROMPT })

    return
  }
  $.ui.toast('okf handoff: new_context could not start a fresh context window')
  await saveOwnerRecord($, agentId, { ...(await ownerRecord($, agentId)), isResetPending: false })
}

function namedConcept(input: Record<string, unknown>, owner: Owner): { concept: string } | string {
  const named = typeof input.handoff === 'string' && input.handoff !== '' ? input.handoff : undefined
  if (named === undefined) {
    return { concept: owner.concept }
  }
  const concept = nameConcept(named)

  return concept === undefined ? 'Pass "handoff" as a note name, <project-key>/<slug>, that handoff_search gave.' : { concept }
}

async function readTool($: EngineInterface, observations: NoteObservations, input: Record<string, unknown>, agentId: string | undefined): Promise<string> {
  const state = await accessState($, observations, agentId, 'read')
  if (state === undefined) {
    return 'No handoff note has been written on this machine yet.'
  }
  const named = namedConcept(input, state.owner)
  if (typeof named === 'string') return named

  const { place, owner } = state
  if (named.concept === owner.concept) return ownNoteText(place.store, owner.concept, owner.lineage)
  await ownedMetadata(place.store, owner.concept, owner.lineage)

  return noteText(place.store, named.concept, owner.lineage)
}

async function saveTool(
  $: EngineInterface,
  observations: NoteObservations,
  input: Record<string, unknown>,
  options: { isEdit: boolean; agentId: string | undefined },
): Promise<string> {
  const { isEdit, agentId } = options
  const edits = isEdit ? parseEdits(input.edits) : undefined
  const body = typeof input.body === 'string' ? input.body.trim() : ''
  if (!isEdit && body === '') {
    return 'Pass "body" as the whole note in Markdown.'
  }
  const state = await accessState($, observations, agentId, isEdit ? 'read' : 'write')
  if (state === undefined) {
    if (isEdit) {
      return 'The handoff note has not been written yet; write the whole note first.'
    }
    throw new Error('the handoff bundle could not be created')
  }
  const { place, owner } = state
  const title = typeof input.title === 'string' && input.title.trim() !== '' ? input.title.trim() : undefined
  const chars = edits === undefined
    ? await writeNote(place.store, owner.concept, { title, body, lineage: owner.lineage })
    : await editNote(place.store, owner.concept, edits, owner.lineage)
  if (agentId === undefined) {
    const record = await sessionRecord($)
    const { context } = await $.session.usage()
    await saveRecord($, {
      ...record,
      writes: (record.writes ?? 0) + 1,
      noteTokens: context.tokens,
      remindedTokens: undefined,
    })
  } else {
    const record = await agentRecord($, agentId)
    await saveAgentRecord($, agentId, {
      ...record,
      // A subagent that keeps its note unprompted needs no guidance later.
      isGuided: true,
      noteTokens: (await agentTokens($, agentId)) ?? record.noteTokens,
      remindedTokens: undefined,
    })
  }

  return savedText(owner.concept, { isEdit, chars })
}

async function searchTool(
  $: EngineInterface,
  observations: NoteObservations,
  input: Record<string, unknown>,
  agentId: string | undefined,
): Promise<string> {
  const query = typeof input.query === 'string' ? input.query.trim() : ''
  if (query === '') {
    return 'Pass "query" as the text to find.'
  }
  const state = await accessState($, observations, agentId, 'inspect')
  if (state === undefined) {
    return 'No handoff note has been written on this machine yet.'
  }
  const limit = typeof input.limit === 'number' && Number.isInteger(input.limit) && input.limit > 0 ? input.limit : DEFAULT_NOTE_SEARCH_LIMIT

  return searchNotesText(
    state.place.store,
    state.place.folder,
    query,
    Math.min(limit, MAX_SEARCH_RESULTS),
    input.all_projects === true,
    state.owner.lineage,
  )
}

async function remainingTool($: EngineInterface, agentId: string | undefined): Promise<string> {
  if (agentId !== undefined) {
    return agentRemainingText(await agentTokens($, agentId))
  }
  const current = await refreshLimits($)
  const { context } = await $.session.usage()

  return remainingText({ tokens: context.tokens, window: current.window, compactAt: current.compactAt })
}

async function transcriptLocator(
  $: EngineInterface,
  index?: LineageIndex,
  principal?: HandoffLineage,
): Promise<Locator> {
  return {
    kind: 'claude',
    root: `${await claudeDirectory($)}/projects`,
    key: projectKey(await $.session.root()),
    sessionId: await $.session.id(),
    ...(index === undefined || principal === undefined
      ? {}
      : { canRead: (sessionId: string, agentId?: string) => index.canReadTranscript(principal, sessionId, agentId) }),
  }
}

async function historyTool(
  $: EngineInterface,
  observations: NoteObservations,
  name: HistoryToolName,
  input: Record<string, unknown>,
  agentId: string | undefined,
): Promise<string> {
  const state = await accessState($, observations, agentId, 'inspect')
  if (state === undefined) {
    return 'No handoff note has been written on this machine yet.'
  }
  const index = await historyNoteIndex(state.place.store, state.place.folder, await $.session.id(), name, input)
  const locator = await transcriptLocator($, index, state.owner.lineage)
  const titleOf = (id: string) => index.titleOf(state.owner.lineage, id)

  return runHistoryTool(name, engineHost($), locator, input, titleOf)
}

function saveResult(
  $: EngineInterface,
  observations: NoteObservations,
  e: object,
  options: { isEdit: boolean; agentId: string | undefined },
): Promise<string> {
  const tool = options.isEdit ? TOOL.edit : TOOL.write

  return saveTool($, observations, e as Record<string, unknown>, options).catch((error: unknown) => `${tool} failed: ${errorText(error)}`)
}

function historyResult(
  $: EngineInterface,
  observations: NoteObservations,
  name: HistoryToolName,
  e: object,
  agentId: string | undefined,
): Promise<string> {
  return historyTool($, observations, name, e as Record<string, unknown>, agentId).catch((error: unknown) => `${name} failed: ${errorText(error)}`)
}

async function startSession($: EngineInterface, observations: NoteObservations): Promise<void> {
  for (const tool of TOOLS) {
    await $.tool.register({
      ...tool,
      inputSchema: { ...tool.inputSchema, additionalProperties: false },
      isDeferred: false,
    })
  }
  runtime.remindTokens = parsePositive(await $.env.get('OKF_HANDOFF_REMIND_TOKENS'), DEFAULT_REMIND_TOKENS)
  const margin = parsePositive(await $.env.get('OKF_HANDOFF_MARGIN_PERCENT'), DEFAULT_MARGIN_PERCENT)
  runtime.marginPercent = margin < 100 ? margin : DEFAULT_MARGIN_PERCENT
  await setUpOkf($)
  if (runtime.okf === undefined) return
  try {
    await accessState($, observations, undefined, 'initialize')
    const record = await sessionRecord($)
    if (record.isResetPending === true) {
      // A reset asked for by a process that exited before its turn ended is not carried over.
      await saveRecord($, { ...record, isResetPending: false })
    }
  } catch (error) {
    $.ui.toast(`okf handoff: the session note or record could not be initialized: ${errorText(error)}`)
  }
}

export const register: Register = on => {
  // A second instance of the same session must not advance this client's revision.
  const observations: NoteObservations = new Map()
  const requests = new Map<string | undefined, RequestBoundary>()
  on('session.start', async ($, e, next) => {
    observations.clear()
    requests.clear()
    runtime.setup = startSession($, observations)
    await runtime.setup

    return next(e)
  })

  on('session.load', async ($, e, next) => {
    const loaded = await next(e)
    if (!loaded.skip) requests.clear()
    return loaded
  })

  on('turn.step', async function* ($, e, next) {
    // The cached prefix stops before this response, not at the end of the turn.
    const rows = await $.session.messages({ agentId: e.agentId, last: 1 }).catch(() => undefined)
    const uuid = rows && !('deny' in rows) ? rows.at(-1)?.uuid : undefined
    requests.delete(e.agentId)
    const result = yield* next(e)
    if (uuid && result.stopReason !== null) {
      const pending = result.stopReason === 'pause_turn' || result.serverToolUses?.some(call => call.endedAt === undefined) === true
      requests.set(e.agentId, { uuid, pending })
    }
    return result
  })

  on('prompt.compose', async ($, e, next) => {
    const result = await next(e)
    // Its failure is session.start's to report.
    await runtime.setup?.catch(() => undefined)
    const text = await guidanceFor($, observations).catch((error: unknown) => {
      $.ui.toast(`okf handoff: no handoff note this session: ${errorText(error)}`)

      return undefined
    })

    return text === undefined
      ? result
      : { sections: [...result.sections, { id: SECTION_ID, text, scope: 'session' as const }] }
  })

  on('session.measure', async ($, e, next) => {
    if (e.changed.includes('context') && runtime.limits?.window !== e.context.window) {
      await refreshLimits($).catch(() => undefined)
    }

    return next(e)
  })

  on('prompt.submit', async ($, e, next) => {
    if (e.command !== undefined || (e.origin.kind === 'plugin' && e.origin.name === PLUGIN)) {
      return next(e)
    }
    const text = await dueReminder($).catch(() => undefined)

    return next(text === undefined ? e : { ...e, context: [...(e.context ?? []), text] })
  })

  // Reminders ride on the results of an agent's other tools, as a PostToolUse hook's context does.
  on('tool.call', async ($, e, next) => {
    const result: ToolCallResult = await next(e)
    if (e.tool.startsWith(toolId('')) || result.deny !== undefined) {
      return result
    }
    const due = e.agentId === undefined ? dueReminder($) : dueAgentReminder($, e.agentId)
    const text = await due.catch(() => undefined)

    return text === undefined ? result : { ...result, context: [...(result.context ?? []), text] }
  })

  on('tool.call', { tool: toolId(TOOL.read) }, async ($, e) => ({
    result: await readTool($, observations, e as unknown as Record<string, unknown>, e.agentId).catch(
      (error: unknown) => `handoff_read failed: ${errorText(error)}`,
    ),
  }))
  on('tool.call', { tool: toolId(TOOL.write) }, async ($, e) => ({
    result: await saveResult($, observations, e, { isEdit: false, agentId: e.agentId }),
  }))
  on('tool.call', { tool: toolId(TOOL.edit) }, async ($, e) => ({
    result: await saveResult($, observations, e, { isEdit: true, agentId: e.agentId }),
  }))
  on('tool.call', { tool: toolId(TOOL.search) }, async ($, e) => ({
    result: await searchTool($, observations, e as unknown as Record<string, unknown>, e.agentId).catch(
      (error: unknown) => `${TOOL.search} failed: ${errorText(error)}`,
    ),
  }))
  on('tool.call', { tool: toolId(TOOL.remaining) }, async ($, e) => ({
    result: await remainingTool($, e.agentId).catch((error: unknown) => `context_remaining failed: ${errorText(error)}`),
  }))
  on('tool.call', { tool: toolId(TOOL.newContext) }, async ($, e) => {
    if (e.agentId !== undefined) {
      return {
        deny: 'Claude Code cannot target session.compact at a subagent conversation. Keep the note current; automatic subagent compaction still replaces the conversation with that note.',
      }
    }
    const record = await ownerRecord($, undefined)
    if (isTurnHeld(record, undefined)) {
      return { result: heldTurnText() }
    }
    const state = await accessState($, observations, undefined, 'inspect')
    if (state === undefined) {
      return { deny: 'The handoff bundle could not be created.' }
    }
    await saveOwnerRecord($, undefined, { ...record, isResetPending: true })

    return {
      result:
        'A fresh context window starts when this turn ends. Once the note is current, end the turn with a one-line status.',
    }
  })
  on('tool.call', { tool: toolId(TOOL.historyList) }, async ($, e) => ({
    result: await historyResult($, observations, TOOL.historyList, e, e.agentId),
  }))
  on('tool.call', { tool: toolId(TOOL.historySearch) }, async ($, e) => ({
    result: await historyResult($, observations, TOOL.historySearch, e, e.agentId),
  }))
  on('tool.call', { tool: toolId(TOOL.historyRead) }, async ($, e) => ({
    result: await historyResult($, observations, TOOL.historyRead, e, e.agentId),
  }))

  on('turn.start', async ($, e, next) => {
    runtime.turnIds.set(ownerTurnKey(e.agentId), e.turnId)
    await accessState($, observations, e.agentId, 'initialize').catch((error: unknown) => {
      const owner = e.agentId === undefined ? 'session' : `subagent ${e.agentId}`
      $.ui.toast(`okf handoff: no handoff note for ${owner}: ${errorText(error)}`)
    })

    return next(e)
  })

  // A Stop hook that keeps the turn going leaves new_context waiting for an end that does not come.
  on('session.append', { door: 'note' }, async ($, e, next) => {
    const turnId = runtime.turnIds.get(ownerTurnKey(e.agentId))
    if (turnId === undefined || !isStopFeedback(e.message)) {
      return next(e)
    }
    const record = await ownerRecord($, e.agentId).catch(() => undefined)
    if (record?.isResetPending !== true) {
      return next(e)
    }
    await saveOwnerRecord($, e.agentId, { ...record, isResetPending: false, heldTurnId: turnId })
    const content = [...e.message.content]
    const last = content.findLastIndex(block => block.type === 'text')
    const block = content[last]
    if (block === undefined || block.type !== 'text') {
      return next(e)
    }
    content[last] = { ...block, text: `${block.text}\n\n${heldTurnNotice()}` }

    return next({ ...e, message: { ...e.message, content } })
  })

  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    let record = await ownerRecord($, e.agentId)
    if (record.heldTurnId !== undefined) {
      record = { ...record, heldTurnId: undefined }
      await saveOwnerRecord($, e.agentId, record)
    }
    if (record.isResetPending === true) {
      if (e.agentId !== undefined) {
        await saveOwnerRecord($, e.agentId, { ...record, isResetPending: false })
        $.ui.toast('okf handoff: subagent new_context was cancelled because Claude Code cannot target its conversation')
      } else if (e.isAborted) {
        await saveOwnerRecord($, undefined, { ...record, isResetPending: false })
        $.ui.toast('okf handoff: the turn was interrupted, so new_context was cancelled')
      } else {
        // A timer outlives this dispatch, and compaction runs only between turns.
        $.clock.after(0, () => {
          void resetContext($, requests.get(undefined))
        })
      }
    }

    return result
  })

  on('session.compact', async ($, e, next) => {
    // The note is written when compaction runs, so a precomputed summary would be wasted.
    if (e.trigger === 'precompute') {
      return { skip: `${PLUGIN} writes a handoff note when the compaction runs` }
    }
    const record = await ownerRecord($, e.agentId)
    const isReset =
      e.instructions?.trim() === RESET_INSTRUCTIONS && record.isResetPending === true
    $.ui.status(`okf handoff: writing${e.agentId === undefined ? '' : ' subagent note'}`)
    try {
      const boundary = requests.get(e.agentId)
      if (!boundary) throw new Error('No request boundary is available for this conversation.')
      const result = await replaceWithHandoff($, observations, e, isReset, boundary)
      if (result.messages) requests.delete(e.agentId)
      return result
    } catch (error) {
      $.ui.toast(`okf handoff failed, compacting as usual: ${errorText(error)}`)
      requests.delete(e.agentId)
      if (record.isResetPending) {
        await saveOwnerRecord($, e.agentId, { ...(await ownerRecord($, e.agentId)), isResetPending: false })
      }

      return next(e)
    } finally {
      $.ui.status(undefined)
    }
  })
}
