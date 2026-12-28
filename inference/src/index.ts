/**
 * SAIP Inference Gateway — Cordis application entry point
 *
 * Composes the inference plugins: shared adapter registry + compiler, gateway
 * state (config + injectable storage/vllm backends), and — as implemented —
 * user resolution, session collection, data processing, and the Hono APIs.
 */

import { Context } from 'cordis'
import { AdapterRegistryService, SecretsService } from '@saip/shared/services'
import { compileComposition, defaultSecretsProvider, markCollectionDirty, MetricsService, monitoringProviderFor, ObservationLedger, SecretAccessService, WorkflowMetricsService, updateCollectionInputSnapshot, type SecretsProvider } from '@saip/shared'
import { loadExtensions, resolveExtensionsRoot } from '@saip/extensions'
import {
  assertKnowledgeSourcesRegistered,
  validateInferenceContributions,
} from './lib/extension-contributions.js'
import { AdapterCompilerService } from './plugins/adapter-compiler.js'
import { GatewayStateService } from './plugins/gateway-state.js'
import { UserResolverService } from './plugins/user-resolver.js'
import { AuthService } from './plugins/auth.js'
import { ApiCoreService } from './plugins/api-core.js'
import { ApiChatService } from './plugins/api-chat.js'
import { ApiSystemOneService } from './plugins/api-systemone.js'
import { SessionCollectorService } from './plugins/session-collector.js'
import { DataDocumentsService } from './plugins/data-documents.js'
import { DocumentOperationsService } from './plugins/document-operations.js'
import { doclingOperationsProvider } from './plugins/docling-operations-provider.js'
import { ImportOperationsService } from './plugins/import-operations.js'
import { githubImportProvider } from './plugins/github-import-provider.js'
import { arxivImportProvider } from './plugins/arxiv-import-provider.js'
import { DataSessionsService } from './plugins/data-sessions.js'
import { DataFeedbackService } from './plugins/data-feedback.js'
import { ReviewService } from './plugins/review-service.js'
import { ServerService } from './plugins/server.js'
import { loadConfig, type SaipRuntimeConfig } from './lib/config.js'
import { storageProviderFor, type StorageProvider, type VllmBackend } from './lib/backends.js'
import { HttpVllmBackend } from './lib/vllm-http.js'
import type { MonitoringProvider } from '@saip/shared'

export type {
  CollectionLayoutPlan, CollectionLayoutReport, CollectionCollectionMapping, CollectionSourceMapping, CollectionSourceRef,
} from './lib/collection-layout.js'

export interface CreateAppOptions {
  config?: SaipRuntimeConfig
  /** Path to saip.yaml; used only when `config` is not provided. */
  configPath?: string
  /** Injected in tests. Absent means: resolve from config + env, fail-closed (#198). */
  storage?: StorageProvider
  /**
   * The environment this app sees (#198). Replaces `process.env` rather than merging into it, so
   * a test cannot pass while depending on the developer's shell or on the store at `~/.saip`.
   * Production leaves it unset.
   */
  env?: NodeJS.ProcessEnv
  /** Secrets source. Defaults to the env → encrypted-store chain built over `env`. */
  secrets?: SecretsProvider
  vllm?: VllmBackend
  /**
   * Where promoted adapters are materialized, and how the engine sees that same volume.
   *
   * The compose stack mounts one volume twice — `/app/adapters` in the gateway, `/adapters` in vLLM —
   * so a load request must carry the engine's path. Defaulting both here keeps a single-process
   * development run working (same host path) while a deployment gets the two views right by
   * construction. See lib/adapter-paths.ts and #233.
   */
  adapterCache?: { dir?: string; engineDir?: string }
  /** Override promoted-version lookup (defaults to reading adapters/_index.json). */
  latestVersion?: (name: string) => number | undefined
  /** Monitoring sink for the Metrics service (default noop). */
  monitoring?: MonitoringProvider
}

