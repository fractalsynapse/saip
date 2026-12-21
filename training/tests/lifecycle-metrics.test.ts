/**
 * Learning-job lifecycle metrics (#417).
 *
 * The training gateway's Prometheus surface used to be one counter (`saip_learning_jobs_queued_total`)
 * while the dashboard showed only that rate. These tests pin the fuller instrumentation at the
 * user-observable boundary — the real composition root and the real runner, with only the corpus /
 * worker exec faked — so a metric that stops being wired fails here rather than quietly leaving an
 * empty panel (#403's drift guard sees the query, not whether anything is ever emitted).
 */
import { describe, it, expect } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from 'cordis'
import { MemoryStorage, type MonitoringProvider } from '@saip/shared'
import { createApp } from '../src/index.js'
import { AxolotlRunnerService } from '../src/plugins/axolotl-runner.js'
import { seededStore } from './helpers/corpus.js'

const BASE = 'Qwen/Qwen3.5-4B'

interface Sample { name: string; tags?: Record<string, string>; value: number; buckets?: readonly number[] }

class Recorder implements MonitoringProvider {
  counters: Sample[] = []
  gauges: Sample[] = []
  histograms: Sample[] = []
  counter(name: string, tags?: Record<string, string>, value = 1) { this.counters.push({ name, tags, value }) }
  gauge(name: string, tags?: Record<string, string>, value = 0) { this.gauges.push({ name, tags, value }) }
  histogram(name: string, tags?: Record<string, string>, value = 0, buckets?: readonly number[]) { this.histograms.push({ name, tags, value, buckets }) }
  collect() { return '' }
  count(name: string, state: string): number {
    return this.counters.filter((c) => c.name === name && c.tags?.state === state).length
  }
  histogramFor(name: string, state: string): Sample | undefined {
    return this.histograms.find((h) => h.name === name && h.tags?.state === state)
  }
}

const leafAdapters = [
  { name: 'coding', scope: 'global' as const, trainable: true, base: BASE, training: { strategy: 'corrective_sft', data_scopes: ['sessions'] } },
] as any

function leafArtifact() {
  const dir = mkdtempSync(join(tmpdir(), 'saip-lm-art-'))
  writeFileSync(join(dir, 'adapter_config.json'), JSON.stringify({ r: 16, base_model_name_or_path: BASE }))
  writeFileSync(join(dir, 'adapter_model.safetensors'), 'leaf-bytes')
  return dir
}

