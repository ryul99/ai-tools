import { setTimeout as delay } from 'node:timers/promises'

import { isRetryableAssistantError, retryDelayMs } from '@earendil-works/pi-ai'
import type { Api, AssistantMessage, Tool, ToolResultMessage } from '@earendil-works/pi-ai'

import { isRecord } from '../../shared/core/common.ts'
import { addTokenUsage } from '../../shared/core/token-usage.ts'
import type { TokenUsage } from '../../shared/core/token-usage.ts'

import { assessmentSchema, decideAssessment, parseAssessment } from './decision.ts'

export const assessmentTool: Tool = {
  name: 'submit_assessment',
  description: 'Report the security assessment of the pending action without executing it.',
  parameters: assessmentSchema,
  constrainedSampling: { type: 'json_schema', strict: 'prefer' },
}

export interface Verdict {
  decision: ReturnType<typeof decideAssessment> | 'error'
  label?: string
  reason: string
}

export interface ReviewExchange {
  reply: AssistantMessage
  result: ToolResultMessage
}

export interface ReviewResult {
  verdict: Verdict
  exchange?: ReviewExchange
}

export function assessmentPayload(payload: unknown, model: { api: Api }) {
  if (model.api !== 'openai-responses' && model.api !== 'openai-codex-responses') return undefined
  if (!isRecord(payload)) return undefined
  return { ...payload, tool_choice: 'required', parallel_tool_calls: false }
}

const MAX_ATTEMPTS = 3

export async function reviewWithRetries(
  request: () => Promise<AssistantMessage>,
  signal: AbortSignal,
  usage: TokenUsage,
): Promise<ReviewResult> {
  for (let attempt = 1; ; attempt++) {
    signal.throwIfAborted()
    const reply = await request()
    addTokenUsage(usage, reply.usage)
    signal.throwIfAborted()
    if (attempt >= MAX_ATTEMPTS || (reply.stopReason !== 'stop' && !isRetryableAssistantError(reply))) {
      return classify(reply)
    }
    if (reply.stopReason === 'error') {
      await delay(retryDelayMs({ baseDelayMs: 1_000 }, attempt), undefined, { signal })
    }
  }
}

function failure(reason: string): ReviewResult {
  return { verdict: { decision: 'error', reason } }
}

export function classify(reply: AssistantMessage): ReviewResult {
  const { stopReason } = reply
  if (stopReason !== 'toolUse') {
    return failure(reply.errorMessage ?? `The review ended with "${stopReason}".`)
  }
  const calls = reply.content.filter(block => block.type === 'toolCall')
  if (calls.length !== 1) {
    return failure(`Expected one tool call, received ${calls.length}.`)
  }
  const [call] = calls
  if (call.name !== assessmentTool.name) {
    return failure(`The reviewer called a tool other than ${assessmentTool.name}.`)
  }
  if (call.argumentsError !== undefined) {
    return failure('Could not parse the assessment tool arguments.')
  }
  const assessment = parseAssessment(call.arguments)
  if (!assessment) {
    return failure('The reviewer did not return a valid assessment.')
  }
  return {
    verdict: {
      decision: decideAssessment(assessment),
      label: `risk: ${assessment.risk_level}, authorization: ${assessment.user_authorization}`,
      reason: assessment.rationale,
    },
    exchange: {
      // Ignored prose must not become reviewer guidance on the next turn. Keep signed reasoning paired with the call.
      reply: { ...reply, content: reply.content.filter(block => block.type !== 'text') },
      result: {
        role: 'toolResult', toolCallId: call.id, toolName: call.name,
        content: [{ type: 'text', text: 'Assessment recorded.' }],
        isError: false, timestamp: Date.now(),
      },
    },
  }
}
