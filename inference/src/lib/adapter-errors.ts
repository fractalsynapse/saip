/**
 * Typed adapter-serving failures (#233).
 *
 * The rule this type exists to enforce: **an adapter that cannot be served is an error, never a base-model
 * answer.** Every code below maps to a request failure with an operator-actionable message. The
 * alternative — catching and falling through to the base checkpoint — produces a transcript that looks
 * identical to a working adapter, which is how #225 (routes that answered 200 without a principal) and
 * #230 (`enabled: false` that nothing enforced) both survived for so long: the failure was quiet, so it
 * was indistinguishable from success.
 */
export type AdapterLoadCode =
  | 'adapter_unavailable'
  | 'adapter_incomplete'
  | 'adapter_manifest_invalid'
  | 'adapter_hash_mismatch'
  | 'adapter_load_refused'
  | 'adapter_load_unsupported'
  /**
   * The engine does not have a model the gateway believed it registered, and re-registering did not
   * help (#324). Distinct from `adapter_load_refused` (the engine said no to a specific adapter, e.g.
   * DoRA or no free LoRA slot): here nothing is wrong with the adapter, the gateway's own registry went
   * stale because the engine restarted underneath it. Deliberately NOT in the 502 list above, so it maps
   * to 503 — a later request, or an engine restart, can legitimately change the answer.
   */
  | 'adapter_not_loaded'
  | 'adapter_cache_unwritable'

export class AdapterLoadError extends Error {
  readonly code: AdapterLoadCode
  /** HTTP status the routes should map this to: 502 for engine-side refusals, 503 for absent/unready. */
  readonly status: 502 | 503

  constructor(message: string, code: AdapterLoadCode) {
    super(message)
    this.name = 'AdapterLoadError'
    this.code = code
    // 502 = something exists but is wrong (tampered bytes, an engine refusal, a malformed manifest):
    // retrying the same request will not help, and the fault is upstream of the caller.
    // 503 = nothing to serve yet (no promotion, incomplete replication, no loader support): the operator
    // or a later promotion run can change the answer.
    this.status = code === 'adapter_load_refused' || code === 'adapter_hash_mismatch' || code === 'adapter_manifest_invalid' ? 502 : 503
  }
}
