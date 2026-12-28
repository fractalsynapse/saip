/**
 * learning-api — training gateway Cordis plugin.
 *
 * Serves the Learning API (`/v1/learning/*`) on a Hono app. Job creation resolves
 * adapter → strategy → data-scope linkage through the pure resolver in lib/job-linkage.ts,
 * honoring the documented inheritance and error contract, and then **persists** the result:
 * the record at `jobs/<id>.json` is the truth and the event is a notification (#197a).
 */

import { Service } from 'cordis'
import { checkCapacity } from '../lib/capacity-preflight.js'
import { Hono } from 'hono'
import type { MiddlewareHandler } from 'hono'
import type { AdapterDefinition, CollectionDefinition, CollectionKind, LearningJobRecord, StorageProvider } from '@saip/shared'
import { resolveJobLinkage, type JobRequest } from '../lib/job-linkage.js'
import { JobStore, findSecretParam, newJobId } from '../lib/job-store.js'
import { jobTransitionHook, type MetricsLike } from '../lib/lifecycle-metrics.js'
import { clearDirtyCollection, listDirtyCollections, resolveScopes } from '@saip/shared'
import { collectProfileLoopStatus } from '../lib/profile-loop-status.js'
import type { TrainingStrategyPlugin } from '../lib/strategy.js'
import { recallVariantsFromParams } from '../lib/knowledge-recall-benchmark.js'
import { mergeOptunaParams } from '../lib/optuna-params.js'
import type { OptunaAdvisor } from '../lib/optuna-advisor.js'
import {
  strategyInputFingerprint,
  newProfileRunId,
  profileRunStatus,
  readProfileCadence,
  writeProfileCadence,
  type ProfileRunLeg,
  type ProfileRunRecord,
} from '../lib/profile-orchestration.js'

export interface LearningApiConfig {
  /** Optional workflow observation hub; absent in unit callers. */
  workflowMetrics?: { observe(observation: any): void | Promise<void> }
  /**
   * Where job records live. Required: a job that exists only in an HTTP response body cannot be
   * queried after the process that queued it is gone, which is the entire purpose of #197. The
   * composition root resolves it from config (#198's `storageProviderFor()`).
   */
  storage: StorageProvider
  adapters?: AdapterDefinition[]
  /**
   * Names accepted by `POST /v1/learning/jobs`. When omitted, they are derived from `strategies` —
   * the plugins this gateway actually installed. A config list that names a strategy with no plugin
   * behind it is how a job gets accepted, queued, and then fails for want of a dataset (#196b).
   */
  registeredStrategies?: string[]
  /**
   * `training.methods` from the deployment config. Only `enabled` is read here; the training block keys
   * are consumed by the config generator, and `weighted_kto.reward_range` by the inference Data API.
   */
  methods?: Record<string, { enabled?: boolean }>
  /**
   * The full training configuration block, used by the chunk_chars ↔ sequence_len guard (#376 Phase 0d).
   * Resolves the effective sequence_len using the same precedence chain as axolotl-config.ts.
   */
  trainingConfig?: Record<string, unknown>
  /** Installed strategy plugins, used by the export path and by the default name list. */
  strategies?: TrainingStrategyPlugin[]
  /** Declared collections from the deployment config, used to resolve job collection selectors. */
  collections?: CollectionDefinition[]
  /** Resolve a caller id to their default training adapter (users[].adapters.training). */
  defaultAdapterFor?: (callerId?: string) => string | undefined
  /** Optional auth middleware applied to the whole jobs subtree (fail-closed enforcement). */
  authMiddleware?: MiddlewareHandler<any>
  /**
   * Promotion path, injected for the rollback route (#385). Absent means the route answers 503 by
   * name — the compositeMerge/benchmark precedent: a route without a backend never fakes success.
   */
  r2Sync?: { rollback(adapter: string, version: number): Promise<unknown> }
  /** Suite runner + declared suites for POST /v1/benchmark/suite (#406). Absent = 503 by name. */
  suiteRunner?: { run(spec: import('../lib/benchmark-suite.js').SuiteSpec, target: { adapter: string; version: number }): Promise<import('../lib/benchmark-suite.js').SuiteResult> }
  suites?: import('../lib/benchmark-suite.js').SuiteSpec[]
  /** Optuna ask/tell advisor for bounded incremental training cycles (#577). */
  optuna?: OptunaAdvisor
  /** Minimum interval between automatic runs of the same profile (#483); 0 disables the limit. */
  profileAutomationMinIntervalMs?: number
  /**
   * Capacity preflight (#409): refuse to queue into a filesystem that cannot hold the run.
   * Optional for direct-instantiation tests; the composition root always supplies it, because a
   * guard that reads as enforced while absent is the #225 shape. The probe is injectable so tests
   * never depend on the developer's actual disk.
   */
  capacity?: import('../lib/capacity-preflight.js').CapacityOptions
  /**
   * The metrics sink for GET /metrics (#403), injected like every other collaborator rather than
   * reached through the context: Cordis refuses undeclared reads AND declared reads strand any
   * composition that lacks the provider (the api-core/adapterLoader lesson, relearned the expensive
   * way when an inject declaration red'd six test files). Absent = empty exposition, never an error.
   */
  /** The metrics sink for GET /metrics (#403) and lifecycle emissions (#417). */
  metrics?: { exposition(): string } & MetricsLike
  /**
   * Composite merge executor, injected rather than reached through the context so the dependency is
   * declared — Cordis throws on an undeclared property read, which is what caught the same mistake in
   * #244's route. Absent means the compile endpoint answers 503 by name, never "ok" without a backend.
   */
  compositeMerge?: { merge(plan: unknown): Promise<unknown>; available: boolean }
  /**
   * Benchmark service, injected from the composition root the same way compositeMerge is (#376).
   * Cordis refuses undeclared cross-service reads — "cannot get property without inject" — so the
   * benchmark routes receive the instance here rather than reaching through ctx.
   */
  benchmark?: {
    runRecallBenchmark(adapterId: string, options?: Record<string, unknown>): Promise<unknown>
    generateReinforcementData(adapterId: string): Promise<Array<{ prompt: string; completion: string; weight: number }>>
    getLatestResult(adapterId: string): Promise<unknown>
    getHistory(adapterId: string): Promise<unknown[]>
  }
  /** Adapter registry, needed to resolve a composite's declared components when the caller omits them. */
  registryAdapters?: import('@saip/shared').AdapterDefinition[]
  /** Storage for index reads (component versions resolve at call time, #247's lesson). */
  indexStorage?: import('@saip/shared').StorageProvider
}

