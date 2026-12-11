/**
 * BenchmarkSuite plane (#406, monitoring phase 4): the fold, the providers, the gate hookup.
 *
 * A gate that compares artifacts on one recall number blocks the hybrid it exists to protect
 * (measured live: the knowledge leaf out-recalls any merge of itself with behavior/preference
 * deltas). The suite is the operator's "single metric that is a combination of many metrics":
 * weighted mean of per-benchmark repeat-means. These tests pin the arithmetic, the failure
 * taxonomy (a suite that partially ran is unmeasured, not a number), and the exec contract the
 * lm-eval / Inspect providers speak.
 */
import { describe, it, expect, vi } from 'vitest'
import { SuiteRunner, ExecBenchmarkProvider, dockerSuiteExec, type BenchmarkProvider, type SuiteSpec } from '../src/lib/benchmark-suite.js'

const provider = (name: string, scores: number[] | (() => number)): BenchmarkProvider => ({
  name,
  run: async () => ({ score: Array.isArray(scores) ? (scores.shift() as number) : scores() }),
})

describe('SuiteRunner — the fold', () => {
  it('single benchmark, single repeat: the sample is the scalar', async () => {
    const r = new SuiteRunner(new Map([['recall', provider('recall', [0.25])]]))
    const out = await r.run({ id: 's', benchmarks: [{ provider: 'recall' }] }, { adapter: 'a', version: 1 })
    expect(out.score).toBeCloseTo(0.25)
    expect(out.perBenchmark[0].samples).toEqual([0.25])
  })

  it('repeats fold to their mean BEFORE weighting (noise first, then importance)', async () => {
    const r = new SuiteRunner(new Map([['recall', provider('recall', [0.20, 0.30])]]))
    const out = await r.run({ id: 's', repeats: 2, benchmarks: [{ provider: 'recall' }] }, { adapter: 'a', version: 1 })
    expect(out.score).toBeCloseTo(0.25)
    expect(out.perBenchmark[0].samples).toEqual([0.20, 0.30])
  })

  it('weights combine per-benchmark means, not raw samples', async () => {
    const r = new SuiteRunner(new Map([
      ['recall', provider('recall', [0.20, 0.40])],  // mean 0.30, weight 1
      ['lm-eval', provider('lm-eval', [0.60, 0.60])],      // mean 0.60, weight 2
    ]))
    const out = await r.run({
      id: 's', repeats: 2,
      benchmarks: [{ provider: 'recall', weight: 1 }, { provider: 'lm-eval', weight: 2 }],
    }, { adapter: 'a', version: 1 })
    // (0.30*1 + 0.60*2)/3 = 0.50 — NOT the mean of all four samples (0.375)
    expect(out.score).toBeCloseTo(0.50)
  })

  it('default weight is 1 and components ride along from the last sample', async () => {
    const p: BenchmarkProvider = { name: 'recall', run: async () => ({ score: 0.25, components: { fidelity: 0.25, coverage: 0.02 } }) }
    const r = new SuiteRunner(new Map([['recall', p]]))
    const out = await r.run({ id: 's', benchmarks: [{ provider: 'recall' }] }, { adapter: 'a', version: 1 })
    expect(out.perBenchmark[0].weight).toBe(1)
    expect(out.perBenchmark[0].components).toMatchObject({ coverage: 0.02 })
  })

  it('a missing provider is a named error naming what IS installed', async () => {
    const r = new SuiteRunner(new Map([['recall', provider('recall', [1])]]))
    await expect(r.run({ id: 's', benchmarks: [{ provider: 'ghost' }] }, { adapter: 'a', version: 1 }))
      .rejects.toThrow(/suite_provider_missing.*ghost.*recall/s)
  })

  it('a failing provider fails the WHOLE suite — partial suites are not evidence', async () => {
    const boom: BenchmarkProvider = { name: 'lm-eval', run: async () => { throw new Error('evals container unreachable') } }
    const r2 = new SuiteRunner(new Map<string, BenchmarkProvider>([['recall', provider('recall', [0.3])], ['lm-eval', boom]]))
    await expect(r2.run({ id: 's', repeats: 1, benchmarks: [{ provider: 'recall' }, { provider: 'lm-eval' }] }, { adapter: 'a', version: 1 }))
      .rejects.toThrow(/suite_benchmark_failed.*lm-eval.*evals container unreachable/s)
  })

  it('an empty suite refuses rather than scoring zero', async () => {
    const r = new SuiteRunner(new Map())
    await expect(r.run({ id: 's', benchmarks: [] }, { adapter: 'a', version: 1 })).rejects.toThrow(/suite_empty/)
  })
})

