import { isRecord } from './common.ts'

export const LINEAGE_VERSION = 1
export const LINEAGE_META_KEY = 'handoff.lineage'

export type LineageHost = 'pi' | 'claude' | 'codex'

export type TranscriptLocator = {
  kind: LineageHost
  session_id: string
  agent_id?: string
}

export type HandoffLineage = {
  version: typeof LINEAGE_VERSION
  host: LineageHost
  session_id: string
  root_session_id: string
  parent_session_id?: string
  ancestor_session_ids: string[]
  transcript: TranscriptLocator
}

const MAX_ID_CHARS = 256
const MAX_DEPTH = 64

function nonemptyId(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' && value === value.trim() && value.length <= MAX_ID_CHARS ? value : undefined
}

function sameStrings(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index])
}

export function parseLineage(value: unknown): HandoffLineage | undefined {
  if (!isRecord(value) || value.version !== LINEAGE_VERSION) {
    return undefined
  }
  const host = value.host
  if (host !== 'pi' && host !== 'claude' && host !== 'codex') {
    return undefined
  }
  const sessionId = nonemptyId(value.session_id)
  const rootSessionId = nonemptyId(value.root_session_id)
  const parentSessionId = value.parent_session_id === undefined ? undefined : nonemptyId(value.parent_session_id)
  const ancestors = value.ancestor_session_ids
  const transcript = value.transcript
  if (
    sessionId === undefined ||
    rootSessionId === undefined ||
    (value.parent_session_id !== undefined && parentSessionId === undefined) ||
    !Array.isArray(ancestors) ||
    ancestors.length > MAX_DEPTH ||
    !isRecord(transcript)
  ) {
    return undefined
  }
  const ancestorIds = ancestors.map(nonemptyId)
  if (ancestorIds.some(id => id === undefined)) {
    return undefined
  }
  const ancestorSessionIds = ancestorIds as string[]
  const transcriptKind = transcript.kind
  const transcriptSessionId = nonemptyId(transcript.session_id)
  const transcriptAgentId = transcript.agent_id === undefined ? undefined : nonemptyId(transcript.agent_id)
  if (
    (transcriptKind !== 'pi' && transcriptKind !== 'claude' && transcriptKind !== 'codex') ||
    transcriptKind !== host ||
    transcriptSessionId === undefined ||
    (transcript.agent_id !== undefined && transcriptAgentId === undefined) ||
    new Set(ancestorSessionIds).size !== ancestorSessionIds.length ||
    ancestorSessionIds.includes(sessionId)
  ) {
    return undefined
  }
  if (parentSessionId === undefined) {
    if (rootSessionId !== sessionId || ancestorSessionIds.length !== 0) {
      return undefined
    }
  } else if (
    ancestorSessionIds.length === 0 ||
    ancestorSessionIds[0] !== rootSessionId ||
    ancestorSessionIds.at(-1) !== parentSessionId
  ) {
    return undefined
  }

  return {
    version: LINEAGE_VERSION,
    host,
    session_id: sessionId,
    root_session_id: rootSessionId,
    ...(parentSessionId === undefined ? {} : { parent_session_id: parentSessionId }),
    ancestor_session_ids: ancestorSessionIds,
    transcript: {
      kind: transcriptKind,
      session_id: transcriptSessionId,
      ...(transcriptAgentId === undefined ? {} : { agent_id: transcriptAgentId }),
    },
  }
}

export function sameLineage(left: HandoffLineage, right: HandoffLineage): boolean {
  return (
    left.version === right.version &&
    left.host === right.host &&
    left.session_id === right.session_id &&
    left.root_session_id === right.root_session_id &&
    left.parent_session_id === right.parent_session_id &&
    sameStrings(left.ancestor_session_ids, right.ancestor_session_ids) &&
    left.transcript.kind === right.transcript.kind &&
    left.transcript.session_id === right.transcript.session_id &&
    left.transcript.agent_id === right.transcript.agent_id
  )
}

export function rootLineage(
  host: LineageHost,
  sessionId: string,
  transcript: TranscriptLocator = { kind: host, session_id: sessionId },
): HandoffLineage {
  const parsed = parseLineage({
    version: LINEAGE_VERSION,
    host,
    session_id: sessionId,
    root_session_id: sessionId,
    ancestor_session_ids: [],
    transcript,
  })
  if (parsed === undefined) {
    throw new Error('Cannot create handoff lineage from an invalid root session identity.')
  }

  return parsed
}

export function childLineage(
  parent: HandoffLineage,
  sessionId: string,
  transcript: TranscriptLocator,
): HandoffLineage {
  const parsed = parseLineage({
    version: LINEAGE_VERSION,
    host: parent.host,
    session_id: sessionId,
    root_session_id: parent.root_session_id,
    parent_session_id: parent.session_id,
    ancestor_session_ids: [...parent.ancestor_session_ids, parent.session_id],
    transcript,
  })
  if (parsed === undefined) {
    throw new Error('Cannot create handoff lineage from an invalid child session identity.')
  }

  return parsed
}

/** Within one lineage graph, a session may read only itself and descendants; other graphs are readable. */
export function canReadLineage(principal: HandoffLineage, target: HandoffLineage): boolean {
  const sameGraph = principal.host === target.host && principal.root_session_id === target.root_session_id

  return !sameGraph || principal.session_id === target.session_id || target.ancestor_session_ids.includes(principal.session_id)
}

/** A session may change only its own note. */
export function canWriteLineage(principal: HandoffLineage, target: HandoffLineage): boolean {
  return principal.session_id === target.session_id
}
