/**
 * Profile aggregate benchmark evaluation (#422).
 *
 * A profile is a composite of strategy legs. Its benchmark authority is not any single leg score:
 * every leg's declared suite is evaluated against the profile candidate and the incumbent profile
 * (same suites, same test sets, same provider/version identity), then folded with the profile's
 * benchmark weights. Any suite/provider failure or missing leg throws so the gate records
 * `unmeasured` rather than publishing a partial score.
 */

import type { AdapterDefinition } from '@saip/shared'
import type { SuiteResult, SuiteRunner, SuiteSpec } from './benchmark-suite.js'

export interface ProfileLegEvaluation {
  strategy: string
  suite: string
  weight: number
  score: number
  at: string
  perBenchmark: SuiteResult['perBenchmark']
  /** Adapter/version this leg was actually evaluated against (per-leg attribution isolation). */
  target?: { adapter: string; version: number }
  /** True when candidate and incumbent pinned the same adapter+version; the candidate evaluation is reused. */
  reusedFromCandidate?: boolean
}

export interface ProfileEvaluation {
  aggregate: number
  weights: Record<string, number>
  legs: ProfileLegEvaluation[]
}

export interface ProfileEvaluationInput {
  profile: AdapterDefinition
  version: number
  suites: ReadonlyMap<string, SuiteSpec>
  runner: SuiteRunner
}

/** Evaluate every leg suite against one pinned profile version and fold by benchmark weights. */
export async function evaluateProfileVersion(input: ProfileEvaluationInput): Promise<ProfileEvaluation> {
  const spec = input.profile.profile
  if (!spec) {
    throw new Error(`profile_not_configured: adapter "${input.profile.name}" has no profile benchmark specification`)
  }
  const weights = spec.benchmarkWeights ?? {}
  const entries = Object.entries(weights)
  if (entries.length === 0) {
    throw new Error(`profile_empty: adapter "${input.profile.name}" declares no benchmark legs`)
  }
  const totalWeight = entries.reduce((sum, [, weight]) => sum + (Number.isFinite(weight) ? weight : 0), 0)
  if (!(totalWeight > 0)) {
    throw new Error(`profile_empty: adapter "${input.profile.name}" benchmark weights sum to zero`)
  }

  const legs: ProfileLegEvaluation[] = []
  let weighted = 0
  for (const [strategy, weight] of entries) {
    const suiteId = spec.benchmarkSuites?.[strategy]
    if (!suiteId) throw new Error(`profile_suite_unknown: leg "${strategy}" has no benchmark suite`)
    const suite = input.suites.get(suiteId)
    if (!suite) throw new Error(`profile_suite_unknown: suite "${suiteId}" for leg "${strategy}" is not declared`)
    const result = await input.runner.run(suite, { adapter: input.profile.name, version: input.version })
    legs.push({
      strategy,
      suite: suiteId,
      weight,
      score: result.score,
      at: result.at,
      perBenchmark: result.perBenchmark,
    })
    weighted += result.score * weight
  }
  return { aggregate: weighted / totalWeight, weights: { ...weights }, legs }
}


export interface ProfileLegComponent { id: string; version: number; weight: number }
export interface ProfileLegTarget { adapter: string; version: number }

/**
 * Adapter-pinned per-leg profile evaluation (#600 leg attribution isolation).
 *
 * Each leg's suite targets the leaf adapter version that implements that leg, never the merged
 * profile composite. A candidate that only changes the knowledge leaf therefore leaves the
 * behavior/preference targets identical (same adapter+version), so their benchmark rows cannot
 * be perturbed by cross-leg composite drift. The aggregate is folded with the profile weights;
 * targets are returned so the gate decision records exactly which adapter+version produced each
 * candidate/incumbent leg score.
 */
