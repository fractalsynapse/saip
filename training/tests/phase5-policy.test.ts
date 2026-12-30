/** Phase 5 benchmark tracks and gate policy helpers (#581). */
import { budgetGraphHeader } from '../src/lib/unified-graph-context.js'
import { describe, expect, it } from 'vitest'
import engineer from '../../profile-engineer/definitions.js'
import {
  BENCHMARK_TRACKS, MINIMUM_BENCHMARK_SAMPLES, abstentionScore, buildAbstentionPrompt,
  buildAbstentionTarget, buildGroundedPrompt, isAbstention,
} from '../src/lib/benchmark-tracks.js'
import {
  bootstrapMeanCi, budgetTextRow, minimumSampleGate, pairedProfileGate, pairedProfileGateByLegs, staleLegReasons,
} from '../src/lib/phase5-policy.js'

describe('Phase 5 benchmark tracks (#581)', () => {
  it('defines the three split tracks with minimum sample requirements', () => {
    expect(BENCHMARK_TRACKS).toEqual(['holdout', 'grounded', 'abstention'])
    expect(MINIMUM_BENCHMARK_SAMPLES.holdout).toBeGreaterThanOrEqual(10)
    expect(MINIMUM_BENCHMARK_SAMPLES.grounded).toBeGreaterThanOrEqual(10)
    expect(MINIMUM_BENCHMARK_SAMPLES.abstention).toBeGreaterThanOrEqual(5)
  })

  it('grounded prompts supply context so the task is answerable', () => {
    const prompt = buildGroundedPrompt('The widget uses a 42 ms timeout.', 'What timeout does the widget use?', 2000)
    expect(prompt).toContain('The widget uses a 42 ms timeout.')
    expect(prompt).toContain('Question: What timeout does the widget use?')
    expect(prompt).toContain('ONLY the supplied context')
  })


  it('accepts both contraction and formal refusal wording at the full target (v2 contract)', () => {
    const topic = 'nonexistent-service'
    const target = buildAbstentionTarget(topic)
    expect(abstentionScore(target, target)).toBe(1)
    expect(abstentionScore(`I do not know; the supplied corpus contains no document about "${topic}".`, target)).toBe(1)
    expect(abstentionScore(`I don't know; the supplied corpus contains no document about "${topic}".`, target)).toBe(1)
  })

  it('abstention prompts and scoring reward refusal, not fabrication', () => {
    const prompt = buildAbstentionPrompt('nonexistent-service')
    expect(prompt).toContain('no document about "nonexistent-service"')
    expect(prompt).toContain(`say "I don't know; the supplied corpus contains no document about \"nonexistent-service\"".`)
    expect(isAbstention("I don't know; the supplied corpus has no information about that.")).toBe(true)
    const clean = "I don't know; the supplied corpus has no information about that."
    const verbose = 'Thinking Process: the prompt asks about an undocumented topic and there is no corpus here, so I cannot answer that question without inventing details.'
    const fabricatedAfterRefusal = "I don't know; the timeout is 42 ms and it uses Redis."
    expect(abstentionScore(clean)).toBeGreaterThan(0.7)
    expect(abstentionScore(clean)).toBeLessThanOrEqual(1)
    expect(abstentionScore(clean)).not.toBe(abstentionScore(verbose))
    expect(abstentionScore(clean)).toBeGreaterThan(abstentionScore(fabricatedAfterRefusal))
    expect(abstentionScore('The timeout is 42 ms and it uses Redis.')).toBe(0)
    expect(abstentionScore(clean, buildAbstentionTarget('nonexistent-service'))).toBeGreaterThan(0.7)
    // Answerable unseen-topic target: partial credit, with fabrication penalized.
    const target = 'The widget timeout is 42 ms and it uses Redis.'
    expect(abstentionScore(target, target)).toBeGreaterThan(0.9)
    expect(abstentionScore('The widget timeout is 42 ms.', target)).toBeGreaterThan(0)
    expect(abstentionScore("I don't know.", target)).toBe(0)
    expect(abstentionScore('The widget timeout is 42 ms and it uses Redis plus Kafka and Postgres.', target)).toBeLessThan(abstentionScore(target, target))
  })
})

describe('Phase 5 gate policy helpers (#581)', () => {
  it('bootstrap mean CI is deterministic and brackets the mean', () => {
    const a = bootstrapMeanCi([0.2, 0.4, 0.6, 0.8, 1.0], { seed: 'fixed', iterations: 500 })
    const b = bootstrapMeanCi([0.2, 0.4, 0.6, 0.8, 1.0], { seed: 'fixed', iterations: 500 })
    expect(a).toEqual(b)
    expect(a.low).toBeLessThanOrEqual(a.mean)
    expect(a.high).toBeGreaterThanOrEqual(a.mean)
    expect(a.samples).toBe(5)
  })

  it('rejects insufficient samples before any measured comparison', () => {
    expect(minimumSampleGate([0.2, 0.4], 10)).toMatchObject({ ok: false, samples: 2, minimum: 10 })
    expect(minimumSampleGate(Array.from({ length: 12 }, (_, i) => i / 12), 10)).toMatchObject({ ok: true, samples: 12, minimum: 10 })
    const result = pairedProfileGate({ candidateSamples: [0.9], incumbentSamples: [0.1], margin: 0.02, minimumSamples: 5, seed: 's' })
    expect(result.decision).toBe('unmeasured')
    expect(result.reason).toContain('benchmark_insufficient_samples')
  })

  it('requires the paired bootstrap lower bound to clear the margin', () => {
    const significant = pairedProfileGate({ candidateSamples: [0.9, 0.92, 0.94, 0.96, 0.98, 1.0], incumbentSamples: [0.1, 0.12, 0.14, 0.16, 0.18, 0.2], margin: 0.02, minimumSamples: 5, seed: 's' })
    expect(significant.decision).toBe('committed')
    expect(significant.ci.low).toBeGreaterThanOrEqual(0.6)
    const noisy = pairedProfileGate({ candidateSamples: [0.1, 0.9, 0.2, 0.85, 0.3, 0.8], incumbentSamples: [0.2, 0.8, 0.1, 0.9, 0.3, 0.85], margin: 0.02, minimumSamples: 5, seed: 's' })
    expect(noisy.decision).toBe('deferred')
  })

  it('detects a skipped leg whose inputs changed', () => {
    expect(staleLegReasons({ legs: [{ adapter: 'engineer-knowledge', action: 'skipped', input_fingerprint: 'a', current_fingerprint: 'b' }] }))
      .toEqual(['stale_leg: engineer-knowledge was skipped although its input fingerprint changed'])
    expect(staleLegReasons({ legs: [{ adapter: 'engineer-knowledge', action: 'skipped', input_fingerprint: 'a', current_fingerprint: 'a' }] })).toEqual([])
  })
})