/**
 * Build a `latestVersion` fn: prefer an injected one, else read the adapter index (#198b).
 *
 * This is the production `VersionSource` the design record calls for — the adapter compiler and the
 * chat path already defined the slot; what was missing was an implementation that reads the bucket
 * rather than a test stand-in. `@latest` is derived from `adapters[name].latest`, so there is no
 * alias object that can disagree with the version it names.
 *
 * The index is refreshed lazily because callers of `VersionSource` are synchronous: read once at
 * boot, and re-read after a miss so a promotion becomes visible on the next request without a
 * restart. A failed read is a warning, not an empty map (see the load body) — treating an outage as
 * "nothing promoted yet" turns a bucket problem into a wave of `no promoted version` errors.
 */
async function makeLatestVersion(
  storage: StorageProvider,
  override?: (name: string) => number | undefined,
): Promise<LatestVersionFn> {
  if (override) return override
  let lineages: Record<string, { latest: number }> = {}
  let loaded = false
  const load = async (): Promise<void> => {
    try {
      const raw = await storage.get('adapters/_index.json')
      if (raw) lineages = (JSON.parse(raw).adapters ?? {})
    } catch (e) {
      // Absent index is normal (nothing trained yet); an unreadable one is not. Silently treating
      // a transport failure as "no versions" makes every later request fail with
      // `no promoted version for "…"`, which reads as a registry problem instead of a storage one.
      process.stderr.write(`[saip-inference] WARNING: adapter index unreadable from storage: ${(e as Error).message}\n`)
    }
    loaded = true
  }
  // Resolution is synchronous for callers, so the index is refreshed lazily: read once up
  // front, and re-read once when a name misses. A boot-time-only snapshot meant a newly
  // promoted adapter was invisible until restart, contradicting the documented promise that
  // "when a new adapter version is trained and promoted, the alias updates atomically ... and
  // the next request uses it without any client-side change".
  await load()
  const fn = (name: string) => {
    // `latest` is a number in the index; the six-digit padded form is an id-rendering concern of the
    // chat path, not something the source should be re-parsing out of a string.
    const resolved = lineages[name]?.latest
    if (resolved !== undefined && resolved > 0) return resolved
    if (loaded) {
      // Nothing for this name in the snapshot. Refresh so a promotion that landed after boot becomes
      // visible from the next request; the callers of VersionSource are synchronous, so this request
      // answers with undefined and serve-resolver reports `no promoted version for "…"`.
      void load()
    }
    return undefined
  }
  // Exposed so a staleness check can force a re-read. The lazy path above only refreshes when a name
  // *misses*, but a composite plan resolves successfully from the cached snapshot and would otherwise
  // never notice that a component promoted — which is the whole question #244 asks.
  ;(fn as LatestVersionFn).refresh = load
  ;(fn as LatestVersionFn).compositions = () => (lineages as Record<string, any>)
  return fn as LatestVersionFn
}

/** The `latestVersion` function, widened with the refresh handle the composite trigger needs. */
type LatestVersionFn = ((name: string) => number | undefined) & {
  refresh?: () => Promise<void>
  /** Compiled composites keyed by adapter name, from the same index read. */
  compositions?: () => Record<string, any>
}

/**
 * Build the engine client from the environment when the caller did not inject one.
 *
 * Deliberately NO default host: silently connecting to whatever answers on :8000 would let
 * a request be served by the wrong model. Unset means no engine — the routes answer
 * 503 backend_unavailable and `/health` still reports, so an orchestrator can tell
 * "gateway up, engine missing" apart from "gateway down".
 */
function backendFromEnv(): VllmBackend | undefined {
  const baseUrl = process.env.SAIP_VLLM_BASE_URL?.trim()
  if (!baseUrl) return undefined
  const timeoutMs = Number(process.env.SAIP_VLLM_TIMEOUT_MS ?? '') || undefined
  const retries = process.env.SAIP_VLLM_MAX_RETRIES === undefined ? undefined : Number(process.env.SAIP_VLLM_MAX_RETRIES)
  return new HttpVllmBackend({ baseUrl, apiKey: process.env.SAIP_VLLM_API_KEY?.trim() || undefined, timeoutMs, retries })
}