export interface EnqueueJobOptions {
  caller?: string
  profile?: string
  profile_run_id?: string
  input_fingerprint?: string
  /** Optuna trial that selected this job's parameters; recorded for later gate tell (#577). */
  optuna?: { trial: number; study: string }
}

export interface EnqueueJobResult {
  status: number
  body: any
}

export interface DirtyProfilesReport {
  dirty_collections: string[]
  profiles: string[]
  runs: ProfileRunRecord[]
  errors: Array<{ profile: string; message: string }>
  /** Profiles skipped because their last run is inside the automation rate limit (#483). */
  rate_limited: string[]
  cleared: boolean
}

export class ProfileRunError extends Error {
  constructor(message: string, readonly code: string) {
    super(message)
    this.name = 'ProfileRunError'
  }
}

declare module 'cordis' {
  interface Context {
    learningApi?: LearningApiService
  }
  interface Events {
    'learning/job-queued'(payload: { jobId: string; adapter: string; strategy: string }): void
  }
}

export class LearningApiService extends Service {
  static readonly provide = 'learningApi'

  readonly app = new Hono()

  private adapters: AdapterDefinition[]
  private strategies: string[]
  /** Read-only view of `training.methods`; only `enabled` is consulted here. */
  private methods?: Record<string, { enabled?: boolean }>
  private trainingConfig?: Record<string, unknown>
  private defaultAdapterFor: (callerId?: string) => string | undefined
  private authMiddleware?: MiddlewareHandler<any>
  private r2Sync?: LearningApiConfig['r2Sync']
  private metricsSink?: LearningApiConfig['metrics']
  private workflowMetrics?: LearningApiConfig['workflowMetrics']
  private profileAutomationMinIntervalMs: number
  private mergeSvc?: { merge(plan: unknown): Promise<unknown>; available: boolean }
  private benchmark?: LearningApiConfig['benchmark']
  private suiteRunner?: LearningApiConfig['suiteRunner']
  private suites?: LearningApiConfig['suites']
  private optuna?: OptunaAdvisor
  private capacity?: LearningApiConfig['capacity']
  private collections: CollectionDefinition[]
  private registryAdapters?: import('@saip/shared').AdapterDefinition[]
  private indexStorage?: import('@saip/shared').StorageProvider
  private plugins: TrainingStrategyPlugin[]
  private profileRunQueues = new Map<string, Promise<unknown>>()
  private dirtyRun?: Promise<DirtyProfilesReport>
  readonly store: JobStore
  /**
   * Resolves when the boot-time interruption sweep finishes. Every route awaits it, so a request
   * arriving during startup cannot read a record that is about to be marked `interrupted` — the
   * race is closed by construction rather than by hoping startup finished.
   */
  readonly ready: Promise<void>

  constructor(ctx: any, config: LearningApiConfig) {
    super(ctx, 'learningApi')
    this.adapters = config.adapters ?? []
    this.plugins = config.strategies ?? []
    this.collections = config.collections ?? []
    this.strategies = config.registeredStrategies ?? this.plugins.map((p) => p.name)
    this.methods = config.methods
    this.trainingConfig = config.trainingConfig
    this.defaultAdapterFor = config.defaultAdapterFor ?? (() => undefined)
    this.authMiddleware = config.authMiddleware
    this.r2Sync = config.r2Sync
    this.suiteRunner = config.suiteRunner
    this.suites = config.suites
    this.workflowMetrics = config.workflowMetrics
    this.optuna = config.optuna
    this.capacity = config.capacity
    this.metricsSink = config.metrics
    this.profileAutomationMinIntervalMs = Number(config.profileAutomationMinIntervalMs ?? 0) || 0
    this.mergeSvc = config.compositeMerge
    this.benchmark = config.benchmark
    this.registryAdapters = config.registryAdapters
    this.indexStorage = config.indexStorage
    this.storageRef = config.storage
    const metricsHook = jobTransitionHook(config.metrics)
    this.store = new JobStore(config.storage, {
      onTransition: (event) => {
        metricsHook?.(event)
        // A trial asked for this job must never stay RUNNING after the job fails before any profile
        // gate can measure it (the queue-race failure of #579 leaked trial 2 this way).
        if ((event.to === 'failed' || event.to === 'cancelled') && this.optuna && typeof event.record.optuna_trial === 'number') {
          void this.optuna.tell({
            trial: event.record.optuna_trial, fidelity: null, state: 'fail',
            ...(event.record.optuna_study ? { study: event.record.optuna_study } : {}),
            attrs: {
              'saip.job_id': event.record.id, 'saip.profile': event.record.profile, 'saip.leg': event.record.adapter,
              'saip.optuna_trial': event.record.optuna_trial, 'saip.terminal_state': event.to === 'cancelled' ? 'cancelled' : 'failed',
            },
            metrics: { terminal_state: 0 },
          }).catch(() => undefined)
          void this.workflowMetrics?.observe({
            workflow: 'hyperparameter-tuning', stage: 'trial.failed', source: 'training', outcome: 'failed',
            dimensions: { study: this.optuna.study, outcome: 'failed', state: 'fail' },
            measures: { tells: 1, trials: 1, failures: 1 },
          })
        }
      },
    })
    this.ready = this.store.sweepInterrupted().then(() => undefined)
    this.routes()
  }

  /** The provider jobs were resolved against — scope resolution must not build a second one. */
  private storageRef?: StorageProvider
  private storeStorage(): StorageProvider { return this.storageRef! }

  setRegistry(adapters: AdapterDefinition[]) { this.adapters = adapters }
  setStrategies(strategies: string[]) { this.strategies = strategies }
  /** The installed plugins, for callers that export a dataset. */
  strategyPlugins(): TrainingStrategyPlugin[] { return this.plugins }

