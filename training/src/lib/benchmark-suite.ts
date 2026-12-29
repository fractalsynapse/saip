import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'

/**
 * The BenchmarkSuite plane (#406, monitoring phase 4).
 *
 * A gate that judges artifacts on one recall number blocks the hybrid it exists to protect: the
 * knowledge leaf out-recalls any merge of itself with behavior/preference deltas (measured live
 * during the hybrid bring-up), so "≥ every component on recall" is a rule a good merge fails.
 * The suite is the operator's spec — "a single metric that can be a combination of many metrics":
 *
 *     score(suite, artifact) = Σᵦ wᵦ · mean(repeats of ᵦ) / Σᵦ wᵦ
 *
 * Repeats fold FIRST because same-artifact spread measured ±1.5 fidelity points: a margin applied
 * to a single sample is a coin flip, applied to a repeat-mean it is a decision.
 *
 * Failure taxonomy, inherited from the gates this feeds: a suite that partially ran is NOT
 * evidence. A missing provider, a failed provider, or a malformed provider answer fails the whole
 * suite with a named error, and the calling gate records `unmeasured` — the incumbent keeps
 * serving, exactly as when a single benchmark could not run.
 */

import type { BenchmarkTarget, BenchmarkSample, BenchmarkProvider, BenchmarkProviderIdentity } from '@saip/extensions'

export type { BenchmarkTarget, BenchmarkSample, BenchmarkProvider, BenchmarkProviderIdentity } from '@saip/extensions'

export interface SuiteBenchmarkSpec {
  provider: string
  weight?: number
  params?: Record<string, unknown>
}

export interface SuiteSpec {
  id: string
  repeats?: number
  benchmarks: SuiteBenchmarkSpec[]
}

export interface SuiteBenchmarkResult {
  provider: string
  weight: number
  samples: number[]
  mean: number
  components?: Record<string, number>
  tests?: Array<{ id: string; score: number; [key: string]: unknown }>
  identity?: BenchmarkProviderIdentity
}

export interface SuiteResult {
  suite: string
  target: BenchmarkTarget
  score: number
  perBenchmark: SuiteBenchmarkResult[]
  at: string
}

export class SuiteRunner {
  constructor(private readonly providers: ReadonlyMap<string, BenchmarkProvider>) {}

  async run(spec: SuiteSpec, target: BenchmarkTarget): Promise<SuiteResult> {
    if (!spec.benchmarks?.length) {
      throw new Error(`suite_empty: suite "${spec.id}" declares no benchmarks; an empty fold would score zero and read as a verdict`)
    }
    const repeats = Math.max(1, spec.repeats ?? 1)
    const perBenchmark: SuiteBenchmarkResult[] = []
    let weighted = 0
    let weightSum = 0
    for (const b of spec.benchmarks) {
      const prov = this.providers.get(b.provider)
      if (!prov) {
        const installed = [...this.providers.keys()].join(', ') || 'none'
        throw new Error(`suite_provider_missing: suite "${spec.id}" names provider "${b.provider}"; installed: ${installed}`)
      }
      const samples: number[] = []
      let components: Record<string, number> | undefined
      let tests: Array<{ id: string; score: number; [key: string]: unknown }> | undefined
      let identity: BenchmarkProviderIdentity | undefined
      for (let i = 0; i < repeats; i++) {
        try {
          const s = await prov.run(target, b.params ?? {})
          if (typeof s.score !== 'number' || !Number.isFinite(s.score)) {
            throw new Error(`provider returned non-finite score ${String(s.score)}`)
          }
          samples.push(s.score)
          components = s.components ?? components
          if (s.tests?.length) tests = s.tests.map((t) => ({ ...t, id: `${b.provider}:${t.id}` }))
          if (s.identity) identity = s.identity
        } catch (e) {
          throw new Error(`suite_benchmark_failed: provider "${b.provider}" on ${target.adapter}@${target.version}: ${(e as Error).message}`)
        }
      }
      const mean = samples.reduce((a, x) => a + x, 0) / samples.length
      const weight = b.weight ?? 1
      perBenchmark.push({
        provider: b.provider, weight, samples, mean,
        ...(components ? { components } : {}),
        ...(tests ? { tests } : {}),
        ...(identity ? { identity } : {}),
      })
      weighted += mean * weight
      weightSum += weight
    }
    return {
      suite: spec.id,
      target,
      score: weightSum ? weighted / weightSum : 0,
      perBenchmark,
      at: new Date().toISOString(),
    }
  }
}