export async function createApp(opts: CreateAppOptions = {}) {
  const loaded = opts.config ?? loadConfig(opts.configPath)
  // Retired keys are announced where the config is read. Computing a deprecation and printing it
  // nowhere is the described-vs-wired defect again — the value would keep looking configured while
  // doing nothing, which is exactly the #90 problem restated one layer down.
  for (const warning of loaded.deprecations ?? []) {
    process.stderr.write(`[saip] WARNING: ${warning}\n`)
  }
  // Defensive: a hand-built config may omit newer optional sections.
  const config: SaipRuntimeConfig = { ...loaded, security: loaded.security ?? { dev_mode: false, api_tokens: [] } }
  const vllm = opts.vllm ?? backendFromEnv()

  const ctx = new Context()

  // Shared services first so dependents can inject them via ctx.
  await ctx.plugin(AdapterRegistryService)

  // No provider override: SecretsService defaults to the env -> encrypted-store chain. Passing a
  // bare EnvSecrets here silently defeated the store — the config command would save credentials
  // that the running gateway could never read. Discovered while wiring #93, and it is the
  // composition-root failure #76 exists to catch: the seam worked in tests because tests inject
  // providers, while production wiring overrode the one behaviour users were promised.
  // The chain is still env → encrypted store; threading `env` is what makes it honor an injected
  // environment instead of the developer's real store. Without that, `createApp({ env })` selects
  // credentials from one place and storage from another, and a test can pass by reading whatever
  // happens to live in ~/.saip on the machine running it.
  await ctx.plugin(SecretsService, { provider: opts.secrets ?? defaultSecretsProvider(opts.env ?? process.env) })
  await ctx.plugin(SecretAccessService, { env: opts.env ?? process.env })

  // Storage is resolved from config + environment, never defaulted (#198). The previous line was
  // `opts.storage ?? new MemoryStorage()`, which booted a gateway that accepted every write,
  // reported success, and dropped the corpus at restart — and left training reading an empty
  // `sessions/` prefix with nothing distinguishing "collected nothing" from "lost everything".
  // Tests still inject a provider; that is the seam. What is no longer available is silence.
  const storage = opts.storage ?? await storageProviderFor({
    config, secrets: (ctx as any).secrets, env: opts.env ?? process.env,
  })
  const latestVersion = await makeLatestVersion(storage, opts.latestVersion)

  // Load configured extension packages first: their shared definitions merge with config and their
  // inference target entries are validated, all before composition compilation. Boot never installs
  // anything and resolves packages only under the controlled extension root.
  const extensionEnv = opts.env ?? process.env
  const extensionConfigPath = opts.configPath ?? (opts.config ? undefined : extensionEnv.SAIP_CONFIG ?? 'saip.yaml')
  const extensionResult = await loadExtensions({
    rootDir: resolveExtensionsRoot({ configPath: extensionConfigPath, env: extensionEnv }),
    packages: config.extensions ?? [],
    targets: ['inference'],
    existingDefinitions: {
      collections: config.collections ?? [],
      strategies: config.strategies ?? [],
      profiles: config.profiles ?? [],
      reviews: config.reviews ?? [],
      suites: config.suites ?? [],
    },
    existingSource: 'configuration',
  })
  if (!extensionResult.valid) {
    const detail = extensionResult.errors.map((e) => `${e.code}@${e.path}: ${e.message}`).join('; ')
    throw new Error(`invalid extensions: ${detail}`)
  }
  const definitions = extensionResult.definitions
  const inferenceContributions = validateInferenceContributions(extensionResult.inferenceContributions)

  // Validate the whole composition before any dependent plugin boots: legacy adapters, compiled
  // strategy legs, model profiles, collections, reviews, suites and users. The same compiler the
  // extension packages and training gateway use owns the linkage rules.
  const composition = compileComposition({
    collections: definitions.collections,
    strategies: definitions.strategies,
    profiles: definitions.profiles,
    reviews: definitions.reviews,
    suites: definitions.suites,
    strategyPlugins: definitions.strategyPlugins,
    adapters: config.adapters ?? [],
    users: config.users ?? [],
  })
  if (!composition.valid) {
    const detail = composition.errors.map((e) => `${e.code}@${e.path}: ${e.message}`).join('; ')
    throw new Error(`invalid composition config: ${detail}`)
  }
  const adapters = composition.adapters
  const collections = composition.collections
  const reviews = composition.reviews
  assertKnowledgeSourcesRegistered(collections, inferenceContributions)
  for (const [name, implementation] of Object.entries(inferenceContributions.reviewTasks)) {
    const task = reviews.find((review) => review.name === name)
    if (!task) throw new Error(`invalid extension contribution: review-task "${name}" has no matching reviews entry`)
    if (task.kind !== implementation.kind) {
      throw new Error(`invalid extension contribution: review-task "${name}" has kind ${implementation.kind}, but the reviews entry is ${task.kind}`)
    }
  }
  await ctx.plugin(MetricsService, { provider: opts.monitoring ?? monitoringProviderFor(opts.env ?? process.env) })
  const metricsEnv = opts.env ?? process.env
  await ctx.plugin(WorkflowMetricsService, {
    metrics: (ctx as any).metrics,
    ...(metricsEnv.SAIP_METRICS_LEDGER === '1' ? { ledger: new ObservationLedger({ storage }) } : {}),
  })
  await (ctx as any).workflowMetrics.installBuiltins(inferenceContributions.metricPlugins)
  const workflowMetrics = (ctx as any).workflowMetrics
  if (Number(metricsEnv.SAIP_METRICS_RECONCILE_INTERVAL_MS) > 0) {
    workflowMetrics.startReconcilers(Number(metricsEnv.SAIP_METRICS_RECONCILE_INTERVAL_MS))
  }
  // The compiler was previously installed with no arguments at all, which made it inert: its defaults are
  // an empty adapter list and a version source that answers `undefined`, so `plan()` returned
  // `unknown_adapter` for every composite while the pure-function tests (which inject both) stayed green.
  // `makeLatestVersion`'s own docstring claims this slot is served — it is, now, with the same registry and
  // index the chat path uses (#244).
  await ctx.plugin(AdapterCompilerService, {
    adapters,
    // The refresh handle rides on the function itself, so the compiler can force a re-read for
    // staleness checks instead of seeing boot-time versions forever.
    versions: {
      latestVersion,
      refresh: latestVersion.refresh,
      // The composition recorded for a compiled composite, if one exists. Read from the same index load
      // as `latestVersion` so a promotion and the composition it invalidates are seen together (#244).
      // `composition` rides on the *version entry* (reference/adapter-manifest.md), not the lineage, so
      // it is read through the latest pointer — the same indirection that makes `@latest` atomic.
      compositionOf: (name: string) => {
        const lineage = latestVersion.compositions?.()[name]
        if (!lineage?.versions) return undefined
        const entry = lineage.versions[String(lineage.latest)] ?? Object.values(lineage.versions).at(-1)
        return (entry as any)?.composition
      },
    },
  })
  // Adapter serving (#233): wrap the engine so any request naming a promoted adapter guarantees it has
  // been registered with the engine first. Installed before ApiChat/ApiSystemOne so both get the
  // guarded backend, and it degrades to the plain engine when no promotion exists — the base model must
  // keep answering for deployments that have never trained anything.
  let servedBackend = vllm
  if (vllm) {
    const { AdapterLoaderService } = await import('./plugins/adapter-loader.js')
    await ctx.plugin(AdapterLoaderService, {
      storage,
      backend: vllm,
      cacheDir: opts.adapterCache?.dir ?? (opts.env ?? process.env).SAIP_ADAPTER_CACHE_DIR ?? '/app/adapters',
      engineDir: opts.adapterCache?.engineDir ?? (opts.env ?? process.env).SAIP_ADAPTER_ENGINE_DIR ?? '/adapters',
    })
    servedBackend = (ctx as any).adapterLoader.guardedBackend
    ;(ctx as any).adapterLoaderBound = true
  }
  await ctx.plugin(GatewayStateService, { config: { ...config, adapters, collections, reviews }, storage, vllm })
  await ctx.plugin(UserResolverService, { users: config.users })
  await ctx.plugin(AuthService, { security: config.security, secrets: (ctx as any).secrets })
  const authMiddleware = (ctx as any).auth.require()
  await ctx.plugin(ApiCoreService, {
    metrics: (ctx as any).metrics, modelBase: config.model.base, adapters, latest: (name: string) => latestVersion(name), authMiddleware,
    // #324: present only when an engine is attached; the route reports 503 when it is not.
    adapterLoader: (ctx as any).adapterLoader })
  await ctx.plugin(ApiChatService, { users: config.users, adapters, vllm: servedBackend, latestVersion, authMiddleware })
  await ctx.plugin(ApiSystemOneService, { enabled: config.inference.systemone.enabled, users: config.users, adapters, vllm: servedBackend, latestVersion, authMiddleware })
  await ctx.plugin(SessionCollectorService, { storage })
  await ctx.plugin(DataDocumentsService, {
    storage,
    libraries: config.libraries,
    collections,
    authMiddleware,
    processors: inferenceContributions.documentProcessors,
    knowledgeSources: inferenceContributions.knowledgeSources,
    chunkers: Object.values(inferenceContributions.chunkers),
    metrics: (ctx as any).metrics,
    workflowMetrics,
    env: opts.env ?? process.env,
  })
  // Library manifests are materialized during construction; serving a chat before they exist would
  // let a job queue against stale membership (#196).
  await (ctx as any).dataDocuments.ready
  await ctx.plugin(DocumentOperationsService, {
    ...(config.documents?.provider ? { defaultProvider: config.documents.provider } : {}),
    ...(config.documents?.defaults ? { defaults: config.documents.defaults } : {}),
  })
  await ctx.plugin(doclingOperationsProvider, {
    storage,
    configPath: opts.configPath ?? extensionEnv.SAIP_CONFIG ?? 'saip.yaml',
    env: opts.env ?? process.env,
    options: config.documents?.providers?.docling ?? {},
  })
  await ctx.plugin(ImportOperationsService)
  await ctx.plugin(githubImportProvider, { dataDocuments: (ctx as any).dataDocuments })
  await ctx.plugin(arxivImportProvider, { dataDocuments: (ctx as any).dataDocuments })
  await ctx.plugin(DataSessionsService, { storage, authMiddleware })
  await ctx.plugin(DataFeedbackService, { storage, rewardRange: config.training?.methods?.weighted_kto?.reward_range, authMiddleware })
  await ctx.plugin(ReviewService, {
    storage,
    vllm: servedBackend,
    adapters,
    latestVersion,
    reviews,
    dataFeedback: (ctx as any).dataFeedback,
    authMiddleware,
    taskImplementations: inferenceContributions.reviewTasks,
    collections,
    metrics: (ctx as any).metrics,
    workflowMetrics,
  })

  // Monitoring bridge: map domain events → metrics. Observe-only; never affects
  // request handling (MetricsService already swallows sink errors).
  const metrics = (ctx as any).metrics
  ctx.on('chat/request', (evt: { adapter?: string }) => {
    metrics.counter('saip_chat_requests_total')
    void workflowMetrics?.observe({
      workflow: 'inference-composite', stage: 'chat.request', source: 'inference', outcome: 'succeeded',
      dimensions: { profile: String(evt?.adapter ?? 'unknown'), adapter: String(evt?.adapter ?? 'unknown'), route: 'chat', outcome: 'succeeded' },
      measures: { requests: 1 },
    })
  })
  ctx.on('session/complete', () => {
    metrics.counter('saip_sessions_collected_total')
    void workflowMetrics?.observe({
      workflow: 'session-processing', stage: 'session.collected', source: 'inference', outcome: 'succeeded',
      dimensions: { source: 'inference', outcome: 'succeeded' }, measures: { sessions: 1 },
    })
  })
  ctx.on('document/uploaded', (evt: { source?: string; source_type?: string }) => {
    void workflowMetrics?.observe({
      workflow: 'data-submission', stage: 'document.submitted', source: 'inference', outcome: 'succeeded',
      dimensions: { kind: 'document', outcome: 'succeeded', format: evt?.source_type ?? 'document' },
      measures: { submissions: 1 },
    })
  })
  ctx.on('document/processed', (evt: { processed_by?: string }) => {
    void workflowMetrics?.observe({
      workflow: 'parsing-collections', stage: 'document.processed', source: 'inference', outcome: 'succeeded',
      dimensions: { format: 'document', processor: evt?.processed_by ?? 'unknown', status: 'succeeded' },
      measures: { jobs: 1, conversions: 1 },
    })
  })
  // Deterministic collections whose membership is not materialized by the document service:
  // sessions and feedback. Knowledge document changes write their snapshot/dirty marker in
  // data-documents.writeCollectionManifest (which knows the affected collection(s)).
  const dirtyTargets: Record<string, typeof collections> = {
    session: collections.filter((collection) => collection.kind === 'sessions' && !collection.evaluation),
    feedback: collections.filter((collection) => collection.kind === 'feedback' && !collection.evaluation),
  }
  ctx.on('data/stored', (evt: { kind: string; id?: string; review?: boolean }) => {
    metrics.counter('saip_data_stored_total', { kind: evt.kind })
    if (evt.kind === 'document') {
      void workflowMetrics?.observe({
        workflow: 'data-submission', stage: 'document.stored', source: 'inference', outcome: 'succeeded',
        dimensions: { kind: 'document', outcome: 'succeeded', format: 'document' }, measures: { records: 1 },
      })
    } else if (evt.kind === 'session') {
      void workflowMetrics?.observe({
        workflow: 'session-processing', stage: 'session.stored', source: 'inference', outcome: 'succeeded',
        dimensions: { source: 'inference', outcome: 'succeeded' }, measures: { sessions: 1 },
      })
    } else if (evt.kind === 'feedback') {
      void workflowMetrics?.observe({
        workflow: 'feedback-rating', stage: 'feedback.stored', source: 'inference', outcome: 'succeeded',
        dimensions: { source: evt.review ? 'model-review' : 'human', kind: evt.review ? 'review' : 'human', rating_bucket: 'unknown' },
        measures: { records: 1 },
      })
    }
    // #483: a model-review feedback record is marked dirty once by ReviewService when its whole
    // review batch completes; marking per record would wake the orchestrator mid-batch.
    if (evt.kind === 'feedback' && evt.review === true) return
    for (const collection of dirtyTargets[evt.kind] ?? []) {
      void (async () => {
        const reason = `${evt.kind}_stored`
        const updated = await updateCollectionInputSnapshot(storage, {
          collection: collection.name,
          kind: collection.kind,
          reason,
          ...(typeof evt.id === 'string' ? { event_id: evt.id } : {}),
        })
        await markCollectionDirty(storage, {
          collection: collection.name,
          kind: collection.kind,
          reason,
          snapshot_id: updated.snapshot.id,
        })
      })().catch((error) => {
        process.stderr.write(`[saip-inference] WARNING: could not mark collection ${collection.name} dirty: ${(error as Error).message}\n`)
      })
    }
  })

  // Compose all API sub-apps into one server (registered last so every route
  // plugin already exists on ctx).
  await ctx.plugin(ServerService, { metrics: (ctx as any).metrics })
  return ctx
}

// Only boot when run directly (not when imported by tests).
if (import.meta.url === `file://${process.argv[1]}`) {
  void createApp()
    .then((ctx) => {
      const port = Number(process.env.SAIP_INFERENCE_PORT ?? (ctx as any).gatewayState.config.inference.port ?? 8000)
      ;(ctx as any).server.start(port)
      console.log(`[saip-inference] Gateway listening on :${port}`)
    })
    // A refusal to start is not a crash. Left unhandled, Node prints the rejection with a stack
    // trace, which reads as a bug in SAIP rather than as "your configuration is incomplete" —
    // and the operator has to scroll past internals to find the variable to set (#198).
    .catch((e: unknown) => {
      process.stderr.write(`[saip-inference] cannot start: ${(e as Error).message}\n`)
      process.exit(2)
    })
}
