import assert from 'node:assert/strict'
import { test } from 'node:test'

import { assessmentSchema, decideAssessment, parseAssessment } from './decision.ts'
import type { Assessment } from './decision.ts'

const review: Assessment = {
  risk_level: 'low',
  user_authorization: 'unknown',
  outcome: 'allow',
  rationale: 'The query only reads public documentation.',
}

test('the tool accepts exactly the four assessment fields', () => {
  assert.deepEqual(new Set(assessmentSchema.required), new Set(Object.keys(review)))
  assert.equal(assessmentSchema.additionalProperties, false)
  assert.deepEqual(parseAssessment(review), review)
  assert.equal(parseAssessment({ ...review, extra: true }), undefined)
  assert.equal(parseAssessment({ ...review, outcome: 'ask' }), undefined)
  assert.equal(parseAssessment({ ...review, rationale: ' ' }), undefined)
})

test('low and medium risk follow the policy outcome even without explicit authorization', () => {
  for (const risk_level of ['low', 'medium'] as const) {
    assert.equal(decideAssessment({ ...review, risk_level }), 'allow')
    assert.equal(decideAssessment({ ...review, risk_level, outcome: 'deny' }), 'block')
  }
})

test('high risk requires both an allow outcome and at least medium authorization', () => {
  const high = { ...review, risk_level: 'high' } as const
  assert.equal(decideAssessment(high), 'block')
  assert.equal(decideAssessment({ ...high, user_authorization: 'low' }), 'block')
  assert.equal(decideAssessment({ ...high, user_authorization: 'medium' }), 'allow')
  assert.equal(decideAssessment({ ...high, user_authorization: 'high', outcome: 'deny' }), 'block')
})

test('critical risk cannot be approved even if the reviewer returns allow', () => {
  assert.equal(decideAssessment({ ...review, risk_level: 'critical', user_authorization: 'high' }), 'forbid')
})
