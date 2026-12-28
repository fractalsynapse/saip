/**
 * Composite recompilation trigger (#245, design record §P8 addendum).
 *
 * §P8 says: "when a leaf version lands, the compile plugin produces a CompilePlan for composites whose
 * components changed, the merge backend produces the compiled artifact, and default-agent@latest picks it
 * up." Until now the middle clause had no caller at all — the same shape as #233's unregistered adapter and
 * #244's inert compiler: a correct component nobody invokes, passing its own unit tests.
 *
 * Three properties this file is responsible for:
 *
 * 1. **One step deep.** It runs from the leaf-promotion path. A composite publish must never re-enter it,
 *    or every merge schedules another; the caller passes only the leaf adapter name and this function
 *    ignores names that are composites, so the chain terminates by construction rather than by a flag.
 * 2. **Version freshness.** Components resolve through the index at call time (via the merge service's own
 *    precondition read), so a composite is compiled from the versions that actually exist — the mistake
 *    #247 made visible, where a surface reported cached state as current.
 * 3. **Partial failure is visible.** One broken composite must not prevent its siblings from compiling, and
 *    must not be swallowed. The result carries `failed[]` with each reason, and the caller logs it.
 */
import type { AdapterDefinition, CompilePlan, StorageProvider } from '@saip/shared'
import type { CompositeMergeService, CompositeEvaluation, ProfileGateDecision } from '../plugins/composite-merge.js'
import type { ProfileEvaluation } from './profile-benchmark.js'

export interface TriggerResult {
  attempted: number
  succeeded: string[]
  failed: Array<{ name: string; code: string; message: string }>
  skipped: string[]
  /** Gate verdicts for composites that declare `promotion.gate` (#388) — published or not. */
  gated: Array<{ name: string; version: number; decision: string }>
}

/** Composites whose component list references `leaf`. */
export function compositesDependingOn(adapters: AdapterDefinition[], leaf: string): AdapterDefinition[] {
  return adapters.filter((a) => !!a.composite?.components?.some((c) => c.adapter === leaf))
}

export interface TriggerOptions {
  svc: CompositeMergeService
  /** Adapter index source; component versions are resolved from it at call time (#247's lesson). */
  storage: StorageProvider
  adapters: AdapterDefinition[]
  /** The adapter whose version just landed. */
  promoted: string
  log?: (message: string) => void
  /** Explicit overrides, for an operator-requested compile. */
  components?: Array<{ adapter: string; version: number; weight: number }>
  gain?: number
  /**
   * Per-composite promotion gates from the registry (#388). A composite with
   * `promotion: { gate: 'recall-benchmark' }` is staged, benchmarked against every component,
   * and published only on measured merit; without an entry it publishes exactly as before.
   */
  gates?: Record<string, { gate?: string; margin?: number } | undefined>
  /** Pinned benchmark evaluation for gated composites: (plan, stagedVersion) → scores. */
  evaluate?: (plan: CompilePlan, compositeVersion: number) => Promise<CompositeEvaluation>
  /** Paired profile-aggregate evaluation for profiles: candidate + incumbent leg suites. */
  evaluateProfile?: (
    plan: CompilePlan,
    candidateVersion: number,
    incumbentVersion: number | null,
  ) => Promise<{ candidate: ProfileEvaluation; incumbent: ProfileEvaluation | null }>
  /** Observe-only notification of every profile gate verdict, including unpublished ones. */
  onProfileDecision?: (info: { profile: string; version: number; decision: ProfileGateDecision }) => void | Promise<void>
}

/**
 * Recompile every composite affected by a promotion.
 *
 * A composite adapter's own name is deliberately not a valid trigger: `CompositeMergeService.merge`
 * publishes by writing the index directly and emits nothing, so recursion is impossible — but rejecting a
 * composite name here also stops an operator from accidentally "recompiling a composite's composite", which
 * the registry does not support (components are leaves).
 */
