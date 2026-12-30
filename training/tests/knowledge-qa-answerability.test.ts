import { describe, expect, it } from 'vitest'
import { isAnswerableShortAnswer } from '../src/lib/knowledge-qa-benchmark.js'

describe('knowledge QA answerability validation (#600)', () => {
  it('accepts technical short answers from the benchmark', () => {
    for (const answer of ['@saip/profile-engineer', 'RISC-V', '900 s', 'EUROSAT', 'DREAMPlace', 'WL']) {
      expect(isAnswerableShortAnswer(answer), answer).toBe(true)
    }
  })

  it('rejects corrupted output strings and ellipsis-truncated garbage', () => {
    expect(isAnswerableShortAnswer("'Thinking式erson当然zil directions零八inter…'")).toBe(false)
    expect(isAnswerableShortAnswer('garbage…')).toBe(false)
    expect(isAnswerableShortAnswer('...')).toBe(false)
  })
})
