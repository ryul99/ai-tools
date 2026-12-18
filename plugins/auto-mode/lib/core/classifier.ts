import { setTimeout as delay } from 'node:timers/promises'

import { isRetryableAssistantError, retryDelayMs } from '@earendil-works/pi-ai'
import type { Api, AssistantMessage, Tool } from '@earendil-works/pi-ai'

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
): Promise<Verdict> {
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

export function classify(reply: AssistantMessage): Verdict {
  const { stopReason } = reply
  if (stopReason !== 'toolUse') {
    return { decision: 'error', reason: reply.errorMessage ?? `The review ended with "${stopReason}".` }
  }
  const calls = reply.content.filter(block => block.type === 'toolCall')
  if (calls.length !== 1) {
    return { decision: 'error', reason: `Expected one tool call, received ${calls.length}.` }
  }
  const [call] = calls
  if (call.name !== assessmentTool.name) {
    return { decision: 'error', reason: `The reviewer called a tool other than ${assessmentTool.name}.` }
  }
  if (call.argumentsError !== undefined) {
    return { decision: 'error', reason: 'Could not parse the assessment tool arguments.' }
  }
  const assessment = parseAssessment(call.arguments)
  if (!assessment) {
    return { decision: 'error', reason: 'The reviewer did not return a valid assessment.' }
  }
  return {
    decision: decideAssessment(assessment),
    label: `risk: ${assessment.risk_level}, authorization: ${assessment.user_authorization}`,
    reason: assessment.rationale,
  }
}