  private routes() {
    const { app } = this
    // Mounted on the subtree, not the exact path. Hono's `use('/v1/learning/jobs', mw)` does not
    // cover `/v1/learning/jobs/:id`, so adding the read route under the old pattern would publish
    // every persisted job — adapter, strategy, dataset hash, params — to anonymous readers
    // (design record §2.5). tests/job-routes-auth.test.ts is the guard.
    if (this.authMiddleware) (app as any).use('/v1/learning/jobs/*', this.authMiddleware)
    // #376: benchmark subtree carries the same guard — history/latest expose corpus fragments
    // through weak-spot data, and run/reinforce consume gateway + GPU resources.
    if (this.authMiddleware) (app as any).use('/v1/benchmark/*', this.authMiddleware)
    // Same subtree rule for the compile surface (#245), and it matters more here: a compile executes
    // tensor arithmetic in the worker container and writes a new adapter version, so an anonymous
    // caller could spend GPU time and move `default-agent@latest` — a mutation, not a read. Mounting
    // the guard on the prefix rather than the exact path is the lesson #197a already paid for; any
    // route added under /v1/learning/compiles later is covered without anyone remembering.
    if (this.authMiddleware) (app as any).use('/v1/learning/compiles*', this.authMiddleware)
    // Profile orchestration mutates job state by queueing work, so it carries the same guard.
    if (this.authMiddleware) (app as any).use('/v1/learning/profiles/*', this.authMiddleware)
    if (this.authMiddleware) (app as any).use('/v1/learning/profile-runs/*', this.authMiddleware)
    // #385: rollback is mutating and index-moving — same fail-closed treatment as cancel.
    if (this.authMiddleware) (app as any).use('/v1/learning/adapters/*', this.authMiddleware)
    // #403: the metrics surface is bearer-guarded like every other protected route. Prometheus
    // scrapes unauthenticated by default; SAIP does not — an anonymous /metrics is an anonymous
    // census of request rates, job counts and adapter names. The scrape job carries the token.
    if (this.authMiddleware) (app as any).use('/metrics', this.authMiddleware)
    app.get('/metrics', (c) => {
      const body = this.metricsSink?.exposition() ?? ''
      return c.body(body ? `${body}\n` : '', 200, { 'content-type': 'text/plain; version=0.0.4; charset=utf-8' })
    })

    // Compile on demand (#245): a composite whose components moved while the gateway was down, or an
    // operator retuning merge weights without retraining anything.
    app.post('/v1/learning/compiles', async (c) => {
      if (!this.mergeSvc) {
        return c.json({ error: { code: 'merge_unavailable', message: 'no composite merge service is installed in this gateway' } }, 503)
      }
      const body = await c.req.json().catch(() => null) as { name?: string; components?: Array<{ adapter: string; version?: number; weight: number }>; gain?: number } | null
      if (!body?.name) return c.json({ error: { code: 'invalid_request', message: 'name is required' } }, 400)
      const def = (this.registryAdapters ?? []).find((a) => a.name === body.name)
      if (!def?.composite) {
        // Composites are derived; leaves are trained. A request against a leaf is a category error, not
        // something to attempt and fail deeper.
        return c.json({ error: { code: 'not_composite', message: `adapter "${body.name}" is not a composite; composites are compiled, leaves are trained` } }, 404)
      }
      const declared = def.composite
      const wanted = body.components?.length
        ? body.components.map((x) => ({ id: x.adapter, version: x.version, weight: x.weight }))
        : (declared.components ?? []).map((x: any) => ({ id: x.adapter, version: undefined as number | undefined, weight: x.weight }))
      // Resolve latest from the index at call time — a stored snapshot would compile versions that no
      // longer exist, the same class as #247's stale status surface.
      let index: any = { adapters: {} }
      if (this.indexStorage) {
        try { index = JSON.parse((await this.indexStorage.get('adapters/_index.json')) ?? '{"adapters":{}}') } catch { /* index outage surfaces as merge_component_missing below */ }
      }
      const components: Array<{ id: string; version: number; weight: number }> = []
      for (const w of wanted) {
        const version = w.version ?? index.adapters?.[w.id]?.latest
        if (version === undefined) {
          return c.json({ error: { code: 'merge_component_missing', message: `component "${w.id}" has no promoted version in the index` } }, 422)
        }
        components.push({ id: w.id, version, weight: w.weight })
      }
      try {
        const out = await this.mergeSvc.merge({
          name: body.name, gain: body.gain ?? declared.gain ?? 1, merge: declared.merge ?? 'weighted_linear',
          base: def.base, components,
        }) as { artifactId: string; version: number; composition: unknown; files: unknown }
        return c.json({ artifact_id: out.artifactId, adapter: body.name, version: out.version, composition: out.composition, files: out.files }, 201)
      } catch (e) {
        const err = e as { code?: string; message: string }
        const code = err.code ?? 'merge_failed'
        const status = code === 'merge_worker_unavailable'
          ? 503
          : ['merge_unsupported', 'merge_component_missing', 'merge_component_invalid', 'merge_rank_exceeds_serving'].includes(code)
            ? 422
            : 502
        return c.json({ error: { code, message: err.message } }, status as 422 | 502 | 503)
      }
    })

    app.get('/v1/learning/strategies', (c) => {
      return c.json({ strategies: this.strategies })
    })

    app.post('/v1/learning/jobs', async (c) => {
      await this.ready
      const body = (await c.req.json().catch(() => ({}))) as JobRequest
      const principal = (c as any).get?.('principal') as { callerId?: string } | undefined
      const caller = principal?.callerId ?? c.req.header('x-saip-caller') ?? undefined
      const result = await this.enqueueJob(body, { caller })
      return c.json(result.body, result.status as any)
    })

    app.get('/v1/learning/jobs/:id', async (c) => {
      await this.ready
      const record = await this.store.get(c.req.param('id'))
      if (!record) {
        return c.json({ error: { code: 'job_not_found', message: `no learning job with id "${c.req.param('id')}"` } }, 404)
      }
      return c.json(record, 200)
    })

    // #355: the cancel path. Queued jobs were immortal: two deferred by a misconfigured VRAM gate were
    // claimed and promoted HOURS later by the next gateway to boot, and nothing could stop them. Terminal
    // states are a named no-op rather than a silent success — an operator must be able to tell "I stopped
    // it" from "it was already over".
    app.post('/v1/learning/jobs/:id/cancel', async (c) => {
      await this.ready
      const id = c.req.param('id')
      const record = await this.store.get(id)
      if (!record) {
        return c.json({ error: { code: 'job_not_found', message: `no learning job with id "${id}"` } }, 404)
      }
      if (record.status === 'running') {
        // Refused, not best-effort: killing the worker exec mid-training leaves the record claiming a
        // state the GPU never reached, which is exactly the interrupted-job lie #335 exists to surface.
        return c.json({ error: {
          code: 'cannot_cancel_running',
          message: `job ${id} is running; training cannot be interrupted mid-run on this stack without`
            + ' the record lying about what the worker did. It will finish or fail on its own.',
        } }, 409)
      }
      if (record.status !== 'queued') {
        return c.json({ error: {
          code: 'already_terminal',
          message: `job ${id} already ended: ${record.status}`,
        } }, 409)
      }
      const principal = (c as any).get?.('principal') as { callerId?: string } | undefined
      const by = principal?.callerId ?? 'api'
      const updated = await this.store.transition(id, 'cancelled', {}, `cancelled via API by ${by}`)
      return c.json({ id, status: updated?.status ?? 'cancelled' }, 200)
    })

    app.get('/v1/learning/jobs', async (c) => {
      await this.ready
      const { entries, total, limit, offset } = await this.store.list({
        adapter: c.req.query('adapter') || undefined,
        status: c.req.query('status') || undefined,
        limit: c.req.query('limit') ? Number(c.req.query('limit')) : undefined,
        offset: c.req.query('offset') ? Number(c.req.query('offset')) : undefined,
        order: c.req.query('order') === 'desc' ? 'desc' : undefined, // #365
      })
      // Shape mirrors the Data API document list so one client pages both.
      return c.json({ entries, total, limit, offset }, 200)
    })

    // ─── Benchmark API (#376) ──────────────────────────────────────────────

    /** Run a recall benchmark against an adapter. */
    // Promotion-gate verdicts for one adapter, newest first (#388). Leaf decisions (committed/
    // deferred/first_version/unmeasured) and composite decisions (committed/blocked/unmeasured)
    // share the same `adapters/<name>/decisions/` layout, so one route serves both — and the
    // scores that drove every verdict are inside each record, not re-derivable guesswork.
    app.get('/v1/learning/adapters/:name/decisions', async (c) => {
      if (!this.storageRef) return c.json({ error: { code: 'storage_unavailable', message: 'no storage configured' } }, 503)
      const name = c.req.param('name')
      if (!/^[A-Za-z0-9_.:-]+$/.test(name)) {
        return c.json({ error: { code: 'bad_request', message: 'adapter name must be [A-Za-z0-9_.:-]+' } }, 400)
      }
      const keys = await this.storageRef.list(`adapters/${name}/decisions/`)
      const decisions: any[] = []
      for (const key of keys) {
        try {
          const raw = await this.storageRef.get(key)
          if (raw) decisions.push(JSON.parse(raw))
        } catch { /* an unreadable decision is skipped, never fabricated */ }
      }
      decisions.sort((a, b) => Number(b.version ?? 0) - Number(a.version ?? 0))
      return c.json({ adapter: name, decisions }, 200)
    })

    // Roll the served pointer back to a previously promoted version (#385). Immutable artifacts
    // make this cheap: no bytes move, only the index does — which is also why the promotion gate
    // can defer confidently (the incumbent stays complete) and why recovery needs no retraining.
    app.post('/v1/learning/adapters/:name/rollback', async (c) => {
      if (!this.r2Sync) return c.json({ error: { code: 'promotion_unavailable', message: 'r2Sync not installed' } }, 503)
      let body: any
      try { body = await c.req.json() } catch { return c.json({ error: { code: 'bad_request', message: 'JSON body required' } }, 400) }
      const version = body?.version
      if (!Number.isInteger(version) || version < 1) {
        return c.json({ error: { code: 'bad_request', message: 'version must be a positive integer' } }, 400)
      }
      try {
        const idx = await this.r2Sync.rollback(c.req.param('name'), version) as any
        return c.json({ adapter: c.req.param('name'), latest: idx?.adapters?.[c.req.param('name')]?.latest }, 200)
      } catch (e: any) {
        const status = e?.code === 'unknown_adapter' || e?.code === 'unknown_version' ? 404 : 500
        return c.json({ error: { code: e?.code ?? 'rollback_failed', message: e.message } }, status)
      }
    })

    // Run a declared suite against one pinned artifact (#406): the folded scalar the gates use,
    // plus the per-benchmark repeat breakdown. A provider that cannot run fails the WHOLE suite —
    // a partially scored suite is not evidence, same rule as the gates it feeds.
    app.post('/v1/benchmark/suite', async (c) => {
      if (!this.suiteRunner || !this.suites) {
        return c.json({ error: { code: 'suite_unavailable', message: 'no suites configured in this gateway' } }, 503)
      }
      const body = await c.req.json().catch(() => null) as { adapterId?: string; version?: number; suite?: string } | null
      const spec = this.suites.find((s) => s.id === body?.suite)
      if (!spec) {
        return c.json({ error: { code: 'suite_unknown', message: `no suite "${String(body?.suite)}"; declared: ${this.suites.map((s) => s.id).join(', ') || 'none'}` } }, 404)
      }
      const version = Number(body?.version)
      if (!Number.isInteger(version) || version < 1) {
        return c.json({ error: { code: 'bad_request', message: 'version must be a positive integer' } }, 400)
      }
      const adapterId = body?.adapterId ?? 'engineer'
      try {
        const result = await this.suiteRunner.run(spec, { adapter: adapterId, version })
        try {
          await this.storageRef?.put(
            `benchmarks/${adapterId}/suites/${spec.id}-${Date.now().toString(36)}.json`,
            JSON.stringify(result, null, 2),
          )
        } catch { /* a persisted copy is convenience; the response is the record */ }
        return c.json(result, 200)
      } catch (e: any) {
        return c.json({ error: { code: 'suite_failed', message: e.message } }, 500)
      }
    })

    app.post('/v1/benchmark/run', async (c) => {
      const svc = this.benchmark
      if (!svc) return c.json({ error: { code: 'benchmark_unavailable', message: 'BenchmarkService not installed' } }, 503)
      let body: any
      try { body = await c.req.json() } catch { body = {} }
      const adapterId = body.adapterId ?? 'engineer'
      const sampleSize = body.sampleSize ?? 30
      try {
        const variants = recallVariantsFromParams(body)
        const result = await svc.runRecallBenchmark(adapterId, {
          sampleSize, version: body.version,
          ...(body.representation ? { representation: String(body.representation) } : {}),
          ...(variants ? { variants } : {}),
          ...(Array.isArray(body.documents) ? { documents: body.documents.map(String) } : {}),
          ...(Array.isArray(body.graphCollections) ? { graphCollections: body.graphCollections.map(String) } : {}),
          ...(Array.isArray(body.heldOutCollections) ? { heldOutCollections: body.heldOutCollections.map(String) } : {}),
        })
        return c.json(result, 200)
      } catch (e: any) {
        return c.json({ error: { code: 'benchmark_failed', message: e.message } }, 500)
      }
    })

    /** Get latest benchmark result for an adapter. */
    app.get('/v1/benchmark/latest', async (c) => {
      const svc = this.benchmark
      if (!svc) return c.json({ error: { code: 'benchmark_unavailable', message: 'BenchmarkService not installed' } }, 503)
      const adapterId = c.req.query('adapter') ?? 'engineer'
      const result = await svc.getLatestResult(adapterId)
      if (!result) return c.json({ error: { code: 'not_found', message: `no benchmark results for ${adapterId}` } }, 404)
      return c.json({ result }, 200)
    })

    /** Get benchmark history for an adapter. */
    app.get('/v1/benchmark/history', async (c) => {
      const svc = this.benchmark
      if (!svc) return c.json({ error: { code: 'benchmark_unavailable', message: 'BenchmarkService not installed' } }, 503)
      const adapterId = c.req.query('adapter') ?? 'engineer'
      const runs = await svc.getHistory(adapterId)
      return c.json({ runs }, 200)
    })

    /** Generate SFT reinforcement data from weak spots. */
    app.post('/v1/benchmark/reinforce', async (c) => {
      const svc = this.benchmark
      if (!svc) return c.json({ error: { code: 'benchmark_unavailable', message: 'BenchmarkService not installed' } }, 503)
      let body: any
      try { body = await c.req.json() } catch { body = {} }
      const adapterId = body.adapterId ?? 'engineer'
      try {
        const pairs = await svc.generateReinforcementData(adapterId)
        return c.json({ pairs, count: pairs.length }, 200)
      } catch (e: any) {
        return c.json({ error: { code: 'reinforce_failed', message: e.message } }, 500)
      }
    })

    /** Run every profile whose declared collections have a durable dirty marker (#422). */
    app.post('/v1/learning/profiles/run-dirty', async (c) => {
      await this.ready
      const report = await this.runDirtyProfiles()
      return c.json(report, 200)
    })

    /** Automation status: dirty markers, latest run and latest gate decision per profile (#422). */
    app.get('/v1/learning/profiles/status', async (c) => {
      await this.ready
      const storage = this.storeStorage()
      const markers = await listDirtyCollections(storage)
      const entries = []
      for (const profile of this.adapters.filter((adapter) => adapter.profile && adapter.composite)) {
        const used = new Set(this.profileCollectionNames(profile))
        const runs = await this.listProfileRuns(profile.name)
        const decisionKeys = (await storage.list(`adapters/${profile.name}/decisions/`)).filter((key) => key.endsWith('.json')).sort()
        let latestDecision: unknown
        if (decisionKeys.length > 0) {
          try {
            const raw = await storage.get(decisionKeys[decisionKeys.length - 1])
            if (raw) latestDecision = JSON.parse(raw)
          } catch { /* an unreadable decision is reported as absent, never fabricated */ }
        }
        entries.push({
          profile: profile.name,
          dirty_collections: markers.filter((marker) => used.has(marker.collection)).map((marker) => marker.collection),
          latest_run: runs[0] ?? null,
          latest_decision: latestDecision ?? null,
          loop: await this.profileLoopStatus(profile, runs[0] ?? null),
        })
      }
      return c.json({ entries, dirty_collections: markers }, 200)
    })

    /** Observable profile-loop status for one declared profile (delivery item 9, #481). */
    app.get('/v1/learning/profiles/:name/loop-status', async (c) => {
      await this.ready
      const profile = this.adapters.find((adapter) => adapter.name === c.req.param('name') && adapter.profile && adapter.composite)
      if (!profile) return c.json({ error: { code: 'profile_unknown', message: `profile "${c.req.param('name')}" is not declared` } }, 404)
      const runs = await this.listProfileRuns(profile.name)
      return c.json(await this.profileLoopStatus(profile, runs[0] ?? null), 200)
    })

    /** Queue only the changed strategy legs of a declared profile (#422). */
    app.post('/v1/learning/profiles/:name/run', async (c) => {
      await this.ready
      let body: any = {}
      try { body = await c.req.json() } catch { body = {} }
      try {
        const legParams = body?.params && typeof body.params === 'object' && !Array.isArray(body.params)
          ? body.params as Record<string, Record<string, unknown>>
          : undefined
        const record = await this.runProfile(c.req.param('name'), { force: body?.force === true, ...(legParams ? { legParams } : {}) })
        return c.json(record, 202)
      } catch (e) {
        const err = e as { code?: string; message: string }
        const status = err.code === 'profile_unknown' ? 404 : err.code === 'profile_run_in_progress' ? 409 : 500
        return c.json({ error: { code: err.code ?? 'profile_run_failed', message: err.message } }, status as any)
      }
    })

    /** Live status of one durable profile run (leg job states joined on read). */
    app.get('/v1/learning/profile-runs/:id', async (c) => {
      await this.ready
      const record = await this.getProfileRun(c.req.param('id'))
      if (!record) return c.json({ error: { code: 'profile_run_not_found', message: 'profile run not found' } }, 404)
      return c.json(record, 200)
    })

    /** Recent durable runs for one profile. */
    app.get('/v1/learning/profiles/:name/runs', async (c) => {
      await this.ready
      const entries = await this.listProfileRuns(c.req.param('name'))
      return c.json({ entries, total: entries.length }, 200)
    })
  }

