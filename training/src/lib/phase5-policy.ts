/** Phase 5 gate-policy helpers (#581): paired bootstrap CI, minimum-sample and stale-leg guards. */
import { createHash } from 'node:crypto'

export interface BootstrapCi { low: number; high: number; mean: number; samples: number; iterations: number }

function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a |= 0; a = (a + 0x6D2B79F5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export function deterministicSeed(label: string): number {
  return parseInt(createHash('sha256').update(label).digest('hex').slice(0, 8), 16) >>> 0
}

/** Deterministic percentile bootstrap CI for a mean; no ambient randomness in gate decisions. */
export function bootstrapMeanCi(values: number[], options: { iterations?: number; seed?: string | number; alpha?: number } = {}): BootstrapCi {
  const clean = values.filter((v) => Number.isFinite(v))
  const n = clean.length
  const iterations = Math.max(50, options.iterations ?? 1000)
  const seed = typeof options.seed === 'number' ? options.seed : deterministicSeed(String(options.seed ?? 'saip'))
  const alpha = options.alpha ?? 0.05
  if (n === 0) return { low: 0, high: 0, mean: 0, samples: 0, iterations }
  const mean = clean.reduce((a, b) => a + b, 0) / n
  const rng = mulberry32(seed)
  const means: number[] = []
  for (let i = 0; i < iterations; i++) {
    let sum = 0
    for (let j = 0; j < n; j++) sum += clean[Math.floor(rng() * n)]
    means.push(sum / n)
  }
  means.sort((a, b) => a - b)
  const lo = Math.floor((alpha / 2) * iterations)
  const hi = Math.min(iterations - 1, Math.floor((1 - alpha / 2) * iterations))
  return { low: means[lo], high: means[hi], mean, samples: n, iterations }
}

export function minimumSampleGate(values: number[], minimum: number): { ok: boolean; samples: number; minimum: number; reason?: string } {
  const samples = values.filter((v) => Number.isFinite(v)).length
  if (samples < Math.max(1, minimum)) return { ok: false, samples, minimum: Math.max(1, minimum), reason: `benchmark_insufficient_samples: ${samples} < ${Math.max(1, minimum)}` }
  return { ok: true, samples, minimum: Math.max(1, minimum) }
}

export interface PairedGateResult {
  decision: 'committed' | 'deferred' | 'unmeasured'
  delta: number
  ci: BootstrapCi
  reason?: string
}

/** Paired bootstrap gate: commit only when the lower CI bound clears the required margin. */
export function pairedProfileGate(args: {
  candidateSamples: number[]
  incumbentSamples: number[]
  margin: number
  minimumSamples: number
  seed?: string
}): PairedGateResult {
  const cis = bootstrapMeanCi(args.candidateSamples, { seed: args.seed ?? 'candidate' })
  const iis = bootstrapMeanCi(args.incumbentSamples, { seed: args.seed ?? 'incumbent' })
  const n = Math.min(cis.samples, iis.samples)
  const gate = minimumSampleGate(args.candidateSamples.slice(0, n), args.minimumSamples)
  if (!gate.ok) return { decision: 'unmeasured', delta: cis.mean - iis.mean, ci: cis, reason: gate.reason }
  const diffs = args.candidateSamples.slice(0, n).map((v, i) => v - args.incumbentSamples[i])
  const ci = bootstrapMeanCi(diffs, { seed: args.seed ?? 'paired' })
  const delta = cis.mean - iis.mean
  if (ci.low > args.margin) return { decision: 'committed', delta, ci }
  return { decision: 'deferred', delta, ci, reason: `paired CI lower bound ${ci.low.toFixed(4)} did not clear margin ${args.margin}` }
}

/** Stale-leg guard: a candidate may not be scored against a leg already invalidated by newer inputs. */
export function staleLegReasons(args: {
  legs: Array<{ adapter: string; action?: string; input_fingerprint?: string; current_fingerprint?: string }>
}): string[] {
  return args.legs.flatMap((leg) => {
    if (leg.action === 'skipped' && leg.input_fingerprint && leg.current_fingerprint && leg.input_fingerprint !== leg.current_fingerprint) {
      return [`stale_leg: ${leg.adapter} was skipped although its input fingerprint changed`]
    }
    return []
  })
}


/** Budget a training row to a hard character limit; reports whether truncation occurred. */
export function budgetTextRow(content: string, maxChars: number, suffix = '\n...[truncated]'): { content: string; truncated: boolean; original_chars: number; max_chars: number } {
  const limit = Math.max(1, Math.floor(maxChars))
  if (content.length <= limit) return { content, truncated: false, original_chars: content.length, max_chars: limit }
  const tail = suffix.length < limit ? suffix : ''
  return { content: content.slice(0, Math.max(0, limit - tail.length)) + tail, truncated: true, original_chars: content.length, max_chars: limit }
}
