/**
 * BenchmarkService — Cordis-integrated knowledge evaluation system (#376).
 *
 * A first-class training gateway service that measures adapter knowledge retention,
 * identifies weak spots, and generates targeted retraining data. Integrated into
 * the learning loop so benchmarking happens automatically after training.
 *
 * ARCHITECTURE:
 * - Runs as a Cordis service in the training gateway
 * - Reads documents from StorageProvider (same seam as strategies)
 * - Calls inference gateway for model responses
 * - Stores results in R2 under benchmarks/ prefix
 * - Exposes API endpoints for CLI and external consumers
 * - Generates retraining data that feeds back into the training pipeline
 *
 * CONTINUOUS IMPROVEMENT LOOP:
 * 1. After each training job, auto-run recall benchmark
 * 2. Compare against previous run for the same adapter
 * 3. Generate SFT reinforcement data from weak spots
 * 4. Queue follow-up training job with weighted sampling
 * 5. Repeat until convergence or operator satisfaction
 */
import { Service } from 'cordis'
import { createHash } from 'node:crypto'
import type { StorageProvider } from '@saip/shared'
import {
  generateRecallTests,
  runRecallBenchmark,
  type RecallVariant,
  generateRetrainingData,
  lcsRatio,
  tokenOverlap,
  coverageScore,
  hallucinationRate,
  structuralAccuracy,
  type RecallTestCase,
  type RecallBenchmarkResult,
} from '../lib/knowledge-recall-benchmark.js'
import { sharedTrackioSink } from '../lib/trackio-bridge.js'

export interface BenchmarkServiceConfig {
  storage: StorageProvider
  /** Optional workflow observation hub; service is constructed before/without one in unit callers. */
  workflowMetrics?: { observe(observation: any): void | Promise<void> }
  /** Inference gateway URL for running benchmark queries. */
  inferenceUrl?: string
  /**
   * vLLM engine base (…/v1) for raw completion probes (#376). Preferred over the chat route:
   * a pretrain-format adapter is trained to continue text; instruction-shaped asks to a chat
   * endpoint elicit refusals, which is what the first live cycle measured instead of recall.
   */
  engineUrl?: string
  /** Auth token for inference gateway. */
  authToken?: string
  /** Whether to auto-benchmark after training jobs complete. */
  autoBenchmark?: boolean
  /** Maximum tests per document for recall benchmarks. */
  maxTestsPerDoc?: number
  /** Sample size limit for benchmark runs (0 = unlimited). */
  sampleSize?: number
}

declare module 'cordis' {
  interface Context {
    benchmarkService?: BenchmarkService
  }
  interface Events {
    'benchmark/completed'(payload: { adapterId: string; resultId: string; fidelity: number }): void
    'benchmark/improvement'(payload: { adapterId: string; before: number; after: number; delta: number }): void
  }
}

export class BenchmarkService extends Service {
  static readonly provide = 'benchmarkService'

  private readonly storage: StorageProvider
  private readonly inferenceUrl: string
  private readonly engineUrl: string
  private readonly authToken: string
  private readonly autoBenchmark: boolean
  private readonly maxTestsPerDoc: number
  private readonly sampleSize: number
  private readonly workflowMetrics?: { observe(observation: any): void | Promise<void> }

  constructor(ctx: any, config: BenchmarkServiceConfig) {
    super(ctx, 'benchmarkService')
    this.storage = config.storage
    this.inferenceUrl = config.inferenceUrl ?? process.env.SAIP_INFERENCE_URL ?? 'http://localhost:8711'
    this.engineUrl = config.engineUrl ?? process.env.SAIP_VLLM_URL ?? 'http://host.docker.internal:8733/v1'
    this.authToken = config.authToken ?? process.env.SAIP_GATEWAY_TOKEN ?? ''
    this.autoBenchmark = config.autoBenchmark ?? false
    this.maxTestsPerDoc = config.maxTestsPerDoc ?? 2
    this.sampleSize = config.sampleSize ?? 30
    this.workflowMetrics = config.workflowMetrics
  }