  /**
   * Shared job-enqueue path for POST /v1/learning/jobs and profile orchestration. Keeping one
   * implementation means linkage, method gates, capacity, scope resolution and job metadata cannot
   * drift between the route and an orchestrated leg.
   */
  async enqueueJob(body: JobRequest, options: EnqueueJobOptions = {}): Promise<EnqueueJobResult> {
    await this.ready
    // Refused at the API rather than sanitized on the way out: the record is stored in object
    // storage beside the dataset it produces, so a credential arriving as a "training parameter"
    // would be published with it. Same stance `saip deploy` takes.
    const offending = findSecretParam(body.params)
    if (offending) {
      return {
        status: 422,
        body: {
          error: {
            code: 'forbidden_param',
            message: `params."${offending}" looks like a credential. Job records are written to object storage; pass only training parameters.`,
          },
        },
      }
    }
    const caller = options.caller
    const result = resolveJobLinkage(body, {
      adapters: this.adapters,
      defaultAdapter: this.defaultAdapterFor(caller),
      registeredStrategies: this.strategies,
      // #322: derived from the installed plugins rather than declared in configuration, so the accepted
      // scope rule and the accepted strategy list come from the same source of truth (#196b). An empty
      // map simply disables the check, which is why composition-root tests cover it end to end.
      strategyConsumes: Object.fromEntries(this.plugins.map((pl) => [pl.name, pl.consumes ?? []])),
      // #376 Phase 0d: chunk_chars ↔ sequence_len guard needs the training config to resolve the
      // effective sequence_len. Absent means the guard is skipped (backward compat).
      ...(this.trainingConfig ? { trainingConfig: this.trainingConfig } : {}),
    })
    if (!result.ok) {
      return { status: result.error.status, body: { error: { code: result.error.code, message: result.error.message } } }
    }
    const job = result.job
    // `training.methods.<strategy>.enabled` is enforced here, not merely recorded (#230). Before this,
    // an operator could set `corrective_sft: { enabled: false }` in saip.yaml and the gateway would
    // queue jobs for it regardless — a control that reads as enforced while doing nothing, which is
    // the #225 shape (a documented guarantee with no gate behind it) arriving in configuration.
    // Checked after linkage resolution so the strategy is the final one, inherited or explicit.
    const method = this.methods?.[job.strategy]
    if (method && method.enabled === false) {
      return {
        status: 422,
        body: {
          error: { code: 'method_disabled', message: `training method "${job.strategy}" is disabled in this deployment's configuration (training.methods.${job.strategy}.enabled: false)` },
        },
      }
    }
    // Capacity preflight (#409): refuse BEFORE the record exists. The disk-full incident let a
    // write die mid-flight and corrupted daemon state; a job queued into a full filesystem is
    // that outage with a training job attached. 503 (not 422): nothing is wrong with the request,
    // the deployment cannot hold it right now, and the message says what to free.
    if (this.capacity) {
      const verdict = checkCapacity(this.capacity)
      if (!verdict.ok) {
        return { status: 503, body: { error: { code: verdict.code, message: verdict.message } } }
      }
    }
    const at = new Date().toISOString()
    const record: LearningJobRecord = {
      id: newJobId(),
      ...(caller ? { caller } : {}),
      adapter: job.adapter,
      strategy: job.strategy,
      data_scopes: job.data_scopes,
      ...(job.collections ? { collections: job.collections } : {}),
      ...(options.profile ? { profile: options.profile } : {}),
      ...(options.profile_run_id ? { profile_run_id: options.profile_run_id } : {}),
      ...(options.input_fingerprint ? { input_fingerprint: options.input_fingerprint } : {}),
      ...(options.optuna ? { optuna_trial: options.optuna.trial, optuna_study: options.optuna.study } : {}),
      ...(job.data_ids ? { data_ids: job.data_ids } : {}),
      params: job.params ?? {},
      inherited: job.inherited,
      status: 'queued',
      history: [{ at, status: 'queued' }],
      created_at: at,
      updated_at: at,
    }
    // P1 scope resolution, at the boundary rather than in a later worker (#196, Review Focus #5).
    // The gateway has the storage seam, so it can answer "is there anything to train on?" now
    // instead of after a runner exists. A refusal is still a job: the record is transitioned to
    // failed with the structured code, because an untraceable 422 leaves the operator asking why
    // nothing happened, and "nothing happened" is exactly the silence this whole slice is against.
    //
    // Resolve BEFORE the record becomes visible. Previously the queued record was written first and
    // `resolved_collections` was annotated afterwards; a runner tick landing in that window claimed
    // a job whose strategy then re-resolved named collections with no definitions and failed with
    // `collection_not_found` (#579 live cycle race). The success path now carries the snapshot in
    // the same write that makes the job visible; the failure path still records a traceable job.
    const resolution = await resolveScopes(record, this.storeStorage(), this.collections)
    if (!resolution.ok) {
      const atFailed = new Date().toISOString()
      const failed: LearningJobRecord = {
        ...record,
        status: 'failed',
        error: resolution.error,
        history: [...record.history, { at: atFailed, status: 'failed', detail: resolution.error.code }],
        updated_at: atFailed,
      }
      await this.store.create(failed)
      return { status: 422, body: { error: resolution.error, job: failed } }
    }

    const resolvedCollections = resolution.scopes
      .filter((scope) => scope.collection)
      .map((scope) => ({
        name: scope.collection!,
        kind: (scope.kind === 'documents' ? 'knowledge' : scope.kind) as CollectionKind,
        keys: scope.keys,
      }))
    const accepted: LearningJobRecord = {
      ...record,
      ...(resolvedCollections.length > 0 ? { resolved_collections: resolvedCollections } : {}),
    }

    // Write-ahead, in this order: the object, then the index, then the event. A consumer of the
    // event can always read the record it describes, including its collection snapshot.
    await this.store.create(accepted)
    this.ctx.emit('learning/job-queued', { jobId: accepted.id, adapter: accepted.adapter, strategy: accepted.strategy })
    return { status: 202, body: accepted }
  }

