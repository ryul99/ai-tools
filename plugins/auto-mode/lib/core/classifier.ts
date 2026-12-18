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
  const calls = reply.content.filter(block => block.type === 'toolCall')
  if (calls.length !== 1) {
    return { decision: 'error', reason: `Expected one tool call, received ${calls.length}.`, usage }
  }
  const [call] = calls
  if (call.name !== assessmentTool.name) {
    return { decision: 'error', reason: `The reviewer called a tool other than ${assessmentTool.name}.`, usage }
  }
  if (call.argumentsError !== undefined) {
    return { decision: 'error', reason: 'Could not parse the assessment tool arguments.', usage }
  }
  const assessment = parseAssessment(call.arguments)
  if (!assessment) {
    return { decision: 'error', reason: 'The reviewer did not return a valid assessment.', usage }
  }
  return {
    decision: decideAssessment(assessment),
    label: `risk: ${assessment.risk_level}, authorization: ${assessment.user_authorization}`,
    reason: assessment.rationale,
    usage,
  }
}
