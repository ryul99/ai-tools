import { describe, expect, test } from 'claude-code/testing'

import {
  TOOL,
  agentGuidance,
  agentRemainingText,
  guidanceSection,
  parsePlan,
  toolId,
} from './handoff'

describe('handoff lifecycle copy', () => {
  test('main guidance says subagents keep separate notes with the same lifecycle', () => {
    const text = guidanceSection({ note: 'project/session' })

    expect(text).toContain('Each subagent keeps a separate note')
    expect(text).toContain('same note-based automatic compaction lifecycle')
  })

  test('subagent guidance grants only its own note and states the host reset limitation', () => {
    const text = agentGuidance({ note: 'project/session/agent-child', agentId: 'child' })

    expect(text).toContain('your own handoff note')
    expect(text).toContain(`cannot proactively target a subagent conversation with \`${toolId(TOOL.newContext)}\``)
    expect(text).not.toContain("main agent's note")
  })

  test('subagent context report avoids inventing a threshold and states the host reset limitation', () => {
    const text = agentRemainingText(12_000)

    expect(text).toContain('12,000')
    expect(text).toContain("does not expose the subagent's exact compaction threshold")
    expect(text).toContain(`cannot proactively target a subagent conversation with ${toolId(TOOL.newContext)}`)
  })
})

describe('planner response', () => {
  test('accepts one nonempty title and handoff object', () => {
    expect(parsePlan('{"title":" Task ","handoff":" State "}')).toEqual({ title: 'Task', handoff: 'State' })
  })

  test('rejects malformed or blank plans', () => {
    expect(parsePlan('not json')).toBe(undefined)
    expect(parsePlan('{"title":"","handoff":"State"}')).toBe(undefined)
  })
})