export async function evaluateProfileLegs(input: {
  profile: AdapterDefinition
  suites: ReadonlyMap<string, SuiteSpec>
  runner: SuiteRunner
  candidateComponents: ProfileLegComponent[]
  incumbentComponents?: ProfileLegComponent[] | null
}): Promise<{
  candidate: ProfileEvaluation
  incumbent: ProfileEvaluation | null
  targets: Record<string, { candidate: ProfileLegTarget; incumbent: ProfileLegTarget | null }>
}> {
  const spec = input.profile.profile
  if (!spec) throw new Error(`profile_not_configured: adapter "${input.profile.name}" has no profile benchmark specification`)
  const weights = spec.benchmarkWeights ?? {}
  const entries = Object.entries(weights)
  if (entries.length === 0) throw new Error(`profile_empty: adapter "${input.profile.name}" declares no benchmark legs`)
  const totalWeight = entries.reduce((sum, [, weight]) => sum + (Number.isFinite(weight) ? weight : 0), 0)
  if (!(totalWeight > 0)) throw new Error(`profile_empty: adapter "${input.profile.name}" benchmark weights sum to zero`)
  const componentFor = (components: ProfileLegComponent[], strategy: string): ProfileLegComponent => {
    const found = components.find((component) => component.id === strategy)
    if (!found) throw new Error(`profile_leg_component_missing: no component for leg "${strategy}"`)
    return found
  }
  const targets: Record<string, { candidate: ProfileLegTarget; incumbent: ProfileLegTarget | null }> = {}
  for (const [strategy] of entries) {
    const candidate = componentFor(input.candidateComponents, strategy)
    targets[strategy] = {
      candidate: { adapter: candidate.id, version: candidate.version },
      incumbent: input.incumbentComponents ? (() => { const inc = componentFor(input.incumbentComponents!, strategy); return { adapter: inc.id, version: inc.version } })() : null,
    }
  }
  const evaluate = async (components: ProfileLegComponent[]): Promise<ProfileEvaluation> => {
    const legs: ProfileLegEvaluation[] = []
    let weighted = 0
    for (const [strategy, weight] of entries) {
      const suiteId = spec.benchmarkSuites?.[strategy]
      if (!suiteId) throw new Error(`profile_suite_unknown: leg "${strategy}" has no benchmark suite`)
      const suite = input.suites.get(suiteId)
      if (!suite) throw new Error(`profile_suite_unknown: suite "${suiteId}" for leg "${strategy}" is not declared`)
      const component = componentFor(components, strategy)
      const result = await input.runner.run(suite, { adapter: component.id, version: component.version })
      legs.push({
        strategy, suite: suiteId, weight, score: result.score, at: result.at,
        perBenchmark: result.perBenchmark,
        target: { adapter: component.id, version: component.version },
      })
      weighted += result.score * weight
    }
    return { aggregate: weighted / totalWeight, weights: { ...weights }, legs }
  }
  const candidate = await evaluate(input.candidateComponents)
  let incumbent: ProfileEvaluation | null = null
  if (input.incumbentComponents) {
    const legs: ProfileLegEvaluation[] = []
    let weighted = 0
    for (const [strategy, weight] of entries) {
      const candTarget = targets[strategy].candidate
      const incumbentComponent = componentFor(input.incumbentComponents, strategy)
      const incumbentTarget = { adapter: incumbentComponent.id, version: incumbentComponent.version }
      const candidateLeg = candidate.legs.find((leg) => leg.strategy === strategy)
      if (candTarget.adapter === incumbentTarget.adapter && candTarget.version === incumbentTarget.version && candidateLeg) {
        // Same adapter+version on both sides: reuse one evaluation rather than re-sampling the
        // engine. Re-running the identical target introduced generation noise into an unchanged
        // leg and made the paired gate attribute sampling noise to the candidate.
        legs.push({ ...candidateLeg, target: incumbentTarget, reusedFromCandidate: true })
        weighted += candidateLeg.score * weight
        continue
      }
      const suiteId = spec.benchmarkSuites?.[strategy]
      if (!suiteId) throw new Error(`profile_suite_unknown: leg "${strategy}" has no benchmark suite`)
      const suite = input.suites.get(suiteId)
      if (!suite) throw new Error(`profile_suite_unknown: suite "${suiteId}" for leg "${strategy}" is not declared`)
      const result = await input.runner.run(suite, incumbentTarget)
      legs.push({ strategy, suite: suiteId, weight, score: result.score, at: result.at, perBenchmark: result.perBenchmark, target: incumbentTarget })
      weighted += result.score * weight
    }
    incumbent = { aggregate: weighted / totalWeight, weights: { ...weights }, legs }
  }
  return { candidate, incumbent, targets }
}
