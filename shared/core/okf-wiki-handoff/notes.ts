import { HANDOFF_DIR, HANDOFF_TAG, HANDOFF_TYPE, clip, isRecord, noteName } from './common.ts'
import { withOkfSlot } from './okf_cli.ts'
import { canReadLineage, LINEAGE_META_KEY, parseLineage, sameLineage } from './lineage.ts'
import type { HandoffLineage } from './lineage.ts'

export type DirEntry = { name: string; kind: 'file' | 'dir' | 'other'; mtimeMs: number }

/** What the note store and the history need from their runtime: the plugin gives Node's, the mod the engine's. */
export type Host = {
  /** Runs `okf --format json <args>` and resolves its parsed output, or `undefined` for none; rejects when okf fails. */
  okf: (args: readonly string[], stdin?: string) => Promise<unknown>
  exists: (path: string) => Promise<boolean>
  /** The file's modification time in milliseconds, or `undefined` when it cannot be read. */
  mtimeMs: (path: string) => Promise<number | undefined>
  /** The entries of a directory, or none when it cannot be listed. */
  list: (path: string) => Promise<DirEntry[]>
  /** A small file's text, or `undefined` when it cannot be read. */
  readText: (path: string) => Promise<string | undefined>
  /** Lines `from` to `to` of a text file, both counted from 1, without their newlines. */
  readLines: (path: string, from: number, to: number) => Promise<string[]>
  lineCount: (path: string) => Promise<number>
  /**
   * The first `limit` lines that contain `needle` ignoring case, with their
   * numbers counted from 1; matching both sides lowercased is enough.
   */
  grep: (path: string, needle: string, limit: number) => Promise<{ number: number; text: string }[]>
}

export type NoteObservations = Map<string, { identity: string } | 'unread' | 'missing'>

export function forgetRevisions(observations: NoteObservations): void {
  // A new context must reread existing notes, but must not recreate deleted ones.
  for (const concept of observations.keys()) observations.set(concept, 'unread')
}

export type Store = {
  host: Host
  root: string
  generatedBy: string
  /** Only an explicit read can acknowledge deletion. */
  observations?: NoteObservations
}

export const NOTE_CONTENT =
  'The note has no fixed layout. Write what you need to pick the task up with nothing else: the goal and what finished looks like, the state of the work including what is uncommitted or waiting on the person, the person\'s rules in their own wording, the decisions made, and the next steps. Record only what the conversation shows; keep names, numbers and error messages exact; leave out what your instructions already say.'

/**
 * How a note is kept while the work goes on. A compaction's note-writing prompt
 * leaves it out: it asks for the whole note at once, with nothing to correct.
 */
export const NOTE_UPKEEP =
  'It says where the task stands now and is not a log: when something in it stops being true or stops mattering for the work ahead, change or remove it instead of adding a correction after it.'

/** Shared by the working-agent prompts of the hosts that restate it. */
export const NOTE_STEWARDSHIP =
  'What is outdated in it costs room and misleads. When and how you update it is your call, and the person does not need to hear about it.'

export const MAX_SEARCH_RESULTS = 50
const MAX_LINES_PER_NOTE = 3
const MAX_MATCHES_PER_NOTE = 200
const SEARCH_EXCERPT_CHARS = 500
// The heading already shows the title, and the other fields hold nearly the same text in every handoff note,
// so a line for them would only take the place of a body line.
const UNINFORMATIVE_FIELDS = new Set(['id', 'type', 'title', 'tags', 'description'])

export function notePath(store: Store, concept: string): string {
  return `${store.root}/${concept}.md`
}

function okf(store: Store, args: readonly string[], stdin?: string): Promise<unknown> {
  return withOkfSlot(() => store.host.okf(['--root', store.root, ...args], stdin))
}

export async function ensureBundle(store: Store): Promise<void> {
  if (!(await store.host.exists(`${store.root}/index.md`))) {
    await okf(store, ['init'])
  }
}

type Item = Record<string, unknown> & { id: string }

