/**
 * Suite-gated promotion and the suite route (#406, monitoring phase 4).
 *
 * The recall-only gate blocks the hybrid it exists to protect (the knowledge leaf out-recalls
 * any merge of itself with behavior/preference deltas — measured live). With `promotion.suite`
 * declared, the gate's single scalar becomes the suite fold: weighted mean of per-benchmark
 * repeat-means. These run the real composition-root path with only the exec command and the
 * recall scores faked — the two seams that would otherwise need an evals container and a corpus.
 */
import { describe, it, expect } from 'vitest'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryStorage } from '@saip/shared'
import { createApp } from '../src/index.js'

const BASE = 'Qwen/Qwen3.5-4B'

function leafArtifact() {
  const dir = mkdtempSync(join(tmpdir(), 'saip-sg-'))
  writeFileSync(join(dir, 'adapter_config.json'), JSON.stringify({ r: 16, base_model_name_or_path: BASE }))
  writeFileSync(join(dir, 'adapter_model.safetensors'), 'leaf-bytes')
  return dir
}

interface Harness {
  ctx: any
  storage: MemoryStorage
  execCalls: string[][]
  decisionOf: (v: number) => Promise<any>
  trainCodingLeaf: () => Promise<void>
  settle: (fn: () => Promise<boolean>, ms?: number) => Promise<boolean>
}

/**
 * recall: scores keyed `name@version`. lm-eval (the exec provider): scores keyed by the pinned
 * model id it receives in argv, or a single fallback when `lm` is a number.
 */
async function app(recall: Record<string, number>, lm: Record<string, number> | number, suiteOnLeaf = true): Promise<Harness> {
  const storage = new MemoryStorage()
  await storage.put('adapters/general/v000001/adapter_model.safetensors', 'bytes-general')
  await storage.put('adapters/general/v000001/manifest.json', JSON.stringify({ files: [] }))
  // coding@1 seeded so the trained leaf lands at v2 AGAINST AN INCUMBENT — first_version commits
  // unconditionally and would never exercise the suite comparison.
  await storage.put('adapters/coding/v000001/adapter_model.safetensors', 'bytes-coding')
  await storage.put('adapters/coding/v000001/manifest.json', JSON.stringify({ files: [] }))
  await storage.put('adapters/_index.json', JSON.stringify({ adapters: { general: { latest: 1, versions: {} }, coding: { latest: 1, versions: {} } } }))
  const dataDir = mkdtempSync(join(tmpdir(), 'saip-sgd-'))
  const execCalls: string[][] = []
  const ctx = (await createApp({
    security: { dev_mode: true },
    storage,
    adapters: [
      { name: 'general', scope: 'global' as const, trainable: true, base: BASE, training: { strategy: 'corrective_sft', data_scopes: ['sessions'] } },
      {
        name: 'coding', scope: 'domain' as const, trainable: true, base: BASE,
        training: { strategy: 'corrective_sft', data_scopes: ['sessions'] },
        ...(suiteOnLeaf ? { promotion: { gate: 'recall-benchmark', suite: 'core', margin: 0.01 } } : {}),
      },
    ] as any[],
    suites: [{ id: 'core', repeats: 1, benchmarks: [{ provider: 'recall', weight: 1 }, { provider: 'lm-eval', weight: 1 }] }],
    suiteRun: async (args: string[]) => {
      execCalls.push(args)
      const model = args.find((a) => /@\d{6}/.test(a)) ?? ''
      const score = typeof lm === 'number' ? lm : (lm[model] ?? 0.4)
      return { code: 0, stdout: JSON.stringify({ score, components: { lambada_openai: score } }), stderr: '' }
    },
    env: { SAIP_STORAGE: 'memory', SAIP_TRAINING_DATA_DIR: dataDir, SAIP_ADAPTER_OUTPUT_DIR: dataDir, SAIP_GATE_RETRY_DELAY_MS: '5' },
    mergeRun: async () => ({ code: 0, stdout: '', stderr: '' }),
  })) as any
  ctx.benchmarkService.runRecallBenchmark = async (name: string, o: { version?: number }) => {
    const key = `${name}@${o.version}`
    if (recall[key] === undefined) throw new Error(`no fake recall for ${key}`)
    return { id: `run-${key}`, meanFidelity: recall[key], meanCoverage: 0, meanHallucinationRate: 0, totalTests: 1, results: [] }
  }
  const decisionOf = async (version: number) => {
    const raw = await storage.get(`adapters/coding/decisions/${String(version).padStart(6, '0')}.json`)
    return raw ? JSON.parse(raw) : undefined
  }
  const trainCodingLeaf = async () => {
    const created = await ctx.learningApi.app.request('/v1/learning/jobs', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ adapter: 'coding' }),
    })
    const { id } = await created.json()
    await ctx.learningApi.store.transition(id, 'running')
    await ctx.learningApi.store.transition(id, 'succeeded')
    ctx.emit('learning/adapter-trained', { adapter: 'coding', job_id: id, path: leafArtifact() })
  }
  const settle = async (fn: () => Promise<boolean>, ms = 4000) => {
    const deadline = Date.now() + ms
    while (Date.now() < deadline) { if (await fn().catch(() => false)) return true; await new Promise((r) => setTimeout(r, 40)) }
    return false
  }
  return { ctx, storage, execCalls, decisionOf, trainCodingLeaf, settle }
}

