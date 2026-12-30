/**
 * Engine-transient retry for gated promotion evaluation (#385).
 *
 * On the single-GPU lifecycle the inference engine is deliberately DOWN while a training job runs
 * (VRAM contention) and returns only when the loop restarts it — 2–4 minutes AFTER the
 * `adapter-trained` event fires the gate. Round-2 cycle 2 of the ml-engineer loop hit exactly
 * that: every probe 503'd, and a perfectly good candidate was recorded `unmeasured`.
 *
 * `benchmark_unreachable` / `benchmark_empty` are the library's names for "the engine or adapter
 * is not serving yet" — transient states of the deployment, not properties of the candidate. Any
 * other error propagates immediately: retrying a genuine evaluation failure would just launder
 * it into a slow `unmeasured`, and the verdict must be reachable fast enough for the caller's
 * own timeout to stay meaningful.
 */
export interface EngineRetryOptions {
  /** Total attempts including the first. Default 8 (≈ 4 min at the default delay). */
  attempts?: number
  /** Delay between attempts. Default 30_000 — the observed engine restart + adapter load window. */
  delayMs?: number
  /** Injectable sleep for tests. */
  sleep?: (ms: number) => Promise<void>
  /** Called before each retry, for operator-visible logs. */
  onRetry?: (attempt: number, error: Error) => void
}

const TRANSIENT = /benchmark_unreachable|benchmark_empty|fetch failed|ECONNREFUSED|ECONNRESET|connect ETIMEDOUT|inference failed with (?:502|503|504)/i

export async function withEngineRetry<T>(fn: () => Promise<T>, opts: EngineRetryOptions = {}): Promise<T> {
  const attempts = opts.attempts ?? 8
  const delayMs = opts.delayMs ?? 30_000
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn()
    } catch (e) {
      const transient = TRANSIENT.test((e as Error)?.message ?? '')
      if (!transient || attempt >= attempts) throw e
      opts.onRetry?.(attempt, e as Error)
      await sleep(delayMs)
    }
  }
}