  /**
   * Run a recall benchmark against an adapter.
   * Generates test cases from the knowledge store, queries the model, scores results.
   */
  async runRecallBenchmark(adapterId: string, options?: { sampleSize?: number; maxTestsPerDoc?: number; maxTokens?: number; version?: number; documents?: string[]; representation?: 'auto' | 'doclang' | 'processed'; variants?: RecallVariant[]; graphCollections?: string[]; heldOutCollections?: string[]; track?: 'holdout' | 'grounded' | 'abstention' }): Promise<RecallBenchmarkResult> {
    const startedAt = Date.now()
    const sampleSize = options?.sampleSize ?? this.sampleSize
    const maxTestsPerDoc = options?.maxTestsPerDoc ?? this.maxTestsPerDoc

    // Generate test cases from knowledge store, aligned to DocLang/code and optional ablation arms.
    let tests = await generateRecallTests(this.storage, {
      maxTestsPerDoc,
      ...(options?.documents ? { documents: options.documents } : {}),
      ...(options?.representation ? { representation: options.representation } : {}),
      ...(options?.variants ? { variants: options.variants } : {}),
      ...(options?.graphCollections ? { graphCollections: options.graphCollections } : {}),
      ...(options?.track ? { track: options.track } : {}),
    })
    // Held-out evaluation suites restrict the probes to their evaluation collection's documents.
    if (options?.documents) {
      const allowed = new Set(options.documents)
      tests = tests.filter((test) => allowed.has(test.documentId))
    }

    // Sample if needed
    if (sampleSize > 0 && tests.length > sampleSize) {
      const step = Math.floor(tests.length / sampleSize)
      tests = tests.filter((_, i) => i % step === 0).slice(0, sampleSize)
    }

    // Run benchmark. maxTokens must outlast the thinking preamble AND the full section
    // reproduction; 1600 measured enough for both on the 4B-AWQ engine.
    const modelId = options?.version !== undefined
      ? `${adapterId}@${String(options.version).padStart(6, '0')}`
      : adapterId

    // Pre-load the pinned version THROUGH THE GATEWAY (#385). The engine only serves LoRAs it was
    // told to load; the completion probes go straight to the engine and would 404 into the chat
    // fallback for any version the gateway hasn't materialized yet. One tiny pinned chat makes the
    // loader do exactly that (R2 → volume → load_lora_adapter), so the real instrument — the
    // continuation probe — is the one that answers. Failure taxonomy matters: a version the
    // gateway cannot resolve is a permanent fact (throw, do not retry), an engine that is down or
    // restarting is transient (benchmark_unreachable, which the promotion gate rides out).
    if (options?.version !== undefined) {
      let warmStatus = 0
      let warmError = ''
      try {
        const res = await fetch(`${this.inferenceUrl}/v1/chat/completions`, {
          method: 'POST',
          headers: { 'Authorization': `Bearer ${this.authToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: modelId, messages: [{ role: 'user', content: 'hi' }], max_tokens: 1, temperature: 0 }),
        })
        warmStatus = res.status
        if (!res.ok) warmError = (await res.text()).slice(0, 200)
      } catch (e) { warmError = (e as Error).message }
      if (warmStatus === 404) {
        throw new Error(`pinned_version_unservable: the gateway cannot resolve ${modelId} — ${warmError}`)
      }
      if (warmStatus !== 200) {
        throw new Error(`benchmark_unreachable: pinned warm-up of ${modelId} failed (${warmStatus || 'transport'}): ${warmError}`)
      }
    }

    const result = await runRecallBenchmark(tests, {
      gatewayUrl: this.inferenceUrl,
      authToken: this.authToken,
      adapterId,
      modelId,
      completionsUrl: this.engineUrl,
      maxTokens: options?.maxTokens ?? 900,
      temperature: 0.1,
      ...(options?.heldOutCollections?.length ? { heldOutCollections: options.heldOutCollections } : {}),
    })
    result.testSetDigest = createHash('sha256')
      .update(tests.map((test) => `${test.id}\n${test.prompt}\n${test.expectedOutput}`).join('\n'))
      .digest('hex')

    // Store result in R2
    await this.storeResult(result)
    void this.workflowMetrics?.observe({
      workflow: 'benchmarking', stage: 'recall.completed', source: 'training', outcome: 'succeeded',
      dimensions: { adapter: adapterId, suite: 'knowledge-recall', provider: 'recall-benchmark', leg: 'knowledge' },
      measures: {
        suites: 1, score: result.meanFidelity, samples: result.eligibleSamples, variance: result.fidelityStdDev ** 2,
        duration_seconds: Math.max(0, (Date.now() - startedAt) / 1000),
      },
    })

    // #581 Phase 3: attach per-test results, weak spots and the record to the latest training run.
    try {
      const keys = await this.storage.list('jobs/')
      const jobs: Array<{ id: string; adapter: string; profile?: string; created_at?: string }> = []
      for (const key of keys.filter((k) => k.endsWith('.json'))) {
        try {
          const raw = await this.storage.get(key)
          if (raw) jobs.push(JSON.parse(raw) as { id: string; adapter: string; profile?: string; created_at?: string })
        } catch { /* skip unreadable job */ }
      }
      const latest = jobs.filter((job) => job.adapter === adapterId).sort((a, b) => String(b.created_at ?? b.id).localeCompare(String(a.created_at ?? a.id)))[0]
      if (latest) {
        const sink = sharedTrackioSink(process.env, latest.id, `${latest.profile ?? 'unprofiled'}/${adapterId}`)
        if (sink) {
          await sink.metrics({
            'saip.benchmark.recall.mean_fidelity': result.meanFidelity,
            'saip.benchmark.recall.eligible_samples': result.eligibleSamples,
            'saip.benchmark.recall.stddev': result.fidelityStdDev,
            'saip.benchmark.recall.ci95_low': result.fidelityCi95.low,
            'saip.benchmark.recall.ci95_high': result.fidelityCi95.high,
          })
          await sink.table('benchmark_tests', ['test_id', 'fidelity', 'coverage', 'hallucination', 'structural', 'latency_ms'], result.results.map((r) => [
            r.testCaseId, r.fidelityScore, r.coverageScore, r.hallucinationRate, r.structuralAccuracy, r.latencyMs,
          ]))
          await sink.table('benchmark_weak_spots', ['test_id', 'document_id', 'fidelity', 'section'], result.weakSpots.map((spot) => [
            spot.testId, spot.documentId, spot.fidelity, spot.section ?? '',
          ]))
          await sink.table('benchmark_categories', ['category', 'fidelity', 'coverage', 'count'], Object.entries(result.scoresByCategory).map(([category, score]) => [
            category, score.fidelity, score.coverage, score.count,
          ]))
          await sink.artifact({ name: 'benchmark_record', type: 'benchmark-record', description: 'Recall benchmark record', files: [{ name: 'benchmark.json', content: JSON.stringify(result, null, 2) }] })
          await sink.trace('benchmark', {
            messages: [{ role: 'assistant', content: `recall benchmark ${result.id} for ${adapterId}` }],
            metadata: { stage: 'benchmark', job_id: latest.id, adapter: adapterId, suite: 'knowledge-recall', test_set_digest: result.testSetDigest ?? null },
            spans: [{ id: 'recall-run', name: 'recall-benchmark', kind: 'span', status: 'ok', metadata: { samples: result.eligibleSamples, mean_fidelity: result.meanFidelity } }],
          })
          if (result.eligibleSamples < 5) await sink.alert('warn', 'benchmark_sample_size_low', `recall benchmark evaluated only ${result.eligibleSamples} samples`)
        }
      }
    } catch { /* Trackio logging is observe-only */ }

    // Emit event
    this.ctx.emit('benchmark/completed', {
      adapterId,
      resultId: result.id,
      fidelity: result.meanFidelity,
    })

    // Check for improvement over previous run
    const previous = await this.getLatestResult(adapterId, result.id)
    if (previous) {
      const delta = result.meanFidelity - previous.meanFidelity
      if (delta !== 0) {
        this.ctx.emit('benchmark/improvement', {
          adapterId,
          before: previous.meanFidelity,
          after: result.meanFidelity,
          delta,
        })
      }
    }

    return result
  }

  /**
   * Generate SFT reinforcement data from benchmark weak spots.
   * Returns instruction/completion pairs weighted by inverse fidelity.
   */
  async generateReinforcementData(adapterId: string): Promise<Array<{ prompt: string; completion: string; weight: number }>> {
    const latest = await this.getLatestResult(adapterId)
    if (!latest) return []

    // Re-generate the test cases to get the expected outputs
    const tests = await generateRecallTests(this.storage, { maxTestsPerDoc: this.maxTestsPerDoc })
    return generateRetrainingData(latest.weakSpots, tests)
  }

  /**
   * Compare two benchmark results to measure improvement.
   */
  compareResults(before: RecallBenchmarkResult, after: RecallBenchmarkResult): {
    overallDelta: number
    categoryDeltas: Record<string, number>
    improved: string[]
    regressed: string[]
  } {
    const overallDelta = after.meanFidelity - before.meanFidelity
    const categoryDeltas: Record<string, number> = {}
    const improved: string[] = []
    const regressed: string[] = []

    const allCategories = new Set([
      ...Object.keys(before.scoresByCategory),
      ...Object.keys(after.scoresByCategory),
    ])

    for (const cat of allCategories) {
      const b = before.scoresByCategory[cat]?.fidelity ?? 0
      const a = after.scoresByCategory[cat]?.fidelity ?? 0
      categoryDeltas[cat] = a - b
      if (a > b + 0.01) improved.push(cat)
      else if (a < b - 0.01) regressed.push(cat)
    }

    return { overallDelta, categoryDeltas, improved, regressed }
  }

  /** Get the latest benchmark result for an adapter, optionally excluding a specific run. */
  async getLatestResult(adapterId: string, excludeId?: string): Promise<RecallBenchmarkResult | undefined> {
    const keys = await this.storage.list('benchmarks/')
    const resultKeys = keys
      .filter((k) => k.endsWith('.json') && k.includes(adapterId))
      .filter((k) => !excludeId || !k.includes(excludeId))
      .sort()
      .reverse()

    if (resultKeys.length === 0) return undefined
    const raw = await this.storage.get(resultKeys[0])
    if (!raw) return undefined
    try { return JSON.parse(raw) as RecallBenchmarkResult } catch { return undefined }
  }

  /** Get all benchmark results for an adapter (longitudinal history). */
  async getHistory(adapterId: string): Promise<RecallBenchmarkResult[]> {
    const keys = await this.storage.list('benchmarks/')
    const resultKeys = keys
      .filter((k) => k.endsWith('.json') && k.includes(adapterId))
      .sort()

    const results: RecallBenchmarkResult[] = []
    for (const key of resultKeys) {
      const raw = await this.storage.get(key)
      if (!raw) continue
      try { results.push(JSON.parse(raw) as RecallBenchmarkResult) } catch { /* skip corrupt */ }
    }
    return results
  }

  /** Store a benchmark result in R2. */
  private async storeResult(result: RecallBenchmarkResult): Promise<void> {
    const key = `benchmarks/${result.adapterId}/${result.id}.json`
    await this.storage.put(key, JSON.stringify(result, null, 2))
  }
}
