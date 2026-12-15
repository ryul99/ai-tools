import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync, watch, type FSWatcher } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { registerSubcommands } from '../shared/pi/subcommands.ts'

const ID = 'agent-intercom'
const RETRY_MS = 500
const MAX_SETUP_ATTEMPTS = 20
const WAKE_DEBOUNCE_MS = 300

interface SessionRecord {
  id: string
  tool: string
  label: string
  pid: number
  toolPid: number
  startedAt: string
  endedAt?: string
  status?: 'live' | 'ended'
}

interface MessageRecord {
  id: string
  from: string
  fromTool: string
  fromLabel: string
  body: string
  createdAt: string
}

function readJson<T>(path: string): T | undefined {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as T
  } catch {
    return undefined
  }
}

function intercomHome(): string {
  return process.env.INTERCOM_HOME ?? join(homedir(), '.local', 'share', 'agent-intercom')
}

// pi spawns the MCP server indirectly (npx -> sh -c -> node), so the recorded
// pid is a descendant of pi's own pid, never pi's pid itself.
function parentPids(): Map<number, number> {
  const parentOf = new Map<number, number>()
  try {
    const table = execFileSync('ps', ['-A', '-o', 'pid=,ppid='], {
      encoding: 'utf8',
      timeout: 2000,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    for (const line of table.split('\n')) {
      const [pid, ppid] = line.trim().split(/\s+/).map(Number)
      if (pid) parentOf.set(pid, ppid)
    }
  } catch {
  }
  return parentOf
}

function hasAncestor(pid: number, ancestor: number, parentOf: Map<number, number>): boolean {
  const seen = new Set<number>()
  let current = pid
  while (current > 1 && !seen.has(current)) {
    if (current === ancestor) return true
    seen.add(current)
    const parent = parentOf.get(current)
    if (parent === undefined) return false
    current = parent
  }
  return current === ancestor
}

function findOwnSession(home: string): SessionRecord | undefined {
  let names: string[]
  try {
    names = readdirSync(join(home, 'sessions'))
  } catch {
    return undefined
  }
  const sessions: SessionRecord[] = []
  for (const name of names) {
    if (!name.endsWith('.json')) continue
    const session = readJson<SessionRecord>(join(home, 'sessions', name))
    if (session && !session.endedAt && session.status !== 'ended') sessions.push(session)
  }
  const parentOf = parentPids()
  const matches = sessions.filter(
    s =>
      (typeof s.pid === 'number' && hasAncestor(s.pid, process.pid, parentOf)) ||
      (typeof s.toolPid === 'number' && hasAncestor(s.toolPid, process.pid, parentOf)),
  )
  return matches.sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0]
}

function readUnread(home: string, sessionId: string): MessageRecord[] {
  let names: string[]
  try {
    names = readdirSync(join(home, 'inbox', sessionId))
  } catch {
    return []
  }
  const messages: MessageRecord[] = []
  for (const name of names) {
    if (!name.endsWith('.json')) continue
    const message = readJson<MessageRecord>(join(home, 'inbox', sessionId, name))
    if (message) messages.push(message)
  }
  return messages.sort((a, b) => a.id.localeCompare(b.id))
}

function renderUnreadLines(messages: MessageRecord[]): string[] {
  return messages.map(
    m => `- ${m.id} from ${m.fromLabel} (${m.fromTool}) at ${m.createdAt}`,
  )
}

function renderUnread(messages: MessageRecord[]): string {
  return [
    `[agent-intercom] Unread messages: ${messages.length}. Read full messages with inbox(ids), then mark_read after handling them.`,
    ...renderUnreadLines(messages),
  ].join('\n')
}

function renderWake(messages: MessageRecord[]): string {
  const lines = [
    `[agent-intercom] New messages: ${messages.length}.`,
    ...renderUnreadLines(messages),
    'Read full messages with inbox(ids), then mark_read after handling them.',
  ]
  return lines.join('\n')
}

export default function agentIntercom(pi: ExtensionAPI): void {
  // Register the MCP server unless the user already configured it;
  // mcp.json entries win over this registration, so manual setups are safe.
  pi.registerMcpServer('agent-intercom', {
    command: 'npx',
    args: ['--yes', 'github:ryul99/agent-intercom#v0.3.0'],
    exposure: 'direct',
    description: '1:1 async messages between agent sessions on this machine',
  })

  let watcher: FSWatcher | undefined
  let wakeTimer: ReturnType<typeof setTimeout> | undefined
  let setupTimer: ReturnType<typeof setTimeout> | undefined
  let watchedSession: SessionRecord | undefined
  let lastWakeError: string | undefined
  let notify: ((message: string, type?: 'info' | 'warning' | 'error') => void) | undefined
  // The watcher can see pre-existing mail before the agent has been notified.
  let seenIds = new Set<string>()
  const notifiedIds = new Set<string>()
  const resetNotifications = () => notifiedIds.clear()

  const pendingMail = (unread: MessageRecord[], source: 'watcher' | 'prompt') => {
    const pending = unread.filter(m => !notifiedIds.has(m.id) && (source === 'prompt' || !seenIds.has(m.id)))
    seenIds = new Set(unread.map(m => m.id))
    for (const id of notifiedIds) {
      if (!seenIds.has(id)) notifiedIds.delete(id)
    }
    return pending
  }

  const wakeIfFresh = () => {
    try {
      const home = intercomHome()
      const session = findOwnSession(home)
      if (!session) return
      const fresh = pendingMail(readUnread(home, session.id), 'watcher')
      if (fresh.length === 0) return
      pi.sendMessage(
        { customType: ID, content: renderWake(fresh), display: true },
        // Idle: starts a turn. Busy: delivered as a steer after the current
        // turn's tool calls. Either way it wakes a session doing nothing.
        { deliverAs: 'steer', triggerTurn: true },
      )
      for (const m of fresh) notifiedIds.add(m.id)
    } catch {
      // A failed wake must never take the session down; the message stays
      // unread and the next prompt injection will surface it.
    }
  }

  const scheduleWake = () => {
    clearTimeout(wakeTimer)
    wakeTimer = setTimeout(wakeIfFresh, WAKE_DEBOUNCE_MS)
  }

  const startWatching = (session: SessionRecord): boolean => {
    const home = intercomHome()
    const inboxDir = join(home, 'inbox', session.id)
    try {
      // Leave pre-existing mail for the next prompt instead of waking an idle session.
      seenIds = new Set(readUnread(home, session.id).map(m => m.id))
      watcher = watch(inboxDir, { persistent: false }, (eventType, filename) => {
        if (filename && !String(filename).endsWith('.json')) return
        if (eventType !== 'rename') return
        scheduleWake()
      })
      watchedSession = session
      lastWakeError = undefined
      watcher.on('error', error => {
        lastWakeError = error.message
        try {
          watcher?.close()
        } catch {
          // already closed
        }
        watcher = undefined
        watchedSession = undefined
      })
      return true
    } catch (error) {
      lastWakeError = error instanceof Error ? error.message : String(error)
      return false
    }
  }

  const setupWatcher = (attempt: number) => {
    setupTimer = undefined
    if (watcher) return
    const session = findOwnSession(intercomHome())
    if (session && startWatching(session)) return
    if (attempt < MAX_SETUP_ATTEMPTS) {
      setupTimer = setTimeout(() => setupWatcher(attempt + 1), RETRY_MS)
      return
    }
    if (!session) lastWakeError = 'Could not identify this Pi session in the agent-intercom registry.'
    notify?.(
      session
        ? 'agent-intercom: failed to watch the inbox directory; new-message wake is disabled for this session. Prompt-time unread injection still works.'
        : 'agent-intercom: could not identify this session from the registry; new-message wake is disabled for this session.',
      'warning',
    )
  }

  registerSubcommands(pi, 'intercom', {
    description: 'Agent intercom: status',
    handlers: {
      status: ctx => {
        const home = intercomHome()
        const session = findOwnSession(home)
        const unread = session ? readUnread(home, session.id).length : 0
        const wake = watcher && watchedSession?.id === session?.id
          ? 'active'
          : setupTimer
            ? 'connecting'
            : 'unavailable'
        const lines = [
          'Agent intercom',
          session
            ? `Session: ${session.label} (${session.tool}, ${session.id})`
            : 'Session: not registered',
          `Wake: ${wake}`,
          `Unread: ${unread}`,
        ]
        if (wake === 'unavailable') {
          if (lastWakeError) lines.push(`Last error: ${lastWakeError}`)
          lines.push('Fallback: unread messages are injected with the next prompt.')
        }
        ctx.ui.notify(lines.join('\n'), wake === 'unavailable' ? 'warning' : 'info')
      },
    },
  })

  pi.on('session_tree', resetNotifications)
  pi.on('session_compact', resetNotifications)
  pi.on('session_start', (_event, ctx) => {
    resetNotifications()
    seenIds.clear()
    notify = (message, type) => ctx.ui.notify(message, type)
    // The MCP server registers this session asynchronously, so retry for a
    // while instead of watching nothing.
    setupTimer = setTimeout(() => setupWatcher(0), RETRY_MS)
  })

  pi.on('session_shutdown', () => {
    notify = undefined
    clearTimeout(setupTimer)
    clearTimeout(wakeTimer)
    try {
      watcher?.close()
    } catch {
      // already closed
    }
    watcher = undefined
    watchedSession = undefined
  })

  pi.on('before_agent_start', event => {
    // A watcher wake already carries the notification that started this run.
    if (event.messageType === 'custom' && event.message.customType === ID) return
    try {
      const home = intercomHome()
      const session = findOwnSession(home)
      if (!session) return
      const pending = pendingMail(readUnread(home, session.id), 'prompt')
      if (pending.length === 0) return
      for (const m of pending) notifiedIds.add(m.id)
      return { message: { customType: ID, content: renderUnread(pending), display: false } }
    } catch {
      // The extension must never block a prompt; silently skip on error.
    }
  })
}
