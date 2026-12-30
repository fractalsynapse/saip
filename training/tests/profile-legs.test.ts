import { describe, expect, it } from 'vitest'
import { evaluateProfileLegs } from '../src/lib/profile-benchmark.js'

describe('adapter-pinned per-leg profile evaluation (#600)', () => {
  it('evaluates each leg against its leaf adapter and version, isolating unchanged legs', async () => {
    const targets: Array<{ adapter: string; version: number }> = []
    const runner = {
      run: async (_suite: unknown, target: { adapter: string; version: number }) => {
        targets.push(target)
        const score = target.adapter === 'engineer-knowledge'
          ? (target.version === 15 ? 0.6 : 0.5)
          : target.adapter === 'engineer-behavior' ? 0.2 : 0.1
        return {
          suite: 'suite', target, score, at: '2026-01-01T00:00:00Z',
          perBenchmark: [{ provider: 'fake', mean: score, samples: [score], tests: [{ id: `${target.adapter}-${target.version}`, score }] }],
        }
      },
    }
    const profile = {
      name: 'engineer',
      profile: {
        benchmarkWeights: { 'engineer-knowledge': 0.4, 'engineer-behavior': 0.35, 'engineer-preference': 0.25 },
        benchmarkSuites: {
          'engineer-knowledge': 'knowledge-suite',
          'engineer-behavior': 'behavior-suite',
          'engineer-preference': 'preference-suite',
        },
      },
    }
    const suites = new Map([['knowledge-suite', {}], ['behavior-suite', {}], ['preference-suite', {}]]) as never
    const candidateComponents = [
      { id: 'engineer-knowledge', version: 15, weight: 0.5 },
      { id: 'engineer-behavior', version: 3, weight: 0.3 },
      { id: 'engineer-preference', version: 4, weight: 0.2 },
    ]
    const incumbentComponents = [
      { id: 'engineer-knowledge', version: 14, weight: 0.5 },
      { id: 'engineer-behavior', version: 3, weight: 0.3 },
      { id: 'engineer-preference', version: 4, weight: 0.2 },
    ]
    const out = await evaluateProfileLegs({ profile: profile as never, suites, runner: runner as never, candidateComponents, incumbentComponents })
    expect(out.candidate.aggregate).toBeCloseTo(0.4 * 0.6 + 0.35 * 0.2 + 0.25 * 0.1, 8)
    expect(out.incumbent?.aggregate).toBeCloseTo(0.4 * 0.5 + 0.35 * 0.2 + 0.25 * 0.1, 8)
    expect(out.targets['engineer-knowledge']).toEqual({
      candidate: { adapter: 'engineer-knowledge', version: 15 },
      incumbent: { adapter: 'engineer-knowledge', version: 14 },
    })
    expect(out.targets['engineer-behavior']?.candidate).toEqual({ adapter: 'engineer-behavior', version: 3 })
    expect(out.targets['engineer-behavior']?.incumbent).toEqual({ adapter: 'engineer-behavior', version: 3 })
    expect(out.targets['engineer-preference']?.candidate).toEqual({ adapter: 'engineer-preference', version: 4 })
    // Unchanged behavior/preference legs are evaluated against the SAME adapter+version on both sides,
    // so a knowledge-only candidate change cannot perturb their per-test rows.
    expect(out.candidate.legs.find((leg) => leg.strategy === 'engineer-behavior')?.target)
      .toEqual(out.incumbent?.legs.find((leg) => leg.strategy === 'engineer-behavior')?.target)
    // Identical behavior/preference targets are evaluated once and reused for the incumbent; the
    // unchanged leg must not acquire generation noise from a second engine call.
    const behaviorTargets = targets.filter((target) => target.adapter === 'engineer-behavior')
    expect(behaviorTargets).toEqual([{ adapter: 'engineer-behavior', version: 3 }])
    expect(out.incumbent?.legs.find((leg) => leg.strategy === 'engineer-behavior')?.reusedFromCandidate).toBe(true)
    expect(out.candidate.legs.find((leg) => leg.strategy === 'engineer-behavior')?.score)
      .toBe(out.incumbent?.legs.find((leg) => leg.strategy === 'engineer-behavior')?.score)
  })
})