  private serializeProfileRun<T>(profile: string, task: () => Promise<T>): Promise<T> {
    const previous = this.profileRunQueues.get(profile) ?? Promise.resolve()
    const next = previous.then(task, task)
    this.profileRunQueues.set(profile, next.then(() => undefined, () => undefined))
    return next
  }

  /** Observable profile-loop status for one profile (delivery item 9, #481). */
  private async profileLoopStatus(profile: AdapterDefinition, latestRun: unknown): Promise<Awaited<ReturnType<typeof collectProfileLoopStatus>>> {
    return collectProfileLoopStatus({
      profile,
      adapters: this.adapters,
      collections: this.collections,
      storage: this.storeStorage(),
      listJobs: async (adapter) => (await this.store.list({ adapter, limit: 0 })).entries,
      latestRun,
    })
  }

  /** Collection names consumed by a profile's strategy legs (used to map dirty markers). */
  private profileCollectionNames(profile: AdapterDefinition): string[] {
    const names = new Set<string>()
    for (const component of profile.composite?.components ?? []) {
      const leg = this.adapters.find((candidate) => candidate.name === component.adapter)
      for (const name of leg?.training?.collections ?? []) names.add(name)
    }
    return [...names]
  }

  /**
   * Consume durable collection dirty markers (#422). Only profiles whose leg collections are
   * among the marked names run; fingerprints still decide which legs change. Markers stay in
   * place when a profile run errors, so the next tick retries instead of silently dropping work.
   */
  runDirtyProfiles(): Promise<DirtyProfilesReport> {
    if (this.dirtyRun) return this.dirtyRun
    const run = this.doRunDirtyProfiles().finally(() => { this.dirtyRun = undefined })
    this.dirtyRun = run
    return run
  }

