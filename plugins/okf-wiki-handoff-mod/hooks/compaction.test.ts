import { describe, expect, test } from 'claude-code/testing'

import { parseHandoff, requestTail } from './compaction'
import { TOOL, toolId } from './handoff'

const write = { type: 'tool_use', name: toolId(TOOL.write), input: { body: ' Progress ' } }
const reply = {
  isAnswered: true as const,
  text: '',
  usage: { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
}

describe('handoff completion', () => {
  test('accepts one write with an optional title, including after thinking', () => {
    expect(parseHandoff({ ...reply, content: [{ type: 'thinking' }, write] })).toEqual({ body: 'Progress' })
    const named = { ...write, input: { ...write.input, title: ' Task ' } }
    expect(parseHandoff({ ...reply, content: [named] })).toEqual({ body: 'Progress', title: 'Task' })
  })

  test('rejects text, unrelated or extra calls, and malformed notes', () => {
    for (const content of [
      [], [write, write], [write, { type: 'text', text: 'done' }], [{ ...write, name: 'Read' }],
      [{ ...write, input: { body: '  ' } }], [{ ...write, input: { body: 'valid', title: 0 } }],
    ]) {
      expect(parseHandoff({ ...reply, content })).toBe(undefined)
    }
  })
})

describe('request boundary', () => {
  const use = { type: 'tool_use', id: 'read', name: 'Read', input: {} }
  const result = { type: 'tool_result', tool_use_id: 'read', content: 'contents' }
  const callRow = {
    role: 'assistant' as const, text: '', toolUses: [{ tool: 'Read', tool_use_id: 'read', input: {} }],
  }
  const resultRow = {
    role: 'user' as const, text: '', toolUses: [], toolResults: [{ tool_use_id: 'read', text: 'contents', isError: false }],
  }
  const pair = [callRow, resultRow]
  const assistant = { role: 'assistant' as const, content: [use] }
  const user = { role: 'user' as const, content: [result] }

  test('does not replay a partial or mismatched exchange', () => {
    expect(requestTail([callRow], [assistant])).toBe(undefined)
    expect(requestTail([resultRow], [assistant, user])).toBe(undefined)
    expect(requestTail(pair, [assistant, { ...user, content: [{ ...result, tool_use_id: 'other' }] }])).toBe(undefined)
    expect(requestTail(pair, [assistant, { ...user, content: [{ type: 'text', text: 'early' }, result] }])).toBe(undefined)
  })

  test('parallel calls can be interleaved in storage but grouped in the API transcript', () => {
    const second = { ...use, id: 'other' }
    const otherResult = { ...result, tool_use_id: second.id }
    const rows = [
      ...pair,
      { ...callRow, toolUses: [{ ...callRow.toolUses[0]!, tool_use_id: second.id }] },
      { ...resultRow, toolResults: [{ ...resultRow.toolResults[0]!, tool_use_id: second.id }] },
    ]
    const calls = { ...assistant, content: [use, second] }
    const results = { ...user, content: [result, otherResult] }
    const prefix = { ...user, content: [{ type: 'text', text: 'Earlier request' }] }
    expect(requestTail(rows, [prefix, calls, results])).toEqual([calls, results])
    expect(requestTail(rows, [prefix, calls, user])).toBe(undefined)
    expect(requestTail(rows.slice(0, -1), [prefix, calls, results])).toBe(undefined)
    expect(requestTail([...pair, ...pair], [prefix, assistant, user])).toBe(undefined)
  })

  test('a completed client call does not resolve a pending server call', () => {
    for (const type of ['server_tool_use', 'mcp_tool_use']) {
      const pending = { ...assistant, content: [{ type, id: 'server' }, use] }
      expect(requestTail(pair, [pending, user])).toBe(undefined)
      const completed = { ...assistant, content: [
        { type, id: 'server' }, { type: type === 'mcp_tool_use' ? 'mcp_tool_result' : 'web_search_tool_result', tool_use_id: 'server' }, use,
      ] }
      expect(requestTail(pair, [completed, user])).toEqual([completed, user])
    }
  })
})
