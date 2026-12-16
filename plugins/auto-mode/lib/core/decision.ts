import { isRecord } from '../../shared/core/common.ts'

const risks = ['low', 'medium', 'high', 'critical'] as const
const authorizations = ['unknown', 'low', 'medium', 'high'] as const
const constraints = ['forbidden', 'missing_evidence', 'broad', 'external_effect', 'none'] as const

export interface Assessment {
  risk_level: typeof risks[number]
  user_authorization: typeof authorizations[number]
  outcome: 'allow' | 'deny'
  constraint: typeof constraints[number]
  rationale: string
}

function member<T extends string>(choices: readonly T[], value: unknown): value is T {
  return choices.some(choice => choice === value)
}

export function parseAssessment(text: string): Assessment | undefined {
  let value: unknown
  try {
    value = JSON.parse(text.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, '$1'))
  } catch {
    return undefined
  }
  if (!isRecord(value)) return undefined
  const { risk_level, user_authorization, outcome, constraint, rationale } = value
  if (!member(risks, risk_level) || !member(authorizations, user_authorization)
    || !member(constraints, constraint) || (outcome !== 'allow' && outcome !== 'deny')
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
