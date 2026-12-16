import { decideAssessment, parseAssessment } from './decision.ts'

export interface UsageLike {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}

interface ReplyLike {
  content: Array<{ type: string, text?: string }>
  stopReason: string
  errorMessage?: string
  usage?: UsageLike
}

export interface Verdict {
  decision: ReturnType<typeof decideAssessment> | 'error'
  label?: string
  reason: string
  usage?: UsageLike
}

export function classify(reply: ReplyLike): Verdict {
  const { usage, stopReason } = reply
  if (stopReason !== 'stop') {
    return { decision: 'error', reason: reply.errorMessage ?? `The review ended with "${stopReason}".`, usage }
  }
  const text = reply.content.filter(block => block.type === 'text').map(block => block.text).join('\n')
  const assessment = parseAssessment(text)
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