describe('ExecBenchmarkProvider — the container contract', () => {
  const runWith = (result: { code: number; stdout: string; stderr: string }) => {
    const calls: Array<{ cmd: string; args: string[]; envNames: string[] }> = []
    const exec = async (args: string[], envNames: string[]) => { calls.push({ cmd: args[0], args, envNames }); return result }
    return { exec, calls }
  }

  it('parses score + components from JSON stdout and pins the target in argv', async () => {
    const { exec, calls } = runWith({ code: 0, stdout: JSON.stringify({ score: 0.42, components: { lambada_openai: 0.42 } }), stderr: '' })
    const p = new ExecBenchmarkProvider('lm-eval', exec, (t, params) => ['python', '/usr/local/bin/saip-lm-eval.py', '--model', `${t.adapter}@${String(t.version).padStart(6, '0')}`, '--tasks', String(params.tasks ?? 'lambada_openai')], ['EVAL_GATEWAY_TOKEN'])
    const s = await p.run({ adapter: 'ml-engineer', version: 8 }, { tasks: 'lambada_openai' })
    expect(s.score).toBeCloseTo(0.42)
    expect(s.components).toMatchObject({ lambada_openai: 0.42 })
    expect(calls[0].args).toContain('ml-engineer@000008')
    expect(calls[0].envNames).toEqual(['EVAL_GATEWAY_TOKEN']) // secret forwarded by NAME, never in argv
    expect(calls[0].args.join(' ')).not.toContain('token-value')
  })

  it('non-zero exit is an error carrying the stderr tail', async () => {
    const { exec } = runWith({ code: 2, stdout: '', stderr: 'ModuleNotFoundError: No module named \'lm_eval\'' })
    const p = new ExecBenchmarkProvider('lm-eval', exec, () => ['python', 'x.py'], [])
    await expect(p.run({ adapter: 'a', version: 1 }, {})).rejects.toThrow(/exited 2.*lm_eval/s)
  })

  it('malformed stdout is a named error, not a NaN score', async () => {
    const { exec } = runWith({ code: 0, stdout: '<html>proxy error</html>', stderr: '' })
    const p = new ExecBenchmarkProvider('inspect', exec, () => ['python', 'y.py'], [])
    await expect(p.run({ adapter: 'a', version: 1 }, {})).rejects.toThrow(/malformed JSON/)
  })

  it('a JSON body without a numeric score refuses', async () => {
    const { exec } = runWith({ code: 0, stdout: JSON.stringify({ accuracy: 0.5 }), stderr: '' })
    const p = new ExecBenchmarkProvider('inspect', exec, () => ['python', 'y.py'], [])
    await expect(p.run({ adapter: 'a', version: 1 }, {})).rejects.toThrow(/numeric score/)
  })
})

describe('dockerSuiteExec — the DEFAULT construction (the seam fakes cannot cover)', () => {
  it('constructs and runs in this ESM package: a missing binary resolves code -1, not "require is not defined"', async () => {
    // The live suite run died on exactly this: an inline closure in the composition root used
    // require() inside an ESM package, compiled clean, passed every fake-injecting test, and
    // threw at the first real exec. This test runs the DEFAULT path end to end (spawn included)
    // with a binary that cannot exist, so it stays hermetic.
    const exec = dockerSuiteExec({ PATH: '/nonexistent-path-for-test', SAIP_GATEWAY_TOKEN: 'tok' })
    const res = await exec(['docker', 'exec', 'saip-evals', 'python', 'x.py'], ['EVAL_GATEWAY_TOKEN'])
    expect(res.code).toBe(-1)
    expect(res.stderr).not.toContain('require is not defined')
  })
})

describe('suite specs from config', () => {
  it('a suite spec round-trips the declared shape', () => {
    const spec: SuiteSpec = { id: 'ml-engineer-core', repeats: 2, benchmarks: [{ provider: 'recall', weight: 1 }, { provider: 'lm-eval', weight: 1, params: { tasks: 'lambada_openai', limit: 25 } }] }
    expect(spec.benchmarks[1].params).toMatchObject({ limit: 25 })
  })
})