  private async doRunDirtyProfiles(): Promise<DirtyProfilesReport> {
    await this.ready
    const storage = this.storeStorage()
    const markers = await listDirtyCollections(storage)
    if (markers.length === 0) return { dirty_collections: [], profiles: [], runs: [], errors: [], rate_limited: [], cleared: true }
    const dirtyNames = new Set(markers.map((marker) => marker.collection))
    const affected = this.adapters.filter((adapter) =>
      adapter.profile && adapter.composite && this.profileCollectionNames(adapter).some((name) => dirtyNames.has(name)))
    const runs: ProfileRunRecord[] = []
    const errors: Array<{ profile: string; message: string }> = []
    const rateLimited: string[] = []
    for (const profile of affected) {
      // #483: coalesce bursts of collection/review signals into at most one automatic run per profile
      // per interval. The durable cadence record is one small read; markers stay pending until a run
      // is allowed so a deferred signal is never dropped.
      if (this.profileAutomationMinIntervalMs > 0) {
        const cadence = await readProfileCadence(storage, profile.name)
        const last = cadence ? Date.parse(cadence.last_run_at) : Number.NaN
        if (Number.isFinite(last) && Date.now() - last < this.profileAutomationMinIntervalMs) {
          rateLimited.push(profile.name)
          continue
        }
      }
      try {
        runs.push(await this.runProfile(profile.name))
      } catch (error) {
        errors.push({ profile: profile.name, message: (error as Error).message })
      }
    }
    let cleared = false
    if (errors.length === 0 && rateLimited.length === 0) {
      for (const marker of markers) await clearDirtyCollection(storage, marker.collection)
      cleared = true
    }
    return {
      dirty_collections: markers.map((marker) => marker.collection),
      profiles: affected.map((profile) => profile.name),
      runs,
      errors,
      rate_limited: rateLimited,
      cleared,
    }
  }