function items(result: unknown): Item[] {
  if (!isRecord(result) || result.has_more !== false || !Array.isArray(result.items) ||
      !result.items.every((item): item is Item => isRecord(item) && typeof item.id === 'string')) {
    throw new Error('okf returned an incomplete or invalid result.')
  }

  return result.items
}

type Revision = { id: string; identity: string }

function revision(item: Item): Revision {
  if (typeof item.identity !== 'string' || !item.identity) throw new Error('okf returned no identity.')

  return { id: item.id, identity: item.identity }
}

async function get(store: Store, concept: string, fields: string): Promise<Item> {
  const result = items(await okf(store, ['get', concept, '--fields', 'id,identity,' + fields]))
  if (result.length !== 1 || result[0].id !== concept) throw new Error('okf returned the wrong note.')

  return result[0]
}

// The body must be from the same revision as the metadata used for authorization.
async function bodies(store: Store, requested: readonly Revision[]): Promise<string[]> {
  const input = JSON.stringify({ items: requested.map(({ id, identity }) => ({ id, identity })) })
  const rows = items(await okf(store, ['get', '--input', '-', '--fields', 'id,identity,body'], input))
  if (rows.length !== requested.length) throw new Error('okf returned an incomplete batch.')

  return rows.map(({ id, identity, body }, i) => {
    if (id !== requested[i].id || identity !== requested[i].identity || typeof body !== 'string') {
      throw new Error('okf returned a different handoff revision.')
    }

    return body
  })
}

function metadataLineage(metadata: Record<string, unknown>, concept: string): HandoffLineage | undefined {
  const handoff = metadata.handoff
  if (handoff === undefined) {
    return undefined
  }
  if (!isRecord(handoff)) {
    throw new Error(`${noteName(concept)} has invalid ${LINEAGE_META_KEY} metadata.`)
  }
  if (handoff.lineage === undefined) {
    return undefined
  }
  const lineage = parseLineage(handoff.lineage)
  if (lineage === undefined) {
    throw new Error(`${noteName(concept)} has invalid ${LINEAGE_META_KEY} metadata.`)
  }

  return lineage
}

export type NoteMetadata = Revision & { metadata: Record<string, unknown>; lineage: HandoffLineage }

function parseMetadata(item: Item): NoteMetadata | undefined {
  const metadata = item.meta
  if (!item.id.startsWith(`${HANDOFF_DIR}/`) || !isRecord(metadata) ||
      !Array.isArray(metadata.tags) || !metadata.tags.includes(HANDOFF_TAG)) return undefined
  const lineage = metadataLineage(metadata, item.id)

  return lineage && { ...revision(item), metadata, lineage }
}

export async function readNoteMetadata(store: Store, concept: string): Promise<NoteMetadata | undefined> {
  return parseMetadata(await get(store, concept, 'meta'))
}

function metadataTitle(metadata: unknown): string {
  return isRecord(metadata) && typeof metadata.title === 'string' ? metadata.title : ''
}

export async function readNote(store: Store, concept: string, checked?: Revision) {
  if (!(await store.host.exists(notePath(store, concept)))) return undefined
  if (checked) {
    if (checked.id !== concept) throw new Error('Wrong handoff note.')
    const [body] = await bodies(store, [checked])

    return { body, identity: checked.identity }
  }
  const item = await get(store, concept, 'body,meta.title')
  if (typeof item.body !== 'string') throw new Error('okf returned no body.')

  return { body: item.body, identity: revision(item).identity, title: metadataTitle(item.meta) }
}

export async function noteTitles(store: Store, concepts: readonly string[]): Promise<Map<string, string>> {
  // A missing ID would fail the entire batch. Not every transcript has a note.
  const requested = []
  for (const id of new Set(concepts)) {
    if (await store.host.exists(notePath(store, id))) requested.push({ id })
  }
  if (!requested.length) return new Map()

  const input = JSON.stringify({ items: requested })
  const rows = items(await okf(store, ['get', '--input', '-', '--fields', 'id,meta.title'], input))

  return new Map(rows.map(({ id, meta }) => [id, metadataTitle(meta)]))
}

