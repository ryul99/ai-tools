import type { AssistantMessage, Tool, Usage } from '@earendil-works/pi-ai'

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
  usage?: Usage
}

export function classify(reply: AssistantMessage): Verdict {
  const { usage, stopReason } = reply
  if (stopReason !== 'toolUse') {
    return { decision: 'error', reason: reply.errorMessage ?? `The review ended with "${stopReason}".`, usage }
  }
  const output = reply.content.filter(block => block.type !== 'thinking')
  const call = output[0]
  if (output.length !== 1 || call.type !== 'toolCall' || call.name !== assessmentTool.name || call.argumentsError !== undefined) {
    return { decision: 'error', reason: 'Expected exactly one assessment tool call and no text.', usage }
  }
  const assessment = parseAssessment(call.arguments)
  if (!assessment) {
    return { decision: 'error', reason: 'The reviewer did not return a valid assessment.', usage }
  }
  return {
    decision: decideAssessment(assessment),
    label: `risk: ${assessment.risk_level}, authorization: ${assessment.user_authorization}, constraint: ${assessment.constraint}`,
    reason: assessment.rationale,
    usage,
  }
}