  private async hydrateProfileRun(record: ProfileRunRecord): Promise<ProfileRunRecord> {
    const legs = await Promise.all(record.legs.map(async (leg) => {
      if (!leg.job_id) return leg
      const job = await this.store.get(leg.job_id)
      return job ? { ...leg, job_status: job.status } : leg
    }))
    return { ...record, legs, status: profileRunStatus(legs) }
  }

  /**
   * Queue only the profile legs whose strategy definition or input collections changed. A queued or
   * running job with the identical fingerprint is reused; a latest succeeded job with the same
   * fingerprint is skipped; failures stay per-leg so one bad leg does not block other legs or the
   * profile already serving.
   */
  async runProfile(profileName: string, options: { force?: boolean; legParams?: Record<string, Record<string, unknown>> } = {}): Promise<ProfileRunRecord> {
    await this.ready
    return this.serializeProfileRun(profileName, async () => {
      const profile = this.adapters.find((adapter) => adapter.name === profileName && adapter.profile && adapter.composite)
      if (!profile) throw new ProfileRunError(`profile "${profileName}" is not declared`, 'profile_unknown')
      const storage = this.storeStorage()
      const lockKey = `profile-runs/locks/${profileName}.json`
      const existingRaw = await storage.get(lockKey)
      try {
        const existing = existingRaw ? JSON.parse(existingRaw) as { expires_at?: number; run_id?: string } : undefined
        if (existing?.expires_at && existing.expires_at > Date.now()) {
          throw new ProfileRunError(`profile "${profileName}" already has a run in progress (${existing.run_id ?? 'unknown'})`, 'profile_run_in_progress')
        }
      } catch (e) {
        if (e instanceof ProfileRunError) throw e
        // A corrupt stale lease must not wedge orchestration forever.
      }

      const runId = newProfileRunId()
      const requestedAt = new Date().toISOString()
      const lease = { run_id: runId, profile: profileName, acquired_at: requestedAt, expires_at: Date.now() + 5 * 60_000 }
      await storage.put(lockKey, JSON.stringify(lease))
      const verifiedRaw = await storage.get(lockKey)
      let verified: { run_id?: string } | undefined
      try { verified = verifiedRaw ? JSON.parse(verifiedRaw) : undefined } catch { verified = undefined }
      if (verified?.run_id !== runId) {
        throw new ProfileRunError(`profile "${profileName}" already has a run in progress`, 'profile_run_in_progress')
      }

      const legs: ProfileRunLeg[] = []
      try {
        for (const component of profile.composite?.components ?? []) {
          const legName = component.adapter
          const adapter = this.adapters.find((candidate) => candidate.name === legName)
          if (!adapter?.training) {
            legs.push({
              adapter: legName, strategy: '', action: 'failed',
              error: { code: 'strategy_missing', message: `strategy leg "${legName}" is not a trainable adapter in the registry` },
            })
            continue
          }
          const plugin = adapter.training.strategy
          const fingerprint = await strategyInputFingerprint({
            adapter,
            storage,
            collections: this.collections,
          })
          if (fingerprint.errors.length > 0) {
            legs.push({
              adapter: legName, strategy: plugin, action: 'failed',
              input_fingerprint: fingerprint.fingerprint,
              error: { code: fingerprint.errors[0].code, message: fingerprint.errors[0].message },
            })
            continue
          }
          // #483: the job-store index carries the fingerprint hint; an unchanged profile is decided
          // from the index without loading the full job history. Legacy index summaries without a
          // fingerprint fall back to a full list so pre-upgrade jobs still cannot be duplicated.
          const hints = await this.store.orchestrationHints(legName)
          // Only the latest or an in-flight legacy summary lacking a fingerprint forces fallback;
          // historical summaries without one must not make every tick scan full job history.
          const needsLegacyScan = hints.length > 0 && (
            hints[0].input_fingerprint === undefined
            || hints.some((job) => (job.status === 'queued' || job.status === 'running') && job.input_fingerprint === undefined)
          )
          const existing: Array<{ id: string; status: string; input_fingerprint?: string }> =
            needsLegacyScan
              ? (await this.store.list({ adapter: legName, order: 'desc', limit: 0 })).entries
              : hints
          const active = existing.find((job) =>
            (job.status === 'queued' || job.status === 'running') && job.input_fingerprint === fingerprint.fingerprint)
          if (active) {
            legs.push({
              adapter: legName, strategy: plugin, action: 'reused', job_id: active.id,
              input_fingerprint: fingerprint.fingerprint, job_status: active.status,
              reason: active.status === 'running' ? 'already_running' : 'already_queued',
            })
            continue
          }
          const latest = existing[0]
          const override = options.legParams?.[legName]
          const optunaLeg = this.optuna && plugin === 'knowledge_embedding'
          if (!options.force && !optunaLeg && !override && latest?.status === 'succeeded' && latest.input_fingerprint === fingerprint.fingerprint) {
            legs.push({
              adapter: legName, strategy: plugin, action: 'skipped', job_id: latest.id,
              input_fingerprint: fingerprint.fingerprint, job_status: latest.status, reason: 'unchanged',
            })
            continue
          }
          let jobParams: Record<string, unknown> | undefined = override ? { ...override } : undefined
          let optunaTrial: { trial: number; study: string } | undefined
          if (optunaLeg && this.optuna) {
            // The continual warm-start study must not sample a rank/epoch that conflicts with the
            // accepted parent or the 16 GB step budget; the advisor selects the compatible space.
            const base = { ...((adapter.training?.params ?? {}) as Record<string, unknown>), ...(override ?? {}) }
            const warmStart = base.warm_start === true
            const asked = await this.optuna.ask({
              space: warmStart ? 'warm-start' : 'full',
              attrs: {
                'saip.profile': profileName, 'saip.leg': legName, 'saip.strategy': plugin,
                'saip.parent': typeof base.warm_start_parent === 'string' ? base.warm_start_parent : null,
                'saip.input_fingerprint': fingerprint.fingerprint,
              },
            })
            void this.workflowMetrics?.observe({
              workflow: 'hyperparameter-tuning', stage: 'trial.asked', source: 'training',
              outcome: asked ? 'succeeded' : 'failed',
              dimensions: { study: this.optuna.study, space: warmStart ? 'warm-start' : 'full', outcome: asked ? 'succeeded' : 'failed' },
              measures: { asks: 1, ...(asked ? { trials: 1 } : { failures: 1 }) },
            })
            if (asked) {
              jobParams = mergeOptunaParams(base, asked)
              optunaTrial = { trial: asked.trial, study: this.optuna.study }
            } else {
              process.stderr.write(`[saip-learning] optuna ask returned no trial for ${legName}; keeping profile params\n`)
            }
          }
          const enqueued = await this.enqueueJob({
            adapter: legName,
            ...(jobParams ? { params: jobParams } : {}),
          } as JobRequest, {
            caller: 'profile-orchestrator',
            profile: profileName,
            profile_run_id: runId,
            input_fingerprint: fingerprint.fingerprint,
            ...(optunaTrial ? { optuna: optunaTrial } : {}),
          })
          if (enqueued.status === 202) {
            legs.push({
              adapter: legName, strategy: plugin, action: 'queued',
              job_id: enqueued.body?.id, input_fingerprint: fingerprint.fingerprint,
              job_status: enqueued.body?.status ?? 'queued',
            })
          } else {
            if (optunaTrial && this.optuna) {
              void this.optuna.tell({
                trial: optunaTrial.trial, fidelity: null, state: 'fail', study: optunaTrial.study,
                attrs: { 'saip.profile': profileName, 'saip.leg': legName, 'saip.optuna_trial': optunaTrial.trial, 'saip.terminal_state': 'enqueue_failed' },
                metrics: { terminal_state: 0 },
              })
              void this.workflowMetrics?.observe({
                workflow: 'hyperparameter-tuning', stage: 'trial.failed', source: 'training', outcome: 'failed',
                dimensions: { study: this.optuna.study, outcome: 'failed', state: 'fail' },
                measures: { tells: 1, trials: 1, failures: 1 },
              })
            }
            const error = enqueued.body?.error ?? { code: 'enqueue_failed', message: `status ${enqueued.status}` }
            const jobId = enqueued.body?.job?.id
            legs.push({
              adapter: legName, strategy: plugin, action: 'failed',
              ...(jobId ? { job_id: jobId } : {}),
              input_fingerprint: fingerprint.fingerprint,
              error: { code: String(error.code ?? 'enqueue_failed'), message: String(error.message ?? 'enqueue failed') },
            })
          }
        }
      } finally {
        try {
          const currentRaw = await storage.get(lockKey)
          const current = currentRaw ? JSON.parse(currentRaw) as { run_id?: string } : undefined
          if (current?.run_id === runId) await storage.delete(lockKey)
        } catch { /* releasing a best-effort lease must not hide the orchestration result */ }
      }

      const record: ProfileRunRecord = {
        id: runId,
        profile: profileName,
        status: profileRunStatus(legs),
        requested_at: requestedAt,
        updated_at: new Date().toISOString(),
        ...(options.force ? { force: true } : {}),
        legs,
      }
      await storage.put(`profile-runs/${runId}.json`, JSON.stringify(record, null, 2))
      await writeProfileCadence(storage, profileName)
      const hydrated = await this.hydrateProfileRun(record)
      this.metricsSink?.counter('saip_profile_runs_total', { profile: profileName, status: hydrated.status })
      return hydrated
    })
  }

  async getProfileRun(id: string): Promise<ProfileRunRecord | undefined> {
    await this.ready
    const raw = await this.storeStorage().get(`profile-runs/${id}.json`)
    if (!raw) return undefined
    let record: ProfileRunRecord
    try { record = JSON.parse(raw) as ProfileRunRecord } catch { return undefined }
    return this.hydrateProfileRun(record)
  }

  async listProfileRuns(profileName: string): Promise<ProfileRunRecord[]> {
    await this.ready
    const keys = await this.storeStorage().list('profile-runs/')
    const records: ProfileRunRecord[] = []
    for (const key of keys) {
      if (key.includes('/locks/') || !key.endsWith('.json')) continue
      const raw = await this.storeStorage().get(key)
      if (!raw) continue
      try {
        const record = JSON.parse(raw) as ProfileRunRecord
        if (record.profile === profileName) records.push(record)
      } catch { /* skip unreadable run records */ }
    }
    records.sort((a, b) => String(b.requested_at).localeCompare(String(a.requested_at)))
    return Promise.all(records.map((record) => this.hydrateProfileRun(record)))
  }
}