describe('gate on a suite scalar (#406)', () => {
  it('candidate and incumbent are both suite folds, and the verdict uses the fold', async () => {
    // candidate v2: recall 0.30, lm-eval 0.40 → fold 0.35; incumbent v1: recall 0.22, lm 0.40 → 0.31
    const a = await app({ 'coding@1': 0.22, 'coding@2': 0.30 }, 0.40)
    await a.trainCodingLeaf()
    expect(await a.settle(async () => (await a.decisionOf(2)) !== undefined)).toBe(true)
    const d = await a.decisionOf(2)
    expect(d.decision).toBe('committed') // 0.35 > 0.31 + 0.01
    expect(d.candidate.fidelity).toBeCloseTo(0.35, 5)
    expect(d.incumbent.fidelity).toBeCloseTo(0.31, 5)
    // the exec provider ran pinned, once per artifact scored (incumbent first, candidate last)
    expect(a.execCalls.length).toBe(2)
    expect(a.execCalls[0].join(' ')).toContain('coding@000001')
    expect(a.execCalls[1].join(' ')).toContain('coding@000002')
  })

  it('a suite fold below incumbent + margin defers even when recall alone rose', async () => {
    // candidate recall HIGHER (0.30 vs 0.22) but lm-eval collapses (0.10): fold 0.20 < 0.31 → deferred.
    // A recall-only gate would have committed this capability-destroying candidate.
    const a = await app({ 'coding@1': 0.22, 'coding@2': 0.30 }, { 'coding@000001': 0.40, 'coding@000002': 0.10 })
    await a.trainCodingLeaf()
    expect(await a.settle(async () => (await a.decisionOf(2)) !== undefined)).toBe(true)
    expect((await a.decisionOf(2)).decision).toBe('deferred')
  })

  it('a failing provider makes the gate unmeasured, not partially scored', async () => {
    const storage = new MemoryStorage()
    await storage.put('adapters/general/v000001/adapter_model.safetensors', 'b')
    await storage.put('adapters/general/v000001/manifest.json', '{}')
    await storage.put('adapters/coding/v000001/adapter_model.safetensors', 'b')
    await storage.put('adapters/coding/v000001/manifest.json', '{}')
    await storage.put('adapters/_index.json', JSON.stringify({ adapters: { general: { latest: 1, versions: {} }, coding: { latest: 1, versions: {} } } }))
    const dataDir = mkdtempSync(join(tmpdir(), 'saip-sgu-'))
    const ctx = (await createApp({
      security: { dev_mode: true },
      storage,
      adapters: [
        { name: 'general', scope: 'global' as const, trainable: true, base: BASE, training: { strategy: 'corrective_sft', data_scopes: ['sessions'] } },
        { name: 'coding', scope: 'domain' as const, trainable: true, base: BASE, training: { strategy: 'corrective_sft', data_scopes: ['sessions'] }, promotion: { gate: 'recall-benchmark', suite: 'core' } },
      ] as any[],
      suites: [{ id: 'core', repeats: 1, benchmarks: [{ provider: 'recall', weight: 1 }, { provider: 'lm-eval', weight: 1 }] }],
      suiteRun: async () => ({ code: 2, stdout: '', stderr: "ModuleNotFoundError: No module named 'lm_eval'" }),
      env: { SAIP_STORAGE: 'memory', SAIP_TRAINING_DATA_DIR: dataDir, SAIP_ADAPTER_OUTPUT_DIR: dataDir, SAIP_GATE_RETRY_DELAY_MS: '5' },
      mergeRun: async () => ({ code: 0, stdout: '', stderr: '' }),
    })) as any
    ctx.benchmarkService.runRecallBenchmark = async () => ({ meanFidelity: 0.25, meanCoverage: 0, meanHallucinationRate: 0, totalTests: 1, results: [], id: 'x' })
    const created = await ctx.learningApi.app.request('/v1/learning/jobs', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ adapter: 'coding' }),
    })
    const { id } = await created.json()
    await ctx.learningApi.store.transition(id, 'running')
    await ctx.learningApi.store.transition(id, 'succeeded')
    ctx.emit('learning/adapter-trained', { adapter: 'coding', job_id: id, path: leafArtifact() })
    const deadline = Date.now() + 4000
    let d: any
    while (Date.now() < deadline) {
      const raw = await storage.get('adapters/coding/decisions/000002.json')
      if (raw) { d = JSON.parse(raw); break }
      await new Promise((r) => setTimeout(r, 40))
    }
    expect(d?.decision, 'a provider failure is unmeasured, never a partial fold').toBe('unmeasured')
    expect(d.reason).toMatch(/suite_benchmark_failed.*lm-eval/s)
    const idx = JSON.parse((await storage.get('adapters/_index.json'))!)
    expect(idx.adapters.coding.latest, 'nothing published on an unmeasured suite').toBe(1)
  })
})