type NoteOptions = { title?: string; lineage?: HandoffLineage }

const DELETED_NOTE = 'The note was deleted. Use handoff_read before recreating it.'

function rememberWrite(store: Store, concept: string, result: unknown): void {
  if (!store.observations) return
  // A separate get could pick up another writer's revision.
  if (!isRecord(result) || result.id !== concept || typeof result.identity !== 'string' || !result.identity) {
    store.observations.set(concept, 'unread')
    throw new Error('Cannot confirm the saved revision. Use handoff_read before retrying.')
  }
  store.observations.set(concept, { identity: result.identity })
}

async function createNote(store: Store, concept: string, options: NoteOptions, body = ''): Promise<void> {
  await ensureBundle(store)
  const set = options.lineage ? { [LINEAGE_META_KEY]: options.lineage } : {}
  const result = await okf(store, [
    'create', concept, '--type', HANDOFF_TYPE, '--tag', HANDOFF_TAG, '--generated-by', store.generatedBy,
    '--title', options.title ?? `Handoff ${new Date().toISOString().slice(0, 10)}`, '--input', '-',
  ], JSON.stringify({ set, body }))
  rememberWrite(store, concept, result)
}

export async function ensureLineage(store: Store, concept: string, expected: HandoffLineage): Promise<NoteMetadata> {
  const item = await get(store, concept, 'meta')
  let target = parseMetadata(item)
  if (!target) {
    if (!isRecord(item.meta) || !Array.isArray(item.meta.tags) || !item.meta.tags.includes(HANDOFF_TAG)) {
      throw new Error(`${noteName(concept)} is not a handoff note.`)
    }
    await okf(store, ['update', concept, '--input', '-'], JSON.stringify({
      set: { [LINEAGE_META_KEY]: expected }, if_match: revision(item).identity,
    }))
    target = await readNoteMetadata(store, concept)
  }
  if (!target || !sameLineage(target.lineage, expected)) {
    throw new Error(`${noteName(concept)} belongs to a different handoff lineage.`)
  }

  return target
}

export async function ensureNote(store: Store, concept: string, options: NoteOptions & { lineage: HandoffLineage }): Promise<NoteMetadata | undefined> {
  if (!(await store.host.exists(notePath(store, concept)))) {
    if (store.observations?.has(concept)) return undefined
    await createNote(store, concept, options)
  }
  const target = await ensureLineage(store, concept, options.lineage)
  if (typeof store.observations?.get(concept) !== 'object') store.observations?.set(concept, 'unread')

  return target
}

export async function writeNote(
  store: Store,
  concept: string,
  options: NoteOptions & { body: string; checked?: NoteMetadata },
): Promise<number> {
  const text = options.body.trim()
  const body = text === '' ? '' : `${text}\n`
  const observed = store.observations?.get(concept)
  let identity: string
  if (options.checked) {
    if (options.checked.id !== concept || !options.lineage || !sameLineage(options.checked.lineage, options.lineage)) {
      throw new Error('This session does not own its handoff note.')
    }
    identity = options.checked.identity
  } else if (!(await store.host.exists(notePath(store, concept)))) {
    if (observed && observed !== 'missing') throw new Error(DELETED_NOTE)
    await createNote(store, concept, options, body)

    return text.length
  } else {
    if (options.lineage) {
      const target = await readNoteMetadata(store, concept)
      if (!target || !sameLineage(target.lineage, options.lineage)) {
        throw new Error(`${noteName(concept)} belongs to a different handoff lineage.`)
      }
    }
    if (typeof observed !== 'object') {
      store.observations?.set(concept, 'unread')
      throw new Error('Use handoff_read before replacing an existing note.')
    }
    identity = observed.identity
  }
  const result = await okf(store, ['update', concept, '--input', '-'], JSON.stringify({
    set: { title: options.title }, body, if_match: identity,
  }))
  rememberWrite(store, concept, result)

  return text.length
}

export type NoteEdit = { oldText: string; newText: string }

