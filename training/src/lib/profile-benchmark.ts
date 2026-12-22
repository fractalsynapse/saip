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