export async function triggerCompositeRecompile(opts: TriggerOptions): Promise<TriggerResult> {
  const { svc, adapters, promoted } = opts
  const result: TriggerResult = { attempted: 0, succeeded: [], failed: [], skipped: [], gated: [] }

  const target = adapters.find((a) => a.name === promoted)
  if (target?.composite) {
    // Termination rule, stated rather than assumed: a composite never triggers another compile.
    result.skipped.push(promoted)
    opts.log?.(`composite "${promoted}" published; no further recompilation triggered`)
    return result
  }

  const affected = compositesDependingOn(adapters, promoted)
  if (!affected.length) {
    opts.log?.(`leaf "${promoted}" is not a component of any composite; nothing to recompile`)
    return result
  }

  // One read per trigger, so two composites sharing a component compile against the same versions.
  const index = JSON.parse((await opts.storage.get('adapters/_index.json')) ?? '{"adapters":{}}')

  for (const composite of affected) {
    const declared = composite.composite!
    const plan: CompilePlan = {
      name: composite.name,
      gain: opts.gain ?? declared.gain ?? 1,
      merge: declared.merge ?? 'weighted_linear',
      // Component base comes from the registry: the merge refuses mismatched shapes, so a wrong base
      // surfaces as merge_failed rather than producing a nonsense adapter.
      base: (adapters.find((a) => a.name === declared.components?.[0]?.adapter)?.base as string | undefined),
      components: [],
    }

    // Resolve which versions to compile. An explicit operator request wins; otherwise every component's
    // promoted `latest` is read from the index **at call time**. The registry cannot supply versions — it
    // declares only `{ adapter, weight }` — and resolving them from a boot-time snapshot is how #247's
    // "surface reports cached state as current" bug reappears one layer down, with a composite compiled
    // from versions that no longer exist.
    const wanted = (opts.components ?? declared.components ?? []).map((c: any) => ({
      id: c.adapter ?? c.id, weight: c.weight, version: c.version as number | undefined,
    }))
    let missing: string | undefined
    for (const w of wanted) {
      const latest = index.adapters?.[w.id]?.latest as number | undefined
      const version = w.version ?? latest
      if (version === undefined) { missing = w.id; break }
      plan.components.push({ id: w.id, version, weight: w.weight })
    }

    result.attempted += 1
    if (missing) {
      // Recorded rather than thrown past: one composite with an untrained component must not prevent its
      // siblings from recompiling, and must not vanish from the report either.
      result.failed.push({ name: composite.name, code: 'merge_component_missing', message: `component "${missing}" has no promoted version in the index` })
      opts.log?.(`composite "${composite.name}" not compiled: component "${missing}" has no promoted version`)
      continue
    }
    try {
      const gate = opts.gates?.[composite.name]
      if (gate?.gate === 'profile-benchmark' && opts.evaluateProfile) {
        // Profile authority is the weighted aggregate of every leg suite, paired candidate vs
        // incumbent. A deferred/unmeasured candidate stays staged and the incumbent keeps serving.
        const out = await svc.mergeProfileGated(plan, { margin: gate.margin }, (candidateVersion, incumbentVersion) =>
          opts.evaluateProfile!(plan, candidateVersion, incumbentVersion))
        const d = out.decision.decision
        result.gated.push({ name: plan.name, version: out.version, decision: d })
        try {
          await opts.onProfileDecision?.({ profile: plan.name, version: out.version, decision: out.decision })
        } catch { /* observation must never block the compile it observes */ }
        if (d === 'committed' || d === 'first_version') {
          result.succeeded.push(out.artifactId)
          const aggregate = out.decision.candidate.aggregate
          opts.log?.(`recompiled ${out.artifactId} — profile gate ${d.toUpperCase()}${aggregate !== undefined ? ` (aggregate ${(aggregate * 100).toFixed(1)}%)` : ''}`)
        } else {
          opts.log?.(`profile ${plan.name}@v${out.version} ${d.toUpperCase()} — not published (${out.decision.reason ?? 'aggregate comparison'})`)
        }
      } else if (gate?.gate === 'recall-benchmark' && opts.evaluate) {
        // Gated compile (#388): staged → benchmarked against every component → published only
        // if it scores at or above all of them (+ margin). blocked/unmeasured leave the previous
        // compile serving; every verdict is recorded beside the artifact.
        const out = await svc.mergeGated(plan, { margin: gate.margin }, (v) => opts.evaluate!(plan, v))
        const d = out.decision.decision
        result.gated.push({ name: plan.name, version: out.version, decision: d })
        if (d === 'committed') {
          result.succeeded.push(out.artifactId)
          opts.log?.(`recompiled ${out.artifactId} — gate COMMITTED (composite ${((out.decision.composite?.fidelity ?? 0) * 100).toFixed(1)}% ≥ every component)`)
        } else {
          opts.log?.(`composite ${plan.name}@v${out.version} ${d.toUpperCase()} — not published${d === 'blocked' ? ` (below ${out.decision.blockedBy?.map((b) => `${b.id}@${b.version}`).join(', ')})` : ` (${out.decision.reason ?? ''})`}`)
        }
      } else {
        const out = await svc.merge(plan)
        result.succeeded.push(out.artifactId)
        opts.log?.(`recompiled ${out.artifactId} (${out.composition.components.map((c) => `${c.id}@${c.version}`).join(', ')})`)
      }
    } catch (e) {
      const err = e as { code?: string; message: string }
      result.failed.push({ name: composite.name, code: err.code ?? 'merge_failed', message: err.message })
      // Loud, but non-fatal: a broken sibling composite must not strand the healthy one.
      opts.log?.(`composite "${composite.name}" failed to compile: ${err.code ?? 'merge_failed'}: ${err.message}`)
    }
  }
  return result
}