export const EDITS_PROPERTY = {
  type: 'array',
  minItems: 1,
  description: 'Replacements matched against the note as it is now, not one after another.',
  items: {
    type: 'object',
    properties: {
      old_text: { type: 'string', description: 'Text that appears exactly once in the note and overlaps no other edit.' },
      new_text: { type: 'string', description: 'The text to put in its place; empty to remove it.' },
    },
    required: ['old_text', 'new_text'],
    additionalProperties: false,
  },
}

export function parseEdits(value: unknown): NoteEdit[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error('Pass "edits" as a list of { old_text, new_text } replacements.')
  }

  return value.map((edit, index) => {
    if (!isRecord(edit) || typeof edit.old_text !== 'string' || typeof edit.new_text !== 'string') {
      throw new Error(`edits[${index}] needs "old_text" and "new_text" strings.`)
    }

    return { oldText: edit.old_text, newText: edit.new_text }
  })
}

/** All or nothing, so a failed edit never leaves the note half changed. */
export function applyEdits(body: string, edits: readonly NoteEdit[]): string {
  const spans = edits
    .map(({ oldText, newText }, index) => {
      if (oldText === '') {
        throw new Error(`edits[${index}].old_text must not be empty.`)
      }
      const start = body.indexOf(oldText)
      if (start === -1) {
        throw new Error(`edits[${index}].old_text does not appear exactly in the note; read the note again.`)
      }
      if (body.indexOf(oldText, start + 1) !== -1) {
        throw new Error(`edits[${index}].old_text appears more than once in the note; include more of the surrounding text.`)
      }

      return { start, end: start + oldText.length, newText, index }
    })
    .sort((a, b) => a.start - b.start)
  let text = ''
  let at = 0
  for (const span of spans) {
    if (span.start < at) {
      throw new Error(`edits[${span.index}] overlaps another edit; merge them into one.`)
    }
    text += body.slice(at, span.start) + span.newText
    at = span.end
  }

  return text + body.slice(at)
}

export async function editNote(store: Store, concept: string, edits: readonly NoteEdit[], lineage?: HandoffLineage): Promise<number> {
  const observed = store.observations?.get(concept)
  if (!(await store.host.exists(notePath(store, concept)))) {
    if (observed && observed !== 'missing') throw new Error(DELETED_NOTE)
    throw new Error(`${noteName(concept)} has not been written yet; write the whole note first.`)
  }
  const checked = lineage ? await ownedMetadata(store, concept, lineage) : undefined
  const current = await readNote(store, concept, checked)
  if (!current) throw new Error(DELETED_NOTE)
  const text = applyEdits(current.body, edits).trim()
  if (text === '') {
    throw new Error('The edits would leave the note blank; write the whole note instead.')
  }
  const result = await okf(store, ['update', concept, '--body-file', '-', '--if-match', current.identity], `${text}\n`)
  // An exact edit does not mean the caller saw the rest of the note.
  if (typeof observed === 'object' && observed.identity === current.identity) {
    rememberWrite(store, concept, result)
  } else {
    store.observations?.set(concept, 'unread')
  }

  return text.length
}

/** The size is there for the agent to judge when the note needs tidying. */
export function savedText(concept: string, options: { isEdit: boolean; chars: number }): string {
  return `${options.isEdit ? 'Edited' : 'Saved'} ${noteName(concept)}. The note is now ${options.chars.toLocaleString('en-US')} characters.`
}

