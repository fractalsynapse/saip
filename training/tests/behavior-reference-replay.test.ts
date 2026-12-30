import { describe, expect, it } from 'vitest'
import { assertReferenceReplayIsolation, BEHAVIOR_REFERENCE_REPLAY, REFERENCE_STYLE_PREFERENCE_REPLAY, referenceStylePreferenceReplayRows } from '../src/lib/behavior-reference-replay.js'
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

  it('builds preference replay pairs and enforces held-out isolation', () => {
    expect(REFERENCE_STYLE_PREFERENCE_REPLAY.length).toBe(BEHAVIOR_REFERENCE_REPLAY.length)
    expect(REFERENCE_STYLE_PREFERENCE_REPLAY.every((row) => row.rejected !== row.answer)).toBe(true)
    expect(() => assertReferenceReplayIsolation(REFERENCE_STYLE_PREFERENCE_REPLAY.map((row) => ({ prompt: row.prompt, chosen: row.answer, rejected: row.rejected })), ['undocumented-topic-0'], [])).not.toThrow()
    expect(() => assertReferenceReplayIsolation([{ prompt: 'profile gate', chosen: 'The gate commits only when the paired confidence lower bound exceeds the margin', rejected: 'x' }], ['The gate commits only when the paired confidence lower bound exceeds the margin'], [])).toThrow(/held-out leakage/)
  })


  it('scores each observed rejected completion below its chosen claim for the three regressing question types', () => {
    const cases: Array<[string, string]> = [
      ['What does the Profile Gate do in SAIP?', "The gate commits only when the paired confidence lower bound exceeds the margin; otherwise the incumbent keeps serving and the candidate stays staged."],
      ['Which Optuna study should a leg tell when recording a trial?', "The leg manifest records the study and trial that produced the adapter; telling that study closes the right trial even when the advisor is stratified."],
      ['How should a graph envelope header be budgeted?', "Compact graph headers preserve snapshot provenance while bounding envelope characters so the body remains within the sequence budget."],
      ['Why use a bounded validation split for LoRA retention?', "Retention probes are typically scored by comparing the observed retention rate of users who completed the probe against a baseline expectation or a target threshold. Common metrics include:\n\n1. **Absolute Difference**: Subtracting the expected retention rate from the observed rate.\n2. **Lift**: Calculating how much higher the observed retention is compared to a control group or historical average.\n3. **Pass/Fail**: A binary score where the probe passes if observed retention exceeds a predefined minimum threshold.\n\nThe specific metric depends on your business goals; for example, you might prioritize absolute accuracy in high-stakes scenarios or relative improvement (lift) in growth-focused contexts."],
    ]
    for (const [prompt, reference] of cases) {
      const row = REFERENCE_STYLE_PREFERENCE_REPLAY.find((candidate) => candidate.prompt === prompt)!
      expect(gradeResponse(row.answer, reference).score).toBeGreaterThan(gradeResponse(row.rejected, reference).score)
    }
  })


  it('repeats chosen/rejected preference pairs according to replay_weight', () => {
    expect(referenceStylePreferenceReplayRows()).toHaveLength(16)
    const weighted = referenceStylePreferenceReplayRows(4)
    expect(weighted).toHaveLength(64)
    expect(weighted.filter((entry) => entry.label)).toHaveLength(32)
    expect(weighted.filter((entry) => !entry.label)).toHaveLength(32)
    expect(referenceStylePreferenceReplayRows(0)).toHaveLength(16)
    expect(referenceStylePreferenceReplayRows(999)).toHaveLength(160)
  })

})