/** Injected execution, mirroring CompositeMergeService's run seam so tests fake the container. */
export type SuiteExecCommand = (args: string[], envNames: string[]) => Promise<{ code: number; stdout: string; stderr: string }>

/**
 * Default production exec: docker-exec argv, with `-e NAME` flags spliced in after `exec` so
 * secrets are forwarded by name from the client environment (#244) and never enter argv.
 * Lives here, not inline in the composition root, because the live suite run proved the point
 * AGENTS.md makes about seams: an inline closure using `require()` compiled fine and passed every
 * fake-injecting test, then failed at runtime in this ESM package. The default construction gets
 * its own test below precisely because fakes cannot catch it.
 */
export function dockerSuiteExec(env: NodeJS.ProcessEnv): SuiteExecCommand {
  return (args, envNames) => {
    const flags: string[] = []
    const childEnv: Record<string, string> = {}
    for (const n of envNames) {
      const srcName = n === 'EVAL_GATEWAY_TOKEN' ? 'SAIP_GATEWAY_TOKEN' : n
      const v = env[srcName]
      if (v) { flags.push('-e', n); childEnv[n] = v }
    }
    const at = args[1] === 'exec' ? 2 : 1
    const argv = [...args.slice(0, at), ...flags, ...args.slice(at)]
    return new Promise((resolve) => {
      let stdout = ''
      let stderr = ''
      const child = spawn(argv[0], argv.slice(1), { env: { PATH: env.PATH ?? '', HOME: env.HOME ?? '', ...childEnv } })
      child.stdout?.on('data', (c) => { stdout += c.toString() })
      child.stderr?.on('data', (c) => { stderr += c.toString() })
      child.on('error', (e) => resolve({ code: -1, stdout, stderr: stderr + String(e.message) }))
      child.on('exit', (code) => resolve({ code: code ?? -1, stdout, stderr }))
    })
  }
}

/** Tail, not head: the reason a provider exec failed is the last thing it printed (#228). */
function tail(text: string, chars = 800): string {
  const t = text.trim()
  return t.length > chars ? `…${t.slice(-chars)}` : t
}

/**
 * A provider that measures by EXECING a script (the evals container runs lm-eval / Inspect AI;
 * the axolotl worker image carries neither package). The contract is JSON-on-stdout:
 * `{ "score": number, "components"?: { [name]: number } }`. Anything else — non-zero exit,
 * unparseable body, missing score — is a named failure, because a NaN folded into a suite scalar
 * would poison every decision downstream while looking like a number.
 *
 * Secrets travel by environment NAME (`envNames`), the HF_TOKEN forward-by-name rule (#244):
 * the value never enters argv, `ps`, or a recorded command.
 */
export class ExecBenchmarkProvider implements BenchmarkProvider {
  constructor(
    readonly name: string,
    private readonly exec: SuiteExecCommand,
    private readonly argv: (target: BenchmarkTarget, params: Record<string, unknown>) => string[],
    private readonly envNames: string[] = [],
  ) {}

  async run(target: BenchmarkTarget, params: Record<string, unknown>): Promise<BenchmarkSample> {
    const res = await this.exec(this.argv(target, params), this.envNames)
    if (res.code !== 0) {
      throw new Error(`${this.name} exited ${res.code}: ${tail(res.stderr || res.stdout) || '(no output)'}`)
    }
    let parsed: any
    try {
      parsed = JSON.parse(res.stdout)
    } catch {
      throw new Error(`${this.name} produced malformed JSON on stdout: ${res.stdout.slice(0, 200)}`)
    }
    if (typeof parsed?.score !== 'number' || !Number.isFinite(parsed.score)) {
      throw new Error(`${this.name} JSON lacks a numeric score: ${res.stdout.slice(0, 200)}`)
    }
    return {
      score: parsed.score,
      ...(parsed.components && typeof parsed.components === 'object' ? { components: parsed.components } : {}),
      ...(Array.isArray(parsed.tests) ? { tests: parsed.tests } : {}),
      identity: {
        version: `${this.name}-exec`,
        testSetDigest: createHash('sha256')
          .update(JSON.stringify(Object.keys(params).sort().map((key) => [key, params[key]])))
          .digest('hex'),
        reviewer: this.name,
      },
    }
  }
}