export function utcMinute(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`
}

function missingNoteText(store: Store, concept: string): string {
  const known = store.observations?.has(concept)
  store.observations?.set(concept, 'missing')

  return known ? `${noteName(concept)} is missing. Use handoff_write to recreate it.` : `${noteName(concept)} has not been written yet.`
}

export async function ownedMetadata(store: Store, concept: string, lineage: HandoffLineage) {
  const checked = await readNoteMetadata(store, concept)
  if (!checked || !sameLineage(lineage, checked.lineage)) throw new Error('This session does not own its handoff note.')

  return checked
}

export async function ownedNote(store: Store, concept: string, lineage: HandoffLineage) {
  const checked = await ownedMetadata(store, concept, lineage)
  const note = await readNote(store, concept, checked)
  if (!note) throw new Error('The handoff note was deleted.')

  return { checked, body: note.body.trim() }
}

export async function ownNoteText(store: Store, concept: string, lineage: HandoffLineage) {
  if (!(await store.host.exists(notePath(store, concept)))) return missingNoteText(store, concept)

  return noteText(store, concept, lineage, await ownedMetadata(store, concept, lineage))
}

export async function noteText(store: Store, concept: string, principal?: HandoffLineage, own?: NoteMetadata): Promise<string> {
  let target: NoteMetadata | undefined
  if (principal !== undefined) {
    target = own?.id === concept ? own : await readNoteMetadata(store, concept).catch(() => undefined)
    if (target === undefined || !canReadLineage(principal, target.lineage)) {
      throw new Error('That handoff note is not readable from this session.')
    }
  }
  const note = await readNote(store, concept, target)
  if (note === undefined) {
    if (principal && !own) throw new Error('That handoff note is not readable from this session.')
    return missingNoteText(store, concept)
  }
  if (!principal || (target && sameLineage(principal, target.lineage))) {
    store.observations?.set(concept, { identity: note.identity })
  }
  const title = target ? metadataTitle(target.metadata) : note.title ?? ''
  const heading = title === '' ? noteName(concept) : `${noteName(concept)} (${title})`

  return `${heading}\n\n${note.body.trim() || '(empty)'}`
}

export type LineageIndex = {
  byConcept: ReadonlyMap<string, HandoffLineage>
  readableConcepts: (principal: HandoffLineage) => ReadonlySet<string>
  canReadTranscript: (principal: HandoffLineage, sessionId: string, agentId?: string) => boolean
  titleOf: (principal: HandoffLineage, sessionId: string) => string
}

async function listNotes(store: Store, scope: string): Promise<NoteMetadata[]> {
  if (!(await store.host.exists(`${store.root}/${scope}`))) return []
  const fields = 'id,identity,meta.tags,meta.title,meta.description,meta.handoff.lineage'
  const rows = items(await okf(store, ['list', scope, '--tag', HANDOFF_TAG, '--fields', fields]))
  const notes: NoteMetadata[] = []
  for (const item of rows) {
    if (!item.id.startsWith(`${scope}/`)) continue
    try {
      const note = parseMetadata(item)
      if (note) notes.push(note)
    } catch {
      // Invalid ownership must not authorize a body or transcript read.
    }
  }

  return notes
}

export async function lineageIndex(
  store: Store,
  options: { scope?: string; sessionSlugs?: readonly string[] } = {},
): Promise<LineageIndex> {
  const byConcept = new Map<string, HandoffLineage>()
  const bySession = new Map<string, NoteMetadata[]>()
  for (const note of await listNotes(store, options.scope ?? HANDOFF_DIR)) {
    if (options.sessionSlugs && !options.sessionSlugs.includes(note.id.split('/')[2])) continue
    byConcept.set(note.id, note.lineage)
    const key = note.lineage.transcript.session_id
    const entries = bySession.get(key) ?? []
    entries.push(note)
    bySession.set(key, entries)
  }

  function readable(principal: HandoffLineage, sessionId: string, agentId?: string) {
    return bySession.get(sessionId)?.find(({ lineage }) =>
      lineage.transcript.kind === principal.host && lineage.transcript.agent_id === agentId &&
      canReadLineage(principal, lineage))
  }

  return {
    byConcept,
    readableConcepts(principal) {
      return new Set([...byConcept].filter(([, target]) => canReadLineage(principal, target)).map(([concept]) => concept))
    },
    canReadTranscript: (principal, sessionId, agentId) => readable(principal, sessionId, agentId) !== undefined,
    titleOf: (principal, sessionId) => metadataTitle(readable(principal, sessionId)?.metadata),
  }
}

type SearchNote = Record<string, unknown> & { id: string; matches: unknown[] }

function containsQuery(text: string, terms: readonly string[]): boolean {
  const lowered = text.toLowerCase()

  return terms.some(term => lowered.includes(term))
}

async function searchAllowedNotes(
  store: Store,
  scope: string,
  query: string,
  principal: HandoffLineage,
): Promise<SearchNote[]> {
  const terms = [...new Set(query.toLowerCase().split(/\s+/).filter(Boolean))]
  const allowed = (await listNotes(store, scope)).filter(note => canReadLineage(principal, note.lineage))
  if (!allowed.length) return []
  const contents = await bodies(store, allowed)
  const candidates = allowed.map(({ id, metadata }, position) => {
    const matches: Record<string, unknown>[] = []
    let score = 0
    const addField = (field: string, value: unknown, weight: number) => {
      const text = Array.isArray(value) ? value.filter(item => typeof item === 'string').join(' ') : value
      if (typeof text !== 'string' || !containsQuery(text, terms)) return
      if (matches.length < MAX_MATCHES_PER_NOTE) {
        matches.push({ field, excerpt: clip(text, SEARCH_EXCERPT_CHARS) })
      }
      score += weight
    }
    addField('id', id, 8)
    addField('title', metadata.title, 8)
    addField('tags', metadata.tags, 4)
    addField('description', metadata.description, 2)
    for (const [index, line] of contents[position].split('\n').entries()) {
      if (containsQuery(line, terms)) {
        if (matches.length < MAX_MATCHES_PER_NOTE) {
          matches.push({ field: 'body', line: index + 1, excerpt: clip(line, SEARCH_EXCERPT_CHARS) })
        }
        score += 1
      }
    }

    return matches.length === 0 ? undefined : { id, title: metadata.title, matches, score }
  })

  const ranked = candidates.filter((candidate): candidate is Exclude<typeof candidate, undefined> => candidate !== undefined)

  return ranked.sort((left, right) => right.score - left.score || left.id.localeCompare(right.id))
}

async function searchCliNotes(store: Store, scope: string, query: string): Promise<SearchNote[]> {
  const found = items(await okf(store, [
    'search', '--path', scope, '--tag', HANDOFF_TAG, '--fields', 'id,meta.title,matches', '--', query,
  ]))

  return found.map(item => {
    if (!Array.isArray(item.matches)) throw new Error('okf search returned an invalid result.')

    return { id: item.id, title: metadataTitle(item.meta), matches: item.matches }
  })
}

export async function searchNotesText(
  store: Store,
  folder: string,
  query: string,
  limit: number,
  allProjects = false,
  principal?: HandoffLineage,
): Promise<string> {
  const scope = allProjects ? HANDOFF_DIR : folder
  if (!(await store.host.exists(`${store.root}/${scope}`))) {
    return allProjects ? 'No handoff note has been written yet.' : 'No handoff note has been written in this project yet.'
  }
  const found = principal === undefined
    ? await searchCliNotes(store, scope, query)
    : await searchAllowedNotes(store, scope, query, principal)
  const notes = found.filter(concept => concept.id.startsWith(`${scope}/`))
  if (notes.length === 0) {
    return `No handoff note of ${allProjects ? 'any project' : 'this project'} matches "${query}".`
  }
  const parts = notes.slice(0, limit).map(({ id, title, matches }) => {
    const useful = matches.filter(isRecord).filter((match) => !UNINFORMATIVE_FIELDS.has(String(match.field)))
    const lines = useful.slice(0, MAX_LINES_PER_NOTE).map((match) => {
      const where = match.field === 'body' && typeof match.line === 'number' ? `L${match.line}` : String(match.field ?? '')

      return `  ${where}: ${String(match.excerpt ?? '').trim()}`
    })
    if (useful.length > lines.length) {
      lines.push(`  (+${useful.length - lines.length} more)`)
    }

    return [`- \`${noteName(id)}\`${typeof title === 'string' ? ` (${title})` : ''}`, ...lines].join('\n')
  })
  const more = notes.length > parts.length ? `\n\n[${notes.length - parts.length} more notes: narrow the query or raise limit]` : ''

  return `${parts.join('\n')}${more}`
}