describe('learning-job lifecycle metrics (#417)', () => {
  it('counts queued/running/succeeded transitions and records the terminal duration', async () => {
    const sink = new Recorder()
    const ctx = (await createApp({
      storage: await seededStore(),
      security: { dev_mode: true },
      adapters: leafAdapters,
      registeredStrategies: ['corrective_sft'],
      monitoring: sink,
    })) as any

    const res = await ctx.learningApi.app.request('/v1/learning/jobs', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ adapter: 'coding' }),
    })
    expect(res.status).toBe(202)
    const { id } = await res.json()

    expect(sink.count('saip_learning_jobs_total', 'queued')).toBe(1)
    // The existing counter stays — dashboards and scrapes from phase 1 must not go dark.
    expect(sink.counters.filter((c) => c.name === 'saip_learning_jobs_queued_total').length).toBe(1)
    // A deferral records a same-state queued→queued transition with its reason; it is not a second
    // queueing event and must not inflate the queued count.
    await ctx.learningApi.store.transition(id, 'queued', {}, 'deferred: insufficient_free_vram')
    expect(sink.count('saip_learning_jobs_total', 'queued')).toBe(1)

    await ctx.learningApi.store.transition(id, 'running')
    await ctx.learningApi.store.transition(id, 'succeeded')

    expect(sink.count('saip_learning_jobs_total', 'running')).toBe(1)
    expect(sink.count('saip_learning_jobs_total', 'succeeded')).toBe(1)
    const duration = sink.histogramFor('saip_learning_job_duration_seconds', 'succeeded')
    expect(duration, 'a terminal transition records its lifecycle duration').toBeDefined()
    expect(duration!.value).toBeGreaterThanOrEqual(0)
    // Buckets span 1s..1h so a real (minutes-long) job is not a single +Inf sample.
    expect(duration!.buckets).toEqual([1, 5, 15, 30, 60, 120, 300, 600, 1200, 1800, 3600])
  })

  it('counts a failed transition and its duration', async () => {
    const sink = new Recorder()
    const ctx = (await createApp({
      storage: await seededStore(),
      security: { dev_mode: true },
      adapters: leafAdapters,
      registeredStrategies: ['corrective_sft'],
      monitoring: sink,
    })) as any
    const res = await ctx.learningApi.app.request('/v1/learning/jobs', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ adapter: 'coding' }),
    })
    const { id } = await res.json()
    await ctx.learningApi.store.transition(id, 'running')
    await ctx.learningApi.store.transition(id, 'failed', { error: { code: 'probe', message: 'probe' } }, 'probe')

    expect(sink.count('saip_learning_jobs_total', 'failed')).toBe(1)
    expect(sink.histogramFor('saip_learning_job_duration_seconds', 'failed')).toBeDefined()
  })

  it('the axolotl runner emits the running/succeeded transitions it performs (its own store instance)', async () => {
    const storage = new MemoryStorage()
    const sink = new Recorder()
    const outDir = mkdtempSync(join(tmpdir(), 'saip-lm-run-'))
    const dataDir = mkdtempSync(join(tmpdir(), 'saip-lm-run-data-'))
    const jobId = 'train-20261221-lm-0001'
    await storage.put(`jobs/${jobId}.json`, JSON.stringify({
      id: jobId, adapter: 'coding', strategy: 'corrective_sft', status: 'queued', params: {},
      data_scopes: ['sessions', 'feedback'], inherited: { strategy: true, data_scopes: true },
      history: [{ at: '2026-01-01T00:00:00Z', status: 'queued' }],
      created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
    }))
    await storage.put('jobs/_index.json', JSON.stringify({
      jobs: { [jobId]: { status: 'queued', adapter: 'coding', strategy: 'corrective_sft', created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z' } },
    }))
    await storage.put('sessions/s1/conversation.jsonl', '{"role":"user","content":"q","id":"m0","created_at":"2026-01-01T00:00:00Z"}\n{"role":"assistant","content":"a","id":"m1","created_at":"2026-01-01T00:00:00Z"}\n')
    await storage.put('sessions/s1/manifest.json', JSON.stringify({ id: 's1' }))
    await storage.put('feedback/f1.json', JSON.stringify({ id: 'f1', session_id: 's1', message_id: 'm1', reward: 3, created_at: '2026-01-01T00:00:00Z' }))

    const ctx = new Context() as any
    await ctx.plugin(AxolotlRunnerService, {
      storage,
      adapters: [{ name: 'coding', scope: 'global', trainable: true, base: BASE, training: { strategy: 'corrective_sft', data_scopes: ['sessions', 'feedback'] } }] as any,
      config: { training: { precision: 'bf16', sequence_len: 2048, gradient_checkpointing: true, optimizer: 'adamw_bnb_8bit' }, adapter: { default_rank: 16, default_alpha: 32, target_modules: ['q_proj', 'k_proj', 'v_proj', 'o_proj', 'gate_proj', 'up_proj', 'down_proj'] } },
      dataDir, outputDir: outDir,
      metrics: sink,
      run: async () => {
        const dir = join(outDir, jobId)
        mkdirSync(dir, { recursive: true })
        writeFileSync(join(dir, 'adapter_config.json'), '{}')
        writeFileSync(join(dir, 'adapter_model.safetensors'), 'bytes')
        return { code: 0, stdout: 'done', stderr: '' }
      },
    })

    const result = await ctx.axolotlRunner.runNext()
    expect(result?.status).toBe('succeeded')
    expect(sink.count('saip_learning_jobs_total', 'running')).toBe(1)
    expect(sink.count('saip_learning_jobs_total', 'succeeded')).toBe(1)
    expect(sink.histogramFor('saip_learning_job_duration_seconds', 'succeeded')).toBeDefined()
  })

  it('records the recall-benchmark fidelity gauge from the benchmark/completed event', async () => {
    const sink = new Recorder()
    const ctx = (await createApp({
      storage: await seededStore(),
      security: { dev_mode: true },
      adapters: leafAdapters,
      registeredStrategies: ['corrective_sft'],
      monitoring: sink,
    })) as any
    ctx.emit('benchmark/completed', { adapterId: 'coding', resultId: 'run-1', fidelity: 0.42 })
    const gauge = sink.gauges.find((g) => g.name === 'saip_learning_fidelity' && g.tags?.adapter === 'coding')
    expect(gauge?.value).toBe(0.42)
  })

  it('an unmeasured gate outcome increments state="unmeasured" and records its duration', async () => {
    const sink = new Recorder()
    const storage = new MemoryStorage()
    await storage.put('adapters/general/v000001/adapter_model.safetensors', 'b')
    await storage.put('adapters/general/v000001/manifest.json', '{}')
    await storage.put('adapters/coding/v000001/adapter_model.safetensors', 'b')
    await storage.put('adapters/coding/v000001/manifest.json', '{}')
    await storage.put('adapters/_index.json', JSON.stringify({ adapters: { general: { latest: 1, versions: {} }, coding: { latest: 1, versions: {} } } }))
    // Queueing resolves the adapter's data_scopes; without a session the POST is a 422 and the
    // gate would run against a non-existent job.
    await storage.put('sessions/s1/conversation.jsonl', '{"role":"user","content":"q","id":"m0","created_at":"2026-01-01T00:00:00Z"}\n{"role":"assistant","content":"a","id":"m1","created_at":"2026-01-01T00:00:00Z"}\n')
    await storage.put('sessions/s1/manifest.json', JSON.stringify({ id: 's1' }))
    const dataDir = mkdtempSync(join(tmpdir(), 'saip-lm-unm-'))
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
      monitoring: sink,
    })) as any
    ctx.benchmarkService.runRecallBenchmark = async () => ({ meanFidelity: 0.25, meanCoverage: 0, meanHallucinationRate: 0, totalTests: 1, results: [], id: 'x' })
    const created = await ctx.learningApi.app.request('/v1/learning/jobs', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ adapter: 'coding' }),
    })
    expect(created.status).toBe(202)
    const { id } = await created.json()
    await ctx.learningApi.store.transition(id, 'running')
    await ctx.learningApi.store.transition(id, 'succeeded')
    ctx.emit('learning/adapter-trained', { adapter: 'coding', job_id: id, path: leafArtifact() })

    const deadline = Date.now() + 5000
    while (Date.now() < deadline && sink.count('saip_learning_jobs_total', 'unmeasured') === 0) {
      await new Promise((r) => setTimeout(r, 40))
    }
    expect(sink.count('saip_learning_jobs_total', 'unmeasured')).toBe(1)
    expect(sink.histogramFor('saip_learning_job_duration_seconds', 'unmeasured')).toBeDefined()
  })
})
