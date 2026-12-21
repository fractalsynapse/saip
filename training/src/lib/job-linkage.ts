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
  collections?: string[]
  data_ids?: string[]
  params?: Record<string, unknown>
}

export interface ResolvedJob {
  adapter: string
  strategy: string
  data_scopes: string[]
  collections?: string[]
  data_ids?: string[]
  params: Record<string, unknown>
  /** Which fields were inherited from the registry vs explicitly provided. */
  inherited: { strategy: boolean; data_scopes: boolean; collections?: boolean }
}

export type ResolveError =
  | { status: 404; code: 'adapter_not_found'; message: string }
  | { status: 422; code: 'composite_not_trainable'; message: string }
  | { status: 422; code: 'no_linkage'; message: string }
  | { status: 422; code: 'unknown_strategy'; message: string }
  | { status: 422; code: 'invalid_collections'; message: string }
  | { status: 422; code: 'collection_not_attached'; message: string }
  | { status: 422; code: 'scope_mismatch'; message: string }
  | { status: 422; code: 'chunk_chars_too_large'; message: string }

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
  /**
   * The loaded training configuration, used to resolve `sequence_len` for the chunk_chars guard
   * (#376 Phase 0d). Optional: without it the guard is skipped, because refusing a job on a guess
   * would be its own bug. Same precedence chain as `resolveSequenceLen` in axolotl-config.ts.
   */
  trainingConfig?: Record<string, unknown>
}

/**
 * Conservative char-to-token ratio for the chunk_chars guard. English prose tokenizes at ~4 chars/token;
 * code and CJK can be ~1-2 chars/token. Factor of 2 means chunk_chars must be ≤ sequence_len × 2,
 * leaving headroom for worst-case tokenization while not rejecting reasonable configs.
 * (#376 Phase 0d)
 */
const CHUNK_CHARS_TOKEN_FACTOR = 2

/** Strategies that use chunk_chars and are subject to the sequence_len guard. */
const CHUNKED_STRATEGIES = new Set(['knowledge_embedding'])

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

  // Named collections are attached to the strategy and inherited by the job. A request may narrow
  // to a non-empty subset, but it cannot select a collection the adapter never attached: that would
  // turn a strategy-scoped dataset into an arbitrary global query.
  const attachedCollections = Array.isArray(linkage?.collections)
    ? linkage.collections.filter((name): name is string => typeof name === 'string' && name.trim().length > 0)
    : []
  let collections: string[] | undefined
  let inheritedCollections: boolean | undefined
  if (req.collections !== undefined) {
    if (!Array.isArray(req.collections) || req.collections.length === 0
      || req.collections.some((name) => typeof name !== 'string' || !name.trim())
      || new Set(req.collections).size !== req.collections.length) {
      return {
        ok: false,
        error: { status: 422, code: 'invalid_collections', message: 'collections must be a non-empty list of unique collection names' },
      }
    }
    if (attachedCollections.length === 0) {
      return {
        ok: false,
        error: {
          status: 422,
          code: 'collection_not_attached',
          message: `adapter "${adapterName}" declares no training.collections, so a job cannot select collections for it`,
        },
      }
    }
    const unattached = req.collections.filter((name) => !attachedCollections.includes(name))
    if (unattached.length > 0) {
      return {
        ok: false,
        error: {
          status: 422,
          code: 'collection_not_attached',
          message: `adapter "${adapterName}" does not attach collection${unattached.length === 1 ? '' : 's'} ${unattached.map((n) => JSON.stringify(n)).join(', ')}`,
        },
      }
    }
    collections = req.collections
    inheritedCollections = false
  } else if (attachedCollections.length > 0) {
    collections = attachedCollections
    inheritedCollections = true
  }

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

  // #376 Phase 0d — chunk_chars vs sequence_len guard.
  // Axolotl's PretrainTokenizationStrategy truncates at sequence_len with no log line. If chunk_chars
  // exceeds what sequence_len can hold after tokenization, rows are silently dropped. This guard
  // catches that at job acceptance rather than after the GPU has been claimed (#230/#320).
  // Only applies to strategies that use chunk_chars; skipped when config is absent (backward compat).
  if (CHUNKED_STRATEGIES.has(strategy) && ctx.trainingConfig) {
    const chunkChars = Number(params.chunk_chars)
    if (Number.isFinite(chunkChars) && chunkChars > 0) {
      const sequenceLen = resolveSequenceLenFromConfig(ctx.trainingConfig, strategy, linkage?.params ?? {}, req.params ?? {})
      if (sequenceLen !== undefined) {
        const maxChars = sequenceLen * CHUNK_CHARS_TOKEN_FACTOR
        if (chunkChars > maxChars) {
          return {
            ok: false,
            error: {
              status: 422,
              code: 'chunk_chars_too_large',
              message: `chunk_chars (${chunkChars}) exceeds the safe budget for sequence_len (${sequenceLen}).`
                + ` With a ${CHUNK_CHARS_TOKEN_FACTOR}× tokenization factor, the maximum is ${maxChars} characters.`
                + ` Reduce chunk_chars or increase sequence_len in training.methods.${strategy}.`,
            },
          }
        }
      }
    }
  }

  return {
    ok: true,
    job: {
      adapter: adapterName,
      strategy,
      data_scopes,
      ...(collections ? { collections } : {}),
      data_ids: req.data_ids,
      params,
      inherited: {
        strategy: !req.strategy,
        data_scopes: true, // data scopes always come from the adapter declaration
        ...(collections ? { collections: inheritedCollections } : {}),
      },
    },
  }
}

/**
 * Resolve the effective sequence_len using the same precedence chain as axolotl-config.ts:
 * top-level training < training.methods.<strategy> < adapter params < job params.
 * Returns undefined if no sequence_len is declared anywhere.
 */
function resolveSequenceLenFromConfig(
  config: Record<string, unknown>,
  strategy: string,
  adapterParams: Record<string, unknown>,
  jobParams: Record<string, unknown>,
): number | undefined {
  const methods = (config.training as Record<string, unknown> | undefined)?.methods as Record<string, Record<string, unknown>> | undefined
  const methodBlock = methods?.[strategy] ?? {}
  const trainingBase = config.training as Record<string, unknown> | undefined
  const merged = {
    ...(trainingBase ?? {}),
    ...methodBlock,
    ...adapterParams,
    ...jobParams,
  }
  const v = merged.sequence_len
  return typeof v === 'number' && v > 0 ? v : undefined
}
