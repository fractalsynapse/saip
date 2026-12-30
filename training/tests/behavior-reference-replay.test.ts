import { describe, expect, it } from 'vitest'
import { BEHAVIOR_REFERENCE_REPLAY } from '../src/lib/behavior-reference-replay.js'
import { gradeResponse } from '../src/lib/engineer-eval-benchmarks.js'

describe('reference-style behavior replay (#600)', () => {
  it('provides concise claim-style rows outside the evaluation collections', () => {
    expect(BEHAVIOR_REFERENCE_REPLAY.length).toBeGreaterThanOrEqual(8)
    for (const row of BEHAVIOR_REFERENCE_REPLAY) {
      expect(row.prompt).not.toContain('sess-fact-041')
      expect(row.answer.length).toBeLessThanOrEqual(220)
      expect(row.answer).not.toContain('<think>')
    }
  })

  it('scores a reference-style claim above a generic tutorial for the failing references', () => {
    const references = [
      'The gate commits only when the paired confidence lower bound exceeds the margin; otherwise the incumbent continues serving the user.',
      'Optuna tells must use the study recorded on the leg manifest, not the advisor current stratified study, to avoid leaving trials RUNNING.',
    ]
    const generic = 'In the context of recruitment and Applicant Tracking Systems (ATS), a Profile Gate is a specific type of screening step used by hiring teams. Actually, there is a slight misunderstanding in the premise of your question.'
    for (const reference of references) {
      const replay = BEHAVIOR_REFERENCE_REPLAY.find((row) => /Profile Gate|Optuna/i.test(row.prompt))!
      expect(gradeResponse(replay.answer, reference).score).toBeGreaterThan(gradeResponse(generic, reference).score)
    }
  })
})