describe('POST /v1/benchmark/suite', () => {
  it('runs the fold, persists it, and answers 404 for an unknown suite', async () => {
    const a = await app({ 'coding@3': 0.25 }, 0.40, false)
    const res = await a.ctx.learningApi.app.request('/v1/benchmark/suite', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ adapterId: 'coding', version: 3, suite: 'core' }),
    })
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.score).toBeCloseTo((0.25 + 0.40) / 2, 5)
    expect(body.perBenchmark.map((b: any) => [b.provider, b.mean])).toEqual([['recall', 0.25], ['lm-eval', 0.4]])
    const keys = await a.storage.list('benchmarks/coding/suites/')
    expect(keys.length).toBe(1)
    const missing = await a.ctx.learningApi.app.request('/v1/benchmark/suite', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ adapterId: 'coding', version: 3, suite: 'nope' }),
    })
    expect(missing.status).toBe(404)
    expect((await missing.json()).error.code).toBe('suite_unknown')
  })

  it('a provider failure answers 500 suite_failed naming the provider', async () => {
    const storage = new MemoryStorage()
    const dataDir = mkdtempSync(join(tmpdir(), 'saip-sgf-'))
    const ctx = (await createApp({
      security: { dev_mode: true },
      storage,
      adapters: [{ name: 'coding', scope: 'domain' as const, trainable: true, base: BASE, training: { strategy: 'corrective_sft', data_scopes: ['sessions'] } }] as any[],
      suites: [{ id: 'core', repeats: 1, benchmarks: [{ provider: 'lm-eval', weight: 1 }] }],
      suiteRun: async () => ({ code: 2, stdout: '', stderr: 'lm_eval run failed: connection refused' }),
      env: { SAIP_STORAGE: 'memory', SAIP_TRAINING_DATA_DIR: dataDir, SAIP_ADAPTER_OUTPUT_DIR: dataDir },
      mergeRun: async () => ({ code: 0, stdout: '', stderr: '' }),
    })) as any
    const res = await ctx.learningApi.app.request('/v1/benchmark/suite', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ adapterId: 'coding', version: 1, suite: 'core' }),
    })
    expect(res.status).toBe(500)
    const body = await res.json()
    expect(body.error.code).toBe('suite_failed')
    expect(body.error.message).toMatch(/suite_benchmark_failed.*lm-eval.*connection refused/s)
  })
})
