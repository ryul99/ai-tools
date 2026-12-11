import { randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { isRecord } from '../shared/core/common.ts'
import { DETAIL_CHARS, fingerprint, LINE_CHARS, TOPIC_CHARS } from './review.ts'
import type { NoteRecord } from './review.ts'

const MAX_NOTES = 50
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1_000
const RECORD_FILE = /^[0-9a-f-]{36}\.json$/

function missing(error: unknown): boolean {
  return isRecord(error) && error.code === 'ENOENT'
}

function parseRecord(value: unknown): NoteRecord {
  if (!isRecord(value) || typeof value.id !== 'string' || !RECORD_FILE.test(`${value.id}.json`) ||
    typeof value.sessionId !== 'string' || value.sessionId.length > 200) throw new Error('Invalid history record')
  for (const [key, max] of [['line', LINE_CHARS], ['detail', DETAIL_CHARS], ['topic', TOPIC_CHARS]] as const) {
    if (typeof value[key] !== 'string' || !value[key].trim() || value[key].length > max) throw new Error('Invalid history text')
  }
  if (!Number.isSafeInteger(value.createdAt) || !Number.isSafeInteger(value.updatedAt)) throw new Error('Invalid history timestamp')
  if (!['shown', 'opened', 'known', 'useful'].includes(String(value.feedback))) throw new Error('Invalid history feedback')
  if (!Array.isArray(value.evidence) || value.evidence.length < 1 || value.evidence.length > 3 ||
    value.evidence.some(item => typeof item !== 'string' || !/^[0-9a-f]{64}$/.test(item))) throw new Error('Invalid history evidence')
  return {
    id: value.id, sessionId: value.sessionId,
    line: value.line as string, detail: value.detail as string, topic: value.topic as string,
    evidence: value.evidence as string[], feedback: value.feedback as NoteRecord['feedback'],
    createdAt: value.createdAt as number, updatedAt: value.updatedAt as number,
  }
}

export class NoteHistory {
  readonly directory: string
  private writes: Promise<void> = Promise.resolve()

  constructor(agentDir: string, projectPath: string) {
    this.directory = join(agentDir, 'you-should-know', fingerprint(projectPath))
  }

  async load(now = Date.now()): Promise<NoteRecord[]> {
    await this.writes
    let files: string[]
    try {
      files = await readdir(this.directory)
    } catch (error) {
      if (missing(error)) return []
      throw error
    }
    const records: { file: string; record: NoteRecord }[] = []
    for (const file of files) {
      if (!RECORD_FILE.test(file)) continue
      const path = join(this.directory, file)
      try {
        const info = await stat(path)
        if (info.size > 16_384) throw new Error('Oversized history record')
        const record = parseRecord(JSON.parse(await readFile(path, 'utf8')))
        records.push({ file, record })
      } catch (error) {
        // Another session can prune a record between listing and reading it.
        if (!missing(error)) throw error
      }
    }
    const rank = { shown: 0, opened: 1, known: 2, useful: 2 }
    records.sort((a, b) => b.record.updatedAt - a.record.updatedAt || rank[b.record.feedback] - rank[a.record.feedback] || a.file.localeCompare(b.file))
    const kept = new Map<string, NoteRecord>()
    for (const { file, record } of records) {
      if (now - record.updatedAt <= MAX_AGE_MS && !kept.has(record.id) && kept.size < MAX_NOTES) {
        kept.set(record.id, record)
        continue
      }
      // Files are immutable. Pruning this snapshot cannot remove a concurrent feedback write.
      await unlink(join(this.directory, file)).catch(error => { if (!missing(error)) throw error })
    }
    return [...kept.values()]
  }

  async save(record: NoteRecord): Promise<void> {
    const copy = parseRecord(structuredClone(record))
    // Immutable feedback records avoid read-modify-write races across sessions.
    const write = this.writes.catch(() => {}).then(async () => {
      await mkdir(this.directory, { recursive: true, mode: 0o700 })
      const file = randomUUID()
      const temporary = join(this.directory, `${file}.tmp`)
      try {
        await writeFile(temporary, `${JSON.stringify(copy)}\n`, { mode: 0o600, flag: 'wx' })
        await rename(temporary, join(this.directory, `${file}.json`))
      } finally {
        await unlink(temporary).catch(error => { if (!missing(error)) throw error })
      }
    })
    this.writes = write
    return write
  }

  async flush(): Promise<void> {
    await this.writes
  }
}