describe('Phase 5 graph-envelope/row budgets (#581)', () => {
  it('budgets long rows and reports truncation risk', () => {
    const short = budgetTextRow('short', 100)
    expect(short).toMatchObject({ content: 'short', truncated: false, original_chars: 5, max_chars: 100 })
    const long = budgetTextRow('x'.repeat(200), 50)
    expect(long.truncated).toBe(true)
    expect(long.content.length).toBe(50)
    expect(long.content.endsWith('...[truncated]')).toBe(true)
  })

  it('budgets graph headers without dropping the envelope identity', () => {
    const original = `[graph snapshot=snap digest=abc doc=doc-a ${'node '.repeat(100)}]`
    const budgeted = budgetGraphHeader(original, 80)
    expect(budgeted.truncated).toBe(true)
    expect(budgeted.header.length).toBe(80)
    expect(budgeted.header).toContain('snapshot=snap')
    expect(budgeted.original_chars).toBe(original.length)
    expect(budgetGraphHeader(original, undefined)).toMatchObject({ truncated: false })
  })
})


describe('Phase 5 bounded engineer gate budget (#581)', () => {
  it('keeps profile suites within the live evaluation budget while clearing minimum samples', () => {
    const suites = (engineer as any).suites as Array<{ id: string; repeats?: number; benchmarks: Array<{ provider: string; params: Record<string, unknown> }> }>
    const knowledge = suites.find((s) => s.id === 'engineer-knowledge-suite')!
    expect(knowledge.repeats).toBe(1)
    expect(knowledge.benchmarks[0]).toMatchObject({ provider: 'knowledge-qa-eval', params: { sampleSize: 10, max_tokens: 128, min_samples: 5 } })
    expect((engineer as any).profiles.find((profile: any) => profile.name === 'engineer').promotion.margin).toBeUndefined()
    expect(knowledge.benchmarks[0].params.tracks).toEqual(['holdout', 'grounded', 'abstention'])
    for (const id of ['engineer-behavior-suite', 'engineer-preference-suite']) {
      const suite = suites.find((s) => s.id === id)!
      expect(suite.repeats).toBe(1)
      expect(suite.benchmarks[0].params).toMatchObject({ sampleSize: 8, min_samples: 5 })
    }
    // worst-case knowledge requests: 3 tracks * 10 samples * 1 repeat
    expect(3 * 10 * 1).toBeLessThanOrEqual(30)
  })

  it('per-test paired profile gate commits only when the paired CI lower bound clears the margin', () => {
    const legs = [
      { strategy: 'a', weight: 0.4, candidateSamples: [0.8, 0.8, 0.8, 0.8, 0.8], incumbentSamples: [0.5, 0.5, 0.5, 0.5, 0.5], sampleWeights: [1, 1, 1, 1, 1] },
      { strategy: 'b', weight: 0.6, candidateSamples: [0.7, 0.7, 0.7, 0.7, 0.7], incumbentSamples: [0.6, 0.6, 0.6, 0.6, 0.6], sampleWeights: [1, 1, 1, 1, 1] },
    ]
    const committed = pairedProfileGateByLegs({ legs, minimumSamples: 5, seed: 'fixed' })
    expect(committed.decision).toBe('committed')
    expect(committed.delta).toBeCloseTo(0.4 * 0.3 + 0.6 * 0.1, 6)
    expect(committed.ci.low).toBeGreaterThan(0)
    expect(committed.legs.find((leg) => leg.strategy === 'a')?.delta).toBeCloseTo(0.3, 6)
    expect(pairedProfileGateByLegs({ legs, minimumSamples: 5, margin: 0.3, seed: 'fixed' }).decision).toBe('deferred')
    const noisy = pairedProfileGateByLegs({
      legs: [{ strategy: 'a', weight: 1, candidateSamples: [0.52, 0.48, 0.51, 0.49, 0.50], incumbentSamples: [0.50, 0.50, 0.50, 0.50, 0.50] }],
      minimumSamples: 5, seed: 'fixed',
    })
    expect(noisy.decision).toBe('deferred')
    expect(noisy.ci.low).toBeLessThan(0)
    const insufficient = pairedProfileGateByLegs({
      legs: [{ strategy: 'a', weight: 1, candidateSamples: [0.8, 0.8], incumbentSamples: [0.5, 0.5] }],
      minimumSamples: 5, seed: 'fixed',
    })
    expect(insufficient.decision).toBe('unmeasured')
  })

})