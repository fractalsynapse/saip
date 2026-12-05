/**
 * Learning job linkage resolution (pure, testable).
 *
 * Implements the documented adapter → strategy → data-scope inheritance for
 * POST /v1/learning/jobs: resolve the target adapter from the registry, inherit
 * its declared training linkage unless the request overrides it, and reject
 * composites/unknown adapters with the correct status codes.
 */

import type { AdapterDefinition } from '@saip/shared'

export interface JobRequest {
  adapter?: string
  strategy?: string
  data_ids?: string[]
  params?: Record<string, unknown>
}

export interface ResolvedJob {
  adapter: string
  strategy: string
  data_scopes: string[]
  data_ids?: string[]
  params: Record<string, unknown>
  /** Which fields were inherited from the registry vs explicitly provided. */
  inherited: { strategy: boolean; data_scopes: boolean }
}

export type ResolveError =
  | { status: 404; code: 'adapter_not_found'; message: string }
  | { status: 422; code: 'composite_not_trainable'; message: string }
  | { status: 422; code: 'no_linkage'; message: string }
  | { status: 422; code: 'unknown_strategy'; message: string }
  | { status: 422; code: 'scope_mismatch'; message: string }

export type ResolveResult =
  | { ok: true; job: ResolvedJob }
  | { ok: false; error: ResolveError }

export interface ResolveContext {
  adapters: AdapterDefinition[]
  /** Caller's default training adapter (from users[].adapters.training). */
  defaultAdapter?: string
  /** Strategy plugin names registered in this gateway. */
  registeredStrategies: string[]
  /**
   * What each strategy actually reads, supplied by the composition root from the INSTALLED plugins
   * (#322). Optional: without it the compatibility check is skipped, because refusing a job on a guess
   * would be its own bug — the map exists so this is a fact about this build, not a string in a config
   * file (the same principle as #196b's registry-derived strategy list).
   */
  strategyConsumes?: Record<string, readonly string[]>
}

/**
 * Resolve a learning-job request against the adapter registry.
 * Precedence: explicit request field > adapter declaration > error.
 */
export function resolveJobLinkage(
  req: JobRequest,
  ctx: ResolveContext,
): ResolveResult {
  const adapterName = req.adapter ?? ctx.defaultAdapter
  if (!adapterName) {
    return { ok: false, error: { status: 404, code: 'adapter_not_found', message: 'no adapter specified and no default training adapter' } }
  }

  const adapter = ctx.adapters.find((a) => a.name === adapterName)
  if (!adapter) {
    return { ok: false, error: { status: 404, code: 'adapter_not_found', message: `adapter not found: ${adapterName}` } }
  }

  // Composites are derived, never trained directly.
  if (adapter.composite || adapter.trainable === false) {
    return { ok: false, error: { status: 422, code: 'composite_not_trainable', message: `${adapterName} is a composite and cannot be trained directly; train its components` } }
  }

  // Leaf must declare linkage (unless the request supplies everything).
  const linkage = adapter.training
  const strategy = req.strategy ?? linkage?.strategy
  if (!strategy) {
    return { ok: false, error: { status: 422, code: 'no_linkage', message: `${adapterName} has no training.strategy and none was provided` } }
  }
  if (!ctx.registeredStrategies.includes(strategy)) {
    return { ok: false, error: { status: 422, code: 'unknown_strategy', message: `strategy not registered: ${strategy}` } }
  }

  const data_scopes = linkage?.data_scopes ?? []

  // #322 — a job must not be accepted for a strategy that cannot see any data.
  // Observed live: `{adapter: "coding", strategy: "knowledge_embedding"}` returned 202, then failed ~30 s
  // later after the GPU had been claimed, with `no processed document content in the resolved scope` —
  // because `coding` declares [sessions, feedback] and the strategy consumes [documents]. The API knew
  // both facts at creation time and said nothing, which is #297/#288's half-wired control plus #320's
  // late-and-wrong-layer diagnosis in one place.
  //
  // Scope is satisfied by EITHER declared scope being available, not required to be a subset:
  // `corrective_sft` declares [sessions, feedback] and legitimately runs over just sessions in some
  // adapters, and requiring full coverage would reject valid jobs. What must never happen is the empty
  // intersection — a strategy whose every input the adapter excludes.
  const consumes = ctx.strategyConsumes?.[strategy]
  if (consumes && consumes.length && !consumes.some((c) => data_scopes.includes(c))) {
    return {
      ok: false,
      error: {
        status: 422,
        code: 'scope_mismatch',
        message: `strategy "${strategy}" reads [${consumes.join(', ')}] but adapter "${adapterName}"`
          + ` declares data_scopes [${data_scopes.join(', ') || '(none)'}] — the job would resolve no data.`
          + ` Use an adapter that declares one of [${consumes.join(', ')}], or add the scope to`
          + ` adapters[].training.data_scopes for "${adapterName}".`,
      },
    }
  }
  const params = { ...(linkage?.params ?? {}), ...(req.params ?? {}) }

  return {
    ok: true,
    job: {
      adapter: adapterName,
      strategy,
      data_scopes,
      data_ids: req.data_ids,
      params,
      inherited: {
        strategy: !req.strategy,
        data_scopes: true, // data scopes always come from the adapter declaration
      },
    },
  }
}
