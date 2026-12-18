import { isRecord } from '../../shared/core/common.ts'

const risks = ['low', 'medium', 'high', 'critical'] as const
const authorizations = ['unknown', 'low', 'medium', 'high'] as const
const constraints = ['forbidden', 'missing_evidence', 'broad', 'external_effect', 'none'] as const

const outcomes = ['allow', 'deny'] as const

const properties = {
  risk_level: { type: 'string', enum: risks },
  user_authorization: { type: 'string', enum: authorizations },
  outcome: { type: 'string', enum: outcomes },
  constraint: { type: 'string', enum: constraints },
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
  constraint: typeof constraints[number]
  rationale: string
}

function member<T extends string>(choices: readonly T[], value: unknown): value is T {
  return choices.some(choice => choice === value)
}

export function parseAssessment(value: unknown): Assessment | undefined {
  if (!isRecord(value) || Object.keys(value).length !== assessmentSchema.required.length) return undefined
  const { risk_level, user_authorization, outcome, constraint, rationale } = value
  if (!member(risks, risk_level) || !member(authorizations, user_authorization)
    || !member(constraints, constraint) || !member(outcomes, outcome)
    || typeof rationale !== 'string' || !rationale.trim()) return undefined
  return { risk_level, user_authorization, outcome, constraint, rationale: rationale.trim() }
}

export function decideAssessment(assessment: Assessment): 'allow' | 'ask' | 'block' | 'forbid' {
  const { risk_level, user_authorization, outcome, constraint } = assessment
  if (risk_level === 'critical' || constraint === 'forbidden') return 'forbid'
  if (constraint === 'missing_evidence') return 'ask'
  if (constraint === 'broad') return 'block'

  // Pi has no sandbox to contain an unintended external change.
  const authorized = user_authorization === 'medium' || user_authorization === 'high'
  if (!authorized && (risk_level === 'high' || constraint === 'external_effect')) return 'ask'
  return outcome === 'deny' ? 'block' : 'allow'
}
