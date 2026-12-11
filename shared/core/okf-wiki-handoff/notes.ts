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

export type Store = { host: Host; root: string; generatedBy: string }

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

async function readMetadata(store: Store, concept: string): Promise<Record<string, unknown>> {
  const metadata = await okf(store, ['meta', 'get', concept])
  if (!isRecord(metadata)) {
    throw new Error(`okf meta get ${concept} returned no metadata`)
  }

  return metadata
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

export async function readLineage(store: Store, concept: string): Promise<HandoffLineage | undefined> {
  return metadataLineage(await readMetadata(store, concept), concept)
}

export type NoteMetadata = { metadata: Record<string, unknown>; lineage: HandoffLineage }

export async function readNoteMetadata(store: Store, concept: string): Promise<NoteMetadata | undefined> {
  const metadata = await readMetadata(store, concept)
  const lineage = metadataLineage(metadata, concept)
  if (!concept.startsWith(`${HANDOFF_DIR}/`) || !Array.isArray(metadata.tags) || !metadata.tags.includes(HANDOFF_TAG) || lineage === undefined) {
    return undefined
  }

  return { metadata, lineage }
}

function metadataTitle(metadata: Record<string, unknown>): string {
  return typeof metadata.title === 'string' ? metadata.title : ''
}

export async function readNote(
  store: Store,
  concept: string,
): Promise<{ body: string; identity: string } | undefined> {
  if (!(await store.host.exists(notePath(store, concept)))) {
    return undefined
  }
  const current = await okf(store, ['body', 'get', concept])
  if (!isRecord(current) || typeof current.identity !== 'string') {
    throw new Error(`okf body get ${concept} returned no identity`)
  }

  return { body: typeof current.body === 'string' ? current.body : '', identity: current.identity }
}

export async function noteTitle(store: Store, concept: string): Promise<string> {
  const title = await okf(store, ['meta', 'get', concept, 'title']).catch(() => undefined)

  return typeof title === 'string' ? title : ''
}

async function createNote(store: Store, concept: string, title?: string): Promise<void> {
  await ensureBundle(store)
  await okf(store, [
    'new',
    concept,
    '--type',
    HANDOFF_TYPE,
    '--title',
    title ?? `Handoff ${new Date().toISOString().slice(0, 10)}`,
    '--tag',
    HANDOFF_TAG,
    '--generated-by',
    store.generatedBy,
  ])
}

export async function ensureLineage(store: Store, concept: string, expected: HandoffLineage): Promise<void> {
  const current = await readLineage(store, concept)
  if (current !== undefined) {
    if (!sameLineage(current, expected)) {
      throw new Error(`${noteName(concept)} belongs to a different handoff lineage.`)
    }
    return
  }
  await okf(store, ['meta', 'set', concept, LINEAGE_META_KEY, JSON.stringify(expected), '--type', 'json'])
  const saved = await readLineage(store, concept)
  if (saved === undefined || !sameLineage(saved, expected)) {
    throw new Error(`Could not establish the handoff lineage for ${noteName(concept)}.`)
  }
}

export async function ensureNote(
  store: Store,
  concept: string,
  options: { title?: string; lineage: HandoffLineage },
): Promise<void> {
  if (!(await store.host.exists(notePath(store, concept)))) {
    await createNote(store, concept, options.title)
  }
  await ensureLineage(store, concept, options.lineage)
}

export async function writeNote(
  store: Store,
  concept: string,
  options: { title?: string; body: string; lineage?: HandoffLineage },
): Promise<number> {
  if (options.lineage !== undefined) {
    await ensureNote(store, concept, { title: options.title, lineage: options.lineage })
  } else if (!(await store.host.exists(notePath(store, concept)))) {
    await createNote(store, concept, options.title)
  }
  if (options.title !== undefined) {
    await okf(store, ['meta', 'set', concept, 'title', options.title])
  }
  const current = await readNote(store, concept)
  if (current === undefined) {
    throw new Error(`${concept} disappeared while it was written`)
  }
  const text = options.body.trim()
  await okf(store, ['body', 'set', concept, '--if-match', current.identity], text === '' ? '' : `${text}\n`)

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

export async function editNote(store: Store, concept: string, edits: readonly NoteEdit[]): Promise<number> {
  const current = await readNote(store, concept)
  if (current === undefined) {
    throw new Error(`${noteName(concept)} has not been written yet; write the whole note first.`)
  }
  const text = applyEdits(current.body, edits).trim()
  if (text === '') {
    throw new Error('The edits would leave the note blank; write the whole note instead.')
  }
  await okf(store, ['body', 'set', concept, '--if-match', current.identity], `${text}\n`)

  return text.length
}

/** The size is there for the agent to judge when the note needs tidying. */
export function savedText(concept: string, options: { isEdit: boolean; chars: number }): string {
  return `${options.isEdit ? 'Edited' : 'Saved'} ${noteName(concept)}. The note is now ${options.chars.toLocaleString('en-US')} characters.`
}

export function utcMinute(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`
}

export async function noteText(store: Store, concept: string, principal?: HandoffLineage): Promise<string> {
  let knownTitle: string | undefined
  if (principal !== undefined) {
    const target = await readNoteMetadata(store, concept).catch(() => undefined)
    if (target === undefined || !canReadLineage(principal, target.lineage)) {
      throw new Error('That handoff note is not readable from this session.')
    }
    knownTitle = metadataTitle(target.metadata)
  }
  const note = await readNote(store, concept)
  if (note === undefined) {
    return `${noteName(concept)} has not been written yet.`
  }
  const title = knownTitle ?? await noteTitle(store, concept)
  const heading = title === '' ? noteName(concept) : `${noteName(concept)} (${title})`

  return `${heading}\n\n${note.body.trim() || '(empty)'}`
}

export type LineageIndex = {
  byConcept: ReadonlyMap<string, HandoffLineage>
  readableConcepts: (principal: HandoffLineage) => ReadonlySet<string>
  canReadTranscript: (principal: HandoffLineage, sessionId: string, agentId?: string) => boolean
}

async function listNotes(store: Store, scope: string): Promise<string[]> {
  const listed = await okf(store, ['list', scope, '--tag', HANDOFF_TAG]).catch(() => [])

  return (Array.isArray(listed) ? listed : [])
    .filter((item): item is Record<string, unknown> & { id: string } => isRecord(item) && typeof item.id === 'string')
    .map(item => item.id)
    .filter(id => id.startsWith(`${scope}/`))
}

export async function lineageIndex(
  store: Store,
  options: { scope?: string; sessionSlugs?: readonly string[] } = {},
): Promise<LineageIndex> {
  const concepts = await listNotes(store, options.scope ?? HANDOFF_DIR)
  const slugs = options.sessionSlugs
  const selected = slugs === undefined ? concepts : concepts.filter(concept => slugs.includes(concept.split('/')[2]))
  const entries = await Promise.all(selected.map(async concept => {
    const lineage = await readLineage(store, concept).catch(() => undefined)

    return lineage === undefined ? undefined : [concept, lineage] as const
  }))
  const byConcept = new Map(entries.filter(entry => entry !== undefined))

  return {
    byConcept,
    readableConcepts(principal) {
      return new Set([...byConcept].filter(([, target]) => canReadLineage(principal, target)).map(([concept]) => concept))
    },
    canReadTranscript(principal, sessionId, agentId) {
      return [...byConcept.values()].some(target =>
        canReadLineage(principal, target) &&
        target.transcript.session_id === sessionId &&
        target.transcript.agent_id === agentId,
      )
    },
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
  const concepts = await listNotes(store, scope)
  const candidates = await Promise.all(concepts.map(async id => {
    const target = await readNoteMetadata(store, id).catch(() => undefined)
    if (target === undefined || !canReadLineage(principal, target.lineage)) {
      return undefined
    }
    const { metadata } = target
    const note = await readNote(store, id)
    if (note === undefined) {
      return undefined
    }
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
    for (const [index, line] of note.body.split('\n').entries()) {
      if (containsQuery(line, terms)) {
        if (matches.length < MAX_MATCHES_PER_NOTE) {
          matches.push({ field: 'body', line: index + 1, excerpt: clip(line, SEARCH_EXCERPT_CHARS) })
        }
        score += 1
      }
    }

    return matches.length === 0 ? undefined : { id, title: metadata.title, matches, score }
  }))

  const ranked = candidates.filter((candidate): candidate is Exclude<typeof candidate, undefined> => candidate !== undefined)

  return ranked.sort((left, right) => right.score - left.score || left.id.localeCompare(right.id))
}

async function searchCliNotes(store: Store, query: string): Promise<SearchNote[]> {
  const found = await okf(store, ['search', query, '--tag', HANDOFF_TAG, '--with-matches'])
  if (
    !Array.isArray(found) ||
    !found.every((item): item is SearchNote => isRecord(item) && typeof item.id === 'string' && Array.isArray(item.matches))
  ) {
    throw new Error('okf search returned an invalid result; expected an array of concepts with id and matches.')
  }

  return found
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
    ? await searchCliNotes(store, query)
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
