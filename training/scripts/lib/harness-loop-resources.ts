/**
 * Resource budgets for the §D harness loop (#474, #475).
 *
 * The loop serves the harness through a generated copy of `harness/profile/cordis.patch.yml` and
 * restarts the vLLM container after training. Two boundaries drifted on the 16 GB card:
 *
 * - the harness profile advertised full-loop limits (65,536 context / 8,192 output) to an
 *   `inference-8gb` engine whose window is 24,576 tokens, so a request could exceed the engine limit
 *   by one token even though the profile patch looked correct (#475);
 * - the engine restart raced the training worker's GPU-memory release, so the restart saw the
 *   training worker's memory as unavailable and either refused to start or OOMed during run 2 (#474).
 *
 * These are pure functions, separate from the loop entry (which executes main() on import), so the
 * contracts get unit tests without Docker, a GPU, or a live engine.
 */

export interface HarnessProfileLimits {
  contextWindow: number
  maxTokens: number
}

export interface FittedHarnessProfile {
  patched: string
  limits: HarnessProfileLimits
}

/**
 * Fit the harness profile's advertised window and output budget to the engine's max_model_len.
 *
 * Output stays at or below the configured value and at most one quarter of the window, leaving at
 * least 75% for input (full-loop: 65,536 -> 8,192 unchanged; inference-8gb: 24,576 -> 6,144). The
 * tracked profile stays at the full-loop values because it is also the source for the full-loop tier;
 * the loop generates a fitted copy for the selected tier instead of rewriting the tracked file.
 */
export function fitHarnessProfileToEngine(src: string, maxModelLen: number): FittedHarnessProfile {
  if (!Number.isFinite(maxModelLen) || maxModelLen <= 0) {
    throw new Error(`invalid engine max_model_len: ${String(maxModelLen)}`)
  }
  const context = /^\s*contextWindow:\s*\d+\s*$/m.exec(src)
  const output = /^\s*maxTokens:\s*(\d+)\s*$/m.exec(src)
  if (!context || !output) {
    throw new Error('harness profile must declare contextWindow and maxTokens')
  }
  const configuredMaxTokens = Number(output[1])
  const maxTokens = Math.max(1, Math.min(configuredMaxTokens, Math.floor(maxModelLen / 4)))
  const patched = src
    .replace(/^(\s*)contextWindow:\s*\d+\s*$/m, `$1contextWindow: ${maxModelLen}`)
    .replace(/^(\s*)maxTokens:\s*\d+\s*$/m, `$1maxTokens: ${maxTokens}`)
  return { patched, limits: { contextWindow: maxModelLen, maxTokens } }
}

export interface GpuHeadroom {
  freeMiB: number
  neededMiB: number
  ready: boolean
}

/** First GPU row of `nvidia-smi --query-gpu=memory.free,memory.total --format=csv,noheader,nounits`. */
export function parseGpuMemoryCsv(stdout: string): { freeMiB: number; totalMiB: number } | undefined {
  const line = stdout.trim().split(/\r?\n/)[0] ?? ''
  const [free, total] = line.split(',').map((s) => Number(s.trim()))
  if (!Number.isFinite(free) || !Number.isFinite(total) || total <= 0) return undefined
  return { freeMiB: free, totalMiB: total }
}

/**
 * The engine's refusal threshold is `free >= utilization * total`, measured before it starts its own
 * allocations. Wait for that much free memory instead of launching into the training worker's tail.
 */
export function gpuHeadroom(freeMiB: number, totalMiB: number, utilization: number): GpuHeadroom {
  if (!Number.isFinite(freeMiB) || !Number.isFinite(totalMiB) || !Number.isFinite(utilization)
    || totalMiB <= 0 || utilization <= 0) {
    return { freeMiB, neededMiB: Number.NaN, ready: false }
  }
  const neededMiB = Math.ceil(utilization * totalMiB)
  return { freeMiB, neededMiB, ready: freeMiB >= neededMiB }
}
