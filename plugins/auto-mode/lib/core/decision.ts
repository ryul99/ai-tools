import { isRecord } from '../../shared/core/common.ts'

const risks = ['low', 'medium', 'high', 'critical'] as const
const authorizations = ['unknown', 'low', 'medium', 'high'] as const
const outcomes = ['allow', 'deny'] as const

const properties = {
  risk_level: { type: 'string', enum: risks },
  user_authorization: { type: 'string', enum: authorizations },
  outcome: { type: 'string', enum: outcomes },
  rationale: { type: 'string' },
}

export const assessmentSchema = {
  type: 'object',
  properties,
  required: Object.keys(properties),
  additionalProperties: false,
}

export interface Assessment {
  risk_level: typeof risks[number]
  user_authorization: typeof authorizations[number]
  outcome: typeof outcomes[number]
  rationale: string
}

function member<T extends string>(choices: readonly T[], value: unknown): value is T {
  return choices.some(choice => choice === value)
}

export function parseAssessment(value: unknown): Assessment | undefined {
  if (!isRecord(value) || Object.keys(value).length !== assessmentSchema.required.length) return undefined
  const { risk_level, user_authorization, outcome, rationale } = value
  if (!member(risks, risk_level) || !member(authorizations, user_authorization)
    || !member(outcomes, outcome) || typeof rationale !== 'string' || !rationale.trim()) return undefined
  return { risk_level, user_authorization, outcome, rationale: rationale.trim() }
}

export function decideAssessment(assessment: Assessment): 'allow' | 'block' | 'forbid' {
  const { risk_level, user_authorization, outcome } = assessment
  if (risk_level === 'critical') return 'forbid'
  if (outcome === 'deny') return 'block'
  if (risk_level === 'high' && (user_authorization === 'low' || user_authorization === 'unknown')) return 'block'
  return 'allow'
}
